import {
  IctAnalysis,
  IfvgAnalysis,
  Kline,
  OrderFlowAnalysis,
  PlaybookDecision,
  PlaybookId,
  SmcOrderFlowConfluence,
  SmcRuleProfile,
  Timeframe,
  TradePlan,
  TradingCostConfig,
  TrafficLightStatus,
} from '../../src/types/market.ts';
import { analyzeOrderFlow } from './OrderFlowEngine.ts';
import { evaluatePlaybookDecision } from './PlaybookDecisionEngine.ts';
import { evaluateSmcStructure } from './SmcRuleEngine.ts';
import {
  simulateTradePlan,
  TRADE_PLAN_PRESETS,
} from './TradePlan.ts';
import {
  DEFAULT_TRADING_COST_CONFIG,
  normalizeTradingCostConfig,
} from './TradingCostModel.ts';
import {
  PortfolioRiskGuard,
  type PortfolioRiskConfig,
  type PortfolioRiskGuardStats,
} from './PortfolioRiskGuard.ts';

export interface PlaybookSimulatedTrade {
  symbol: string;
  timeframe: Timeframe;
  signalBarIndex: number;
  signalTimeMs: number;
  side: 'LONG' | 'SHORT';
  primaryPlaybook: PlaybookId;
  activePlaybooks: PlaybookId[];
  trafficLight: TrafficLightStatus;
  grade: PlaybookDecision['grade'];
  confluenceStatus: SmcOrderFlowConfluence['status'];
  ictKillzone: IctAnalysis['killzone'] | null;
  ictSetupType: IctAnalysis['setupType'] | null;
  ifvgDetected: boolean;
  orderFlowBias: OrderFlowAnalysis['bias'];
  filled: boolean;
  outcomeStatus: string;
  exitReason: string;
  entryPrice: number;
  stopLoss: number;
  tp1: number;
  exitPrice: number | null;
  grossR: number;
  netR: number;
  costR: number;
  mfeR: number;
  maeR: number;
  holdingBars: number;
  exitTimeMs: number | null;
}

export interface PlaybookBucketStats {
  label: string;
  signals: number;
  filledTrades: number;
  unfilledOrCancelled: number;
  fillRatePct: number;
  wins: number;
  losses: number;
  breakevensOrFlat: number;
  winRatePct: number | null;
  totalGrossR: number;
  totalNetR: number;
  avgNetR: number | null;
  totalCostR: number;
  profitFactor: number | null;
  maxDrawdownR: number;
  maxConsecutiveLosses: number;
  avgHoldingBars: number | null;
}

export interface PlaybookBacktestSummary {
  symbols: string[];
  timeframe: Timeframe;
  totalBarsEvaluated: number;
  costConfig: TradingCostConfig;
  allSignals: PlaybookSimulatedTrade[];
  byTrafficLight: Record<'GREEN' | 'YELLOW', PlaybookBucketStats>;
  byPlaybook: Record<PlaybookId, PlaybookBucketStats>;
  byConfluence: Record<'ALIGNED' | 'NEUTRAL' | 'CONFLICTING', PlaybookBucketStats>;
  bySymbol: Record<string, PlaybookBucketStats>;
  overallFilled: PlaybookBucketStats;
  equityCurveNetR: Array<{ index: number; timeMs: number; symbol: string; playbook: PlaybookId; light: TrafficLightStatus; netR: number; cumNetR: number }>;
}

function round2(n: number): number {
  return Number.isFinite(n) ? Number(n.toFixed(2)) : 0;
}

/**
 * Aggregates lower-timeframe closed candles into a higher timeframe strictly up to
 * the cutoff timestamp (zero lookahead — excludes any partially formed HTF bar).
 */
