import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { RadarDatabase } from '../server/db/RadarDatabase.ts';
import { PaperMonitorDatabase } from '../server/db/PaperMonitorDatabase.ts';
import {
  EMPTY_SKIPPED_LEVEL_STATS,
  IN_FLIGHT_PLAN_REASON,
  backtestPlanBlock,
  labelBacktestOutcome,
  simulateBacktestPlanTrade,
  summarizeSkippedLevelStats,
} from '../server/engine/BacktestEngine.ts';
import { computePremiumDiscount } from '../server/engine/PremiumDiscount.ts';
import { locationAllows } from '../server/engine/SignalConfidence.ts';
import { SMC_RULE_VERSION } from '../server/engine/SmcRuleEngine.ts';
import { classifyNetR, ledgerOutcome } from '../server/engine/TrackedOutcome.ts';
import {
  TRADE_PLAN_PRESETS,
  buildTradePlan,
  evaluateSharedTradePlanForBacktest,
  evaluateSharedTradePlanForTracker,
  mergeLiquidityTargets,
  simulateTradePlan,
} from '../server/engine/TradePlan.ts';
import { SignalOutcomeTracker } from '../server/services/SignalOutcomeTracker.ts';
import type { Kline, PaperLedgerCloseKind, TradePlan } from '../src/types/market.ts';

const liveProv = {
  source: 'Binance USDⓈ-M Futures REST (https://fapi.binance.com)',
  fetchedAt: '2026-11-22T06:00:00.000Z',
  stale: false,
  fallback: false,
  missingData: [] as string[],
  isDemo: false,
};

function bar(partial: Partial<Kline> & Pick<Kline, 'openTime' | 'open' | 'high' | 'low' | 'close'>): Kline {
  return {
    volume: 100,
    quoteVolume: 1000,
    closeTime: partial.openTime + 900_000 - 1,
    isClosed: true,
    ...partial,
  };
}

function plan(overrides?: Partial<TradePlan>): TradePlan {
  const base: TradePlan = {
    planVersion: 'tp-v1',
    status: 'VALID',
    rejectReasons: [],
    symbol: 'DOGEUSDT',
    timeframe: '15m',
    side: 'LONG',
    createdAtBarCloseMs: 0,
    entry: {
      anchor: 'SEQUENCE_FVG',
      zoneLow: 99,
      zoneHigh: 101,
      pricing: 'MID',
      price: 100,
      orderType: 'LIMIT',
      expiresAfterBars: 8,
      cancelIf: { stopTouchedBeforeFill: true, tp1TouchedBeforeFill: true },
    },
    stop: {
      anchor: 'SWEEP_WICK',
      anchorPrice: 97,
      bufferAtr: 0.25,
      price: 98,
      riskPct: 2,
      riskAtr: 1,
      widenedToMinRisk: false,
    },
    targets: [
      { label: 'TP1', price: 110, source: 'SWING', sourceRef: 'swing', rr: 5, netRr: 4, closePct: 100 },
    ],
    skippedLevels: [],
    rr: { tp1: 5, weighted: 5, netTp1: 4 },
    breakeven: { triggerR: 1, price: 100.2, coversPct: 0.2 },
    timeStop: { maxBarsAfterFill: 32 },
    flatBandR: 0.05,
    costs: TRADE_PLAN_PRESETS.standard.costs,
    atr14: 1,
    fundingRate: 0,
    fundingIntervalHours: 8,
    inputsHash: 'step4',
  };
  return {
    ...base,
    ...overrides,
    entry: { ...base.entry, ...overrides?.entry },
    stop: { ...base.stop, ...overrides?.stop },
    breakeven: { ...base.breakeven, ...overrides?.breakeven },
    timeStop: { ...base.timeStop, ...overrides?.timeStop },
    targets: overrides?.targets ?? base.targets,
    skippedLevels: overrides?.skippedLevels ?? base.skippedLevels,
  };
}

function levelsAtR(rrs: number[]) {
  return rrs.map((rr) => ({
    price: 100 + rr,
    source: 'SWING' as const,
    sourceRef: `L${rr}`,
  }));
}

