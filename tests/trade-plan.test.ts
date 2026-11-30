import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import type {
  Kline,
  PremiumDiscountRange,
  SmcEventSequenceState,
  SmcFvgEvidence,
  TradePlan,
} from '../src/types/market.ts';
import { RadarDatabase } from '../server/db/RadarDatabase.ts';
import { PaperMonitorDatabase } from '../server/db/PaperMonitorDatabase.ts';
import {
  buildTradePlan,
  breakevenPrice,
  deriveEntryZoneFromPlan,
  evaluateSharedTradePlanForBacktest,
  evaluateSharedTradePlanForTracker,
  simulateTradePlan,
  TRADE_PLAN_PRESETS,
  type TradePlanInput,
} from '../server/engine/TradePlan.ts';
import { calculateTradeTradingCosts } from '../server/engine/TradingCostModel.ts';
import { evaluateSmcStructure } from '../server/engine/SmcRuleEngine.ts';
import { resolveSignalDecision } from '../server/engine/SignalConfidence.ts';
import { SIGNAL_GATING_PRESETS } from '../server/engine/SignalGatingConfig.ts';
import { generateDeterministicSmcKlines } from '../server/adapters/ExchangeAdapter.ts';
import { rememberExchangeFundingMap, resetFundingIntervalCache } from '../server/market/FundingInterval.ts';
import { inDefaultPlanStats } from '../server/engine/TrackedOutcome.ts';
import { SignalOutcomeTracker } from '../server/services/SignalOutcomeTracker.ts';
import { startLocalTestServer } from './helpers/localTestServer.ts';

function bar(partial: Partial<Kline> & Pick<Kline, 'openTime' | 'open' | 'high' | 'low' | 'close'>): Kline {
  return {
    volume: 100,
    quoteVolume: 100 * partial.close,
    closeTime: partial.openTime + 900_000 - 1,
    isClosed: true,
    ...partial,
  };
}

function sequence(partial: Partial<SmcEventSequenceState>): SmcEventSequenceState {
  return {
    direction: 'LONG',
    isComplete: true,
    windowBars: 24,
    completedStepCount: 4,
    informational: true,
    steps: [
      { key: 'LIQUIDITY_SWEEP', complete: true, barIndex: 1, timestamp: 1, detail: 'sweep' },
      { key: 'MSS_CHOCH', complete: true, barIndex: 2, timestamp: 2, detail: 'mss' },
      { key: 'DISPLACEMENT', complete: true, barIndex: 3, timestamp: 3, detail: 'disp' },
      { key: 'FVG_OR_OB', complete: true, barIndex: 3, timestamp: 3, detail: 'poi' },
    ],
    sweepLevel: null,
    sweepExtreme: null,
    poi: null,
    invalidated: false,
    invalidationReasonZh: null,
    ...partial,
  };
}

function emptyFvg(): SmcFvgEvidence {
  return {
    detected: false,
    direction: 'NONE',
    top: null,
    bottom: null,
    mitigated: false,
    candleTime: null,
    description: '',
    zones: [],
  };
}

function range(high: number, low: number): PremiumDiscountRange {
  return {
    rangeHigh: high,
    rangeLow: low,
    equilibrium: (high + low) / 2,
    pricePositionPct: 30,
    zone: 'DISCOUNT',
    labels: ['IN_DISCOUNT'],
    inOte: false,
    oteLow: null,
    oteHigh: null,
    oteSweetSpot: null,
    oteDirection: 'BULL',
  };
}

function flatKlines(count: number, price: number, swingHighAt?: { index: number; price: number }): Kline[] {
  const out: Kline[] = [];
  for (let i = 0; i < count; i++) {
    const high = swingHighAt && i === swingHighAt.index ? swingHighAt.price : price + 0.05;
    const low = price - 0.05;
    out.push(
      bar({
        openTime: 1_700_000_000_000 + i * 900_000,
        open: price,
        high,
        low,
        close: price,
      })
    );
  }
  return out;
}

function hourSwing(highAt: number): Kline[] {
  const bars: Kline[] = [];
  for (let i = 0; i < 12; i++) {
    bars.push(
      bar({
        openTime: 1_700_000_000_000 + i * 3_600_000,
        open: 70.9,
        high: i === 4 ? highAt : 71.0,
        low: 70.4,
        close: 70.95,
      })
    );
  }
  return bars;
}

function solInput(): TradePlanInput {
  const klines = flatKlines(30, 71.05);
  for (const candle of klines) {
    candle.high = 71.06;
    candle.low = 70.9;
    candle.close = 71.05;
  }
  return {
    symbol: 'SOLUSDT',
    timeframe: '15m',
    side: 'LONG',
    confirmedKlines: klines,
    htfKlines: { '1h': hourSwing(73.5), '4h': hourSwing(80) },
    eventSequence: sequence({
      direction: 'LONG',
      sweepLevel: 69.2,
      sweepExtreme: 69.04,
      poi: { type: 'FVG', low: 70.73, high: 71.42, barIndex: 28 },
    }),
    premiumDiscount: range(80, 69.04),
    atr14: 0.412,
    fundingRate: 0.0001,
    fundingIntervalHours: 8,
    createdAtBarCloseMs: klines[klines.length - 1].closeTime,
  };
}

function manualPlan(overrides?: Partial<TradePlan>): TradePlan {
  const base: TradePlan = {
    planVersion: 'tp-v1',
    status: 'VALID',
    rejectReasons: [],
    symbol: 'TESTUSDT',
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
      anchorPrice: 97.5,
      bufferAtr: 0.25,
      price: 98,
      riskPct: 2,
      riskAtr: 1,
      widenedToMinRisk: false,
    },
    targets: [
      {
        label: 'TP1',
        price: 106,
        source: 'SWING',
        sourceRef: 'test swing',
        rr: 3,
        netRr: 2.5,
        closePct: 100,
      },
      { label: 'TP2', price: 110, source: 'RANGE_EDGE', sourceRef: 'range', rr: 5, netRr: 4, closePct: 0 },
      { label: 'TP3', price: 114, source: 'HTF_SWING', sourceRef: '1h', rr: 7, netRr: 6, closePct: 0 },
    ],
    rr: { tp1: 3, weighted: 3, netTp1: 2.5 },
    breakeven: { triggerR: 1, price: 100.11, coversPct: 0.11 },
    timeStop: { maxBarsAfterFill: 32 },
    costs: TRADE_PLAN_PRESETS.standard.costs,
    atr14: 2,
    fundingRate: 0.0001,
    fundingIntervalHours: 8,
    inputsHash: 'manual',
  };
  return { ...base, ...overrides, entry: { ...base.entry, ...overrides?.entry }, stop: { ...base.stop, ...overrides?.stop }, breakeven: { ...base.breakeven, ...overrides?.breakeven }, timeStop: { ...base.timeStop, ...overrides?.timeStop } };
}