export function aggregateClosedHtfKlines(
  bars: Kline[],
  targetStepMs: number,
  cutoffCloseTimeMs: number
): Kline[] {
  const sortedBars = [...bars].sort((a, b) => a.openTime - b.openTime);
  const buckets = new Map<number, Kline[]>();
  for (const b of sortedBars) {
    if (b.isClosed !== true) continue;
    if (b.closeTime > cutoffCloseTimeMs) break;
    const bucketStart = Math.floor(b.openTime / targetStepMs) * targetStepMs;
    const list = buckets.get(bucketStart);
    if (list) list.push(b);
    else buckets.set(bucketStart, [b]);
  }
  const out: Kline[] = [];
  const sortedKeys = Array.from(buckets.keys()).sort((a, b) => a - b);
  for (const start of sortedKeys) {
    const group = buckets.get(start)!;
    const expectedClose = start + targetStepMs - 1;
    // Strict zero-lookahead: only emit fully closed HTF bars whose closeTime <= cutoff
    if (expectedClose > cutoffCloseTimeMs) continue;
    let high = -Infinity;
    let low = Infinity;
    let volume = 0;
    let quoteVolume = 0;
    let takerBuyVolume = 0;
    let takerBuyQuoteVolume = 0;
    let hasTaker = false;
    for (const c of group) {
      if (c.high > high) high = c.high;
      if (c.low < low) low = c.low;
      volume += c.volume;
      quoteVolume += c.quoteVolume;
      if (typeof c.takerBuyVolume === 'number') {
        takerBuyVolume += c.takerBuyVolume;
        hasTaker = true;
      }
      if (typeof c.takerBuyQuoteVolume === 'number') {
        takerBuyQuoteVolume += c.takerBuyQuoteVolume;
        hasTaker = true;
      }
    }
    out.push({
      openTime: start,
      open: group[0].open,
      high,
      low,
      close: group[group.length - 1].close,
      volume,
      closeTime: expectedClose,
      quoteVolume,
      ...(hasTaker ? { takerBuyVolume, takerBuyQuoteVolume } : {}),
      isClosed: true,
    });
  }
  return out;
}

/**
 * Converts a PlaybookExecutionPlan into the canonical TradePlan structure so ALL
 * 5 playbooks are simulated through the exact same honest fill/stop/TP1/fee/slippage/funding engine.
 */
