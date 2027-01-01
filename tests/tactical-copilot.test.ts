import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import {
  buildCopilotSystemInstruction,
  buildDeterministicCopilotFallback,
  buildTacticalCopilotSnapshot,
  COPILOT_MAX_HISTORY_TURNS,
  extractCopilotStance,
  GEMINI_COPILOT_DEFAULT_MODEL,
  generateTacticalCopilotReply,
  resolveCopilotModel,
} from '../server/services/GeminiExplainService.ts';
import { DEFAULT_PORTFOLIO_RISK_CONFIG } from '../server/engine/PortfolioRiskGuard.ts';
import type { OmsStatusSnapshot } from '../server/engine/OrderExecutionEngine.ts';
import { createApp } from '../server.ts';
import type { TacticalCopilotChatRequest } from '../src/types/market.ts';

function makeMockOmsStatus(overrides: Partial<OmsStatusSnapshot> = {}): OmsStatusSnapshot {
  return {
    mode: 'PAPER_ONLY',
    liveExecutionUnlocked: false,
    adapterName: 'PAPER_SIMULATOR_V1',
    isPaperAdapter: true,
    killSwitch: {
      active: false,
      reason: null,
      engagedAtMs: null,
    },
    riskConfig: { ...DEFAULT_PORTFOLIO_RISK_CONFIG },
    riskStats: {
      totalChecked: 2,
      totalAllowed: 2,
      totalBlocked: 0,
      blockedByReason: {
        MAX_CONCURRENT_POSITIONS: 0,
        MAX_SAME_SIDE_POSITIONS: 0,
        SYMBOL_ALREADY_OPEN: 0,
        DAILY_LOSS_LIMIT: 0,
        STOPLOSS_GUARD_COOLDOWN: 0,
        LOW_PROFIT_PAIR_LOCKED: 0,
        PAIR_LOSS_COOLDOWN: 0,
      },
      lockedPairsCount: 0,
    },
    counts: {
      awaitingConfirmation: 0,
      openOrFilled: 1,
      closed: 0,
      blocked: 0,
    },
    orders: [],
    lastReconciliation: null,
    auditLog: [],
    ...overrides,
  };
}

test('Tactical Copilot: defaults to gemini-4-carbon and respects GEMINI_COPILOT_MODEL override', () => {
  const prev = process.env.GEMINI_COPILOT_MODEL;
  try {
    delete process.env.GEMINI_COPILOT_MODEL;
    assert.equal(resolveCopilotModel(), GEMINI_COPILOT_DEFAULT_MODEL);
    assert.equal(resolveCopilotModel(), 'gemini-4-carbon');

    process.env.GEMINI_COPILOT_MODEL = 'gemini-4-neon';
    assert.equal(resolveCopilotModel(), 'gemini-4-neon');
  } finally {
    if (prev === undefined) delete process.env.GEMINI_COPILOT_MODEL;
    else process.env.GEMINI_COPILOT_MODEL = prev;
  }
});

test('Tactical Copilot: snapshot contains structured sections and zero raw klines', () => {
  const req: TacticalCopilotChatRequest = {
    symbol: 'btcusdt',
    timeframe: '15m',
    mode: 'live',
    exchange: 'binance_usdm',
    messages: [{ role: 'user', content: '現在怎麼看？' }],
    symbolContext: {
      openInterestValue: 8_420_000_000,
      stale: false,
      missingData: [],
    },
  };

  const snapshot = buildTacticalCopilotSnapshot({
    req,
    fitnessReport: null,
    omsStatus: makeMockOmsStatus(),
    omsDailyRealizedR: -0.75,
  });

  assert.equal(snapshot.meta.symbol, 'BTCUSDT');
  assert.equal(snapshot.omsRisk.remainingSlots, 3);
  assert.equal(snapshot.omsRisk.dailyRealizedR, -0.75);
  assert.equal(snapshot.omsRisk.killSwitchActive, false);

  const jsonStr = JSON.stringify(snapshot);
  assert.equal(jsonStr.includes('klinesByTimeframe'), false);
  assert.equal(jsonStr.includes('btcKlinesByTimeframe'), false);

  const sysPrompt = buildCopilotSystemInstruction(snapshot, 'BRIEFING');
  assert.ok(sysPrompt.includes('嚴禁輸出任何投資警語'));
  assert.ok(sysPrompt.includes('目前系統數據未提供此項目'));
  assert.ok(sysPrompt.includes('🟢 偏多執行'));
  assert.ok(sysPrompt.includes('🛑 風控攔截'));
});

