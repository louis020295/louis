import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import {
  buildCopilotSystemInstruction,
  buildCouncilSystemInstruction,
  buildDeterministicCopilotFallback,
  buildDeterministicCouncilFallback,
  buildTacticalCopilotSnapshot,
  COPILOT_MAX_HISTORY_TURNS,
  extractCopilotStance,
  GEMINI_COPILOT_DEFAULT_MODEL,
  generateTacticalCopilotReply,
  isCopilotSymbolContextReady,
  isMatchingFitnessReport,
  parseCouncilReport,
  resolveCopilotModel,
  stripCopilotStanceMarker,
} from '../server/services/GeminiExplainService.ts';
import { DEFAULT_PORTFOLIO_RISK_CONFIG } from '../server/engine/PortfolioRiskGuard.ts';
import type { OmsStatusSnapshot } from '../server/engine/OrderExecutionEngine.ts';
import { createApp } from '../server.ts';
import type {
  SymbolModelFitnessReport,
  TacticalCopilotChatRequest,
} from '../src/types/market.ts';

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

function makeReadySymbolContext(): NonNullable<
  TacticalCopilotChatRequest['symbolContext']
> {
  return {
    candidate: {
      symbol: 'BTCUSDT',
      lastPrice: 95000,
      priceChangePercent24h: 1.2,
    } as unknown as NonNullable<
      TacticalCopilotChatRequest['symbolContext']
    >['candidate'],
    smcAnalysis: {
      actionState: 'WAIT',
      waitReasons: [],
    } as unknown as NonNullable<
      TacticalCopilotChatRequest['symbolContext']
    >['smcAnalysis'],
    stale: false,
    missingData: [],
  };
}

function makeFitnessReport(
  overrides: Partial<SymbolModelFitnessReport> = {}
): SymbolModelFitnessReport {
  return {
    symbol: 'BTCUSDT',
    timeframe: '15m',
    lookbackBars: 300,
    actualBarsEvaluated: 300,
    approxDays: 3.1,
    currentRegime: {
      regime: 'BULLISH',
      labelZh: '偏多趨勢',
      ema20: 94800,
      ema50: 94000,
      atr14: 420,
      adx14: 28.4,
      emaSpreadAtr: 0.8,
      barTimeMs: 1_704_067_200_000,
    },
    regimeDistribution: { BULLISH: 0.5, BEARISH: 0.2, RANGING: 0.3 },
    models: [],
    topPickModelId: 'SMC',
    topPickLabelZh: 'SMC',
    topPickBasis: 'CURRENT_REGIME',
    topPickNoteZh: '當前市況樣本足夠',
    settlementConfig: {
      stopAtrMultiple: 1.5,
      rewardRiskRatio: 1.5,
      maxHoldingBars: 24,
      roundTripCostPct: 0.08,
      minOverallSamples: 8,
      minRegimeSamples: 4,
    },
    orderFlowProxyDisclosureZh: '測試用代理揭露',
    computedAt: '2027-01-01T00:00:00.000Z',
    cached: false,
    computeMs: 12,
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
  assert.ok(sysPrompt.includes('[STANCE: LONG_EXECUTE]'));
  assert.ok(sysPrompt.includes('[STANCE: RISK_BLOCKED]'));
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
        return '[STANCE: LONG_EXECUTE]\n🟢 偏多執行\n**核心依據**：SMC 偏多市況歷史勝率 66.7%，可以進場執行模擬計畫。\n**最大矛盾 / 風險點**：接近 PDH。\n**明確失效條件**：跌破 3120 失效。';
      },
    }
  );

  assert.equal(capturedModel, 'gemini-4-carbon');
  assert.ok(capturedSystem.includes('"symbol":"ETHUSDT"'));
  assert.ok(capturedContentsLen <= COPILOT_MAX_HISTORY_TURNS * 2);
  assert.equal(res.fallback, false);
  assert.equal(res.stance, 'LONG_EXECUTE');
  assert.equal(res.reply.includes('[STANCE:'), false);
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
  assert.ok(fb.reply.includes('[STANCE: RISK_BLOCKED]'));
  assert.ok(fb.reply.includes('🛑 風控攔截'));
  assert.equal(extractCopilotStance(fb.reply), 'RISK_BLOCKED');
  assert.equal(stripCopilotStanceMarker(fb.reply).includes('[STANCE:'), false);
});

