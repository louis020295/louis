import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createApp } from '../server.ts';
import { PaperMonitorDatabase } from '../server/db/PaperMonitorDatabase.ts';
import { RadarDatabase } from '../server/db/RadarDatabase.ts';
import { analyzeIctConcepts } from '../server/engine/IctEngine.ts';
import { detectInverseFairValueGaps } from '../server/engine/IfvgDetector.ts';
import { computeKeyLevelsAndSession } from '../server/engine/KeyLevelsSessionEngine.ts';
import { analyzeOrderFlow } from '../server/engine/OrderFlowEngine.ts';
import { aggregateClosedHtfKlines } from '../server/engine/PlaybookBacktestEvaluator.ts';
import { evaluatePlaybookDecision } from '../server/engine/PlaybookDecisionEngine.ts';
import { PortfolioRiskGuard } from '../server/engine/PortfolioRiskGuard.ts';
import { OrderExecutionEngine } from '../server/engine/OrderExecutionEngine.ts';
import { evaluateSmcStructure, SMC_RULE_VERSION } from '../server/engine/SmcRuleEngine.ts';
import {
  buildTradePlan,
  simulateTradePlan,
  TRADE_PLAN_PRESETS,
  type TradePlanInput,
} from '../server/engine/TradePlan.ts';
import {
  calculateTradeTradingCosts,
  DEFAULT_TRADING_COST_CONFIG,
} from '../server/engine/TradingCostModel.ts';
import { SignalOutcomeTracker } from '../server/services/SignalOutcomeTracker.ts';
import { generateDeterministicSmcKlines } from '../server/adapters/ExchangeAdapter.ts';
import type {
  GeminiExplainResponse,
  Kline,
  MarketMicrostructureAnalysis,
  MarketScanResponse,
  OrderFlowAnalysis,
  SmcAnalysisResult,
  SymbolDetailResponse,
  TradePlan,
} from '../src/types/market.ts';

function makeKline(
  idx: number,
  open: number,
  high: number,
  low: number,
  close: number,
  overrides: Partial<Kline> = {}
): Kline {
  const openTime = 1_735_000_000_000 + idx * 900_000;
  const volume = overrides.volume ?? 100;
  const quoteVolume = overrides.quoteVolume ?? volume * close;
  return {
    openTime,
    open,
    high,
    low,
    close,
    volume,
    closeTime: openTime + 900_000 - 1,
    quoteVolume,
    isClosed: true,
    ...overrides,
  };
}

function makeMockPlan(createdAtBarCloseMs: number): TradePlan {
  return {
    planVersion: 'tp-v1',
    status: 'VALID',
    rejectReasons: [],
    symbol: 'BTCUSDT',
    timeframe: '15m',
    side: 'LONG',
    createdAtBarCloseMs,
    entry: {
      anchor: 'FVG',
      zoneLow: 99,
      zoneHigh: 101,
      pricing: 'MID',
      price: 100,
      orderType: 'LIMIT',
      expiresAfterBars: 10,
      cancelIf: { stopTouchedBeforeFill: true, tp1TouchedBeforeFill: true },
    },
    stop: {
      anchor: 'SWEEP_WICK',
      anchorPrice: 95.2,
      bufferAtr: 0.1,
      price: 95,
      riskPct: 5,
      riskAtr: 1.5,
      widenedToMinRisk: false,
    },
    targets: [
      {
        label: 'TP1',
        price: 110,
        source: 'SWING',
        sourceRef: 'swing_high',
        rr: 2,
        netRr: 1.96,
        closePct: 100,
        displayOnly: false,
      },
    ],
    rr: { tp1: 2, weighted: 2, netTp1: 1.96 },
    breakeven: { triggerR: 99, price: 100, coversPct: 0 },
    timeStop: { maxBarsAfterFill: 10 },
    flatBandR: 0.05,
    costs: { ...DEFAULT_TRADING_COST_CONFIG },
    atr14: 2,
    fundingRate: 0,
    fundingIntervalHours: 8,
    inputsHash: 'test-hash',
  };
}