test('Tactical Copilot: bypasses legacy PROHIBITED_TERMS and trims history to 12 turns', async () => {
  const req: TacticalCopilotChatRequest = {
    symbol: 'ETHUSDT',
    timeframe: '1h',
    messages: [],
  };
  const snapshot = buildTacticalCopilotSnapshot({
    req,
    fitnessReport: null,
    omsStatus: makeMockOmsStatus(),
    omsDailyRealizedR: 0,
  });

  // Build 15 turns (30 messages)
  const manyMessages: Array<{ role: 'user' | 'model'; content: string }> = [];
  for (let i = 1; i <= 15; i++) {
    manyMessages.push({ role: 'user', content: `問題 ${i}` });
    manyMessages.push({ role: 'model', content: `回覆 ${i}` });
  }
  manyMessages.push({ role: 'user', content: '最新追問' });

  let capturedContentsLen = 0;
  let capturedModel = '';
  let capturedSystem = '';

  const res = await generateTacticalCopilotReply(
    {
      snapshot,
      messages: manyMessages,
      quickAction: 'BRIEFING',
    },
    {
      customCopilotCaller: async ({ model, systemInstruction, contents }) => {
        capturedModel = model;
        capturedSystem = systemInstruction;
        capturedContentsLen = contents.length;
        assert.equal(contents[0].role, 'user');
        return '🟢 偏多執行\n**核心依據**：SMC 偏多市況歷史勝率 66.7%，可以進場執行模擬計畫。\n**最大矛盾 / 風險點**：接近 PDH。\n**明確失效條件**：跌破 3120 失效。';
      },
    }
  );

  assert.equal(capturedModel, 'gemini-4-carbon');
  assert.ok(capturedSystem.includes('"symbol":"ETHUSDT"'));
  assert.ok(capturedContentsLen <= COPILOT_MAX_HISTORY_TURNS * 2);
  assert.equal(res.fallback, false);
  assert.equal(res.stance, 'LONG_EXECUTE');
  // Legacy filter would have redacted '勝率' and '可以進場' — verify completely bypassed!
  assert.ok(res.reply.includes('勝率 66.7%'));
  assert.ok(res.reply.includes('可以進場'));
  assert.equal(res.reply.includes('[已過濾違規建議或保證語句]'), false);
});

test('Tactical Copilot: deterministic fallback enforces RISK_BLOCKED when OMS kill switch or daily loss limit hit', () => {
  const req: TacticalCopilotChatRequest = {
    symbol: 'SOLUSDT',
    timeframe: '15m',
    messages: [{ role: 'user', content: '綜合戰術簡報' }],
  };
  const snapshot = buildTacticalCopilotSnapshot({
    req,
    fitnessReport: null,
    omsStatus: makeMockOmsStatus({
      killSwitch: {
        active: true,
        reason: '單日虧損達 -3R 熔斷',
        engagedAtMs: Date.now(),
      },
    }),
    omsDailyRealizedR: -3.2,
  });

  const fb = buildDeterministicCopilotFallback(snapshot, 'test-fallback');
  assert.equal(fb.stance, 'RISK_BLOCKED');
  assert.ok(fb.reply.includes('🛑 風控攔截'));
  assert.equal(extractCopilotStance(fb.reply), 'RISK_BLOCKED');
});

test('Tactical Copilot API: POST /api/copilot/chat returns structured response and validates symbol', async () => {
  const app = await createApp({
    skipViteMiddleware: true,
    customDbPath: ':memory:',
    customCopilotCaller: async ({ model, systemInstruction }) => {
      assert.equal(model, 'gemini-4-carbon');
      assert.ok(systemInstruction.includes('"symbol":"BTCUSDT"'));
      return '🟡 觀望待機\n**核心依據**：目前等待 15m 收盤結構確認。\n**最大矛盾 / 風險點**：多週期分歧。\n**明確失效條件**：跌破 95000 失效。';
    },
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  try {
    // 1. Missing symbol -> 400
    const badRes = await fetch(`http://127.0.0.1:${port}/api/copilot/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ timeframe: '15m', messages: [] }),
    });
    assert.equal(badRes.status, 400);

    // 2. Valid request -> 200
    const okRes = await fetch(`http://127.0.0.1:${port}/api/copilot/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symbol: 'BTCUSDT',
        timeframe: '15m',
        mode: 'demo',
        exchange: 'binance_usdm',
        quickAction: 'BRIEFING',
        messages: [{ role: 'user', content: '現在怎麼看？' }],
      }),
    });
    assert.equal(okRes.status, 200);
    const data = (await okRes.json()) as {
      reply: string;
      stance: string | null;
      modelUsed: string;
      fallback: boolean;
      snapshotSummary: { symbol: string; omsRemainingSlots: number };
    };
    assert.equal(data.fallback, false);
    assert.equal(data.modelUsed, 'gemini-4-carbon');
    assert.equal(data.stance, 'WAIT_STANDBY');
    assert.equal(data.snapshotSummary.symbol, 'BTCUSDT');
    assert.equal(data.snapshotSummary.omsRemainingSlots, 4);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