function buildUnifiedPlanFromDecision(params: {
  symbol: string;
  timeframe: Timeframe;
  bar: Kline;
  atr14: number;
  decision: PlaybookDecision;
  smcTradePlan: TradePlan | null;
  costConfig: TradingCostConfig;
  fundingRate: number;
  fundingIntervalHours: number;
  usePartialTp?: boolean;
}): TradePlan | null {
  const {
    symbol,
    timeframe,
    bar,
    atr14,
    decision,
    smcTradePlan,
    costConfig,
    fundingRate,
    fundingIntervalHours,
    usePartialTp = false,
  } = params;
  if (decision.primaryPlaybook === 'SMC_OB_FVG' && smcTradePlan && smcTradePlan.status === 'VALID') {
    if (!usePartialTp) {
      return {
        ...smcTradePlan,
        costs: costConfig,
        fundingRate,
        fundingIntervalHours,
      };
    }
    const smcEntry = smcTradePlan.entry.price;
    const smcStop = smcTradePlan.stop.price;
    const smcRisk = Math.abs(smcEntry - smcStop);
    const smcSide = smcTradePlan.side;
    const pTp1 = smcSide === 'LONG' ? smcEntry + smcRisk * 1.25 : smcEntry - smcRisk * 1.25;
    const existingTp2 = smcTradePlan.targets.find((t) => t.label === 'TP2' && !t.displayOnly)?.price;
    const existingTp1 = smcTradePlan.targets.find((t) => t.label === 'TP1' && !t.displayOnly)?.price;
    const pTp2 =
      existingTp2 && ((smcSide === 'LONG' && existingTp2 > pTp1) || (smcSide === 'SHORT' && existingTp2 < pTp1))
        ? existingTp2
        : existingTp1 && ((smcSide === 'LONG' && existingTp1 > pTp1) || (smcSide === 'SHORT' && existingTp1 < pTp1))
          ? existingTp1
          : smcSide === 'LONG'
            ? smcEntry + smcRisk * 2.6
            : smcEntry - smcRisk * 2.6;
    const pRunnerR = smcRisk > 0 ? Math.abs(pTp2 - smcEntry) / smcRisk : 2.6;
    return {
      ...smcTradePlan,
      targets: [
        {
          label: 'TP1',
          price: pTp1,
          source: 'SWING',
          sourceRef: 'SMC_OB_FVG_PARTIAL_1',
          rr: 1.25,
          netRr: Number(Math.max(0, 1.25 - 0.08).toFixed(2)),
          closePct: 50,
          displayOnly: false,
        },
        {
          label: 'TP2',
          price: pTp2,
          source: 'SWING',
          sourceRef: 'SMC_OB_FVG_RUNNER_2',
          rr: Number(pRunnerR.toFixed(2)),
          netRr: Number(Math.max(0, pRunnerR - 0.08).toFixed(2)),
          closePct: 50,
          displayOnly: false,
        },
      ],
      costs: costConfig,
      fundingRate,
      fundingIntervalHours,
    };
  }
  const ep = decision.executionPlan;
  if (!ep || !(ep.entryPrice > 0) || !(ep.stopLoss > 0) || !(ep.tp1 > 0)) return null;
  const risk = Math.abs(ep.entryPrice - ep.stopLoss);
  if (!(risk > 0)) return null;
  const grossTp1 = Math.abs(ep.tp1 - ep.entryPrice) / risk;

  // If MARKET_OR_TRIGGER, price at current bar close and charge MARKET (taker + slippage) cost
  const isMarketTrigger = decision.orderType === 'MARKET_OR_TRIGGER';
  const entryPrice = isMarketTrigger ? bar.close : ep.entryPrice;
  const adjRisk = Math.abs(entryPrice - ep.stopLoss);
  if (!(adjRisk > 0)) return null;
  if (ep.side === 'LONG' && (ep.stopLoss >= entryPrice || ep.tp1 <= entryPrice)) return null;
  if (ep.side === 'SHORT' && (ep.stopLoss <= entryPrice || ep.tp1 >= entryPrice)) return null;

  const preset = TRADE_PLAN_PRESETS.standard;
  const beTriggerR = Math.max(1.35, preset.breakevenTriggerR);
  const bePrice =
    ep.side === 'LONG'
      ? entryPrice * (1 + (costConfig.makerFeeBps * 2 + 1) / 10_000)
      : entryPrice * (1 - (costConfig.makerFeeBps * 2 + 1) / 10_000);

  const partialTp1Price =
    ep.side === 'LONG' ? entryPrice + adjRisk * 1.25 : entryPrice - adjRisk * 1.25;
  const runnerTp2Price =
    ep.tp2 && ((ep.side === 'LONG' && ep.tp2 > partialTp1Price) || (ep.side === 'SHORT' && ep.tp2 < partialTp1Price))
      ? ep.tp2
      : ep.side === 'LONG'
        ? entryPrice + adjRisk * 2.6
        : entryPrice - adjRisk * 2.6;
  const grossRunnerR = Math.abs(runnerTp2Price - entryPrice) / adjRisk;

  const targets: TradePlan['targets'] = usePartialTp
    ? [
        {
          label: 'TP1',
          price: partialTp1Price,
          source: 'SWING',
          sourceRef: `${decision.primaryPlaybook ?? 'PLAYBOOK'}_PARTIAL_1`,
          rr: 1.25,
          netRr: Number(Math.max(0, 1.25 - 0.08).toFixed(2)),
          closePct: 50,
          displayOnly: false,
        },
        {
          label: 'TP2',
          price: runnerTp2Price,
          source: 'SWING',
          sourceRef: `${decision.primaryPlaybook ?? 'PLAYBOOK'}_RUNNER_2`,
          rr: Number(grossRunnerR.toFixed(2)),
          netRr: Number(Math.max(0, grossRunnerR - 0.08).toFixed(2)),
          closePct: 50,
          displayOnly: false,
        },
      ]
    : [
        {
          label: 'TP1',
          price: ep.tp1,
          source: 'SWING',
          sourceRef: decision.primaryPlaybook ?? 'PLAYBOOK',
          rr: Number(grossTp1.toFixed(2)),
          netRr: ep.netRR,
          closePct: 100,
          displayOnly: false,
        },
      ];

  return {
    planVersion: 'tp-v1',
    status: 'VALID',
    rejectReasons: [],
    symbol,
    timeframe,
    side: ep.side,
    createdAtBarCloseMs: bar.closeTime,
    entry: {
      anchor: decision.primaryPlaybook === 'SMC_IFVG' ? 'FVG' : 'OB',
      zoneLow: Math.min(ep.entryZoneLow, ep.entryZoneHigh),
      zoneHigh: Math.max(ep.entryZoneLow, ep.entryZoneHigh),
      pricing: 'MID',
      price: entryPrice,
      orderType: isMarketTrigger ? 'MARKET' : 'LIMIT',
      expiresAfterBars: isMarketTrigger ? 2 : Math.max(4, Math.min(12, ep.expiresAfterBars)),
      cancelIf: { stopTouchedBeforeFill: true, tp1TouchedBeforeFill: true },
    },
    stop: {
      anchor: 'SWEEP_WICK',
      anchorPrice: ep.stopLoss,
      bufferAtr: 0.25,
      price: ep.stopLoss,
      riskPct: Number(((adjRisk / entryPrice) * 100).toFixed(3)),
      riskAtr: atr14 > 0 ? Number((adjRisk / atr14).toFixed(2)) : 1,
      widenedToMinRisk: false,
    },
    targets,
    rr: {
      tp1: Number(grossTp1.toFixed(2)),
      weighted: usePartialTp ? Number(((1.25 + grossRunnerR) / 2).toFixed(2)) : Number(grossTp1.toFixed(2)),
      netTp1: ep.netRR,
    },
    breakeven: {
      triggerR: beTriggerR,
      price: bePrice,
      coversPct: (costConfig.makerFeeBps * 2 + 1) / 100,
    },
    timeStop: { maxBarsAfterFill: preset.maxBarsAfterFill },
    flatBandR: preset.flatBandR,
    costs: costConfig,
    atr14,
    fundingRate,
    fundingIntervalHours,
    inputsHash: `pb-${symbol}-${bar.closeTime}`,
  };
}