describe('Production Hardening, Honesty, IFVG, Order Flow & Playbook Regression Suite', () => {
  it('1. TradePlan: non-gap limit fill bar touching TP1 only by wick must NOT count as immediate TP1 win', () => {
    const signalBar = makeKline(0, 102, 103, 101, 102);
    const plan = makeMockPlan(signalBar.closeTime);
    const barsAfterSignal: Kline[] = [
      // Bar 1 fills limit at 100 (low 99.5), wicks to 112 (>= tp1 110), but closes at 104 (< 110).
      makeKline(1, 102, 112, 99.5, 104),
      // Bar 2 drops straight through stop 95 -> must resolve as STOP, not an optimistic bar-1 TP1 win.
      makeKline(2, 104, 104.5, 94, 94.5),
    ];

    const outcome = simulateTradePlan(plan, barsAfterSignal);
    assert.equal(outcome.filled, true);
    assert.equal(outcome.exitReason, 'STOP');
    assert.equal(outcome.status, 'CLOSED_LOSS');
  });

  it('2. TradePlan: pending limit order cancels as CANCELLED_TARGET_MISSED when bar opens past TP1', () => {
    const signalBar = makeKline(0, 105, 106, 104, 105);
    const plan = makeMockPlan(signalBar.closeTime);
    const barsAfterSignal: Kline[] = [
      // Opens at 111 (already above TP1=110) before pulling back to 99 — must cancel instead of filling after target missed
      makeKline(1, 111, 112, 99, 103),
    ];

    const outcome = simulateTradePlan(plan, barsAfterSignal);
    assert.equal(outcome.filled, false);
    assert.equal(outcome.status, 'CANCELLED_TARGET_MISSED');
  });

  it('3. KeyLevelsSessionEngine: Daily VWAP weights by base volume (not quoteVolume)', () => {
    const baseUtc = Date.UTC(2026, 5, 10, 0, 0, 0);
    // Bar 1: TP = 100, volume = 10 (quoteVolume = 1000)
    // Bar 2: TP = 200, volume = 10 (quoteVolume = 2000)
    // True base-volume VWAP = (100*10 + 200*10) / (10 + 10) = 150
    // Broken quote-volume VWAP would be (100*1000 + 200*2000) / 3000 = 166.67
    const k1: Kline = {
      openTime: baseUtc,
      open: 100,
      high: 100,
      low: 100,
      close: 100,
      volume: 10,
      quoteVolume: 1000,
      closeTime: baseUtc + 3_600_000 - 1,
      isClosed: true,
    };
    const k2: Kline = {
      openTime: baseUtc + 3_600_000,
      open: 200,
      high: 200,
      low: 200,
      close: 200,
      volume: 10,
      quoteVolume: 2000,
      closeTime: baseUtc + 7_200_000 - 1,
      isClosed: true,
    };

    const result = computeKeyLevelsAndSession({
      symbol: 'BTCUSDT',
      primaryTimeframe: '1h',
      lastPrice: 200,
      primaryKlines: [k1, k2],
      klines1h: [k1, k2],
      klines4h: [k1, k2],
      nowMs: baseUtc + 7_200_000,
      evaluatedAt: new Date(baseUtc + 7_200_000).toISOString(),
    });

    assert.equal(result.vwap, 150);
  });

  it('4. SmcRuleEngine: custom costConfig reduces netTp1 and attaches ifvgAnalysis', () => {
    const klines = generateDeterministicSmcKlines({
      basePrice: 100,
      count: 120,
      intervalMs: 900_000,
      endOpenTime: 1_735_100_000_000,
      mode: 'BULL',
    });
    const prov = {
      source: 'Binance USDⓈ-M Futures REST (https://fapi.binance.com)',
      fetchedAt: new Date().toISOString(),
      stale: false,
      fallback: false,
      missingData: [],
      isDemo: false,
    };
    const lowCostRes = evaluateSmcStructure({
      symbol: 'BTCUSDT',
      primaryTimeframe: '15m',
      klinesByTimeframe: { '15m': klines },
      openInterest: 50_000_000,
      provenance: prov,
      fundingRate: 0.0001,
      costConfig: { makerFeeBps: 1, takerFeeBps: 2, slippageBps: 1 },
    });
    const highCostRes = evaluateSmcStructure({
      symbol: 'BTCUSDT',
      primaryTimeframe: '15m',
      klinesByTimeframe: { '15m': klines },
      openInterest: 50_000_000,
      provenance: prov,
      fundingRate: 0.0001,
      costConfig: { makerFeeBps: 25, takerFeeBps: 50, slippageBps: 40 },
    });

    assert.ok(lowCostRes.ifvgAnalysis !== undefined, 'evaluateSmcStructure should attach ifvgAnalysis');
    const lowPlan = lowCostRes.tradePlans?.long;
    const highPlan = highCostRes.tradePlans?.long;
    if (lowPlan && highPlan) {
      assert.equal(lowPlan.costs.takerFeeBps, 2);
      assert.equal(highPlan.costs.takerFeeBps, 50);
      assert.ok(
        highPlan.rr.netTp1 < lowPlan.rr.netTp1,
        `High cost config should reduce netTp1 (${highPlan.rr.netTp1} < ${lowPlan.rr.netTp1})`
      );
    }
  });

  it('5. IfvgDetector: detects BULL_IFVG with retest and drops invalidated zones', () => {
    const bars: Kline[] = [
      makeKline(0, 120, 121, 118, 119),
      makeKline(1, 119, 120, 115, 116), // prev: low = 115
      makeKline(2, 116, 116, 105, 106), // curr: impulse down
      makeKline(3, 106, 110, 104, 105), // next: high = 110 -> Bear FVG [110, 115]
      makeKline(4, 105, 109, 104, 108),
      // Bar 5: closes decisively above 115 with bullish body -> flips to BULL_IFVG [110, 115]
      makeKline(5, 108, 118, 107, 117),
      // Bar 6: retests [110, 115] (low 112) and holds above 110
      makeKline(6, 117, 119, 112, 118),
    ];

    const res = detectInverseFairValueGaps(bars, { atr14: 4 });
    assert.equal(res.detected, true);
    assert.equal(res.bullishCount, 1);
    assert.equal(res.primaryZone?.direction, 'BULL_IFVG');
    assert.equal(res.primaryZone?.low, 110);
    assert.equal(res.primaryZone?.high, 115);
    assert.equal(res.primaryZone?.retested, true);

    // Add a bar closing below 110 -> invalidates the BULL_IFVG
    const invalidatedBars = [...bars, makeKline(7, 118, 118, 107, 108)];
    const invRes = detectInverseFairValueGaps(invalidatedBars, { atr14: 4 });
    assert.equal(invRes.bullishCount, 0);
  });

  it('6. OrderFlowEngine: computes Delta/CVD, Absorption, Initiative Imbalance, Volume Profile & L2 without SMC', () => {
    const bars: Kline[] = [];
    let price = 100;
    for (let i = 0; i < 36; i++) {
      const open = price;
      const close = i >= 30 ? open + 0.9 : open + (i % 2 === 0 ? 0.2 : -0.15);
      const high = Math.max(open, close) + 0.4;
      const low = Math.min(open, close) - 0.3;
      const quoteVolume = i >= 30 ? 3_500_000 : 800_000;
      const takerBuyQuoteVolume = i >= 30 ? quoteVolume * 0.74 : quoteVolume * 0.51;
      bars.push(
        makeKline(i, open, high, low, close, {
          volume: quoteVolume / close,
          quoteVolume,
          takerBuyQuoteVolume,
        })
      );
      price = close;
    }

    const micro: MarketMicrostructureAnalysis = {
      symbol: 'SOLUSDT',
      evaluatedAt: new Date().toISOString(),
      spotPerpBasis: {
        status: 'UNAVAILABLE',
        spotSymbol: null,
        spotPrice: null,
        perpPrice: price,
        basisPct: null,
        basisBps: null,
        spotQuoteVolume24h: null,
        perpQuoteVolume24h: 100_000_000,
        perpToSpotVolumeRatio: null,
        regime: 'UNAVAILABLE',
        regimeLabelZh: '無現貨資料',
        interpretationZh: '僅測試訂單簿',
      },
      orderbook: {
        status: 'READY',
        bestBid: price - 0.05,
        bestAsk: price + 0.05,
        midPrice: price,
        spreadBps: 1.5,
        bidDepth50bpsUsd: 1_200_000,
        askDepth50bpsUsd: 450_000,
        obi50bpsPct: 45.4,
        bidDepth100bpsUsd: 2_000_000,
        askDepth100bpsUsd: 900_000,
        obi100bpsPct: 37.9,
        imbalanceLabelZh: '買盤明顯佔優',
        bidWalls: [{ side: 'BID', price: price - 0.5, quantity: 6500, notionalUsd: 650_000, distancePct: -0.45, multipleOfMedian: 4.5 }],
        askWalls: [],
        slippageTiers: [],
        compactBids: [],
        compactAsks: [],
        interpretationZh: '盤口買壓強勁',
      },
    };

    const ofRes = analyzeOrderFlow({
      symbol: 'SOLUSDT',
      timeframe: '15m',
      klines: bars,
      atr14: 1.2,
      microstructure: micro,
    });

    assert.equal(ofRes.available, true);
    assert.equal(ofRes.bias, 'BULLISH');
    assert.ok(ofRes.score >= 60, `Expected strong bullish Order Flow score, got ${ofRes.score}`);
    assert.ok(ofRes.bars.length > 0);
    assert.ok(ofRes.imbalanceEvents.some((im) => im.side === 'AGGRESSIVE_BUY'));
    assert.ok(ofRes.volumeProfile !== null);
    assert.ok(ofRes.volumeProfile!.vah >= ofRes.volumeProfile!.poc);
    assert.ok(ofRes.volumeProfile!.poc >= ofRes.volumeProfile!.val);
    assert.equal(ofRes.book.bookBias, 'BID_HEAVY');
  });

  it('7. PlaybookDecisionEngine: synthesizes GREEN (aligned), YELLOW/CONFLICTING, and RED (low liquidity)', () => {
    const validPlan = makeMockPlan(1_735_000_900_000);

    const mockSmc = {
      symbol: 'ETHUSDT',
      primaryTimeframe: '15m',
      actionState: 'LONG CANDIDATE',
      intendedDirection: 'LONG',
      atr14: 1.5,
      orderBlock: { detected: true },
      fvg: { detected: true },
      signalDecision: { confidence: 82, tier: 'HIGH', reasons: [] },
      tradePlan: validPlan,
      tradePlans: { long: validPlan, short: null },
    } as unknown as SmcAnalysisResult;

    const alignedOf: OrderFlowAnalysis = {
      symbol: 'ETHUSDT',
      timeframe: '15m',
      available: true,
      takerDataAvailable: true,
      bias: 'BULLISH',
      score: 78,
      setupType: 'INITIATIVE_BREAKOUT',
      cvdDivergence: 'NONE',
      cvdChangeQuote: 5_000_000,
      latestDeltaQuote: 1_200_000,
      latestDeltaPct: 28,
      stackedInitiativeSide: 'BUY',
      stackedInitiativeCount: 2,
      bars: [],
      absorptionEvents: [],
      imbalanceEvents: [],
      volumeProfile: null,
      book: {
        available: true,
        obi50bpsPct: 32,
        obi100bpsPct: 25,
        bookBias: 'BID_HEAVY',
        nearestBidWall: null,
        nearestAskWall: null,
        summaryZh: '買盤偏重',
      },
      keySignalZh: '主動買盤推升',
      evidenceZh: ['主動買盤推升'],
      dataDisclosureZh: '測試資料',
    };

    const greenVerdict = evaluatePlaybookDecision({
      symbol: 'ETHUSDT',
      lastPrice: 100.5,
      smcAnalysis: mockSmc,
      orderFlow: alignedOf,
    });
    assert.equal(greenVerdict.trafficLight, 'GREEN');
    assert.equal(greenVerdict.confluence.status, 'ALIGNED');
    assert.ok(greenVerdict.grade === 'A+' || greenVerdict.grade === 'A');
    assert.ok(greenVerdict.executionPlan !== null);
    assert.equal(greenVerdict.executionPlan!.side, 'LONG');

    // Conflicting Order Flow must warn & avoid aggressive market chase
    const conflictVerdict = evaluatePlaybookDecision({
      symbol: 'ETHUSDT',
      lastPrice: 100.5,
      smcAnalysis: mockSmc,
      orderFlow: { ...alignedOf, bias: 'BEARISH', score: 25 },
    });
    assert.equal(conflictVerdict.confluence.status, 'CONFLICTING');
    assert.notEqual(conflictVerdict.orderType, 'MARKET_OR_TRIGGER');

    // Low liquidity forces RED
    const redVerdict = evaluatePlaybookDecision({
      symbol: 'ETHUSDT',
      lastPrice: 100.5,
      smcAnalysis: mockSmc,
      orderFlow: alignedOf,
      isLowLiquidity: true,
    });
    assert.equal(redVerdict.trafficLight, 'RED');
  });

  it('8. SignalOutcomeTracker: maxDrawdownR sorts closed trades chronologically by exitTime', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-mdd-test-'));
    try {
      const radarDb = new RadarDatabase(path.join(tmpDir, 'paper.sqlite'));
      const paperDb = new PaperMonitorDatabase(radarDb);
      const now = Date.now();
      const baseRecord = {
        monitorRunId: 'run-1',
        scanRunId: 'scan-1',
        databaseInstanceId: radarDb.databaseInstanceId,
        symbol: 'BTCUSDT',
        exchange: 'binance_usdm' as const,
        timeframe: '15m' as const,
        direction: 'LONG' as const,
        marketRadarCategory: '雷達多頭觀察' as const,
        smcEvaluationStatus: 'EVALUATED' as const,
        smcActionState: 'LONG CANDIDATE' as const,
        finalTradeSignal: '多頭交易候選' as const,
        ruleVersion: 'v1',
        snapshotAt: new Date(now - 60_000).toISOString(),
        evaluatedAt: new Date(now - 60_000).toISOString(),
        signalDetectedAt: new Date(now - 60_000).toISOString(),
        signalBarOpenTime: now - 960_000,
        signalBarCloseTime: now - 60_000,
        originalEntryWindowOpenTime: now - 60_000,
        originalEntryWindowCloseTime: now + 840_000,
        entryReferenceTime: new Date(now - 55_000).toISOString(),
        entryReferencePrice: 100,
        stopLoss: 95,
        takeProfit: 110,
        holdingTimeMs: 15_000,
        entryWindowStatus: 'DETECTED_BEFORE_NEXT_BAR_OPEN',
        statusReason: 'test',
        paperLedgerId: null,
        signalLatencyMs: 0,
        detectionLatencyMs: 0,
        source: 'Binance USDⓈ-M Futures REST (https://fapi.binance.com)',
        stale: false,
        fallback: false,
        missingData: [],
        waitReasons: [],
        evidences: [],
        isDemo: false,
        planVersion: 'tp-v1' as const,
      };

      // Chronological exits: T1 (+2R), T2 (-1R), T3 (-1R) => peak=2, trough=0 => MDD = 2.0R.
      // Inserted out-of-order relative to exitTime to verify exitTime chronological sorting.
      paperDb.insertTrackedSignalIfAbsent({
        ...baseRecord,
        signalId: 'sig-2',
        status: 'PAPER_CLOSED_LOSS',
        entryStatus: 'PAPER_CLOSED_LOSS',
        riskMultiple: -1,
        netR: -1,
        exitTime: new Date(now - 20_000).toISOString(),
        exitPrice: 95,
        createdAt: new Date(now - 50_000).toISOString(),
        updatedAt: new Date(now - 20_000).toISOString(),
      });
      paperDb.insertTrackedSignalIfAbsent({
        ...baseRecord,
        signalId: 'sig-1',
        status: 'PAPER_CLOSED_WIN',
        entryStatus: 'PAPER_CLOSED_WIN',
        riskMultiple: 2,
        netR: 2,
        exitTime: new Date(now - 30_000).toISOString(),
        exitPrice: 110,
        createdAt: new Date(now - 40_000).toISOString(),
        updatedAt: new Date(now - 30_000).toISOString(),
      });
      paperDb.insertTrackedSignalIfAbsent({
        ...baseRecord,
        signalId: 'sig-3',
        status: 'PAPER_CLOSED_LOSS',
        entryStatus: 'PAPER_CLOSED_LOSS',
        riskMultiple: -1,
        netR: -1,
        exitTime: new Date(now - 10_000).toISOString(),
        exitPrice: 95,
        createdAt: new Date(now - 30_000).toISOString(),
        updatedAt: new Date(now - 10_000).toISOString(),
      });

      const tracker = new SignalOutcomeTracker({ paperMonitorDb: paperDb });
      const report = tracker.buildWindowReport({
        exchange: 'binance_usdm',
        window: '24h',
        monitorRunId: 'run-1',
        scanRunId: 'scan-1',
        nowMs: now,
      });
      assert.equal(report.maxDrawdownR, 2);
      radarDb.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('9. SQLite Checkpoints: PaperMonitorDatabase preserves tp-v1 columns & RadarDatabase preserves exitReason', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-ckpt-test-'));
    try {
      const dbPath = path.join(tmpDir, 'radar.sqlite');
      const radarDb = new RadarDatabase(dbPath);
      const paperDb = new PaperMonitorDatabase(radarDb);
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      paperDb.insertTrackedSignalIfAbsent({
        signalId: 'sig-tpv1',
        monitorRunId: 'run-ckpt',
        scanRunId: 'scan-ckpt',
        databaseInstanceId: radarDb.databaseInstanceId,
        symbol: 'ETHUSDT',
        exchange: 'binance_usdm',
        timeframe: '15m',
        direction: 'LONG',
        marketRadarCategory: '雷達多頭觀察',
        smcEvaluationStatus: 'EVALUATED',
        smcActionState: 'LONG CANDIDATE',
        finalTradeSignal: '多頭交易候選',
        ruleVersion: 'v1',
        snapshotAt: nowIso,
        evaluatedAt: nowIso,
        signalDetectedAt: nowIso,
        signalBarOpenTime: nowMs - 900_000,
        signalBarCloseTime: nowMs,
        originalEntryWindowOpenTime: nowMs,
        originalEntryWindowCloseTime: nowMs + 900_000,
        entryReferenceTime: nowIso,
        entryReferencePrice: 100,
        stopLoss: 95,
        takeProfit: 110,
        exitTime: nowIso,
        exitPrice: 110,
        holdingTimeMs: 60_000,
        status: 'PAPER_CLOSED_WIN',
        entryStatus: 'PAPER_CLOSED_WIN',
        entryWindowStatus: 'DETECTED_BEFORE_NEXT_BAR_OPEN',
        statusReason: 'tp-v1 checkpoint test',
        paperLedgerId: null,
        riskMultiple: 2.1,
        planVersion: 'tp-v1',
        tradePlanJson: JSON.stringify({ planVersion: 'tp-v1', side: 'LONG' }),
        netR: 1.98,
        fillStatus: 'FILLED',
        mfeR: 2.35,
        maeR: 0.42,
        reachedSkippedLevel: true,
        signalLatencyMs: 0,
        detectionLatencyMs: 0,
        source: 'Binance USDⓈ-M Futures REST (https://fapi.binance.com)',
        stale: false,
        fallback: false,
        missingData: [],
        waitReasons: [],
        evidences: [],
        isDemo: false,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      paperDb.flushCheckpointToDisk();

      const created = radarDb.addPaperLedgerEntry({
        symbol: 'BTCUSDT',
        exchange: 'binance_usdm',
        timeframe: '15m',
        side: 'LONG',
        category: '多頭候選',
        actionState: 'LONG CANDIDATE',
        strategyTrack: 'FORMAL_SMC_MARKET',
        entryPrice: 100,
        invalidationPrice: 95,
        targetPrice: 110,
        ruleVersion: SMC_RULE_VERSION,
        evidences: ['checkpoint test'],
        notes: 'checkpoint test',
        provenance: {
          source: 'Binance USDⓈ-M Futures REST (https://fapi.binance.com)',
          fetchedAt: nowIso,
          stale: false,
          fallback: false,
          missingData: [],
          isDemo: false,
        },
      });
      radarDb.closePaperLedgerEntry(created.id, 110, 'TP1_HIT_VERIFIED', {
        closeKind: 'TP',
      });
      radarDb.close();

      // Wipe primary DB files so constructors restore purely from JSON checkpoints
      fs.rmSync(dbPath, { force: true });
      fs.rmSync(`${dbPath}-wal`, { force: true });
      fs.rmSync(`${dbPath}-shm`, { force: true });

      const restoredRadarDb = new RadarDatabase(dbPath);
      const restoredPaperDb = new PaperMonitorDatabase(restoredRadarDb);

      const restoredSig = restoredPaperDb.getTrackedSignalById('sig-tpv1');
      assert.ok(restoredSig, 'Tracked signal should restore from checkpoint');
      assert.equal(restoredSig.planVersion, 'tp-v1');
      assert.equal(restoredSig.netR, 1.98);
      assert.equal(restoredSig.fillStatus, 'FILLED');
      assert.equal(restoredSig.mfeR, 2.35);
      assert.equal(restoredSig.maeR, 0.42);
      assert.equal(restoredSig.reachedSkippedLevel, true);
      assert.ok(restoredSig.tradePlanJson?.includes('tp-v1'));

      const restoredLedger = restoredRadarDb.getPaperLedgerEntryById(created.id);
      assert.ok(restoredLedger, 'Paper ledger entry should restore from checkpoint');
      assert.equal(restoredLedger.exitReason, 'TP1');

      restoredRadarDb.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('10. API Integration: /api/scan, /api/symbol, /api/explain Co-Pilot, RADAR_ADMIN_API_KEY & /api 404', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-hardening-api-'));
    const prevKey = process.env.RADAR_ADMIN_API_KEY;
    process.env.RADAR_ADMIN_API_KEY = 'test-secret-admin-key';
    let server: http.Server | null = null;
    let app: Awaited<ReturnType<typeof createApp>> | null = null;
    try {
      app = await createApp({
        skipViteMiddleware: true,
        customDbPath: path.join(tmpDir, 'api.sqlite'),
      });
      server = http.createServer(app);
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      // 10a. Unauthenticated mutating route returns 401
      const unauthRes = await fetch(`${baseUrl}/api/paper-ledger`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: 'BTCUSDT', side: 'LONG', entryPrice: 100 }),
      });
      assert.equal(unauthRes.status, 401);

      // 10b. Authenticated mutating route succeeds
      const authRes = await fetch(`${baseUrl}/api/paper-ledger`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-secret-admin-key',
        },
        body: JSON.stringify({
          symbol: 'BTCUSDT',
          exchange: 'binance_usdm',
          timeframe: '15m',
          side: 'LONG',
          category: '多頭候選',
          actionState: 'LONG CANDIDATE',
          entryPrice: 100,
          invalidationPrice: 95,
          targetPrice: 110,
          evidences: ['api auth test'],
          provenance: {
            source: 'Demo Mode',
            fetchedAt: new Date().toISOString(),
            stale: false,
            fallback: false,
            missingData: [],
            isDemo: true,
          },
        }),
      });
      assert.ok(
        authRes.status === 200 || authRes.status === 201,
        `Expected 200/201 for authenticated POST /api/paper-ledger, got ${authRes.status}`
      );

      // 10c. GET /api/scan?mode=demo returns playbookDecision
      const scanRes = await fetch(`${baseUrl}/api/scan?mode=demo&exchange=binance_usdm`);
      assert.equal(scanRes.status, 200);
      const scanJson = (await scanRes.json()) as MarketScanResponse;
      assert.ok(scanJson.candidates.length > 0);
      assert.ok(scanJson.candidates[0].playbookDecision !== undefined);

      // 10d. GET /api/symbol/BTCUSDT?mode=demo returns ifvgAnalysis, orderFlowAnalysis, playbookDecision
      const symRes = await fetch(`${baseUrl}/api/symbol/BTCUSDT?mode=demo&exchange=binance_usdm&timeframe=15m`);
      assert.equal(symRes.status, 200);
      const symJson = (await symRes.json()) as SymbolDetailResponse;
      assert.ok(symJson.ifvgAnalysis !== undefined);
      assert.ok(symJson.ictAnalysis !== undefined);
      assert.ok(symJson.orderFlowAnalysis !== undefined);
      assert.ok(symJson.playbookDecision !== undefined);

      // 10e. POST /api/explain returns decisive Co-Pilot fields
      const explainRes = await fetch(`${baseUrl}/api/explain`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': 'test-secret-admin-key',
        },
        body: JSON.stringify({
          symbol: 'BTCUSDT',
          exchange: 'binance_usdm',
          timeframe: '15m',
          candidate: symJson.candidate,
          smcAnalysis: symJson.smcAnalysis,
          ifvgAnalysis: symJson.ifvgAnalysis,
          ictAnalysis: symJson.ictAnalysis,
          orderFlowAnalysis: symJson.orderFlowAnalysis,
          playbookDecision: symJson.playbookDecision,
        }),
      });
      assert.equal(explainRes.status, 200);
      const explainJson = (await explainRes.json()) as GeminiExplainResponse;
      assert.ok(explainJson.stance, 'Expected decisive stance');
      assert.ok(explainJson.orderTypeRecommendation, 'Expected orderTypeRecommendation');
      assert.ok(explainJson.timingVerdictZh && explainJson.timingVerdictZh.length > 0);
      assert.ok(explainJson.actionablePlanZh && explainJson.actionablePlanZh.length > 0);
      assert.equal(explainJson.guardrails.containsGuaranteeLanguage, false);

      // 10f. Unknown /api route returns JSON 404
      const notFoundRes = await fetch(`${baseUrl}/api/definitely-does-not-exist`);
      assert.equal(notFoundRes.status, 404);
      const notFoundJson = (await notFoundRes.json()) as { error?: string };
      assert.ok(notFoundJson.error);
    } finally {
      if (prevKey === undefined) {
        delete process.env.RADAR_ADMIN_API_KEY;
      } else {
        process.env.RADAR_ADMIN_API_KEY = prevKey;
      }
      if (server) {
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      const radarDb = app?.locals?.radarDb as { close?: () => void } | undefined;
      try {
        radarDb?.close?.();
      } catch {
        // Windows may keep SQLite handles until the DB is closed.
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('11. IctEngine: detects London Silver Bullet Killzone, Asian Range, Bullish PO3 Judas Swing & ICT_PO3_KILLZONE playbook', () => {
    const dayStart = Date.UTC(2026, 9, 15, 0, 0, 0);
    const bars: Kline[] = [];
    // 28 bars covering UTC 00:00 -> 06:45 (Asian Range 100.0 – 102.0, Midnight Open = 101.2)
    for (let i = 0; i < 28; i++) {
      const openTime = dayStart + i * 900_000;
      const open = i === 0 ? 101.2 : i % 2 === 0 ? 100.6 : 101.3;
      const close = i % 2 === 0 ? 101.3 : 100.7;
      bars.push({
        openTime,
        open,
        high: i === 10 || i === 20 ? 102.0 : 101.6,
        low: i === 5 ? 100.0 : 100.4,
        close,
        volume: 100,
        quoteVolume: 10_100,
        closeTime: openTime + 900_000 - 1,
        isClosed: true,
      });
    }
    // UTC 07:00 (London Killzone + Silver Bullet): Judas Swing sweeps below Asian Low (100.0) to 99.1
    bars.push({
      openTime: dayStart + 28 * 900_000,
      open: 100.4,
      high: 100.5,
      low: 99.1,
      close: 99.5,
      volume: 250,
      quoteVolume: 25_000,
      closeTime: dayStart + 29 * 900_000 - 1,
      isClosed: true,
    });
    // UTC 07:15 (London Silver Bullet): Reclaims above Asian Low (100.0) while still in Discount below Midnight Open (101.2)
    bars.push({
      openTime: dayStart + 29 * 900_000,
      open: 99.5,
      high: 100.8,
      low: 99.4,
      close: 100.6,
      volume: 320,
      quoteVolume: 32_200,
      closeTime: dayStart + 30 * 900_000 - 1,
      isClosed: true,
    });

    const ict = analyzeIctConcepts({
      symbol: 'ETHUSDT',
      timeframe: '15m',
      klines: bars,
      atr14: 0.7,
    });

    assert.equal(ict.available, true);
    assert.equal(ict.killzone, 'LONDON_KILLZONE');
    assert.equal(ict.silverBullet, 'LONDON_SB');
    assert.equal(ict.inKillzone, true);
    assert.ok(ict.asianRange !== null);
    assert.equal(ict.asianRange!.low, 100);
    assert.equal(ict.asianRange!.high, 102);
    assert.equal(ict.judasSwing.detected, true);
    assert.equal(ict.judasSwing.direction, 'BULL_REVERSAL');
    assert.equal(ict.bias, 'BULLISH');
    assert.equal(ict.setupType, 'PO3_JUDAS_REVERSAL');
    assert.ok(ict.score >= 52);

    const decision = evaluatePlaybookDecision({
      symbol: 'ETHUSDT',
      lastPrice: 100.6,
      ictAnalysis: ict,
    });
    assert.ok(decision.activePlaybooks.includes('ICT_PO3_KILLZONE'));
    assert.equal(decision.side, 'LONG');
  });

  it('12. PlaybookBacktestEvaluator: aggregateClosedHtfKlines strictly excludes partially formed HTF bars (zero lookahead)', () => {
    const start = Date.UTC(2026, 9, 15, 0, 0, 0);
    // 6 consecutive 15m bars = 1 full 1h bar (00:00-00:59:59) + 2 partial bars of hour 01:00
    const bars15m: Kline[] = Array.from({ length: 6 }, (_, i) => ({
      openTime: start + i * 900_000,
      open: 100 + i,
      high: 102 + i,
      low: 99 + i,
      close: 101 + i,
      volume: 10,
      quoteVolume: 1000,
      closeTime: start + (i + 1) * 900_000 - 1,
      isClosed: true,
    }));

    const cutoff = bars15m[5].closeTime; // 01:29:59.999 -> hour 01:00 is NOT closed yet!
    const h1 = aggregateClosedHtfKlines(bars15m, 3_600_000, cutoff);
    assert.equal(h1.length, 1, 'Must emit ONLY the fully closed 00:00–00:59 1h bar and drop partial 01:00 bar');
    assert.equal(h1[0].openTime, start);
    assert.equal(h1[0].open, 100);
    assert.equal(h1[0].close, 104); // bar index 3 close
    assert.equal(h1[0].volume, 40);
  });

  it('13. PlaybookDecisionEngine: enforces 4h HTF trend even when 1h/4h MTF dominantDirection is CONFLICT', () => {
    const validPlan = makeMockPlan(1_735_000_900_000);
    const conflictBear4hSmc = {
      symbol: 'BTCUSDT',
      primaryTimeframe: '1h',
      actionState: 'LONG CANDIDATE',
      intendedDirection: 'LONG',
      atr14: 1.5,
      orderBlock: { detected: true },
      fvg: { detected: true },
      signalDecision: { confidence: 82, tier: 'HIGH', reasons: [] },
      tradePlan: validPlan,
      tradePlans: { long: validPlan, short: null },
      mtfAlignment: {
        aligned: false,
        dominantDirection: 'CONFLICT',
        byTimeframe: { '15m': 'MISSING', '1h': 'BULL', '4h': 'BEAR', '1d': 'MISSING' },
        description: '1h BULL vs 4h BEAR conflict',
      },
    } as unknown as SmcAnalysisResult;

    const alignedBullOf = {
      symbol: 'BTCUSDT',
      timeframe: '1h',
      available: true,
      takerDataAvailable: true,
      bias: 'BULLISH',
      score: 72,
      setupType: 'INITIATIVE_IMBALANCE',
      keySignalZh: '買盤主動推升',
      bars: [],
      imbalanceEvents: [],
      absorptionEvents: [],
      cvdDivergence: null,
      volumeProfile: null,
      book: { available: false, bookBias: 'NEUTRAL', nearestBidWall: null, nearestAskWall: null },
    } as unknown as OrderFlowAnalysis;

    const decision = evaluatePlaybookDecision({
      symbol: 'BTCUSDT',
      lastPrice: 100.2,
      smcAnalysis: conflictBear4hSmc,
      orderFlow: alignedBullOf,
    });
    assert.equal(decision.side, 'LONG');
    assert.equal(
      decision.trafficLight,
      'YELLOW',
      'Counter-4h LONG must stay YELLOW even when dominantDirection is CONFLICT and Order Flow is BULLISH'
    );
    assert.ok(decision.conflictWarningZh?.includes('4h'));
  });

  it('14. PlaybookDecisionEngine: standalone ICT stays YELLOW while IFVG + ICT confluence prioritizes IFVG and earns GREEN', () => {
    const bullSmc = {
      symbol: 'ETHUSDT',
      primaryTimeframe: '1h',
      actionState: 'WATCH',
      intendedDirection: 'LONG',
      atr14: 1.5,
      mtfAlignment: {
        aligned: true,
        dominantDirection: 'BULL',
        byTimeframe: { '15m': 'MISSING', '1h': 'BULL', '4h': 'BULL', '1d': 'MISSING' },
        description: '1h + 4h BULL',
      },
    } as unknown as SmcAnalysisResult;

    const bullOf = {
      symbol: 'ETHUSDT',
      timeframe: '1h',
      available: true,
      takerDataAvailable: true,
      bias: 'BULLISH',
      score: 30, // aligned bias, below standalone OF playbook threshold
      setupType: 'NONE',
      keySignalZh: '偏多訂單流',
      bars: [],
      imbalanceEvents: [],
      absorptionEvents: [],
      cvdDivergence: null,
      volumeProfile: null,
      book: { available: false, bookBias: 'NEUTRAL', nearestBidWall: null, nearestAskWall: null },
    } as unknown as OrderFlowAnalysis;

    const bullIct = {
      symbol: 'ETHUSDT',
      timeframe: '1h',
      available: true,
      bias: 'BULLISH',
      score: 76,
      setupType: 'PO3_JUDAS_REVERSAL',
      killzone: 'LONDON_KILLZONE',
      killzoneLabelZh: '倫敦盤',
      inKillzone: true,
      silverBullet: 'NONE',
      silverBulletLabelZh: '非時窗',
      amdPhase: 'MANIPULATION_SWEEP_LOW',
      amdLabelZh: '掃低收回',
      midnightOpen: 101,
      priceVsMidnightOpen: 'DISCOUNT_BELOW_MO',
      asianRange: null,
      pdh: 108,
      pdl: 98,
      judasSwing: {
        detected: true,
        direction: 'BULL_REVERSAL',
        sweptLevelType: 'ASIAN_LOW',
        sweptLevelPrice: 99.5,
        sweepExtremePrice: 98.8,
        sweepBarTime: 1_735_000_000_000,
        reclaimed: true,
        ageBars: 2,
        summaryZh: '掃低收回',
      },
      breakerBlocks: [],
      primaryBreaker: null,
      liquidityDraws: [],
      primaryDraw: null,
      oteAligned: false,
      ifvgOrFvgAligned: false,
      headlineZh: 'ICT 多頭誘導',
      evidenceZh: [],
      evaluatedAt: new Date().toISOString(),
    } as unknown as import('../src/types/market.ts').IctAnalysis;

    const standaloneIctDecision = evaluatePlaybookDecision({
      symbol: 'ETHUSDT',
      lastPrice: 100.5,
      smcAnalysis: bullSmc,
      ictAnalysis: bullIct,
      orderFlow: bullOf,
    });
    assert.equal(standaloneIctDecision.primaryPlaybook, 'ICT_PO3_KILLZONE');
    assert.equal(standaloneIctDecision.trafficLight, 'YELLOW', 'Standalone ICT without IFVG/SMC/OF trigger must stay YELLOW');

    const withIfvgDecision = evaluatePlaybookDecision({
      symbol: 'ETHUSDT',
      lastPrice: 100.5,
      smcAnalysis: bullSmc,
      ictAnalysis: bullIct,
      orderFlow: bullOf,
      ifvgAnalysis: {
        detected: true,
        bullishCount: 1,
        bearishCount: 0,
        activeZones: [],
        primaryZone: {
          direction: 'BULL_IFVG',
          originalFvgDirection: 'BEAR_FVG',
          low: 99.6,
          high: 100.8,
          midpoint: 100.2,
          gapAtrRatio: 0.8,
          originTime: 1_734_990_000_000,
          invertedTime: 1_735_000_000_000,
          invertedBarIndex: 10,
          ageBars: 2,
          retested: true,
          invalidated: false,
          distancePct: 0.3,
        },
        summaryZh: '多頭 IFVG 回測有效',
      },
    });
    assert.equal(withIfvgDecision.primaryPlaybook, 'SMC_IFVG', 'IFVG should lead execution over ICT when both are active');
    assert.equal(withIfvgDecision.trafficLight, 'GREEN', 'Aligned 4h + IFVG + ICT + Order Flow should earn GREEN');
  });

  it('15. TradePlan: two-leg Partial TP locks 50% at TP1, arms breakeven on next bar, and settles remaining 50% at BE or TP2', () => {
    const basePlan = makeMockPlan(1_735_000_000_000);
    const partialPlan = {
      ...basePlan,
      entry: { ...basePlan.entry, price: 100 },
      stop: { ...basePlan.stop, price: 98, anchorPrice: 98 },
      breakeven: { triggerR: 1.35, price: 100.05, coversPct: 0.05 },
      targets: [
        {
          label: 'TP1' as const,
          price: 102.5, // +1.25R
          source: 'SWING' as const,
          sourceRef: 'PARTIAL_1',
          rr: 1.25,
          netRr: 1.17,
          closePct: 50,
          displayOnly: false,
        },
        {
          label: 'TP2' as const,
          price: 105.2, // +2.6R
          source: 'SWING' as const,
          sourceRef: 'RUNNER_2',
          rr: 2.6,
          netRr: 2.52,
          closePct: 50,
          displayOnly: false,
        },
      ],
    };

    const t0 = 1_735_000_000_000;
    const barsBe: Kline[] = [
      // Bar 0: fills limit at 100 (low 99.5, close 100.5)
      { openTime: t0 + 1000, open: 100.4, high: 100.8, low: 99.5, close: 100.5, volume: 10, quoteVolume: 1000, closeTime: t0 + 900_000, isClosed: true },
      // Bar 1: hits TP1 (102.5) -> locks 50% at +1.25R and arms BE for next bar
      { openTime: t0 + 900_001, open: 100.5, high: 103.0, low: 100.3, close: 102.2, volume: 10, quoteVolume: 1000, closeTime: t0 + 1_800_000, isClosed: true },
      // Bar 2: reverses back to breakeven (100.05) -> remaining 50% exits at BE, total trade is still a clear net win (~+0.55R)
      { openTime: t0 + 1_800_001, open: 102.0, high: 102.1, low: 99.8, close: 100.0, volume: 10, quoteVolume: 1000, closeTime: t0 + 2_700_000, isClosed: true },
    ];

    const out = simulateTradePlan(partialPlan, barsBe);
    assert.equal(out.filled, true);
    assert.equal(out.status, 'CLOSED_WIN');
    assert.equal(out.exitReason, 'TP1');
    assert.ok(out.netR > 0.4 && out.netR < 0.75, `Expected ~+0.55R blended netR after 50% TP1 + 50% BE, got ${out.netR}`);
  });

  it('16. PortfolioRiskGuard: enforces MaxConcurrent, MaxSameSide, DailyLossLimit, and LowProfitPairs lock', () => {
    const guard = new PortfolioRiskGuard({
      maxConcurrentPositions: 3,
      maxSameSidePositions: 2,
      dailyLossLimitR: -2.5,
      lowProfitPairWindowTrades: 3,
      lowProfitPairMinNetR: -2.5,
      lowProfitPairLockHours: 48,
      pairLossCooldownHours: 2,
    });
    const t0 = Date.UTC(2026, 5, 1, 0, 0, 0);
    const H = 3_600_000;

    // Open 2 LONGs -> 3rd LONG blocked by MAX_SAME_SIDE_POSITIONS
    assert.equal(guard.canOpenPosition('BTCUSDT', 'LONG', t0).allowed, true);
    guard.registerOpenPosition({ id: '1', symbol: 'BTCUSDT', side: 'LONG', entryTimeMs: t0, exitTimeMs: t0 + 5 * H });
    assert.equal(guard.canOpenPosition('ETHUSDT', 'LONG', t0 + 1000).allowed, true);
    guard.registerOpenPosition({ id: '2', symbol: 'ETHUSDT', side: 'LONG', entryTimeMs: t0 + 1000, exitTimeMs: t0 + 5 * H });

    const blockSameSide = guard.canOpenPosition('SOLUSDT', 'LONG', t0 + 2000);
    assert.equal(blockSameSide.allowed, false);
    assert.equal(blockSameSide.reason, 'MAX_SAME_SIDE_POSITIONS');

    // A SHORT is still allowed (2 + 1 = 3 maxConcurrent)
    assert.equal(guard.canOpenPosition('SOLUSDT', 'SHORT', t0 + 3000).allowed, true);
    guard.registerOpenPosition({ id: '3', symbol: 'SOLUSDT', side: 'SHORT', entryTimeMs: t0 + 3000, exitTimeMs: t0 + 5 * H });

    // 4th position blocked by MAX_CONCURRENT_POSITIONS
    const blockMaxConc = guard.canOpenPosition('BNBUSDT', 'SHORT', t0 + 4000);
    assert.equal(blockMaxConc.allowed, false);
    assert.equal(blockMaxConc.reason, 'MAX_CONCURRENT_POSITIONS');

    // Record 3 losses on DOGEUSDT totaling -3.0R -> triggers LowProfitPairs lock AND daily loss limit
    guard.recordClosedTrade({ symbol: 'DOGEUSDT', side: 'LONG', exitTimeMs: t0 + 6 * H, netR: -1.0, isLoss: true });
    guard.recordClosedTrade({ symbol: 'DOGEUSDT', side: 'LONG', exitTimeMs: t0 + 7 * H, netR: -1.0, isLoss: true });
    guard.recordClosedTrade({ symbol: 'DOGEUSDT', side: 'LONG', exitTimeMs: t0 + 8 * H, netR: -1.0, isLoss: true });

    const blockDaily = guard.canOpenPosition('BTCUSDT', 'LONG', t0 + 9 * H);
    assert.equal(blockDaily.allowed, false);
    assert.equal(blockDaily.reason, 'DAILY_LOSS_LIMIT');

    // Next UTC day: BTCUSDT is allowed again, but DOGEUSDT is still locked for 48h by LowProfitPairs
    const nextDay = t0 + 26 * H;
    assert.equal(guard.canOpenPosition('BTCUSDT', 'LONG', nextDay).allowed, true);
    const blockLowProfit = guard.canOpenPosition('DOGEUSDT', 'LONG', nextDay);
    assert.equal(blockLowProfit.allowed, false);
    assert.equal(blockLowProfit.reason, 'LOW_PROFIT_PAIR_LOCKED');
  });

  it('17. PlaybookDecisionEngine: enforces Relative Strength vs BTC and L2-book guard on mid-cap altcoins', () => {
    const altSmc = {
      symbol: 'LINKUSDT',
      primaryTimeframe: '1h',
      actionState: 'WATCH',
      intendedDirection: 'LONG',
      atr14: 0.3,
      mtfAlignment: {
        aligned: true,
        dominantDirection: 'BULL',
        byTimeframe: { '15m': 'MISSING', '1h': 'BULL', '4h': 'BULL', '1d': 'MISSING' },
        description: '1h + 4h BULL',
      },
    } as unknown as SmcAnalysisResult;

    const altOfNoL2 = {
      symbol: 'LINKUSDT',
      timeframe: '1h',
      available: true,
      takerDataAvailable: true,
      bias: 'BULLISH',
      score: 68,
      setupType: 'INITIATIVE_IMBALANCE',
      keySignalZh: '買盤主動推升',
      bars: [],
      imbalanceEvents: [],
      absorptionEvents: [],
      cvdDivergence: null,
      volumeProfile: null,
      book: { available: false, bookBias: 'NEUTRAL', nearestBidWall: null, nearestAskWall: null },
    } as unknown as OrderFlowAnalysis;

    const altIfvg = {
      detected: true,
      bullishCount: 1,
      bearishCount: 0,
      activeZones: [],
      primaryZone: {
        direction: 'BULL_IFVG' as const,
        originalFvgDirection: 'BEAR_FVG' as const,
        low: 19.6,
        high: 20.1,
        midpoint: 19.85,
        gapAtrRatio: 0.9,
        originTime: 1_734_990_000_000,
        invertedTime: 1_735_000_000_000,
        invertedBarIndex: 10,
        ageBars: 2,
        retested: true,
        invalidated: false,
        distancePct: 0.4,
      },
      summaryZh: '多頭 IFVG 回測有效',
    };

    // 1) Altcoin LONG with negative RS vs BTC (-2.5%) -> downgraded to YELLOW
    const weakAlt = evaluatePlaybookDecision({
      symbol: 'LINKUSDT',
      lastPrice: 19.95,
      smcAnalysis: altSmc,
      ifvgAnalysis: altIfvg,
      orderFlow: altOfNoL2,
      btcHtfBias: 'BULL',
      relativeBtcStrengthPct: -2.5,
    });
    assert.equal(weakAlt.trafficLight, 'YELLOW', 'Altcoin LONG underperforming BTC must stay YELLOW');

    // 2) Altcoin LONG with positive RS vs BTC (+3.2%) + IFVG -> earns GREEN
    const strongAlt = evaluatePlaybookDecision({
      symbol: 'LINKUSDT',
      lastPrice: 19.95,
      smcAnalysis: altSmc,
      ifvgAnalysis: altIfvg,
      orderFlow: altOfNoL2,
      btcHtfBias: 'BULL',
      relativeBtcStrengthPct: 3.2,
    });
    assert.equal(strongAlt.primaryPlaybook, 'SMC_IFVG');
    assert.equal(strongAlt.trafficLight, 'GREEN', 'Altcoin LONG outperforming BTC with IFVG + aligned OF should earn GREEN');

    // 3) Altcoin standalone ORDER_FLOW_SETUP without L2 book -> stays YELLOW
    const noL2OfOnly = evaluatePlaybookDecision({
      symbol: 'LINKUSDT',
      lastPrice: 19.95,
      smcAnalysis: altSmc,
      orderFlow: altOfNoL2,
      btcHtfBias: 'BULL',
      relativeBtcStrengthPct: 3.2,
    });
    assert.equal(noL2OfOnly.primaryPlaybook, 'ORDER_FLOW_SETUP');
    assert.equal(noL2OfOnly.trafficLight, 'YELLOW', 'Standalone altcoin OrderFlow without live L2 book must stay YELLOW');
  });

  it('18. OrderExecutionEngine: hard-locks LIVE, validates brackets, enforces idempotency, semi-auto confirm, kill-switch & reconciliation', async () => {
    const oms = new OrderExecutionEngine({ mode: 'LIVE_ENABLED' });
    assert.equal(oms.getStatus().mode, 'PAPER_ONLY', 'LIVE_ENABLED must fall back to PAPER_ONLY without env unlock & live adapter');
    assert.equal(oms.setMode('LIVE_ENABLED').ok, false, 'setMode(LIVE_ENABLED) must be rejected while locked');

    // Invalid bracket (SL above entry for LONG) -> REJECTED
    const bad = await oms.submitOrderIntent({
      symbol: 'BTCUSDT',
      side: 'LONG',
      entryPrice: 70000,
      stopLoss: 71000,
      tp1: 72000,
    });
    assert.equal(bad.status, 'REJECTED');
    assert.equal(bad.blockReason, 'INVALID_BRACKET');

    // Switch to SEMI_AUTO_CONFIRM -> holds in AWAITING_CONFIRMATION + idempotent
    assert.equal(oms.setMode('SEMI_AUTO_CONFIRM').ok, true);
    const ord1 = await oms.submitOrderIntent({
      clientOrderId: 'idem-btc-1',
      symbol: 'BTCUSDT',
      side: 'LONG',
      entryPrice: 70000,
      stopLoss: 69000,
      tp1: 71250,
      tp2: 72800,
      orderType: 'LIMIT',
    });
    assert.equal(ord1.status, 'AWAITING_CONFIRMATION');
    assert.equal(ord1.bracket.tp1ClosePct, 50);
    assert.equal(ord1.bracket.tp2ClosePct, 50);

    const dup = await oms.submitOrderIntent({
      clientOrderId: 'idem-btc-1',
      symbol: 'BTCUSDT',
      side: 'LONG',
      entryPrice: 70000,
      stopLoss: 69000,
      tp1: 71250,
      tp2: 72800,
    });
    assert.equal(dup.id, ord1.id, 'Duplicate clientOrderId must return existing order');

    // Confirm order -> syncs hard stop on adapter + healthy reconciliation
    const confirmed = await oms.confirmOrder(ord1.id);
    assert.equal(confirmed?.status, 'OPEN');
    assert.equal(confirmed?.bracket.hardStopSyncedOnExchange, true);

    const rec = await oms.reconcileWithExchange();
    assert.equal(rec.healthy, true);
    assert.equal(rec.localOpenCount, 1);
    assert.equal(rec.exchangeOpenCount, 1);

    // Engage Kill-Switch -> cancels open order and blocks new orders
    const ks = await oms.engageKillSwitch('Unit test emergency');
    assert.equal(ks.canceledCount, 1);
    const blocked = await oms.submitOrderIntent({
      clientOrderId: 'after-ks',
      symbol: 'ETHUSDT',
      side: 'LONG',
      entryPrice: 2000,
      stopLoss: 1950,
      tp1: 2100,
    });
    assert.equal(blocked.status, 'BLOCKED_BY_RISK_GUARD');
    assert.equal(blocked.blockReason, 'KILL_SWITCH_ACTIVE');
  });

  it('19. API Integration: /api/oms/* endpoints enforce PAPER_ONLY lock, semi-auto confirm, reconcile, and admin key', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-oms-api-'));
    const prevKey = process.env.RADAR_ADMIN_API_KEY;
    process.env.RADAR_ADMIN_API_KEY = 'oms-secret-key';
    const app = await createApp({
      skipViteMiddleware: true,
      customDbPath: path.join(tmpDir, 'oms.sqlite'),
    });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      // GET status is public & defaults to PAPER_ONLY
      const stRes = await fetch(`${base}/api/oms/status`);
      assert.equal(stRes.status, 200);
      const stJson = (await stRes.json()) as { mode: string; liveExecutionUnlocked: boolean };
      assert.equal(stJson.mode, 'PAPER_ONLY');
      assert.equal(stJson.liveExecutionUnlocked, false);

      // Unauthenticated mutation -> 401
      const unauth = await fetch(`${base}/api/oms/mode`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'SEMI_AUTO_CONFIRM' }),
      });
      assert.equal(unauth.status, 401);

      const authHeaders = {
        'Content-Type': 'application/json',
        'x-api-key': 'oms-secret-key',
      };

      // LIVE_ENABLED -> 403 locked
      const liveAttempt = await fetch(`${base}/api/oms/mode`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ mode: 'LIVE_ENABLED' }),
      });
      assert.equal(liveAttempt.status, 403);

      // Switch to SEMI_AUTO_CONFIRM -> submit -> confirm -> reconcile
      const modeOk = await fetch(`${base}/api/oms/mode`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ mode: 'SEMI_AUTO_CONFIRM' }),
      });
      assert.equal(modeOk.status, 200);

      const subRes = await fetch(`${base}/api/oms/submit`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          symbol: 'SOLUSDT',
          side: 'LONG',
          entryPrice: 100,
          stopLoss: 98,
          tp1: 102.5,
          tp2: 105.5,
        }),
      });
      assert.equal(subRes.status, 200);
      const subJson = (await subRes.json()) as { order: { id: string; status: string } };
      assert.equal(subJson.order.status, 'AWAITING_CONFIRMATION');

      const confRes = await fetch(`${base}/api/oms/orders/${subJson.order.id}/confirm`, {
        method: 'POST',
        headers: authHeaders,
      });
      assert.equal(confRes.status, 200);
      const confJson = (await confRes.json()) as { order: { status: string; bracket: { hardStopSyncedOnExchange: boolean } } };
      assert.equal(confJson.order.status, 'OPEN');
      assert.equal(confJson.order.bracket.hardStopSyncedOnExchange, true);

      const recRes = await fetch(`${base}/api/oms/reconcile`, {
        method: 'POST',
        headers: authHeaders,
      });
      assert.equal(recRes.status, 200);
      const recJson = (await recRes.json()) as { report: { healthy: boolean } };
      assert.equal(recJson.report.healthy, true);

      const closeRes = await fetch(`${base}/api/oms/orders/${subJson.order.id}/close`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ exitPrice: 102.5 }),
      });
      assert.equal(closeRes.status, 200);
      const closeJson = (await closeRes.json()) as {
        order?: { realizedNetR?: number; createdAtMs?: number; closedAtMs?: number };
      };
      const expected = calculateTradeTradingCosts({
        direction: 'LONG',
        entryPrice: 100,
        invalidationPrice: 98,
        exitPrice: 102.5,
        entryTimeMs: closeJson.order?.createdAtMs ?? Date.now(),
        exitTimeMs: closeJson.order?.closedAtMs ?? Date.now(),
        entryOrderType: 'LIMIT',
        symbol: 'SOLUSDT',
      });
      assert.equal(
        closeJson.order?.realizedNetR,
        Number(expected.netRMultiple.toFixed(2))
      );
    } finally {
      if (prevKey === undefined) delete process.env.RADAR_ADMIN_API_KEY;
      else process.env.RADAR_ADMIN_API_KEY = prevKey;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      const radarDb = app?.locals?.radarDb as { close?: () => void } | undefined;
      try {
        radarDb?.close?.();
      } catch {
        // Windows may keep SQLite handles until the DB is closed.
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('19. paper-monitor status/report honor exchange query and reject demo without faking data', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-pm-exchange-'));
    let server: http.Server | null = null;
    let app: Awaited<ReturnType<typeof createApp>> | null = null;
    try {
      app = await createApp({
        skipViteMiddleware: true,
        customDbPath: path.join(tmpDir, 'api.sqlite'),
      });
      server = http.createServer(app);
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      const bingxStatus = await fetch(
        `${baseUrl}/api/paper-monitor/status?exchange=bingx_swap`
      );
      assert.equal(bingxStatus.status, 200);
      const bingxJson = (await bingxStatus.json()) as {
        exchange: string;
        isDemo?: boolean;
        fallback?: boolean;
      };
      assert.equal(bingxJson.exchange, 'bingx_swap');

      const bingxReport = await fetch(
        `${baseUrl}/api/paper-monitor/report?window=30d&exchange=bingx_swap`
      );
      assert.equal(bingxReport.status, 200);
      const reportJson = (await bingxReport.json()) as { exchange?: string };
      assert.equal(reportJson.exchange, 'bingx_swap');

      const demoStatus = await fetch(
        `${baseUrl}/api/paper-monitor/status?exchange=demo_synthetic`
      );
      assert.equal(demoStatus.status, 400);
      const demoJson = (await demoStatus.json()) as {
        error?: string;
        isDemo?: boolean;
        fallback?: boolean;
      };
      assert.equal(demoJson.isDemo, false);
      assert.equal(demoJson.fallback, false);
      assert.match(String(demoJson.error), /Demo/);
    } finally {
      if (server) {
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      const radarDb = app?.locals?.radarDb as { close?: () => void } | undefined;
      try {
        radarDb?.close?.();
      } catch {
        // Windows may keep SQLite handles until the DB is closed.
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