describe('unified trade plan', () => {
  it('1. SOL capture plan is rejected from the real sequence FVG, wick, and 1h swing', () => {
    const plan = buildTradePlan(solInput());
    assert.equal(plan.entry.anchor, 'SEQUENCE_FVG');
    assert.equal(plan.entry.zoneLow, 70.73);
    assert.equal(plan.entry.zoneHigh, 71.42);
    assert.ok(Math.abs(plan.entry.price - 71.075) < 0.01, `entry ${plan.entry.price}`);
    assert.equal(plan.stop.anchorPrice, 69.04);
    assert.ok(Math.abs(plan.stop.price - 68.937) < 0.01, `stop ${plan.stop.price}`);
    assert.ok(Math.abs(plan.stop.riskPct - 3.01) < 0.05, `risk% ${plan.stop.riskPct}`);
    assert.ok(Math.abs(plan.stop.riskAtr - 5.2) < 0.15, `riskAtr ${plan.stop.riskAtr}`);
    assert.equal(plan.targets[0].price, 73.5);
    assert.equal(plan.targets[0].source, 'HTF_SWING');
    assert.ok(Math.abs(plan.rr.netTp1 - 1.11) < 0.08, `net ${plan.rr.netTp1}`);
    assert.equal(plan.status, 'REJECTED');
    assert.ok(plan.rejectReasons.includes('STOP_TOO_WIDE'));
    assert.ok(plan.rejectReasons.includes('RR_BELOW_MIN'));
  });

  it('2. XAUT long stop is the sweep wick minus the buffer, targets sorted, net RR computed', () => {
    const klines = flatKlines(30, 3654, { index: 8, price: 3720 });
    const plan = buildTradePlan({
      symbol: 'XAUTUSDT',
      timeframe: '15m',
      side: 'LONG',
      confirmedKlines: klines,
      eventSequence: sequence({
        sweepExtreme: 3638.82,
        sweepLevel: 3642,
        poi: { type: 'FVG', low: 3650, high: 3656.62, barIndex: 12 },
      }),
      premiumDiscount: range(3720, 3600),
      atr14: 12,
      fundingRate: 0.0001,
      fundingIntervalHours: 8,
      createdAtBarCloseMs: klines.at(-1)!.closeTime,
    });
    const expectedStop = 3638.82 - 0.25 * 12;
    assert.ok(Math.abs(plan.stop.price - expectedStop) < 0.05, `stop ${plan.stop.price}`);
    assert.ok(plan.stop.riskPct < 2.5);
    assert.ok(plan.stop.riskAtr < 4);
    const prices = plan.targets.map((target) => target.price);
    const sorted = [...prices].sort((a, b) => a - b);
    assert.deepEqual(prices, sorted);
    assert.ok(plan.targets.every((target) => Number.isFinite(target.netRr)));
    assert.equal(plan.targets[0].source === 'R_MULTIPLE_FALLBACK', false);
    assert.ok(plan.rr.netTp1 >= 1.5, `net ${plan.rr.netTp1}`);
    assert.equal(plan.status, 'VALID');
  });

  it('3. SHORT mirror can anchor the stop on the OB far edge', () => {
    const klines = flatKlines(30, 99);
    for (const candle of klines) {
      candle.high = 99.2;
      candle.low = 90;
    }
    klines[8].low = 90;
    const plan = buildTradePlan(
      {
        symbol: 'QNTUSDT',
        timeframe: '15m',
        side: 'SHORT',
        confirmedKlines: klines,
        eventSequence: sequence({
          direction: 'SHORT',
          sweepExtreme: 110,
          poi: { type: 'OB', low: 98, high: 100, barIndex: 6 },
        }),
        premiumDiscount: { ...range(110, 90), zone: 'PREMIUM', pricePositionPct: 70, labels: ['IN_PREMIUM'], oteDirection: 'BEAR' },
        atr14: 1,
        fundingRate: 0,
        fundingIntervalHours: 8,
        createdAtBarCloseMs: klines.at(-1)!.closeTime,
      },
      { stopModel: 'POI_FAR_EDGE' }
    );
    assert.equal(plan.entry.anchor, 'SEQUENCE_OB');
    assert.equal(plan.stop.anchor, 'OB_FAR_EDGE');
    assert.equal(plan.stop.anchorPrice, 100);
    assert.ok(plan.stop.price > 100, `stop ${plan.stop.price}`);
    assert.ok(Math.abs(plan.stop.price - (100 + 0.25)) < 0.02);
  });

  it('4. uses the sequence POI, not the nearest unrelated FVG', () => {
    const klines = flatKlines(24, 113);
    const plan = buildTradePlan({
      symbol: 'SYNUSDT',
      timeframe: '15m',
      side: 'LONG',
      confirmedKlines: klines,
      eventSequence: sequence({
        sweepExtreme: 108,
        poi: { type: 'FVG', low: 100, high: 102, barIndex: 4 },
      }),
      fvg: {
        ...emptyFvg(),
        detected: true,
        direction: 'BULL',
        bottom: 111,
        top: 112.5,
        zones: [
          { direction: 'BULL', bottom: 111, top: 112.5, candleTime: 9, fillRatio: 0, mitigated: false },
        ],
      },
      premiumDiscount: range(140, 100),
      atr14: 1,
      fundingRate: 0,
      createdAtBarCloseMs: klines.at(-1)!.closeTime,
    });
    assert.equal(plan.entry.anchor, 'SEQUENCE_FVG');
    assert.equal(plan.entry.zoneLow, 100);
    assert.equal(plan.entry.zoneHigh, 102);
  });

  it('5. no liquidity target is REJECTED NO_TARGET and the 2R level is display-only', () => {
    const klines = flatKlines(20, 100);
    const plan = buildTradePlan({
      symbol: 'NOTARGET',
      timeframe: '15m',
      side: 'LONG',
      confirmedKlines: klines,
      eventSequence: sequence({
        sweepExtreme: 99.2,
        poi: { type: 'FVG', low: 99.6, high: 100.2, barIndex: 4 },
      }),
      premiumDiscount: null,
      atr14: 0.4,
      fundingRate: 0,
      createdAtBarCloseMs: klines.at(-1)!.closeTime,
    });
    assert.equal(plan.status, 'REJECTED');
    assert.ok(plan.rejectReasons.includes('NO_TARGET'));
    assert.equal(plan.targets[0].source, 'R_MULTIPLE_FALLBACK');
    assert.equal(plan.targets[0].displayOnly, true);
    assert.ok(Math.abs(plan.targets[0].rr - 2) < 0.05);
  });

  it('6. the same input produces the same plan and inputsHash', () => {
    const input = solInput();
    const a = buildTradePlan(input);
    const b = buildTradePlan(input);
    assert.equal(a.inputsHash, b.inputsHash);
    assert.equal(a.inputsHash.length, 40);
    assert.deepEqual(a, b);
    assert.notEqual(TRADE_PLAN_PRESETS.conservative.minNetRr, TRADE_PLAN_PRESETS.aggressive.minNetRr);
    assert.equal(TRADE_PLAN_PRESETS.standard.expiresAfterBars, 8);
    assert.equal(TRADE_PLAN_PRESETS.standard.stopBufferAtr, 0.25);
    assert.equal(TRADE_PLAN_PRESETS.standard.minNetRr, 1.5);
  });

  it('7. unfilled expiry, TP1 before fill, and stop before fill cancel the limit', () => {
    const quiet = [0, 1, 2].map((i) =>
      bar({ openTime: 1_000 + i, open: 101, high: 101.4, low: 100.4, close: 101 })
    );
    const expired = simulateTradePlan(manualPlan({ entry: { ...manualPlan().entry, expiresAfterBars: 3 } }), quiet);
    assert.equal(expired.status, 'EXPIRED_UNFILLED');
    assert.equal(expired.netR, 0);

    const ranTarget = [
      bar({ openTime: 1, open: 101, high: 106.5, low: 100.4, close: 105 }),
    ];
    const missed = simulateTradePlan(manualPlan(), ranTarget);
    assert.equal(missed.status, 'CANCELLED_TARGET_MISSED');

    const ranStop = [
      bar({ openTime: 1, open: 99.2, high: 99.4, low: 97, close: 98.5 }),
    ];
    const cancelled = simulateTradePlan(manualPlan(), ranStop);
    assert.equal(cancelled.status, 'CANCELLED_STOP_TOUCHED');
  });

  it('8. a fill bar that also reaches the stop is a loss, including when TP is touched too', () => {
    const both = [
      bar({ openTime: 1, open: 101, high: 107, low: 97, close: 100 }),
    ];
    const loss = simulateTradePlan(manualPlan(), both);
    assert.equal(loss.status, 'CLOSED_LOSS');
    assert.equal(loss.exitReason, 'STOP');
    assert.ok(loss.netR < 0);
    assert.equal(loss.costs?.costConfigUsed.entryOrderType, 'LIMIT');
    assert.ok((loss.costs?.slippageCostR ?? 0) > 0);
  });

  it('9. a later bar that opens through the stop exits at the open with taker slippage', () => {
    const bars = [
      bar({ openTime: 1, open: 100.4, high: 100.8, low: 99.6, close: 100.2 }),
      bar({ openTime: 2, open: 97.2, high: 97.5, low: 96.8, close: 97 }),
    ];
    const outcome = simulateTradePlan(manualPlan(), bars);
    assert.equal(outcome.exitReason, 'GAP_STOP');
    assert.equal(outcome.exitPrice, 97.2);
    assert.equal(outcome.status, 'CLOSED_LOSS');
    assert.equal(outcome.costs?.costConfigUsed.entryOrderType, 'LIMIT');
    const direct = calculateTradeTradingCosts({
      direction: 'LONG',
      entryPrice: 100,
      invalidationPrice: 98,
      exitPrice: 97.2,
      entryTimeMs: 1,
      exitTimeMs: bars[1].closeTime,
      entryOrderType: 'LIMIT',
      exitIsLimitFill: false,
      fundingRatePer8h: 0.0001,
      fundingIntervalHours: 8,
      fundingIntervalFallback: false,
      symbol: 'TESTUSDT',
      costConfig: TRADE_PLAN_PRESETS.standard.costs,
    });
    assert.equal(outcome.costs?.totalCostR, direct.totalCostR);
    assert.equal(outcome.netR, direct.netRMultiple);
  });

  it('10. breakeven arms only after a close at +1R and a BE exit is not a win', () => {
    const be = breakevenPrice({
      side: 'LONG',
      entryPrice: 100,
      entryOrderType: 'LIMIT',
      fundingRate: 0.0001,
      fundingIntervalHours: 8,
      expectedHoldHours: 8,
      costConfig: TRADE_PLAN_PRESETS.standard.costs,
    });
    const plan = manualPlan({
      breakeven: { triggerR: 1, price: be.price, coversPct: be.coversPct },
      targets: [
        {
          label: 'TP1',
          price: 130,
          source: 'SWING',
          sourceRef: 'far',
          rr: 15,
          netRr: 14,
          closePct: 100,
        },
      ],
    });
    const bars = [
      bar({ openTime: 1, open: 100.5, high: 102.2, low: 99.7, close: 102.1 }),
      bar({ openTime: 2, open: 102, high: 102.4, low: be.price + 0.05, close: 102.2 }),
      bar({ openTime: 3, open: 102, high: 102.1, low: be.price - 0.01, close: be.price }),
    ];
    const outcome = simulateTradePlan(plan, bars);
    assert.equal(outcome.fillBarIdx, 0);
    assert.notEqual(outcome.exitBarIdx, 0);
    assert.equal(outcome.status, 'BREAKEVEN');
    assert.notEqual(outcome.status, 'CLOSED_WIN');
    assert.ok(Math.abs(outcome.netR) < 0.05, `net ${outcome.netR}`);
  });

  it('11. time stop at 32 bars uses a ±0.05R flat band', () => {
    const bars = Array.from({ length: 32 }, (_, i) =>
      bar({
        openTime: 10 + i,
        open: i === 0 ? 100.3 : 100.02,
        high: i === 0 ? 100.5 : 100.08,
        low: 99.7,
        close: 100.02,
      })
    );
    const outcome = simulateTradePlan(manualPlan({ timeStop: { maxBarsAfterFill: 32 } }), bars);
    assert.equal(outcome.exitReason, 'TIME_STOP');
    assert.equal(outcome.exitBarIdx, 31);
    assert.equal(outcome.status, 'FLAT');
  });

  it('12. limit entry and TP use maker; a stop uses taker plus slippage', () => {
    const winBars = [
      bar({ openTime: 1, open: 100.2, high: 100.4, low: 99.8, close: 100.1 }),
      bar({ openTime: 2, open: 100.2, high: 106.2, low: 100, close: 106 }),
    ];
    const win = simulateTradePlan(manualPlan(), winBars);
    assert.equal(win.exitReason, 'TP1');
    assert.equal(win.status, 'CLOSED_WIN');
    assert.ok(win.netR > 0);
    const maker = calculateTradeTradingCosts({
      direction: 'LONG',
      entryPrice: 100,
      invalidationPrice: 98,
      exitPrice: 106,
      entryTimeMs: 1,
      exitTimeMs: winBars[1].closeTime,
      entryOrderType: 'LIMIT',
      exitIsLimitFill: true,
      fundingRatePer8h: 0.0001,
      fundingIntervalHours: 8,
      fundingIntervalFallback: false,
      costConfig: TRADE_PLAN_PRESETS.standard.costs,
    });
    assert.equal(win.costs?.feeCostR, maker.feeCostR);
    assert.equal(win.costs?.slippageCostR, maker.slippageCostR);
    assert.equal(maker.slippageCostR, 0);

    const stopBars = [
      bar({ openTime: 1, open: 100.2, high: 100.4, low: 97.5, close: 99 }),
    ];
    const loss = simulateTradePlan(manualPlan(), stopBars);
    const taker = calculateTradeTradingCosts({
      direction: 'LONG',
      entryPrice: 100,
      invalidationPrice: 98,
      exitPrice: 98,
      entryTimeMs: 1,
      exitTimeMs: stopBars[0].closeTime,
      entryOrderType: 'LIMIT',
      exitIsLimitFill: false,
      fundingRatePer8h: 0.0001,
      fundingIntervalHours: 8,
      fundingIntervalFallback: false,
      costConfig: TRADE_PLAN_PRESETS.standard.costs,
    });
    assert.equal(loss.costs?.totalCostR, taker.totalCostR);
    assert.ok((loss.costs?.slippageCostR ?? 0) > 0);
  });

  it('13. backtest and tracker share one outcome for the same plan and candles', () => {
    const bars = [
      bar({ openTime: 1, open: 100.4, high: 100.6, low: 99.5, close: 100.2 }),
      bar({ openTime: 2, open: 100.2, high: 106.4, low: 100, close: 106 }),
    ];
    const plan = manualPlan();
    const fromBacktest = evaluateSharedTradePlanForBacktest(plan, bars);
    const fromTracker = evaluateSharedTradePlanForTracker(plan, bars);
    const direct = simulateTradePlan(plan, bars);
    assert.deepEqual(fromTracker, direct);
    assert.equal(fromBacktest.status, direct.status);
    assert.equal(fromBacktest.exitPrice, direct.exitPrice);
    assert.equal(fromBacktest.netR, direct.netR);
    assert.equal(fromBacktest.grossR, direct.grossR);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trade-plan-parity-'));
    const dbPath = path.join(dir, 'radar.sqlite');
    const radar = new RadarDatabase(dbPath);
    const monitor = new PaperMonitorDatabase(radar);
    const tracker = new SignalOutcomeTracker({ paperMonitorDb: monitor });
    const tracked = tracker.evaluateAndTrackSignal({
      monitorRunId: 'm',
      scanRunId: 's',
      symbol: 'TESTUSDT',
      exchange: 'binance_usdm',
      timeframe: '15m',
      marketRadarCategory: '雷達多頭觀察',
      smcEvaluationStatus: 'EVALUATED',
      smcActionState: 'LONG CANDIDATE',
      finalTradeSignal: '多頭交易候選',
      snapshotAt: new Date(0).toISOString(),
      evaluatedAt: new Date(0).toISOString(),
      signalDetectedAt: new Date(0).toISOString(),
      klines: bars,
      signalBarIndex: 0,
      openInterest: 1,
      fundingRate: 0.0001,
      provenance: {
        source: 'Binance USDⓈ-M Futures REST (https://fapi.binance.com/fapi/v1/klines)',
        fetchedAt: new Date(0).toISOString(),
        stale: false,
        fallback: false,
        missingData: [],
        isDemo: false,
      },
      waitReasons: [],
      evidences: ['plan'],
      tradePlan: plan,
      isBacktest: false,
    });
    assert.equal(tracked.signal?.status, 'CLOSED_WIN');
    assert.equal(tracked.signal?.exitPrice, direct.exitPrice);
    assert.equal(tracked.signal?.netR, direct.netR);
    radar.close();
  });

  it('14. list and detail expose the scan plan, not a second computation', async () => {
    const klines = generateDeterministicSmcKlines({
      basePrice: 100,
      count: 80,
      intervalMs: 900_000,
      endOpenTime: 1_700_000_000_000,
      mode: 'BULL',
    });
    const provenance = {
      source: 'unit',
      fetchedAt: '2026-11-30T00:00:00.000Z',
      stale: false,
      fallback: false,
      missingData: [] as string[],
      isDemo: true,
    };
    const analysis = evaluateSmcStructure({
      symbol: 'SOLUSDT',
      primaryTimeframe: '15m',
      klinesByTimeframe: { '15m': klines, '1h': klines, '4h': klines },
      openInterest: 1_000_000,
      fundingRate: 0.0001,
      provenance,
    });
    assert.ok(analysis.tradePlan);
    assert.equal(
      analysis.entryZoneAnalysis?.stopLossPrice,
      analysis.tradePlan.stop.price > 0 ? analysis.tradePlan.stop.price : analysis.entryZoneAnalysis?.stopLossPrice
    );
    const zone = deriveEntryZoneFromPlan(analysis.tradePlan, klines.at(-1)!.close);
    assert.equal(zone?.planStatus, analysis.tradePlan.status);
    assert.deepEqual(zone?.rejectReasons, analysis.tradePlan.rejectReasons);

    const server = await startLocalTestServer();
    try {
      const scanRes = await fetch(`${server.baseUrl}/api/scan?mode=demo&timeframe=15m`);
      assert.equal(scanRes.status, 200);
      const scan = (await scanRes.json()) as {
        candidates: Array<{ symbol: string; entryZoneSummary?: { stopLossPrice: number | null; idealPullbackEntry: number | null } | null }>;
      };
      const listed = scan.candidates.find((row) => row.symbol === 'SOLUSDT');
      const detailRes = await fetch(`${server.baseUrl}/api/symbol/SOLUSDT?mode=demo&timeframe=15m`);
      assert.equal(detailRes.status, 200);
      const detail = (await detailRes.json()) as {
        entryZoneAnalysis?: { stopLossPrice: number | null; idealPullbackEntry: number | null; planStatus?: string | null } | null;
        smcAnalysis: {
          tradePlan?: { inputsHash: string; stop: { price: number }; status: string } | null;
          entryZoneAnalysis?: { stopLossPrice: number | null } | null;
        };
      };
      assert.ok(detail.smcAnalysis.tradePlan);
      assert.equal(detail.entryZoneAnalysis?.stopLossPrice, detail.smcAnalysis.tradePlan.stop.price);
      assert.equal(detail.smcAnalysis.entryZoneAnalysis?.stopLossPrice, detail.smcAnalysis.tradePlan.stop.price);
      if (listed?.entryZoneSummary?.stopLossPrice != null) {
        assert.equal(listed.entryZoneSummary.stopLossPrice, detail.entryZoneAnalysis?.stopLossPrice);
        assert.equal(
          listed.entryZoneSummary.idealPullbackEntry,
          detail.entryZoneAnalysis?.idealPullbackEntry
        );
      }
    } finally {
      await server.close();
    }
  });

  it('15. legacy rows are tagged legacy-atr and the default stats slice excludes them', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trade-plan-mig-'));
    const dbPath = path.join(dir, 'radar.sqlite');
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
        provenance_json TEXT NOT NULL
      );
      INSERT INTO paper_trading_ledger (
        symbol, exchange, timeframe, side, category, action_state,
        entry_price, invalidation_price, target_price, current_price,
        status, pnl_r, pnl_percent, rule_version, evidences_json, notes, opened_at, provenance_json
      ) VALUES (
        'BTCUSDT', 'binance_usdm', '15m', 'LONG', '多頭候選', 'LONG CANDIDATE',
        100, 98, 104, 101, 'CLOSED_WIN', 1, 1, 'old', '[]', 'legacy', '2020-01-01T00:00:00.000Z',
        '{"source":"old","fetchedAt":"2020-01-01T00:00:00.000Z","stale":false,"fallback":false,"missingData":[],"isDemo":false}'
      );
      CREATE TABLE paper_tracked_signals (
        signal_id TEXT PRIMARY KEY,
        monitor_run_id TEXT NOT NULL,
        scan_run_id TEXT NOT NULL,
        database_instance_id TEXT NOT NULL,
        symbol TEXT NOT NULL,
        exchange TEXT NOT NULL,
        timeframe TEXT NOT NULL,
        direction TEXT NOT NULL,
        market_radar_category TEXT NOT NULL,
        smc_evaluation_status TEXT NOT NULL,
        smc_action_state TEXT NOT NULL,
        final_trade_signal TEXT NOT NULL,
        rule_version TEXT NOT NULL,
        snapshot_at TEXT NOT NULL,
        evaluated_at TEXT NOT NULL,
        entry_reference_price REAL,
        stop_loss REAL,
        take_profit REAL,
        risk_multiple REAL,
        status TEXT NOT NULL,
        source TEXT NOT NULL,
        missing_data_json TEXT NOT NULL,
        wait_reasons_json TEXT NOT NULL,
        evidences_json TEXT NOT NULL,
        is_demo INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO paper_tracked_signals (
        signal_id, monitor_run_id, scan_run_id, database_instance_id, symbol, exchange, timeframe,
        direction, market_radar_category, smc_evaluation_status, smc_action_state, final_trade_signal,
        rule_version, snapshot_at, evaluated_at, risk_multiple, status, source,
        missing_data_json, wait_reasons_json, evidences_json, is_demo, created_at, updated_at
      ) VALUES (
        'legacy-1', 'm', 's', 'db', 'BTCUSDT', 'binance_usdm', '15m',
        'LONG', '多頭候選', 'EVALUATED', 'LONG CANDIDATE', '多頭交易候選',
        'old', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', 1, 'PAPER_CLOSED_WIN', 'old',
        '[]', '[]', '[]', 0, '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z'
      );
    `);
    raw.close();

    const radar = new RadarDatabase(dbPath);
    const monitor = new PaperMonitorDatabase(radar);
    const ledger = radar
      .getRawDb()
      .prepare(`SELECT plan_version, entry_price, pnl_r FROM paper_trading_ledger WHERE symbol = 'BTCUSDT'`)
      .get() as { plan_version: string; entry_price: number; pnl_r: number };
    assert.equal(ledger.plan_version, 'legacy-atr');
    assert.equal(ledger.entry_price, 100);
    assert.equal(ledger.pnl_r, 1);
    const tagged = radar
      .getRawDb()
      .prepare(`SELECT plan_version, risk_multiple FROM paper_tracked_signals WHERE signal_id = 'legacy-1'`)
      .get() as { plan_version: string; risk_multiple: number };
    assert.equal(tagged.plan_version, 'legacy-atr');
    assert.equal(tagged.risk_multiple, 1);

    radar.getRawDb().prepare(
      `INSERT INTO paper_tracked_signals (
        signal_id, monitor_run_id, scan_run_id, database_instance_id, symbol, exchange, timeframe,
        direction, market_radar_category, smc_evaluation_status, smc_action_state, final_trade_signal,
        rule_version, snapshot_at, evaluated_at, risk_multiple, net_r, status, source,
        missing_data_json, wait_reasons_json, evidences_json, is_demo, created_at, updated_at, plan_version
      ) VALUES (
        'new-1', 'm', 's', 'db', 'ETHUSDT', 'binance_usdm', '15m',
        'LONG', '多頭候選', 'EVALUATED', 'LONG CANDIDATE', '多頭交易候選',
        'tp', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 2, 2, 'CLOSED_WIN', 'unit',
        '[]', '[]', '[]', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'tp-v1'
      )`
    ).run();

    const stats = monitor.summarizeTrackedOutcomes();
    assert.equal(stats.planVersion, 'tp-v1');
    assert.equal(stats.wins, 1);
    assert.equal(stats.excludedLegacy, 1);
    assert.equal(stats.byPlanVersion['legacy-atr'].wins, 1);
    assert.equal(stats.byPlanVersion['tp-v1'].wins, 1);
    radar.close();
  });

  it('16. a formal candidate requires tradePlan VALID, and shallow location fails', () => {
    assert.equal(SIGNAL_GATING_PRESETS.standard.formalMinLocationDepth, 38.2);
    assert.ok(SIGNAL_GATING_PRESETS.conservative.formalMinLocationDepth < 38.2);
    assert.ok(SIGNAL_GATING_PRESETS.aggressive.formalMinLocationDepth > 38.2);
    const mtf = {
      aligned: true,
      dominantDirection: 'BULL' as const,
      byTimeframe: { '5m': 'BULL' as const, '15m': 'BULL' as const, '1h': 'BULL' as const, '4h': 'BULL' as const },
      description: 'bull',
    };
    const flags = { bosOrMss: true, sweep: true, displacement: true, fvgOrOb: true };
    const steps = ['LIQUIDITY_SWEEP', 'MSS_CHOCH', 'DISPLACEMENT', 'FVG_OR_OB'].map((key) => ({
      key: key as 'LIQUIDITY_SWEEP',
      complete: true,
      barIndex: 1,
      timestamp: 1,
      detail: key,
    }));
    const base = {
      preset: 'standard' as const,
      primaryTimeframe: '15m' as const,
      mtfAlignment: mtf,
      eventSequence: {
        direction: 'LONG' as const,
        isComplete: true,
        windowBars: 24,
        completedStepCount: 4,
        informational: true as const,
        steps,
      },
      premiumDiscount: {
        zone: 'DISCOUNT' as const,
        labels: ['IN_DISCOUNT', 'IN_OTE'] as PremiumDiscountRange['labels'],
        inOte: true,
        pricePositionPct: 30,
        oteDirection: 'BULL' as const,
        rangeHigh: 120,
        rangeLow: 80,
        equilibrium: 100,
        oteLow: 90,
        oteHigh: 100,
        oteSweetSpot: 95,
      },
      longFlags: flags,
      shortFlags: { bosOrMss: false, sweep: false, displacement: false, fvgOrOb: false },
      quoteVolume24h: 20_000_000,
      spreadPercent: 0.02,
      fundingRate: 0.0001,
      priceChangePercent24h: 1,
      openInterestPresent: true,
    };
    const rejected = resolveSignalDecision({
      ...base,
      tradePlanLong: { valid: false, reasonZh: 'STOP_TOO_WIDE, RR_BELOW_MIN' },
    });
    assert.notEqual(rejected.actionState, 'LONG CANDIDATE');
    assert.ok(rejected.missingGates.includes('TRADE_PLAN'));
    assert.ok(rejected.requiredGates.some((gate) => gate.key === 'TRADE_PLAN' && !gate.passed));

    const accepted = resolveSignalDecision({
      ...base,
      tradePlanLong: { valid: true, reasonZh: '計畫有效' },
    });
    assert.equal(accepted.actionState, 'LONG CANDIDATE');
    assert.ok(accepted.requiredGates.some((gate) => gate.key === 'TRADE_PLAN' && gate.passed));

    const shallow = resolveSignalDecision({
      ...base,
      premiumDiscount: {
        ...base.premiumDiscount,
        labels: ['IN_DISCOUNT'] as PremiumDiscountRange['labels'],
        inOte: false,
        pricePositionPct: 45,
      },
      tradePlanLong: { valid: true, reasonZh: '計畫有效' },
    });
    assert.notEqual(shallow.actionState, 'LONG CANDIDATE');
    assert.ok(shallow.missingGates.includes('LOCATION_DISCOUNT_OR_OTE'));
  });

  it('rejects a fallback zone that puts the stop on the wrong side of entry', () => {
    const klines = flatKlines(24, 94);
    const plan = buildTradePlan({
      symbol: 'WRONGSIDE',
      timeframe: '15m',
      side: 'LONG',
      confirmedKlines: klines,
      eventSequence: sequence({
        sweepExtreme: 98,
        poi: { type: 'FVG', low: 95, high: 96, barIndex: 4 },
      }),
      fvg: {
        ...emptyFvg(),
        detected: true,
        direction: 'BULL',
        bottom: 95,
        top: 96,
        zones: [
          { direction: 'BULL', bottom: 95, top: 96, candleTime: klines[4].openTime, fillRatio: 0, mitigated: false },
        ],
      },
      atr14: 1,
      fundingRate: 0,
      createdAtBarCloseMs: klines.at(-1)!.closeTime,
    });
    assert.ok(plan.rejectReasons.includes('STOP_WRONG_SIDE'));
    assert.notEqual(plan.status, 'VALID');
    assert.ok(plan.stop.price >= plan.entry.price);
  });

  it('rejects a sequence that aged out without the invalidated flag', () => {
    const klines = flatKlines(20, 100);
    const plan = buildTradePlan({
      symbol: 'STALE',
      timeframe: '15m',
      side: 'LONG',
      confirmedKlines: klines,
      eventSequence: sequence({
        isComplete: false,
        invalidated: false,
        invalidationReasonZh: '完整序列最後一步距今 40 根，超過上限',
        sweepExtreme: 98,
        poi: { type: 'FVG', low: 99.4, high: 100.2, barIndex: 18 },
      }),
      atr14: 0.5,
      fundingRate: 0,
      createdAtBarCloseMs: klines.at(-1)!.closeTime,
    });
    assert.ok(plan.rejectReasons.includes('SEQUENCE_STALE'));
    assert.notEqual(plan.status, 'VALID');
  });

  it('rejects a POI whose entry was already traded after it formed', () => {
    const klines = flatKlines(16, 100);
    const plan = buildTradePlan({
      symbol: 'TAPPED',
      timeframe: '15m',
      side: 'LONG',
      confirmedKlines: klines,
      eventSequence: sequence({
        sweepExtreme: 97,
        poi: { type: 'FVG', low: 99.5, high: 100.5, barIndex: 2 },
      }),
      premiumDiscount: range(120, 90),
      atr14: 0.8,
      fundingRate: 0,
      createdAtBarCloseMs: klines.at(-1)!.closeTime,
    });
    assert.ok(plan.rejectReasons.includes('POI_TAPPED'));
    assert.notEqual(plan.status, 'VALID');
  });

  it('uses the nearest untested liquidity as TP1 even when its R is below the old skip floor', () => {
    const klines = flatKlines(24, 100, { index: 6, price: 101.2 });
    const plan = buildTradePlan({
      symbol: 'NEAR',
      timeframe: '15m',
      side: 'LONG',
      confirmedKlines: klines,
      eventSequence: sequence({
        sweepExtreme: 98.5,
        poi: { type: 'FVG', low: 99.6, high: 100.2, barIndex: 20 },
      }),
      atr14: 0.6,
      fundingRate: 0,
      createdAtBarCloseMs: klines.at(-1)!.closeTime,
    });
    assert.ok(plan.targets[0].price < 105, `tp1 ${plan.targets[0].price}`);
    assert.ok(plan.rr.tp1 < 1, `rr ${plan.rr.tp1}`);
    assert.ok(plan.rejectReasons.includes('RR_BELOW_MIN'));
  });

  it('reads a 4h funding interval from the exchange map instead of assuming 8h', () => {
    resetFundingIntervalCache();
    rememberExchangeFundingMap({ XAUTUSDT: 4 });
    const klines = flatKlines(20, 3654);
    const plan = buildTradePlan({
      symbol: 'XAUTUSDT',
      timeframe: '15m',
      side: 'LONG',
      confirmedKlines: klines,
      eventSequence: sequence({
        sweepExtreme: 3640,
        poi: { type: 'FVG', low: 3650, high: 3656, barIndex: 18 },
      }),
      premiumDiscount: range(3800, 3500),
      atr14: 12,
      fundingRate: 0.0001,
    });
    assert.equal(plan.fundingIntervalHours, 4);
    resetFundingIntervalCache();
  });

  it('a tp-v1 signal progresses PENDING_FILL -> OPEN -> closed across settlement cycles', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trade-plan-cycles-'));
    const dbPath = path.join(dir, 'radar.sqlite');
    const radar = new RadarDatabase(dbPath);
    const monitor = new PaperMonitorDatabase(radar);
    const tracker = new SignalOutcomeTracker({ paperMonitorDb: monitor });
    const plan = manualPlan({ createdAtBarCloseMs: 1_900_000 });
    const provenance = {
      source: 'Binance USDⓈ-M Futures REST (https://fapi.binance.com/fapi/v1/klines)',
      fetchedAt: new Date(1_000_000).toISOString(),
      stale: false,
      fallback: false,
      missingData: [] as string[],
      isDemo: false,
    };
    const signalBar = bar({ openTime: 1_000_000, open: 101, high: 101.4, low: 100.6, close: 101 });
    const quiet = bar({ openTime: 2_000_000, open: 101, high: 101.3, low: 100.4, close: 101.1 });
    const first = tracker.evaluateAndTrackSignal({
      monitorRunId: 'm',
      scanRunId: 's',
      symbol: 'TESTUSDT',
      exchange: 'binance_usdm',
      timeframe: '15m',
      marketRadarCategory: '雷達多頭觀察',
      smcEvaluationStatus: 'EVALUATED',
      smcActionState: 'LONG CANDIDATE',
      finalTradeSignal: '多頭交易候選',
      snapshotAt: new Date(1_500_000).toISOString(),
      evaluatedAt: new Date(1_500_000).toISOString(),
      signalDetectedAt: new Date(1_500_000).toISOString(),
      klines: [signalBar, quiet],
      signalBarIndex: 0,
      openInterest: 1,
      fundingRate: 0.0001,
      provenance,
      waitReasons: [],
      evidences: ['plan'],
      tradePlan: plan,
    });
    assert.equal(first.signal?.status, 'PENDING_FILL');
    assert.equal(first.signal?.planVersion, 'tp-v1');
    const pendingReport = tracker.buildWindowReport({
      window: '24h',
      exchange: 'binance_usdm',
      monitorRunId: 'm',
      scanRunId: 's',
      sinceIso: new Date(0).toISOString(),
      untilIso: new Date(10_000_000).toISOString(),
    });
    assert.equal(pendingReport.openSignals, 1);
    assert.equal(pendingReport.metricStatus, 'SIGNALS_PENDING_ENTRY');
    const pendingListed = monitor.listOpenTrackedSignalsForSymbol('binance_usdm', 'TESTUSDT');
    assert.ok(pendingListed.some((row) => row.signalId === first.signal?.signalId));

    const filled = bar({ openTime: 3_000_000, open: 100.4, high: 100.8, low: 99.6, close: 100.2 });
    const second = tracker.settleSignalWithKlines({
      signalId: first.signal!.signalId,
      klines: [signalBar, quiet, filled],
    });
    assert.equal(second?.status, 'OPEN');
    const openReport = tracker.buildWindowReport({
      window: '24h',
      exchange: 'binance_usdm',
      monitorRunId: 'm',
      scanRunId: 's',
      sinceIso: new Date(0).toISOString(),
      untilIso: new Date(10_000_000).toISOString(),
    });
    assert.equal(openReport.openTrades, 1);
    assert.equal(openReport.paperOpened, 1);
    assert.equal(openReport.metricStatus, 'OPEN_TRADES_NO_CLOSED_RESULTS');
    const openListed = monitor.listOpenTrackedSignalsForSymbol('binance_usdm', 'TESTUSDT');
    assert.ok(openListed.some((row) => row.signalId === first.signal?.signalId));

    const target = bar({ openTime: 4_000_000, open: 100.3, high: 106.4, low: 100, close: 106 });
    const third = tracker.settleSignalWithKlines({
      signalId: first.signal!.signalId,
      klines: [signalBar, quiet, filled, target],
    });
    assert.equal(third?.status, 'CLOSED_WIN');
    assert.ok((third?.netR ?? 0) > 0);
    const after = monitor.listOpenTrackedSignalsForSymbol('binance_usdm', 'TESTUSDT');
    assert.equal(after.some((row) => row.signalId === first.signal?.signalId), false);
    radar.close();
  });

  it('keeps one ledger row when a pullback order already exists for the plan', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trade-plan-ledger-'));
    const dbPath = path.join(dir, 'radar.sqlite');
    const radar = new RadarDatabase(dbPath);
    const monitor = new PaperMonitorDatabase(radar);
    const tracker = new SignalOutcomeTracker({ paperMonitorDb: monitor });
    const plan = manualPlan({ createdAtBarCloseMs: 500 });
    radar.addPaperLedgerEntry({
      symbol: 'TESTUSDT',
      exchange: 'binance_usdm',
      timeframe: '15m',
      side: 'LONG',
      category: '多頭候選',
      actionState: 'LONG CANDIDATE',
      strategyTrack: 'SMC_PULLBACK_LIMIT',
      fillStatus: 'WAITING_LIMIT',
      entryPrice: plan.entry.price,
      invalidationPrice: plan.stop.price,
      targetPrice: plan.targets[0].price,
      ruleVersion: 'test',
      evidences: ['plan'],
      provenance: {
        source: 'Binance USDⓈ-M Futures REST (https://fapi.binance.com/fapi/v1/klines)',
        fetchedAt: new Date(0).toISOString(),
        stale: false,
        fallback: false,
        missingData: [],
        isDemo: false,
      },
      planVersion: 'tp-v1',
      tradePlanJson: JSON.stringify(plan),
    });
    const tracked = tracker.evaluateAndTrackSignal({
      monitorRunId: 'm',
      scanRunId: 's',
      symbol: 'TESTUSDT',
      exchange: 'binance_usdm',
      timeframe: '15m',
      marketRadarCategory: '雷達多頭觀察',
      smcEvaluationStatus: 'EVALUATED',
      smcActionState: 'LONG CANDIDATE',
      finalTradeSignal: '多頭交易候選',
      snapshotAt: new Date(0).toISOString(),
      evaluatedAt: new Date(0).toISOString(),
      signalDetectedAt: new Date(0).toISOString(),
      klines: [
        bar({ openTime: 100, open: 101, high: 101, low: 100.5, close: 101 }),
        bar({ openTime: 1_000, open: 100.4, high: 106.5, low: 99.5, close: 106 }),
      ],
      signalBarIndex: 0,
      openInterest: 1,
      fundingRate: 0.0001,
      provenance: {
        source: 'Binance USDⓈ-M Futures REST (https://fapi.binance.com/fapi/v1/klines)',
        fetchedAt: new Date(0).toISOString(),
        stale: false,
        fallback: false,
        missingData: [],
        isDemo: false,
      },
      waitReasons: [],
      evidences: ['plan'],
      tradePlan: plan,
      isBacktest: false,
    });
    assert.equal(tracked.signal?.status, 'CLOSED_WIN');
    const rows = radar.listPaperLedgerEntries(20).filter((row) => row.symbol === 'TESTUSDT');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].fillStatus, 'FILLED');
    assert.equal(rows[0].netPnlR, tracked.signal?.netR);
    assert.notEqual(rows[0].status, 'CLOSED_EXPIRED');
    assert.equal(inDefaultPlanStats('tp-v1'), true);
    assert.equal(inDefaultPlanStats('no-plan'), false);
    assert.equal(inDefaultPlanStats('legacy-atr'), false);
    radar.close();
  });

  it('ledger R matches the tracked net R for a loss, a breakeven, and an unfilled expiry', () => {
    const live = {
      source: 'Binance USDⓈ-M Futures REST (https://fapi.binance.com/fapi/v1/klines)',
      fetchedAt: new Date(0).toISOString(),
      stale: false,
      fallback: false,
      missingData: [] as string[],
      isDemo: false,
    };
    const run = (name: string, plan: TradePlan, klines: Kline[], expectStatus: string) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `trade-plan-${name}-`));
      const radar = new RadarDatabase(path.join(dir, 'radar.sqlite'));
      const monitor = new PaperMonitorDatabase(radar);
      const tracker = new SignalOutcomeTracker({ paperMonitorDb: monitor });
      radar.addPaperLedgerEntry({
        symbol: 'TESTUSDT',
        exchange: 'binance_usdm',
        timeframe: '15m',
        side: 'LONG',
        category: '多頭候選',
        actionState: 'LONG CANDIDATE',
        strategyTrack: 'SMC_PULLBACK_LIMIT',
        fillStatus: 'WAITING_LIMIT',
        entryPrice: plan.entry.price,
        invalidationPrice: plan.stop.price,
        targetPrice: plan.targets[0]?.price ?? plan.entry.price,
        ruleVersion: 'test',
        evidences: ['plan'],
        provenance: live,
        planVersion: 'tp-v1',
        tradePlanJson: JSON.stringify(plan),
      });
      const tracked = tracker.evaluateAndTrackSignal({
        monitorRunId: 'm',
        scanRunId: 's',
        symbol: 'TESTUSDT',
        exchange: 'binance_usdm',
        timeframe: '15m',
        marketRadarCategory: '雷達多頭觀察',
        smcEvaluationStatus: 'EVALUATED',
        smcActionState: 'LONG CANDIDATE',
        finalTradeSignal: '多頭交易候選',
        snapshotAt: new Date(0).toISOString(),
        evaluatedAt: new Date(0).toISOString(),
        signalDetectedAt: new Date(0).toISOString(),
        klines,
        signalBarIndex: 0,
        openInterest: 1,
        fundingRate: 0.0001,
        provenance: live,
        waitReasons: [],
        evidences: ['plan'],
        tradePlan: plan,
      });
      const ledger = radar.listPaperLedgerEntries(10).find((row) => row.symbol === 'TESTUSDT')!;
      assert.equal(tracked.signal?.status, expectStatus);
      assert.equal(ledger.netPnlR, tracked.signal?.netR ?? 0);
      radar.close();
      return ledger;
    };

    const lossPlan = manualPlan({ createdAtBarCloseMs: 500 });
    const lossLedger = run(
      'loss',
      lossPlan,
      [
        bar({ openTime: 100, open: 101, high: 101, low: 100.5, close: 101 }),
        bar({ openTime: 1_000, open: 100.2, high: 100.4, low: 97.4, close: 98 }),
      ],
      'CLOSED_LOSS'
    );
    assert.ok((lossLedger.netPnlR ?? 0) < 0);
    assert.equal(lossLedger.fillStatus, 'FILLED');

    const be = breakevenPrice({
      side: 'LONG',
      entryPrice: 100,
      entryOrderType: 'LIMIT',
      fundingRate: 0.0001,
      fundingIntervalHours: 8,
      expectedHoldHours: 8,
      costConfig: TRADE_PLAN_PRESETS.standard.costs,
    });
    const bePlan = manualPlan({
      createdAtBarCloseMs: 500,
      breakeven: { triggerR: 1, price: be.price, coversPct: be.coversPct },
      targets: [{ label: 'TP1', price: 130, source: 'SWING', sourceRef: 'far', rr: 15, netRr: 14, closePct: 100 }],
    });
    const beLedger = run(
      'be',
      bePlan,
      [
        bar({ openTime: 100, open: 101, high: 101, low: 100.5, close: 101 }),
        bar({ openTime: 1_000, open: 100.5, high: 102.3, low: 99.7, close: 102.1 }),
        bar({ openTime: 2_000, open: 102, high: 102.2, low: be.price - 0.01, close: be.price }),
      ],
      'BREAKEVEN'
    );
    assert.equal(beLedger.fillStatus, 'FILLED');
    assert.notEqual(beLedger.status, 'CLOSED_EXPIRED');

    const expiredPlan = manualPlan({
      createdAtBarCloseMs: 500,
      entry: { ...manualPlan().entry, expiresAfterBars: 2 },
    });
    const expiredLedger = run(
      'expired',
      expiredPlan,
      [
        bar({ openTime: 100, open: 101, high: 101.2, low: 100.5, close: 101 }),
        bar({ openTime: 1_000, open: 101, high: 101.2, low: 100.5, close: 101 }),
        bar({ openTime: 2_000, open: 101, high: 101.2, low: 100.5, close: 101 }),
      ],
      'EXPIRED_UNFILLED'
    );
    assert.equal(expiredLedger.netPnlR, 0);
    assert.equal(expiredLedger.status, 'CLOSED_EXPIRED');
    assert.equal(expiredLedger.fillStatus, 'WAITING_LIMIT');
  });

  it('does not open a second tp-v1 signal while one is still pending', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trade-plan-dedupe-'));
    const radar = new RadarDatabase(path.join(dir, 'radar.sqlite'));
    const monitor = new PaperMonitorDatabase(radar);
    const tracker = new SignalOutcomeTracker({ paperMonitorDb: monitor, cooldownMs: 60_000 });
    const live = {
      source: 'Binance USDⓈ-M Futures REST (https://fapi.binance.com/fapi/v1/klines)',
      fetchedAt: new Date(0).toISOString(),
      stale: false,
      fallback: false,
      missingData: [] as string[],
      isDemo: false,
    };
    const plan = manualPlan({ createdAtBarCloseMs: 1_900_000 });
    const firstBars = [
      bar({ openTime: 1_000_000, open: 101, high: 101.2, low: 100.6, close: 101 }),
      bar({ openTime: 2_000_000, open: 101, high: 101.2, low: 100.5, close: 101 }),
    ];
    const first = tracker.evaluateAndTrackSignal({
      monitorRunId: 'm',
      scanRunId: 's1',
      symbol: 'TESTUSDT',
      exchange: 'binance_usdm',
      timeframe: '15m',
      marketRadarCategory: '雷達多頭觀察',
      smcEvaluationStatus: 'EVALUATED',
      smcActionState: 'LONG CANDIDATE',
      finalTradeSignal: '多頭交易候選',
      snapshotAt: new Date(1_500_000).toISOString(),
      evaluatedAt: new Date(1_500_000).toISOString(),
      signalDetectedAt: new Date(1_500_000).toISOString(),
      klines: firstBars,
      signalBarIndex: 0,
      openInterest: 1,
      fundingRate: 0.0001,
      provenance: live,
      waitReasons: [],
      evidences: ['plan-a'],
      tradePlan: plan,
    });
    assert.equal(first.insertedNew, true);
    assert.equal(first.signal?.status, 'PENDING_FILL');
    const later = tracker.evaluateAndTrackSignal({
      monitorRunId: 'm',
      scanRunId: 's2',
      symbol: 'TESTUSDT',
      exchange: 'binance_usdm',
      timeframe: '15m',
      marketRadarCategory: '雷達多頭觀察',
      smcEvaluationStatus: 'EVALUATED',
      smcActionState: 'LONG CANDIDATE',
      finalTradeSignal: '多頭交易候選',
      snapshotAt: new Date(2_500_000).toISOString(),
      evaluatedAt: new Date(2_500_000).toISOString(),
      signalDetectedAt: new Date(2_500_000).toISOString(),
      klines: [
        ...firstBars,
        bar({ openTime: 3_000_000, open: 101, high: 101.2, low: 100.5, close: 101 }),
      ],
      signalBarIndex: 1,
      openInterest: 1,
      fundingRate: 0.0001,
      provenance: live,
      waitReasons: [],
      evidences: ['plan-b'],
      tradePlan: plan,
    });
    assert.equal(later.insertedNew, false);
    assert.equal(later.signal?.signalId, first.signal?.signalId);
    const rows = monitor.listTrackedSignals({ exchange: 'binance_usdm', symbol: 'TESTUSDT', limit: 10 });
    assert.equal(rows.filter((row) => row.planVersion === 'tp-v1' && row.status !== 'BLOCKED').length, 1);
    radar.close();
  });

  it('a fallback zone cannot be a VALID plan without a complete sequence', () => {
    const klines = flatKlines(20, 110);
    const plan = buildTradePlan({
      symbol: 'GIGGLEUSDT',
      timeframe: '15m',
      side: 'SHORT',
      confirmedKlines: klines,
      eventSequence: sequence({
        direction: 'SHORT',
        isComplete: false,
        completedStepCount: 1,
        sweepExtreme: 112,
        poi: null,
      }),
      fvg: {
        ...emptyFvg(),
        detected: true,
        direction: 'BEAR',
        bottom: 110.4,
        top: 111.2,
        zones: [
          {
            direction: 'BEAR',
            bottom: 110.4,
            top: 111.2,
            candleTime: klines[6].openTime,
            fillRatio: 0,
            mitigated: false,
          },
        ],
      },
      atr14: 0.4,
      fundingRate: 0,
      createdAtBarCloseMs: klines.at(-1)!.closeTime,
    });
    assert.notEqual(plan.status, 'VALID');
    assert.ok(plan.rejectReasons.includes('SEQUENCE_INCOMPLETE'));
    assert.equal(plan.entry.anchor, 'FVG');
  });

  it('merges liquidity within 0.15R and ignores levels closer than 0.5R', () => {
    assert.equal(TRADE_PLAN_PRESETS.standard.targetMergeRr, 0.15);
    assert.equal(TRADE_PLAN_PRESETS.standard.minTp1GrossRr, 0.5);
    assert.equal(TRADE_PLAN_PRESETS.conservative.minTp1GrossRr, TRADE_PLAN_PRESETS.aggressive.minTp1GrossRr);
    const klines = flatKlines(30, 100);
    klines[10].high = 103.2;
    klines[22].high = 100.55;
    const plan = buildTradePlan({
      symbol: 'MERGEUSDT',
      timeframe: '15m',
      side: 'LONG',
      confirmedKlines: klines,
      eventSequence: sequence({
        sweepExtreme: 98,
        poi: { type: 'FVG', low: 99.6, high: 100.4, barIndex: 26 },
      }),
      premiumDiscount: range(103.4, 96),
      atr14: 1,
      fundingRate: 0,
      createdAtBarCloseMs: klines.at(-1)!.closeTime,
    });
    const prices = plan.targets.map((target) => target.price);
    assert.ok(!prices.some((price) => price < 101), `noise tp ${prices.join(',')}`);
    const merged = plan.targets.find((target) => target.price >= 103.3 && target.price <= 103.4);
    assert.ok(merged, `expected the farther merged level, got ${prices.join(',')}`);
    assert.match(merged.sourceRef, /merged/);
    assert.ok(!prices.some((price) => Math.abs(price - 103.2) < 0.05));
  });
});