export function summarizePlaybookBucket(
  label: string,
  records: PlaybookSimulatedTrade[]
): PlaybookBucketStats {
  const filled = records
    .filter((r) => r.filled)
    .sort((a, b) => (a.exitTimeMs ?? a.signalTimeMs) - (b.exitTimeMs ?? b.signalTimeMs));
  const unfilled = records.length - filled.length;

  let wins = 0;
  let losses = 0;
  let beFlat = 0;
  let grossWinSum = 0;
  let grossLossAbsSum = 0;
  let totalGrossR = 0;
  let totalNetR = 0;
  let totalCostR = 0;
  let holdingSum = 0;
  let equity = 0;
  let peak = 0;
  let maxDd = 0;
  let streakLoss = 0;
  let maxConsecLoss = 0;

  for (const t of filled) {
    totalGrossR += t.grossR;
    totalNetR += t.netR;
    totalCostR += t.costR;
    holdingSum += t.holdingBars;
    equity += t.netR;
    if (equity > peak) peak = equity;
    const dd = peak - equity;
    if (dd > maxDd) maxDd = dd;

    if (t.outcomeStatus === 'CLOSED_WIN' || (t.outcomeStatus !== 'CLOSED_LOSS' && t.outcomeStatus !== 'BREAKEVEN' && t.outcomeStatus !== 'FLAT' && t.netR > 0.05)) {
      wins++;
      grossWinSum += Math.max(0, t.netR);
      streakLoss = 0;
    } else if (t.outcomeStatus === 'CLOSED_LOSS' || t.netR < -0.05) {
      losses++;
      grossLossAbsSum += Math.abs(Math.min(0, t.netR));
      streakLoss++;
      if (streakLoss > maxConsecLoss) maxConsecLoss = streakLoss;
    } else {
      beFlat++;
      if (t.netR > 0) grossWinSum += t.netR;
      else if (t.netR < 0) grossLossAbsSum += Math.abs(t.netR);
      streakLoss = 0;
    }
  }

  const dec = wins + losses;
  const winRatePct = dec > 0 ? round2((wins / dec) * 100) : null;
  const avgNetR = filled.length > 0 ? round2(totalNetR / filled.length) : null;
  const profitFactor =
    grossLossAbsSum > 0
      ? round2(grossWinSum / grossLossAbsSum)
      : grossWinSum > 0
        ? 99
        : null;

  return {
    label,
    signals: records.length,
    filledTrades: filled.length,
    unfilledOrCancelled: unfilled,
    fillRatePct: records.length > 0 ? round2((filled.length / records.length) * 100) : 0,
    wins,
    losses,
    breakevensOrFlat: beFlat,
    winRatePct,
    totalGrossR: round2(totalGrossR),
    totalNetR: round2(totalNetR),
    avgNetR,
    totalCostR: round2(totalCostR),
    profitFactor,
    maxDrawdownR: round2(maxDd),
    maxConsecutiveLosses: maxConsecLoss,
    avgHoldingBars: filled.length > 0 ? round2(holdingSum / filled.length) : null,
  };
}