test('Tactical Copilot API: POST /api/copilot/chat returns structured response and validates symbol', async () => {
  const app = await createApp({
    skipViteMiddleware: true,
    customDbPath: ':memory:',
    customCopilotCaller: async ({ model, systemInstruction }) => {
      assert.equal(model, 'gemini-4-carbon');
      assert.ok(systemInstruction.includes('"symbol":"BTCUSDT"'));
      return '[STANCE: WAIT_STANDBY]\n🟡 觀望待機\n**核心依據**：目前等待 15m 收盤結構確認。\n**最大矛盾 / 風險點**：多週期分歧。\n**明確失效條件**：跌破 95000 失效。';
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
        bars: 300,
        quickAction: 'BRIEFING',
        messages: [{ role: 'user', content: '現在怎麼看？' }],
        symbolContext: makeReadySymbolContext(),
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
    assert.equal(data.reply.includes('[STANCE:'), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Tactical Copilot: client fitnessReport and bars are matched before snapshot use', () => {
  const report100 = makeFitnessReport({
    lookbackBars: 100,
    currentRegime: {
      regime: 'RANGING',
      labelZh: '區間震盪',
      ema20: 95010,
      ema50: 94980,
      atr14: 180,
      adx14: 14.2,
      emaSpreadAtr: 0.1,
      barTimeMs: 1_704_067_200_000,
    },
  });
  assert.equal(
    isMatchingFitnessReport(report100, 'BTCUSDT', '15m', 100),
    true
  );
  assert.equal(
    isMatchingFitnessReport(report100, 'BTCUSDT', '15m', 300),
    false
  );

  const snapshot = buildTacticalCopilotSnapshot({
    req: {
      symbol: 'BTCUSDT',
      timeframe: '15m',
      bars: 100,
      messages: [],
      symbolContext: makeReadySymbolContext(),
      fitnessReport: report100,
    },
    fitnessReport: report100,
    omsStatus: makeMockOmsStatus(),
    omsDailyRealizedR: 0,
  });

  assert.equal(snapshot.regime.current, 'RANGING');
  assert.equal(snapshot.regime.labelZh, '區間震盪');
  assert.equal(snapshot.modelFitness.available, true);
  assert.equal(snapshot.modelFitness.lookbackBars, 100);
});

test('Tactical Copilot API: fitness cache hits the requested 100/500 bars', async () => {
  let capturedInstruction = '';
  const app = await createApp({
    skipViteMiddleware: true,
    customDbPath: ':memory:',
    customCopilotCaller: async ({ systemInstruction }) => {
      capturedInstruction = systemInstruction;
      return '[STANCE: WAIT_STANDBY]\n🟡 觀望待機\n**核心依據**：依目前快照觀望。\n**最大矛盾 / 風險點**：無。\n**明確失效條件**：待結構確認。';
    },
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  try {
    for (const bars of [100, 500] as const) {
      const fitnessRes = await fetch(
        `http://127.0.0.1:${port}/api/symbol/BTCUSDT/model-fitness?timeframe=15m&bars=${bars}&mode=demo&exchange=binance_usdm`
      );
      assert.equal(fitnessRes.status, 200);
      const fitness = (await fitnessRes.json()) as SymbolModelFitnessReport;
      assert.equal(fitness.lookbackBars, bars);

      const chatRes = await fetch(`http://127.0.0.1:${port}/api/copilot/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbol: 'BTCUSDT',
          timeframe: '15m',
          mode: 'demo',
          exchange: 'binance_usdm',
          bars,
          messages: [{ role: 'user', content: '現在怎麼看？' }],
          symbolContext: makeReadySymbolContext(),
        }),
      });
      assert.equal(chatRes.status, 200);
      const chat = (await chatRes.json()) as {
        snapshotSummary: { regimeLabelZh: string };
      };
      assert.equal(chat.snapshotSummary.regimeLabelZh, fitness.currentRegime.labelZh);
      assert.ok(capturedInstruction.includes(`"lookbackBars":${bars}`));
      assert.ok(capturedInstruction.includes('"available":true'));
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Tactical Copilot API: empty symbolContext is rejected before building a null snapshot', async () => {
  assert.equal(isCopilotSymbolContextReady(undefined), false);
  assert.equal(
    isCopilotSymbolContextReady({ stale: false, missingData: [] }),
    false
  );

  const app = await createApp({
    skipViteMiddleware: true,
    customDbPath: ':memory:',
    customCopilotCaller: async () => {
      throw new Error('copilot caller should not run for empty context');
    },
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/copilot/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symbol: 'BTCUSDT',
        timeframe: '15m',
        mode: 'demo',
        messages: [{ role: 'user', content: '現在怎麼看？' }],
      }),
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error?: string };
    assert.ok(body.error?.includes('單幣詳情尚未就緒'));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Tactical Copilot: mentioning 未觸發風控攔截 does not force RISK_BLOCKED', async () => {
  const ambiguous =
    '目前尚未觸發風控攔截，也沒有出現 🛑。🟢 偏多執行只是內文描述。';
  assert.equal(extractCopilotStance(ambiguous), null);

  const snapshot = buildTacticalCopilotSnapshot({
    req: {
      symbol: 'ETHUSDT',
      timeframe: '1h',
      messages: [],
      symbolContext: makeReadySymbolContext(),
    },
    fitnessReport: null,
    omsStatus: makeMockOmsStatus(),
    omsDailyRealizedR: 0,
  });

  const unmarked = await generateTacticalCopilotReply(
    {
      snapshot,
      messages: [{ role: 'user', content: '現在怎麼看？' }],
    },
    {
      customCopilotCaller: async () => ambiguous,
    }
  );
  assert.equal(unmarked.stance, 'WAIT_STANDBY');
  assert.equal(unmarked.reply, ambiguous);

  const marked = await generateTacticalCopilotReply(
    {
      snapshot,
      messages: [{ role: 'user', content: '現在怎麼看？' }],
    },
    {
      customCopilotCaller: async () =>
        `[STANCE: WAIT_STANDBY]\n${ambiguous}`,
    }
  );
  assert.equal(marked.stance, 'WAIT_STANDBY');
  assert.equal(marked.reply.includes('[STANCE:'), false);
  assert.ok(marked.reply.includes('尚未觸發風控攔截'));
});

function makeCouncilJson(stance: string = 'WAIT_STANDBY'): string {
  return JSON.stringify({
    kind: 'ROUNDTABLE',
    smc: { stance: 'BULLISH', speechZh: 'SMC 分數偏多，結構事件仍待收盤確認。歷史勝率僅供對照。' },
    ifvg: { stance: 'NEUTRAL', speechZh: '目前沒有有效 IFVG 區間。勝率資料不足時維持觀望。' },
    ict: { stance: 'BEARISH', speechZh: 'ICT 尚未進入有效 Killzone。DOL 目標仍遠，勝率不支持追價。' },
    orderFlow: { stance: 'NEUTRAL', speechZh: 'Delta 與 CVD 未形成一致方向。L2：目前系統數據未提供。' },
    commander: {
      stance,
      conflictZh: 'SMC 偏多但 ICT 偏空，方向尚未共振。',
      decisionReasonZh: '幣性 Top Pick 與 OMS 剩餘額度都要求先等收盤確認。',
      invalidationPrice: 94000,
      invalidationZh: '跌破 94000 即認定本輪觀點失效。',
    },
  });
}

test('Tactical Copilot: ROUNDTABLE uses one JSON call and returns five council roles', async () => {
  const snapshot = buildTacticalCopilotSnapshot({
    req: {
      symbol: 'BTCUSDT',
      timeframe: '15m',
      messages: [],
      symbolContext: makeReadySymbolContext(),
    },
    fitnessReport: makeFitnessReport(),
    omsStatus: makeMockOmsStatus(),
    omsDailyRealizedR: 0,
  });

  let callCount = 0;
  let capturedSystem = '';
  const res = await generateTacticalCopilotReply(
    {
      snapshot,
      messages: [{ role: 'user', content: '召開戰情會議' }],
      quickAction: 'ROUNDTABLE',
    },
    {
      customCopilotCaller: async ({ systemInstruction }) => {
        callCount += 1;
        capturedSystem = systemInstruction;
        return makeCouncilJson('LONG_EXECUTE');
      },
    }
  );

  assert.equal(callCount, 1);
  assert.ok(capturedSystem.includes('戰情圓桌會議'));
  assert.ok(capturedSystem.includes('目前系統數據未提供'));
  assert.equal(res.fallback, false);
  assert.equal(res.stance, 'LONG_EXECUTE');
  assert.equal(res.council?.kind, 'ROUNDTABLE');
  assert.equal(res.council?.smc.role, 'smc');
  assert.equal(res.council?.ifvg.titleZh, 'IFVG 缺口官');
  assert.equal(res.council?.ict.stance, 'BEARISH');
  assert.equal(res.council?.orderFlow.role, 'orderFlow');
  assert.equal(res.council?.commander.invalidationPrice, 94000);
  assert.ok(res.reply.includes('戰術總指揮裁決'));
});

test('Tactical Copilot: ROUNDTABLE fallback keeps the same five-role council shape', async () => {
  const snapshot = buildTacticalCopilotSnapshot({
    req: {
      symbol: 'ETHUSDT',
      timeframe: '1h',
      messages: [],
      symbolContext: makeReadySymbolContext(),
    },
    fitnessReport: null,
    omsStatus: makeMockOmsStatus(),
    omsDailyRealizedR: 0,
  });

  const council = buildDeterministicCouncilFallback(snapshot, 'unit-fallback');
  assert.equal(council.kind, 'ROUNDTABLE');
  assert.equal(council.smc.titleZh, 'SMC 結構官');
  assert.equal(council.orderFlow.titleZh, '訂單流官');
  assert.ok(council.orderFlow.speechZh.includes('目前系統數據未提供'));
  assert.ok(council.commander.decisionReasonZh.includes('OMS 剩餘可開倉'));

  const prevKey = process.env.GEMINI_API_KEY;
  try {
    delete process.env.GEMINI_API_KEY;
    const res = await generateTacticalCopilotReply({
      snapshot,
      messages: [{ role: 'user', content: '召開戰情會議' }],
      quickAction: 'ROUNDTABLE',
    });
    assert.equal(res.fallback, true);
    assert.equal(res.council?.kind, 'ROUNDTABLE');
    assert.equal(res.stance, res.council?.commander.stance);
  } finally {
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
  }

  const invalid = await generateTacticalCopilotReply(
    {
      snapshot,
      messages: [{ role: 'user', content: '召開戰情會議' }],
      quickAction: 'ROUNDTABLE',
    },
    {
      customCopilotCaller: async () => '{"smc":{}}',
    }
  );
  assert.equal(invalid.fallback, true);
  assert.equal(invalid.council?.commander.role, 'commander');
  assert.equal(parseCouncilReport('not-json'), null);
  assert.ok(buildCouncilSystemInstruction(snapshot).includes('"symbol":"ETHUSDT"'));
});

test('Tactical Copilot: ROUNDTABLE forces RISK_BLOCKED when OMS kill switch is active', async () => {
  const snapshot = buildTacticalCopilotSnapshot({
    req: {
      symbol: 'SOLUSDT',
      timeframe: '15m',
      messages: [],
      symbolContext: makeReadySymbolContext(),
    },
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

  const res = await generateTacticalCopilotReply(
    {
      snapshot,
      messages: [{ role: 'user', content: '召開戰情會議' }],
      quickAction: 'ROUNDTABLE',
    },
    {
      customCopilotCaller: async () => makeCouncilJson('LONG_EXECUTE'),
    }
  );

  assert.equal(res.fallback, false);
  assert.equal(res.stance, 'RISK_BLOCKED');
  assert.equal(res.council?.commander.stance, 'RISK_BLOCKED');
});