describe('step 4 trade-plan hardening', () => {
  it('A. DOGE-shaped in-flight plan: backtest and tracker both keep the first plan', () => {
    const created = 1_000_000;
    const doge = plan({
      symbol: 'DOGEUSDT',
      side: 'SHORT',
      createdAtBarCloseMs: created,
      entry: {
        anchor: 'SEQUENCE_FVG',
        zoneLow: 0.0547,
        zoneHigh: 0.0549,
        pricing: 'MID',
        price: 0.05478,
        orderType: 'LIMIT',
        expiresAfterBars: 8,
        cancelIf: { stopTouchedBeforeFill: true, tp1TouchedBeforeFill: true },
      },
      stop: {
        anchor: 'SWEEP_WICK',
        anchorPrice: 0.0554,
        bufferAtr: 0.25,
        price: 0.0555,
        riskPct: 1.3,
        riskAtr: 1,
        widenedToMinRisk: false,
      },
      targets: [
        { label: 'TP1', price: 0.053, source: 'SWING', sourceRef: 'swing', rr: 2.5, netRr: 2, closePct: 100 },
      ],
    });
    const bars: Kline[] = [
      bar({ openTime: created - 900_000, open: 0.0552, high: 0.0554, low: 0.055, close: 0.0551 }),
    ];
    for (let i = 1; i <= 8; i++) {
      bars.push(
        bar({
          openTime: created + i * 900_000,
          open: 0.0545,
          high: 0.0546,
          low: 0.0544,
          close: 0.0545,
        })
      );
    }
    const outcome = evaluateSharedTradePlanForBacktest(doge, bars);
    assert.equal(outcome.status, 'EXPIRED_UNFILLED');
    assert.equal(outcome.filled, false);
    assert.equal(outcome.exitBarIdx, 7);
    const resolvedIdx = 1 + (outcome.exitBarIdx ?? 0);
    const blocked = backtestPlanBlock(resolvedIdx, 'SHORT', {
      filledUntilIndex: -1,
      untilBySide: { LONG: -1, SHORT: resolvedIdx },
    });
    assert.equal(blocked, 'IN_FLIGHT_PLAN');
    assert.equal(IN_FLIGHT_PLAN_REASON.includes('同方向已有未結束之 tp-v1 計畫'), true);
    const laterShort = backtestPlanBlock(2, 'SHORT', {
      filledUntilIndex: -1,
      untilBySide: { LONG: -1, SHORT: resolvedIdx },
    });
    assert.equal(laterShort, 'IN_FLIGHT_PLAN');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'step4-doge-'));
    const radar = new RadarDatabase(path.join(dir, 'radar.sqlite'));
    const monitor = new PaperMonitorDatabase(radar);
    const tracker = new SignalOutcomeTracker({ paperMonitorDb: monitor, cooldownMs: 1 });
    const track = (scan: string, klines: Kline[], when: number) =>
      tracker.evaluateAndTrackSignal({
        monitorRunId: 'm',
        scanRunId: scan,
        symbol: 'DOGEUSDT',
        exchange: 'binance_usdm',
        timeframe: '15m',
        marketRadarCategory: '雷達空頭觀察',
        smcEvaluationStatus: 'EVALUATED',
        smcActionState: 'SHORT CANDIDATE',
        finalTradeSignal: '空頭交易候選',
        snapshotAt: new Date(when).toISOString(),
        evaluatedAt: new Date(when).toISOString(),
        signalDetectedAt: new Date(when).toISOString(),
        klines,
        signalBarIndex: 0,
        openInterest: 1,
        fundingRate: 0,
        provenance: liveProv,
        waitReasons: [],
        evidences: ['doge'],
        tradePlan: doge,
      });
    const first = track('s1', bars.slice(0, 3), created);
    assert.equal(first.insertedNew, true);
    assert.equal(first.signal?.status, 'PENDING_FILL');
    const second = track('s2', bars.slice(0, 4), created + 900_000);
    assert.equal(second.insertedNew, false);
    assert.equal(second.signal?.signalId, first.signal?.signalId);
    const expired = track('s3', bars, created + 8 * 900_000);
    assert.equal(expired.signal?.status, 'EXPIRED_UNFILLED');
    const rows = monitor.listTrackedSignals({
      exchange: 'binance_usdm',
      symbol: 'DOGEUSDT',
      limit: 10,
    });
    const livePlans = rows.filter((row) => row.planVersion === 'tp-v1' && row.status !== 'BLOCKED');
    assert.equal(livePlans.length, 1);
    assert.equal(livePlans[0].status, 'EXPIRED_UNFILLED');
    radar.close();
  });

  it('A. a pending LONG does not block a SHORT, and a breakeven is not an expiry', () => {
    const pendingLong = backtestPlanBlock(10, 'SHORT', {
      filledUntilIndex: -1,
      untilBySide: { LONG: 20, SHORT: -1 },
    });
    assert.equal(pendingLong, null);
    const sameSide = backtestPlanBlock(10, 'LONG', {
      filledUntilIndex: -1,
      untilBySide: { LONG: 20, SHORT: -1 },
    });
    assert.equal(sameSide, 'IN_FLIGHT_PLAN');
    assert.equal(labelBacktestOutcome('BREAKEVEN'), 'BREAKEVEN');
    assert.equal(labelBacktestOutcome('FLAT'), 'TIMEOUT_FLAT');
    assert.notEqual(labelBacktestOutcome('BREAKEVEN'), 'TIMEOUT_FLAT');

    const be = plan({
      createdAtBarCloseMs: 500,
      breakeven: { triggerR: 1, price: 100.05, coversPct: 0.05 },
      targets: [
        { label: 'TP1', price: 130, source: 'SWING', sourceRef: 'far', rr: 15, netRr: 14, closePct: 100 },
      ],
    });
    const outcome = simulateTradePlan(be, [
      bar({ openTime: 1_000, open: 101, high: 101, low: 99.5, close: 100.4 }),
      bar({ openTime: 2_000, open: 100.4, high: 103, low: 100.2, close: 102.4 }),
      bar({ openTime: 3_000, open: 102, high: 102.2, low: 100, close: 100.1 }),
    ]);
    assert.equal(outcome.status, 'BREAKEVEN');
    assert.equal(outcome.exitReason, 'BREAKEVEN');
    assert.notEqual(outcome.exitReason, 'TIME_STOP');
  });

  it('B. each closeKind keeps the caller note and the manual default stays manual', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'step4-close-'));
    const db = new RadarDatabase(path.join(dir, 'radar.sqlite'));
    const openFilled = (symbol: string) =>
      db.addPaperLedgerEntry({
        symbol,
        exchange: 'binance_usdm',
        timeframe: '15m',
        side: 'LONG',
        category: '多頭候選',
        actionState: 'LONG CANDIDATE',
        strategyTrack: 'SMC_PULLBACK_LIMIT',
        fillStatus: 'FILLED',
        entryPrice: 100,
        invalidationPrice: 90,
        targetPrice: 120,
        ruleVersion: SMC_RULE_VERSION,
        evidences: ['step4'],
        notes: 'caller note',
        provenance: liveProv,
        planVersion: 'tp-v1',
      });
    const cases: Array<{ kind: PaperLedgerCloseKind; exit: number; status: string; exitReason: string | null }> = [
      { kind: 'TP', exit: 130, status: 'CLOSED_WIN', exitReason: 'TP1' },
      { kind: 'STOP', exit: 90, status: 'CLOSED_LOSS', exitReason: 'STOP' },
      { kind: 'GAP_STOP', exit: 88, status: 'CLOSED_LOSS', exitReason: 'GAP_STOP' },
      { kind: 'BREAKEVEN', exit: 100.02, status: 'CLOSED_BREAKEVEN', exitReason: 'BREAKEVEN' },
      { kind: 'TIME_STOP', exit: 100.01, status: 'CLOSED_BREAKEVEN', exitReason: 'TIME_STOP' },
      { kind: 'BACKTEST_RECORD', exit: 120, status: 'CLOSED_WIN', exitReason: null },
    ];
    for (const item of cases) {
      const row = openFilled(item.kind);
      const closed = db.closePaperLedgerEntry(row.id, item.exit, 'caller note', { closeKind: item.kind })!;
      assert.equal(closed.status, item.status, item.kind);
      assert.equal(closed.exitReason ?? null, item.exitReason, item.kind);
      assert.equal(closed.notes, 'caller note', item.kind);
      assert.equal(closed.notes.includes('手動撤銷'), false);
    }
    const waiting = db.addPaperLedgerEntry({
      symbol: 'WAITUSDT',
      exchange: 'binance_usdm',
      timeframe: '15m',
      side: 'SHORT',
      category: '空頭候選',
      actionState: 'SHORT CANDIDATE',
      strategyTrack: 'SMC_PULLBACK_LIMIT',
      fillStatus: 'WAITING_LIMIT',
      entryPrice: 10,
      invalidationPrice: 11,
      targetPrice: 8,
      ruleVersion: SMC_RULE_VERSION,
      evidences: ['wait'],
      notes: 'keep me',
      provenance: liveProv,
      planVersion: 'tp-v1',
    });
    const expired = db.closePaperLedgerEntry(waiting.id, 10, 'keep me', {
      closeKind: 'EXPIRED_UNFILLED',
    })!;
    assert.equal(expired.status, 'CLOSED_EXPIRED');
    assert.equal(expired.expiredReason, 'TTL_TIMEOUT');
    assert.equal(expired.exitReason ?? null, null);
    assert.equal(expired.notes, 'keep me');
    const missed = db.addPaperLedgerEntry({
      ...{
        symbol: 'MISS',
        exchange: 'binance_usdm' as const,
        timeframe: '15m' as const,
        side: 'LONG' as const,
        category: '多頭候選' as const,
        actionState: 'LONG CANDIDATE' as const,
        strategyTrack: 'SMC_PULLBACK_LIMIT' as const,
        fillStatus: 'WAITING_LIMIT' as const,
        entryPrice: 10,
        invalidationPrice: 9,
        targetPrice: 12,
        ruleVersion: SMC_RULE_VERSION,
        evidences: ['m'],
        provenance: liveProv,
        planVersion: 'tp-v1',
      },
    });
    assert.equal(
      db.closePaperLedgerEntry(missed.id, 12, undefined, { closeKind: 'CANCELLED_TARGET_MISSED' })!
        .expiredReason,
      'TARGET_MISSED'
    );
    const invalidated = db.addPaperLedgerEntry({
      symbol: 'INV',
      exchange: 'binance_usdm',
      timeframe: '15m',
      side: 'LONG',
      category: '多頭候選',
      actionState: 'LONG CANDIDATE',
      strategyTrack: 'SMC_PULLBACK_LIMIT',
      fillStatus: 'WAITING_LIMIT',
      entryPrice: 10,
      invalidationPrice: 9,
      targetPrice: 12,
      ruleVersion: SMC_RULE_VERSION,
      evidences: ['i'],
      provenance: liveProv,
      planVersion: 'tp-v1',
    });
    const invClosed = db.closePaperLedgerEntry(invalidated.id, 9, undefined, {
      closeKind: 'CANCELLED_STOP_TOUCHED',
    })!;
    assert.equal(invClosed.expiredReason, 'INVALIDATED_BEFORE_FILL');
    assert.equal(invClosed.notes.includes('手動撤銷'), false);
    assert.match(invClosed.notes, /未成交即失效/);

    const manual = openFilled('MANUAL');
    const manualClosed = db.closePaperLedgerEntry(manual.id, 110, 'desk close')!;
    assert.equal(manualClosed.status, 'CLOSED_MANUAL');
    assert.equal(manualClosed.exitReason, 'MANUAL');
    assert.equal(manualClosed.notes, 'desk close');
    const manualWait = db.addPaperLedgerEntry({
      symbol: 'MANUALWAIT',
      exchange: 'binance_usdm',
      timeframe: '15m',
      side: 'LONG',
      category: '多頭候選',
      actionState: 'LONG CANDIDATE',
      strategyTrack: 'SMC_PULLBACK_LIMIT',
      fillStatus: 'WAITING_LIMIT',
      entryPrice: 5,
      invalidationPrice: 4,
      targetPrice: 6,
      ruleVersion: SMC_RULE_VERSION,
      evidences: ['mw'],
      provenance: liveProv,
      planVersion: 'tp-v1',
    });
    const manualCancel = db.closePaperLedgerEntry(manualWait.id, 5)!;
    assert.equal(manualCancel.status, 'CLOSED_EXPIRED');
    assert.equal(manualCancel.expiredReason, 'MANUAL_CANCEL');
    assert.match(manualCancel.notes, /手動撤銷/);
    db.close();
  });

  it('B. an old database gains exit_reason without rewriting rows', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'step4-migrate-'));
    const dbPath = path.join(dir, 'old.sqlite');
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE paper_trading_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        symbol TEXT NOT NULL,
        exchange TEXT NOT NULL,
        timeframe TEXT NOT NULL,
        side TEXT NOT NULL,
        category TEXT NOT NULL,
        action_state TEXT NOT NULL,
        entry_price REAL NOT NULL,
        invalidation_price REAL NOT NULL,
        target_price REAL NOT NULL,
        current_price REAL NOT NULL,
        exit_price REAL,
        status TEXT NOT NULL DEFAULT 'OPEN',
        pnl_r REAL NOT NULL DEFAULT 0,
        pnl_percent REAL NOT NULL DEFAULT 0,
        rule_version TEXT NOT NULL,
        evidences_json TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        opened_at TEXT NOT NULL,
        closed_at TEXT,
        provenance_json TEXT NOT NULL,
        strategy_track TEXT NOT NULL DEFAULT 'MANUAL_OBSERVATION',
        fill_status TEXT NOT NULL DEFAULT 'FILLED',
        plan_version TEXT
      );
    `);
    raw
      .prepare(
        `INSERT INTO paper_trading_ledger (
          symbol, exchange, timeframe, side, category, action_state,
          entry_price, invalidation_price, target_price, current_price,
          status, pnl_r, pnl_percent, rule_version, evidences_json, notes, opened_at, provenance_json, plan_version
        ) VALUES ('BTCUSDT', 'binance_usdm', '15m', 'LONG', '多頭候選', 'LONG CANDIDATE', 1, 0.9, 1.2, 1, 'CLOSED_WIN', 1, 1, 'old', '[]', 'legacy', '2026-01-01T00:00:00.000Z', ?, 'legacy-atr')`
      )
      .run(JSON.stringify(liveProv));
    raw.close();
    const opened = new RadarDatabase(dbPath);
    const after = opened.getPaperLedgerEntryById(1)!;
    assert.equal(after.planVersion, 'legacy-atr');
    assert.equal(after.exitReason ?? null, null);
    assert.equal(after.notes, 'legacy');
    opened.close();
    const again = new RadarDatabase(dbPath);
    assert.equal(again.getPaperLedgerEntryById(1)?.exitReason ?? null, null);
    assert.equal(again.getPaperLedgerEntryById(1)?.notes, 'legacy');
    again.close();
    const check = new DatabaseSync(dbPath);
    const cols = check.prepare(`PRAGMA table_info(paper_trading_ledger)`).all() as Array<{ name: string }>;
    assert.equal(cols.filter((col) => col.name === 'exit_reason').length, 1);
    const count = check.prepare(`SELECT COUNT(*) AS n FROM paper_trading_ledger`).get() as { n: number };
    assert.equal(Number(count.n), 1);
    const legacy = check.prepare(`SELECT plan_version, exit_reason FROM paper_trading_ledger WHERE id = 1`).get() as {
      plan_version: string;
      exit_reason: string | null;
    };
    assert.equal(legacy.plan_version, 'legacy-atr');
    assert.equal(legacy.exit_reason, null);
    check.close();
  });

  it('C. ledger stats use net R, tp-v1, and every row', () => {
    assert.equal(classifyNetR(1.4), 'WIN');
    assert.equal(classifyNetR(0.03), 'FLAT');
    assert.equal(classifyNetR(-1.1), 'LOSS');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'step4-stats-'));
    const dbPath = path.join(dir, 'radar.sqlite');
    const radar = new RadarDatabase(dbPath);
    radar.close();
    const raw = new DatabaseSync(dbPath);
    const insert = raw.prepare(`
      INSERT INTO paper_trading_ledger (
        symbol, exchange, timeframe, side, category, action_state,
        entry_price, invalidation_price, target_price, current_price, exit_price,
        status, pnl_r, pnl_percent, rule_version, evidences_json, notes, opened_at, closed_at,
        provenance_json, strategy_track, fill_status, gross_pnl_r, net_pnl_r, plan_version, expired_reason
      ) VALUES (
        ?, 'binance_usdm', '15m', 'LONG', '多頭候選', 'LONG CANDIDATE',
        100, 90, 120, 100, ?,
        ?, ?, 0, 'v', '[]', '', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z',
        ?, 'SMC_PULLBACK_LIMIT', ?, ?, ?, ?, ?
      )
    `);
    const prov = JSON.stringify(liveProv);
    insert.run('WIN', 114, 'CLOSED_WIN', 1.5, prov, 'FILLED', 1.5, 1.4, 'tp-v1', null);
    insert.run('FLAT', 100.1, 'CLOSED_BREAKEVEN', 0.1, prov, 'FILLED', 0.1, 0.03, 'tp-v1', null);
    insert.run('LOSS', 89, 'CLOSED_LOSS', -1, prov, 'FILLED', -1, -1.1, 'tp-v1', null);
    insert.run('EXP', null, 'CLOSED_EXPIRED', 0, prov, 'WAITING_LIMIT', 0, 0, 'tp-v1', 'TTL_TIMEOUT');
    insert.run('LEG', 120, 'CLOSED_WIN', 2, prov, 'FILLED', 2, 2, 'legacy-atr', null);
    const old = raw.prepare(`
      INSERT INTO paper_trading_ledger (
        symbol, exchange, timeframe, side, category, action_state,
        entry_price, invalidation_price, target_price, current_price,
        status, pnl_r, pnl_percent, rule_version, evidences_json, notes, opened_at,
        provenance_json, strategy_track, fill_status, gross_pnl_r, net_pnl_r, plan_version
      ) VALUES (
        ?, 'binance_usdm', '15m', 'LONG', '多頭候選', 'LONG CANDIDATE',
        1, 0.9, 1.2, 1,
        'OPEN', 0, 0, 'v', '[]', '', '2020-01-01T00:00:00.000Z',
        ?, 'SMC_PULLBACK_LIMIT', 'WAITING_LIMIT', 0, 0, 'tp-v1'
      )
    `);
    for (let i = 0; i < 600; i++) old.run(`OLD${i}`, prov);
    raw.close();
    const db = new RadarDatabase(dbPath);
    const stats = db.getPaperTrackComparisonStats(false);
    const smc = stats.tracks.find((track) => track.track === 'SMC_PULLBACK_LIMIT')!;
    assert.equal(stats.planVersionScope, 'tp-v1');
    assert.equal(stats.excludedLegacyCount, 1);
    assert.equal(smc.winCount, 1);
    assert.equal(smc.lossCount, 1);
    assert.equal(smc.flatCount, 1);
    assert.equal(smc.bestR, 1.4);
    assert.equal(smc.worstR, -1.1);
    assert.equal(smc.fillRatePercent, 75);
    assert.equal(smc.totalEntries, 604);
    assert.ok((smc.grossWinRatePercent ?? 0) > (smc.winRatePercent ?? 0));
    assert.equal(
      ledgerOutcome({ status: 'CLOSED_BREAKEVEN', fillStatus: 'FILLED', netPnlR: 0.03, pnlR: 0.1 }),
      'FLAT'
    );
    const all = db.getPaperTrackComparisonStats(false, { planVersion: 'all' });
    const smcAll = all.tracks.find((track) => track.track === 'SMC_PULLBACK_LIMIT')!;
    assert.equal(all.excludedLegacyCount, 0);
    assert.equal(smcAll.winCount, 2);
    assert.equal(smcAll.totalEntries, 605);
    db.close();
  });

  it('D. target clusters stay inside 0.15R and keep the farther price', () => {
    assert.equal(TRADE_PLAN_PRESETS.standard.minTp1GrossRr, 0.5);
    const merged = mergeLiquidityTargets({
      levels: levelsAtR([1, 1.12, 1.24, 1.36]),
      side: 'LONG',
      entry: 100,
      stop: 99,
      mergeRr: 0.15,
      minGrossRr: 0.5,
    });
    assert.deepEqual(
      merged.targets.map((target) => Number((target.price - 100).toFixed(2))),
      [1.12, 1.36]
    );
    for (const target of merged.targets) {
      const members = target.mergedFrom ?? [target.price];
      const span = Math.max(...members) - Math.min(...members);
      assert.ok(span <= 0.15 + 1e-9, `span ${span}`);
      assert.equal((target.sourceRef.match(/merged/g) ?? []).length <= 1, true);
    }
    const chain = mergeLiquidityTargets({
      levels: levelsAtR([0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.1, 1.2, 1.3, 1.4, 1.5]),
      side: 'LONG',
      entry: 100,
      stop: 99,
      mergeRr: 0.15,
      minGrossRr: 0.5,
    });
    for (const target of chain.targets) {
      const members = target.mergedFrom ?? [];
      assert.ok(Math.max(...members) - Math.min(...members) <= 0.15 + 1e-9);
    }
    const aave = mergeLiquidityTargets({
      levels: levelsAtR([0.505, 0.575, 0.724, 0.837]),
      side: 'LONG',
      entry: 100,
      stop: 99,
      mergeRr: 0.15,
      minGrossRr: 0.5,
    });
    assert.deepEqual(
      aave.targets.map((target) => Number((target.price - 100).toFixed(3))),
      [0.575, 0.837]
    );
    assert.deepEqual(aave.targets[0].mergedFrom, [100.505, 100.575]);
    assert.ok(!aave.targets[0].sourceRef.includes('merged merged'));
  });

  it('E. fill-bar MFE ignores the pre-fill high, except a gap fill', () => {
    const entry = 0.6438;
    const low = 0.6362;
    const risk = (entry - low) / 1.37;
    const akt = plan({
      symbol: 'AKTUSDT',
      createdAtBarCloseMs: 500,
      entry: {
        anchor: 'FVG',
        zoneLow: entry - 0.001,
        zoneHigh: entry + 0.001,
        pricing: 'MID',
        price: entry,
        orderType: 'LIMIT',
        expiresAfterBars: 4,
        cancelIf: { stopTouchedBeforeFill: true, tp1TouchedBeforeFill: true },
      },
      stop: {
        anchor: 'SWEEP_WICK',
        anchorPrice: entry - risk,
        bufferAtr: 0,
        price: entry - risk,
        riskPct: 1,
        riskAtr: 1,
        widenedToMinRisk: false,
      },
      targets: [
        { label: 'TP1', price: entry + risk * 3, source: 'SWING', sourceRef: 'far', rr: 3, netRr: 2, closePct: 100 },
      ],
    });
    const fill = bar({
      openTime: 1_000,
      open: 0.6488,
      high: 0.6488,
      low,
      close: 0.6416,
    });
    const outcome = simulateTradePlan(akt, [fill]);
    assert.equal(outcome.mfeR, 0);
    assert.ok(Math.abs(outcome.maeR - 1.37) < 0.02, `mae ${outcome.maeR}`);
    assert.equal(evaluateSharedTradePlanForTracker(akt, [fill]).mfeR, evaluateSharedTradePlanForBacktest(akt, [fill]).mfeR);

    const gap = plan({ createdAtBarCloseMs: 500 });
    const gapOutcome = simulateTradePlan(gap, [
      bar({ openTime: 1_000, open: 99, high: 104, low: 97, close: 101 }),
    ]);
    const risk2 = Math.abs(100 - 98);
    assert.ok(Math.abs(gapOutcome.mfeR - (104 - 100) / risk2) < 0.02, `gap mfe ${gapOutcome.mfeR}`);

    const shortPlan = plan({
      side: 'SHORT',
      createdAtBarCloseMs: 500,
      entry: {
        anchor: 'FVG',
        zoneLow: 99,
        zoneHigh: 101,
        pricing: 'MID',
        price: 100,
        orderType: 'LIMIT',
        expiresAfterBars: 4,
        cancelIf: { stopTouchedBeforeFill: true, tp1TouchedBeforeFill: true },
      },
      stop: {
        anchor: 'SWEEP_WICK',
        anchorPrice: 102,
        bufferAtr: 0,
        price: 102,
        riskPct: 2,
        riskAtr: 1,
        widenedToMinRisk: false,
      },
      targets: [
        { label: 'TP1', price: 90, source: 'SWING', sourceRef: 'far', rr: 5, netRr: 4, closePct: 100 },
      ],
    });
    const shortOutcome = simulateTradePlan(shortPlan, [
      bar({ openTime: 1_000, open: 99.2, high: 101.5, low: 99, close: 100.4 }),
    ]);
    assert.equal(shortOutcome.mfeR, 0);
    assert.ok(shortOutcome.maeR > 0);
  });

  it('F. skipped levels are recorded and the backtest stat counts a reach', () => {
    const merged = mergeLiquidityTargets({
      levels: levelsAtR([0.32, 0.41, 0.48, 1.52]),
      side: 'LONG',
      entry: 100,
      stop: 99,
      mergeRr: 0.15,
      minGrossRr: 0.5,
    });
    assert.equal(merged.skippedLevels.length, 3);
    assert.ok(merged.skippedLevels[0].rr < 0.5);
    assert.ok(merged.targets.every((target) => target.price >= 101.5));
    const reached = summarizeSkippedLevelStats([
      { reachedSkippedLevel: true, outcome: 'LOSS' },
      { reachedSkippedLevel: false, outcome: 'WIN' },
      { outcome: 'WIN' },
    ]);
    assert.equal(reached.trades, 2);
    assert.equal(reached.reachedSkipped, 1);
    assert.equal(reached.winRateWhenSkipped, 0);
    assert.deepEqual(summarizeSkippedLevelStats([]), EMPTY_SKIPPED_LEVEL_STATS);
    const withSkip = plan({
      createdAtBarCloseMs: 500,
      skippedLevels: [{ price: 101, rr: 0.5, source: 'SWING' }],
      targets: [
        { label: 'TP1', price: 110, source: 'HTF_SWING', sourceRef: '1h', rr: 5, netRr: 4, closePct: 100 },
      ],
    });
    const traded = simulateTradePlan(withSkip, [
      bar({ openTime: 1_000, open: 101, high: 101.2, low: 99.2, close: 99.4 }),
    ]);
    assert.equal(traded.mfeR + 1e-9 >= 0.5, false);
    const reachedTrade = simulateTradePlan(withSkip, [
      bar({ openTime: 1_000, open: 99.5, high: 101.2, low: 99.2, close: 101 }),
    ]);
    assert.ok(reachedTrade.mfeR + 1e-9 >= withSkip.skippedLevels![0].rr);
  });

  it('G. HYPE-style provisional range, gates, and no provisional target', () => {
    const bars: Kline[] = [];
    for (let i = 0; i < 130; i++) {
      bars.push(bar({ openTime: 1_700_000_000_000 + i * 900_000, open: 63, high: 63.4, low: 62.6, close: 63 }));
    }
    bars[16] = bar({ openTime: bars[16].openTime, open: 60, high: 61, low: 55, close: 58 });
    bars[24] = bar({ openTime: bars[24].openTime, open: 66, high: 70, low: 64, close: 67 });
    bars[50] = bar({ openTime: bars[50].openTime, open: 62, high: 62.4, low: 60.868, close: 61.4 });
    bars[80] = bar({ openTime: bars[80].openTime, open: 63.5, high: 64.325, low: 63.2, close: 64 });
    bars[129] = bar({ openTime: bars[129].openTime, open: 65.2, high: 65.4, low: 64.9, close: 65.393 });
    const unconfirmed = bar({
      openTime: bars[129].openTime + 900_000,
      open: 65.393,
      high: 65.55,
      low: 65.2,
      close: 65.45,
      isClosed: false,
    });
    const candles = [...bars, unconfirmed];
    const hype96 = computePremiumDiscount({
      candles,
      price: 65.393,
      swingConfirmationBars: 2,
      lookbackBars: 96,
      timeframe: '15m',
    });
    assert.equal(hype96.provisional, true);
    assert.equal(hype96.provisionalEdge, 'HIGH');
    assert.ok(Math.abs((hype96.rangeLow ?? 0) - 60.868) < 1e-6, `anchor ${hype96.rangeLow}`);
    assert.ok(Math.abs((hype96.rangeHigh ?? 0) - 65.55) < 1e-6, `edge ${hype96.rangeHigh}`);
    assert.equal(hype96.zone, 'PREMIUM');
    assert.ok(hype96.labels.includes('PROVISIONAL_EDGE'));
    const hype120 = computePremiumDiscount({
      candles,
      price: 65.393,
      swingConfirmationBars: 2,
      lookbackBars: 120,
    });
    assert.equal(hype120.provisional, false);
    assert.ok((hype120.rangeHigh ?? 0) > 65.393, `120 high ${hype120.rangeHigh}`);
    assert.ok((hype120.rangeLow ?? 0) < 65.393, `120 low ${hype120.rangeLow}`);
    assert.notEqual(hype120.rangeHigh, 65.55);
    const shortGate = locationAllows('SHORT', hype96);
    const longGate = locationAllows('LONG', hype96);
    assert.equal(shortGate.passed, false);
    assert.equal(shortGate.quality, 'PROVISIONAL');
    assert.match(shortGate.reasonZh, /不做逆勢/);
    assert.equal(longGate.passed, false);

    const pullBars: Kline[] = [];
    for (let i = 0; i < 30; i++) {
      pullBars.push(bar({ openTime: 4_000_000_000_000 + i * 900_000, open: 63, high: 63.2, low: 62.8, close: 63 }));
    }
    pullBars[8] = bar({ openTime: pullBars[8].openTime, open: 61, high: 61.5, low: 60, close: 61 });
    pullBars[16] = bar({ openTime: pullBars[16].openTime, open: 63, high: 63.4, low: 62.5, close: 63.2 });
    pullBars[29] = bar({ openTime: pullBars[29].openTime, open: 64.2, high: 80, low: 64, close: 64.5 });
    const pullback = computePremiumDiscount({
      candles: pullBars,
      price: 64.5,
      swingConfirmationBars: 2,
      lookbackBars: 40,
    });
    assert.equal(pullback.provisional, true, `pull ${pullback.zone} ${pullback.rangeLow}-${pullback.rangeHigh} ${pullback.pricePositionPct}`);
    assert.ok((pullback.pricePositionPct ?? 100) <= 38.2);
    const longPass = locationAllows('LONG', pullback);
    assert.equal(longPass.passed, true);
    assert.equal(longPass.quality, 'PROVISIONAL');

    const downBars: Kline[] = [];
    for (let i = 0; i < 40; i++) {
      downBars.push(bar({ openTime: 2_000_000_000_000 + i * 900_000, open: 100, high: 100.4, low: 99.6, close: 100 }));
    }
    downBars[8] = bar({ openTime: downBars[8].openTime, open: 100.2, high: 101, low: 99.8, close: 100.4 });
    downBars[18] = bar({ openTime: downBars[18].openTime, open: 99.4, high: 99.6, low: 99, close: 99.3 });
    downBars[39] = bar({ openTime: downBars[39].openTime, open: 98.7, high: 98.9, low: 90, close: 98.7 });
    const down = computePremiumDiscount({
      candles: downBars,
      price: 98.7,
      swingConfirmationBars: 2,
      lookbackBars: 40,
    });
    assert.equal(down.provisional, true, `down ${down.zone} ${down.rangeLow}-${down.rangeHigh}`);
    assert.equal(down.provisionalEdge, 'LOW');
    const downShort = locationAllows('SHORT', down);
    const downLong = locationAllows('LONG', down);
    assert.equal(downLong.passed, false);
    assert.equal(downLong.quality, 'PROVISIONAL');
    assert.equal(downShort.passed, true, `short ${down.pricePositionPct} ${down.zone}`);
    assert.equal(downShort.quality, 'PROVISIONAL');

    const confirmed = computePremiumDiscount({
      candles: bars.map((candle, index) =>
        index === 124
          ? { ...candle, high: 66, low: 64.8, close: 65.2 }
          : candle
      ),
      price: 64.5,
      swingConfirmationBars: 2,
      lookbackBars: 96,
    });
    assert.equal(confirmed.provisional, false);

    const klines: Kline[] = [];
    for (let i = 0; i < 30; i++) {
      klines.push(bar({ openTime: 3_000_000_000_000 + i * 900_000, open: 100, high: 100.2, low: 99.8, close: 100 }));
    }
    const provisionalHigh = 130;
    const built = buildTradePlan({
      symbol: 'EDGEUSDT',
      timeframe: '15m',
      side: 'LONG',
      confirmedKlines: klines,
      eventSequence: {
        direction: 'LONG',
        isComplete: true,
        windowBars: 24,
        completedStepCount: 4,
        informational: true,
        steps: [],
        sweepExtreme: 98,
        poi: { type: 'FVG', low: 99.6, high: 100.4, barIndex: 26 },
        invalidated: false,
      },
      premiumDiscount: {
        rangeHigh: provisionalHigh,
        rangeLow: 90,
        equilibrium: 110,
        pricePositionPct: 20,
        zone: 'DISCOUNT',
        labels: ['IN_DISCOUNT', 'PROVISIONAL_EDGE'],
        inOte: false,
        oteLow: null,
        oteHigh: null,
        oteSweetSpot: null,
        oteDirection: 'BULL',
        provisional: true,
        provisionalEdge: 'HIGH',
      },
      atr14: 1,
      fundingRate: 0,
      createdAtBarCloseMs: klines.at(-1)!.closeTime,
    });
    assert.ok(!built.targets.some((target) => Math.abs(target.price - provisionalHigh) < 1e-6));
    assert.ok(!built.targets.some((target) => target.source === 'RANGE_EDGE' && target.sourceRef.includes('high')));
    assert.equal(SMC_RULE_VERSION, 'v1.3.0-smc-trade-plan-step5');
  });

  it('H. a filled backtest trade copies mfeR and maeR, and an unfilled plan does not invent them', () => {
    const entry = 0.6438;
    const low = 0.6362;
    const risk = (entry - low) / 1.37;
    const akt = plan({
      symbol: 'AKTUSDT',
      createdAtBarCloseMs: 500,
      entry: {
        anchor: 'FVG',
        zoneLow: entry - 0.001,
        zoneHigh: entry + 0.001,
        pricing: 'MID',
        price: entry,
        orderType: 'LIMIT',
        expiresAfterBars: 4,
        cancelIf: { stopTouchedBeforeFill: true, tp1TouchedBeforeFill: true },
      },
      stop: {
        anchor: 'SWEEP_WICK',
        anchorPrice: entry - risk,
        bufferAtr: 0,
        price: entry - risk,
        riskPct: 1,
        riskAtr: 1,
        widenedToMinRisk: false,
      },
      targets: [
        { label: 'TP1', price: entry + risk * 3, source: 'SWING', sourceRef: 'far', rr: 3, netRr: 2, closePct: 100 },
      ],
    });
    const fill = bar({
      openTime: 1_000,
      open: 0.6488,
      high: 0.6488,
      low,
      close: 0.6416,
    });
    const direct = evaluateSharedTradePlanForBacktest(akt, [fill]);
    const simulated = simulateBacktestPlanTrade(akt, [fill], null);
    assert.ok(simulated && simulated.kind === 'filled');
    assert.equal(simulated.mfeR, direct.mfeR);
    assert.equal(simulated.maeR, direct.maeR);
    assert.equal(simulated.mfeR, 0);
    assert.ok(simulated.maeR > 0);
    const report = {
      trades: [
        {
          netRMultiple: simulated.netRMultiple,
          mfeR: simulated.mfeR,
          maeR: simulated.maeR,
          reachedSkippedLevel: simulated.reachedSkippedLevel,
        },
      ],
    };
    assert.equal(report.trades[0].mfeR, direct.mfeR);
    assert.equal(report.trades[0].maeR, direct.maeR);
    assert.equal(report.trades[0].reachedSkippedLevel, undefined);
    const engineSrc = fs.readFileSync(
      new URL('../server/engine/BacktestEngine.ts', import.meta.url),
      'utf8'
    );
    assert.match(engineSrc, /mfeR:\s*simulated\.mfeR/);
    assert.match(engineSrc, /maeR:\s*simulated\.maeR/);

    const untouched = simulateBacktestPlanTrade(
      plan({ createdAtBarCloseMs: 500 }),
      [bar({ openTime: 1_000, open: 110, high: 111, low: 109, close: 110 })],
      null
    );
    assert.equal(untouched?.kind, 'unfilled');
    assert.equal(untouched != null && 'mfeR' in untouched, false);
    assert.equal(untouched != null && 'maeR' in untouched, false);
  });

  it('I. skipped-level reach on the filled backtest trade matches mfeR', () => {
    const withSkip = plan({
      createdAtBarCloseMs: 500,
      skippedLevels: [{ price: 101, rr: 0.5, source: 'SWING' }],
      targets: [
        { label: 'TP1', price: 110, source: 'HTF_SWING', sourceRef: '1h', rr: 5, netRr: 4, closePct: 100 },
      ],
    });
    const missedBars = [bar({ openTime: 1_000, open: 101, high: 101.2, low: 99.2, close: 99.4 })];
    const reachedBars = [bar({ openTime: 1_000, open: 99.5, high: 101.2, low: 99.2, close: 101 })];
    const missed = simulateBacktestPlanTrade(withSkip, missedBars, null);
    const reached = simulateBacktestPlanTrade(withSkip, reachedBars, null);
    const missedDirect = evaluateSharedTradePlanForBacktest(withSkip, missedBars);
    const reachedDirect = evaluateSharedTradePlanForBacktest(withSkip, reachedBars);
    assert.ok(missed && missed.kind === 'filled');
    assert.ok(reached && reached.kind === 'filled');
    assert.equal(missed.mfeR, missedDirect.mfeR);
    assert.equal(missed.maeR, missedDirect.maeR);
    assert.equal(reached.mfeR, reachedDirect.mfeR);
    assert.equal(reached.maeR, reachedDirect.maeR);
    const firstSkipped = withSkip.skippedLevels![0];
    assert.equal(missed.reachedSkippedLevel, false);
    assert.equal(missed.mfeR + 1e-9 >= firstSkipped.rr, false);
    const report = {
      trades: [
        {
          mfeR: reached.mfeR,
          maeR: reached.maeR,
          reachedSkippedLevel: reached.reachedSkippedLevel,
          netRMultiple: reached.netRMultiple,
        },
      ],
    };
    assert.equal(report.trades[0].mfeR, reachedDirect.mfeR);
    assert.equal(report.trades[0].maeR, reachedDirect.maeR);
    assert.equal(report.trades[0].reachedSkippedLevel, report.trades[0].mfeR + 1e-9 >= firstSkipped.rr);
    assert.equal(report.trades[0].reachedSkippedLevel, true);
  });
});