function computeEma(values: number[], period: number): number | null {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let ema = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
  }
  return ema;
}

function resolveZeroLookaheadBtc4hBias(btc4hClosedSlice: Kline[]): 'BULL' | 'BEAR' | 'NEUTRAL' {
  if (btc4hClosedSlice.length < 52) return 'NEUTRAL';
  const closes = btc4hClosedSlice.map((b) => b.close);
  const ema20 = computeEma(closes, 20);
  const ema50 = computeEma(closes, 50);
  const last = closes[closes.length - 1];
  if (ema20 == null || ema50 == null) return 'NEUTRAL';
  if (ema20 > ema50 && last > ema20) return 'BULL';
  if (ema20 < ema50 && last < ema20) return 'BEAR';
  return 'NEUTRAL';
}

/**
 * Runs a strictly zero-lookahead, bar-by-bar multi-playbook backtest across one or more
 * symbols using the exact production SmcRuleEngine, IfvgDetector, IctEngine, OrderFlowEngine,
 * PlaybookDecisionEngine, and TradePlan simulator.
 */
export function runMultiPlaybookHistoricalBacktest(params: {
  seriesBySymbol: Record<string, Kline[]>;
  timeframe: Timeframe;
  ruleProfile?: SmcRuleProfile;
  costConfig?: Partial<TradingCostConfig>;
  fundingRatePer8h?: number;
  fundingIntervalHours?: number;
  warmupBars?: number;
  stepStride?: number;
  windowBars?: number;
  minTrafficLight?: 'GREEN' | 'YELLOW';
  usePartialTp?: boolean;
  useBtcRegimeFilter?: boolean;
  btcSeries?: Kline[];
}): PlaybookBacktestSummary {
  const {
    seriesBySymbol,
    timeframe,
    ruleProfile = 'STRICT_PRODUCTION',
    fundingRatePer8h = 0.0001,
    fundingIntervalHours = 8,
    warmupBars = 140,
    stepStride = 1,
    windowBars = 140,
    minTrafficLight = 'YELLOW',
    usePartialTp = false,
    useBtcRegimeFilter = false,
  } = params;
  const costConfig = normalizeTradingCostConfig(params.costConfig ?? DEFAULT_TRADING_COST_CONFIG);
  const symbols = Object.keys(seriesBySymbol);
  const allSignals: PlaybookSimulatedTrade[] = [];
  let totalBarsEvaluated = 0;

  // Pre-build closed BTC 1h & 4h candles for zero-lookahead macro regime & relative strength on altcoins
  const rawBtcSeries = (params.btcSeries ?? seriesBySymbol['BTCUSDT'] ?? [])
    .filter((k) => k && k.isClosed === true)
    .sort((a, b) => a.openTime - b.openTime);
  const btcAll1h =
    useBtcRegimeFilter && rawBtcSeries.length > 0
      ? timeframe === '1h'
        ? rawBtcSeries
        : aggregateClosedHtfKlines(rawBtcSeries, 3_600_000, rawBtcSeries[rawBtcSeries.length - 1].closeTime)
      : [];
  const btcAll4h =
    useBtcRegimeFilter && rawBtcSeries.length > 0
      ? timeframe === '4h'
        ? rawBtcSeries
        : aggregateClosedHtfKlines(rawBtcSeries, 14_400_000, rawBtcSeries[rawBtcSeries.length - 1].closeTime)
      : [];

  for (const symbol of symbols) {
    const klines = (seriesBySymbol[symbol] ?? [])
      .filter((k) => k && k.isClosed === true)
      .sort((a, b) => a.openTime - b.openTime);
    if (klines.length <= warmupBars + 35) continue;

    // Pre-build 1h & 4h closed candles once from the full closed series;
    // at bar i we strictly filter by `closeTime <= klines[i].closeTime` (zero lookahead).
    const fullEndMs = klines[klines.length - 1].closeTime;
    const all1h = timeframe === '1h' ? klines : aggregateClosedHtfKlines(klines, 3_600_000, fullEndMs);
    const all4h = timeframe === '4h' ? klines : aggregateClosedHtfKlines(klines, 14_400_000, fullEndMs);

    // Track non-overlapping active trade occupancy per symbol
    let busyUntilBarIdx = -1;
    let h1Ptr = 0;
    let h4Ptr = 0;
    let btc1hPtr = 0;
    let btc4hPtr = 0;

    for (let i = warmupBars; i < klines.length - 2; i += stepStride) {
      totalBarsEvaluated++;
      if (i <= busyUntilBarIdx) continue;

      const curBar = klines[i];
      const windowStart = Math.max(0, i - windowBars + 1);
      const primarySlice = klines.slice(windowStart, i + 1);

      while (h1Ptr < all1h.length && all1h[h1Ptr].closeTime <= curBar.closeTime) h1Ptr++;
      while (h4Ptr < all4h.length && all4h[h4Ptr].closeTime <= curBar.closeTime) h4Ptr++;
      while (btc1hPtr < btcAll1h.length && btcAll1h[btc1hPtr].closeTime <= curBar.closeTime) btc1hPtr++;
      while (btc4hPtr < btcAll4h.length && btcAll4h[btc4hPtr].closeTime <= curBar.closeTime) btc4hPtr++;
      const h1Slice = all1h.slice(Math.max(0, h1Ptr - 120), h1Ptr);
      const h4Slice = all4h.slice(Math.max(0, h4Ptr - 120), h4Ptr);
      const btcHtfBias =
        useBtcRegimeFilter && btc4hPtr >= 52
          ? resolveZeroLookaheadBtc4hBias(btcAll4h.slice(Math.max(0, btc4hPtr - 80), btc4hPtr))
          : null;
      let relativeBtcStrengthPct: number | null = null;
      if (useBtcRegimeFilter && h1Ptr >= 25 && btc1hPtr >= 25) {
        const symNow = all1h[h1Ptr - 1].close;
        const symPrev = all1h[h1Ptr - 25].close;
        const btcNow = btcAll1h[btc1hPtr - 1].close;
        const btcPrev = btcAll1h[btc1hPtr - 25].close;
        if (symPrev > 0 && btcPrev > 0) {
          const symRet = ((symNow - symPrev) / symPrev) * 100;
          const btcRet = ((btcNow - btcPrev) / btcPrev) * 100;
          relativeBtcStrengthPct = Number((symRet - btcRet).toFixed(2));
        }
      }

      const provenance = {
        source: 'Binance USD-M Historical Archive (data.binance.vision)',
        fetchedAt: new Date(curBar.closeTime).toISOString(),
        stale: false,
        fallback: false,
        missingData: [],
        isDemo: false,
      };

      const smcRes = evaluateSmcStructure({
        symbol,
        primaryTimeframe: timeframe,
        klinesByTimeframe: {
          [timeframe]: primarySlice,
          ...(h1Slice.length >= 20 ? { '1h': h1Slice } : {}),
          ...(h4Slice.length >= 12 ? { '4h': h4Slice } : {}),
        },
        openInterest: 100_000_000,
        provenance,
        ruleProfile,
        fundingRate: fundingRatePer8h,
        fundingIntervalHours,
        costConfig,
        requireFullMultiTimeframe: false,
      });

      const orderFlow = analyzeOrderFlow({
        symbol,
        timeframe,
        klines: primarySlice,
        atr14: smcRes.atr14,
      });

      const decision = evaluatePlaybookDecision({
        symbol,
        lastPrice: curBar.close,
        smcAnalysis: smcRes,
        ifvgAnalysis: smcRes.ifvgAnalysis ?? null,
        ictAnalysis: smcRes.ictAnalysis ?? null,
        orderFlow,
        isLowLiquidity: false,
        stale: false,
        btcHtfBias,
        relativeBtcStrengthPct,
      });

      if (
        decision.trafficLight === 'RED' ||
        (minTrafficLight === 'GREEN' && decision.trafficLight !== 'GREEN') ||
        decision.side === 'NEUTRAL' ||
        !decision.primaryPlaybook ||
        !decision.executionPlan
      ) {
        continue;
      }

      const plan = buildUnifiedPlanFromDecision({
        symbol,
        timeframe,
        bar: curBar,
        atr14: smcRes.atr14 ?? curBar.close * 0.005,
        decision,
        smcTradePlan: smcRes.tradePlan ?? null,
        costConfig,
        fundingRate: fundingRatePer8h,
        fundingIntervalHours,
        usePartialTp,
      });
      if (!plan) continue;

      const futureBars = klines.slice(i + 1, Math.min(klines.length, i + 1 + plan.entry.expiresAfterBars + plan.timeStop.maxBarsAfterFill + 2));
      const sim = simulateTradePlan(plan, futureBars);
      if (sim.status === 'OPEN' || sim.status === 'PENDING_FILL') {
        continue; // Do not count incomplete tail trades at dataset edge
      }

      const exitBarOffset = sim.exitBarIdx != null ? sim.exitBarIdx + 1 : 1;
      const resolvedBarIdx = Math.min(klines.length - 1, i + exitBarOffset);
      // Only lock out subsequent signals while an actual filled position is open
      if (sim.filled) {
        busyUntilBarIdx = resolvedBarIdx;
      } else {
        // Brief 2-bar cooldown after cancelled/expired setup so same zone doesn't spam every candle
        busyUntilBarIdx = Math.min(klines.length - 1, i + 2);
      }

      allSignals.push({
        symbol,
        timeframe,
        signalBarIndex: i,
        signalTimeMs: curBar.closeTime,
        side: plan.side,
        primaryPlaybook: decision.primaryPlaybook,
        activePlaybooks: decision.activePlaybooks,
        trafficLight: decision.trafficLight,
        grade: decision.grade,
        confluenceStatus: decision.confluence.status,
        ictKillzone: smcRes.ictAnalysis?.killzone ?? null,
        ictSetupType: smcRes.ictAnalysis?.setupType ?? null,
        ifvgDetected: Boolean(smcRes.ifvgAnalysis?.detected),
        orderFlowBias: orderFlow.bias,
        filled: sim.filled,
        outcomeStatus: sim.status,
        exitReason: sim.exitReason,
        entryPrice: plan.entry.price,
        stopLoss: plan.stop.price,
        tp1: plan.targets[0]?.price ?? plan.entry.price,
        exitPrice: sim.exitPrice,
        grossR: round2(sim.grossR),
        netR: round2(sim.netR),
        costR: round2(sim.costs?.totalCostR ?? 0),
        mfeR: round2(sim.mfeR),
        maeR: round2(sim.maeR),
        holdingBars: sim.filled && sim.fillBarIdx != null && sim.exitBarIdx != null ? sim.exitBarIdx - sim.fillBarIdx + 1 : 0,
        exitTimeMs: sim.exitBarIdx != null && futureBars[sim.exitBarIdx] ? futureBars[sim.exitBarIdx].closeTime : null,
      });
    }
  }

  const byTrafficLight: Record<'GREEN' | 'YELLOW', PlaybookBucketStats> = {
    GREEN: summarizePlaybookBucket('🟢 綠燈訊號 (GREEN)', allSignals.filter((s) => s.trafficLight === 'GREEN')),
    YELLOW: summarizePlaybookBucket('🟡 黃燈訊號 (YELLOW)', allSignals.filter((s) => s.trafficLight === 'YELLOW')),
  };

  const playbookIds: PlaybookId[] = [
    'SMC_OB_FVG',
    'SMC_IFVG',
    'ICT_PO3_KILLZONE',
    'ORDER_FLOW_SETUP',
    'EARLY_IGNITION',
  ];
  const byPlaybook = {} as Record<PlaybookId, PlaybookBucketStats>;
  for (const id of playbookIds) {
    byPlaybook[id] = summarizePlaybookBucket(
      id,
      allSignals.filter((s) => s.primaryPlaybook === id)
    );
  }

  const byConfluence: Record<'ALIGNED' | 'NEUTRAL' | 'CONFLICTING', PlaybookBucketStats> = {
    ALIGNED: summarizePlaybookBucket('SMC/ICT × Order Flow 同向共振', allSignals.filter((s) => s.confluenceStatus === 'ALIGNED')),
    NEUTRAL: summarizePlaybookBucket('Order Flow 中性無衝突', allSignals.filter((s) => s.confluenceStatus === 'NEUTRAL' || s.confluenceStatus === 'OF_UNAVAILABLE')),
    CONFLICTING: summarizePlaybookBucket('SMC/ICT 與 Order Flow 分歧', allSignals.filter((s) => s.confluenceStatus === 'CONFLICTING')),
  };

  const bySymbol: Record<string, PlaybookBucketStats> = {};
  for (const sym of symbols) {
    bySymbol[sym] = summarizePlaybookBucket(sym, allSignals.filter((s) => s.symbol === sym));
  }

  const filledChrono = allSignals
    .filter((s) => s.filled)
    .sort((a, b) => (a.exitTimeMs ?? a.signalTimeMs) - (b.exitTimeMs ?? b.signalTimeMs));
  let cum = 0;
  const equityCurveNetR = filledChrono.map((t, idx) => {
    cum = round2(cum + t.netR);
    return {
      index: idx + 1,
      timeMs: t.exitTimeMs ?? t.signalTimeMs,
      symbol: t.symbol,
      playbook: t.primaryPlaybook,
      light: t.trafficLight,
      netR: t.netR,
      cumNetR: cum,
    };
  });

  return {
    symbols,
    timeframe,
    totalBarsEvaluated,
    costConfig,
    allSignals,
    byTrafficLight,
    byPlaybook,
    byConfluence,
    bySymbol,
    overallFilled: summarizePlaybookBucket('全劇本合計', allSignals),
    equityCurveNetR,
  };
}

/**
 * Replays filled candidate trades across all symbols in strict chronological order
 * through the shared PortfolioRiskGuard (MaxConcurrent, MaxSameSide, DailyLossLimit,
 * StoplossGuard, LowProfitPairs, PairLossCooldown), ensuring zero lookahead on
 * closed-trade realization timing.
 */
export function applyPortfolioRiskGuard(
  signals: PlaybookSimulatedTrade[],
  riskConfig?: Partial<PortfolioRiskConfig>,
  label = '組合風控保護後'
): {
  acceptedTrades: PlaybookSimulatedTrade[];
  blockedTrades: Array<{ trade: PlaybookSimulatedTrade; reason: string }>;
  guardStats: PortfolioRiskGuardStats;
  summary: PlaybookBucketStats;
} {
  const guard = new PortfolioRiskGuard(riskConfig);
  const filled = signals
    .filter((s) => s.filled)
    .slice()
    .sort((a, b) => a.signalTimeMs - b.signalTimeMs);

  const pendingCloseQueue: PlaybookSimulatedTrade[] = [];
  const acceptedTrades: PlaybookSimulatedTrade[] = [];
  const blockedTrades: Array<{ trade: PlaybookSimulatedTrade; reason: string }> = [];

  const flushClosuresUpTo = (nowMs: number) => {
    pendingCloseQueue.sort((a, b) => (a.exitTimeMs ?? a.signalTimeMs) - (b.exitTimeMs ?? b.signalTimeMs));
    while (pendingCloseQueue.length > 0) {
      const next = pendingCloseQueue[0];
      const closeMs = next.exitTimeMs ?? next.signalTimeMs;
      if (closeMs > nowMs) break;
      pendingCloseQueue.shift();
      guard.recordClosedTrade({
        symbol: next.symbol,
        side: next.side,
        exitTimeMs: closeMs,
        netR: next.netR,
        isLoss: next.outcomeStatus === 'CLOSED_LOSS' || next.netR < -0.05,
      });
    }
  };

  for (let idx = 0; idx < filled.length; idx++) {
    const trade = filled[idx];
    const openMs = trade.signalTimeMs;
    const closeMs = trade.exitTimeMs ?? openMs + 3_600_000;
    // Strictly realize only trades that have ALREADY closed before this signal arrives
    flushClosuresUpTo(openMs);

    const check = guard.canOpenPosition(trade.symbol, trade.side, openMs);
    if (!check.allowed) {
      blockedTrades.push({ trade, reason: check.reason ?? 'BLOCKED' });
      continue;
    }

    guard.registerOpenPosition({
      id: `${trade.symbol}-${openMs}-${idx}`,
      symbol: trade.symbol,
      side: trade.side,
      entryTimeMs: openMs,
      exitTimeMs: closeMs,
    });
    pendingCloseQueue.push(trade);
    acceptedTrades.push(trade);
  }
  flushClosuresUpTo(Number.MAX_SAFE_INTEGER);

  return {
    acceptedTrades,
    blockedTrades,
    guardStats: guard.getStats(),
    summary: summarizePlaybookBucket(label, acceptedTrades),
  };
}
