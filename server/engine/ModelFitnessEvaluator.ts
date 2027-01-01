import {
  FitnessModelId,
  Kline,
  MarketRegimeSnapshot,
  MarketRegimeType,
  ModelFitnessModelResult,
  ModelFitnessRegimeStats,
  ModelFitnessTradeRecord,
  SymbolModelFitnessReport,
  Timeframe,
} from '../../src/types/market.ts';
import { analyzeIctConcepts } from './IctEngine.ts';
import { detectInverseFairValueGaps } from './IfvgDetector.ts';
import { analyzeOrderFlow } from './OrderFlowEngine.ts';
import { evaluateSmcStructure } from './SmcRuleEngine.ts';

const STOP_ATR_MULTIPLE = 1.5;
const REWARD_RISK_RATIO = 1.5; // 1 : 1.5 RR => TP = 2.25 ATR
const MAX_HOLDING_BARS = 24;
const ROUND_TRIP_COST_PCT = 0.001; // 0.10% (0.04%*2 taker + 0.02% slippage)
const MIN_OVERALL_SAMPLES = 5;
const MIN_REGIME_SAMPLES = 3;
const WARMUP_BARS = 60;

const REGIME_LABELS: Record<MarketRegimeType, string> = {
  BULLISH: '偏多趨勢',
  BEARISH: '偏空趨勢',
  RANGING: '區間震盪',
};

const REGIME_SPECIALTY_TAGS: Record<MarketRegimeType, string> = {
  BULLISH: '偏多強',
  BEARISH: '偏空優',
  RANGING: '震盪優',
};

const MODEL_META: Record<
  FitnessModelId,
  { labelZh: string; isProxy: boolean; proxyNoteZh?: string }
> = {
  SMC: { labelZh: 'SMC 結構', isProxy: false },
  IFVG: { labelZh: 'IFVG 反轉缺口', isProxy: false },
  ICT: { labelZh: 'ICT 機構框架', isProxy: false },
  ORDER_FLOW: {
    labelZh: 'Order Flow',
    isProxy: true,
    proxyNoteZh:
      '歷史代理模式：使用 Binance K 線主動買入成交額 (Taker Buy Volume) 還原 Delta / CVD / 放量吸收 / Volume Profile；不含歷史 L2 掛單簿。',
  },
};

function round2(n: number): number {
  return Number.isFinite(n) ? Number(n.toFixed(2)) : 0;
}

function round1(n: number): number {
  return Number.isFinite(n) ? Number(n.toFixed(1)) : 0;
}

function timeframeMinutes(tf: Timeframe): number {
  switch (tf) {
    case '5m':
      return 5;
    case '15m':
      return 15;
    case '1h':
      return 60;
    case '4h':
      return 240;
    default:
      return 60;
  }
}

export interface RegimeSeriesPoint {
  regime: MarketRegimeType;
  ema20: number | null;
  ema50: number | null;
  atr14: number | null;
  adx14: number | null;
  emaSpreadAtr: number | null;
}

/**
 * O(N) single-pass, strictly zero-lookahead market regime classifier:
 *   EMA(20) / EMA(50) + Wilder ATR(14) + Wilder ADX(14) + |EMA20-EMA50|/ATR14
 *
 * Rules at closed bar i:
 * - BULLISH: EMA20 > EMA50 && Close > EMA50 && EMA50[i] >= EMA50[i-5] && ADX14 >= 20 && emaSpreadAtr >= 0.35
 * - BEARISH: EMA20 < EMA50 && Close < EMA50 && EMA50[i] <= EMA50[i-5] && ADX14 >= 20 && emaSpreadAtr >= 0.35
 * - RANGING: everything else
 */
export function classifyMarketRegimeSeries(klines: Kline[]): RegimeSeriesPoint[] {
  const n = klines.length;
  const result: RegimeSeriesPoint[] = new Array(n);
  if (n === 0) return result;

  const k20 = 2 / (20 + 1);
  const k50 = 2 / (50 + 1);
  const period = 14;

  let ema20 = klines[0].close;
  let ema50 = klines[0].close;
  const ema50History: number[] = new Array(n);

  let smoothTr = 0;
  let smoothPlusDm = 0;
  let smoothMinusDm = 0;
  let dxSum = 0;
  let dxCount = 0;
  let adx = 0;
  let adxReady = false;

  for (let i = 0; i < n; i++) {
    const bar = klines[i];
    if (i > 0) {
      ema20 = bar.close * k20 + ema20 * (1 - k20);
      ema50 = bar.close * k50 + ema50 * (1 - k50);
    }
    ema50History[i] = ema50;

    let atrVal: number | null = null;
    let adxVal: number | null = null;

    if (i > 0) {
      const prev = klines[i - 1];
      const tr = Math.max(
        bar.high - bar.low,
        Math.abs(bar.high - prev.close),
        Math.abs(bar.low - prev.close)
      );
      const upMove = bar.high - prev.high;
      const downMove = prev.low - bar.low;
      const plusDm = upMove > downMove && upMove > 0 ? upMove : 0;
      const minusDm = downMove > upMove && downMove > 0 ? downMove : 0;

      if (i <= period) {
        smoothTr += tr;
        smoothPlusDm += plusDm;
        smoothMinusDm += minusDm;
        if (i === period) {
          atrVal = smoothTr / period;
          const plusDi = smoothTr > 0 ? (100 * smoothPlusDm) / smoothTr : 0;
          const minusDi = smoothTr > 0 ? (100 * smoothMinusDm) / smoothTr : 0;
          const diSum = plusDi + minusDi;
          const dx = diSum > 0 ? (100 * Math.abs(plusDi - minusDi)) / diSum : 0;
          dxSum += dx;
          dxCount = 1;
        }
      } else {
        smoothTr = smoothTr - smoothTr / period + tr;
        smoothPlusDm = smoothPlusDm - smoothPlusDm / period + plusDm;
        smoothMinusDm = smoothMinusDm - smoothMinusDm / period + minusDm;
        atrVal = smoothTr / period;

        const plusDi = smoothTr > 0 ? (100 * smoothPlusDm) / smoothTr : 0;
        const minusDi = smoothTr > 0 ? (100 * smoothMinusDm) / smoothTr : 0;
        const diSum = plusDi + minusDi;
        const dx = diSum > 0 ? (100 * Math.abs(plusDi - minusDi)) / diSum : 0;

        if (!adxReady) {
          dxSum += dx;
          dxCount += 1;
          if (dxCount >= period) {
            adx = dxSum / period;
            adxReady = true;
            adxVal = adx;
          }
        } else {
          adx = (adx * (period - 1) + dx) / period;
          adxVal = adx;
        }
      }
    }

    const emaSpreadAtr =
      atrVal !== null && atrVal > 0 ? Math.abs(ema20 - ema50) / atrVal : null;

    let regime: MarketRegimeType = 'RANGING';
    if (
      i >= 50 &&
      atrVal !== null &&
      adxVal !== null &&
      emaSpreadAtr !== null &&
      adxVal >= 20 &&
      emaSpreadAtr >= 0.35
    ) {
      const ema50Prev5 = ema50History[i - 5];
      if (ema20 > ema50 && bar.close > ema50 && ema50 >= ema50Prev5) {
        regime = 'BULLISH';
      } else if (ema20 < ema50 && bar.close < ema50 && ema50 <= ema50Prev5) {
        regime = 'BEARISH';
      }
    }

    result[i] = {
      regime,
      ema20: i >= 20 ? ema20 : null,
      ema50: i >= 50 ? ema50 : null,
      atr14: atrVal,
      adx14: adxVal,
      emaSpreadAtr,
    };
  }

  return result;
}

/**
 * Unified fair settlement on subsequent closed bars [signalIdx+1 .. signalIdx+MAX_HOLDING_BARS].
 * - Entry = next bar open (zero lookahead)
 * - SL = 1.5 * ATR14[signalIdx], TP = 1.5 * SL distance (1:1.5 RR)
 * - Same-bar SL+TP hit conservatively settles as LOSS
 * - Timeout at bar 24 settles at bar 24 close price actual Net R
 */
function settleUnifiedTrade(
  klines: Kline[],
  signalIdx: number,
  side: 'LONG' | 'SHORT',
  atr14: number,
  regime: MarketRegimeType
): { trade: ModelFitnessTradeRecord; exitBarIndex: number } | null {
  const entryBarIdx = signalIdx + 1;
  if (entryBarIdx >= klines.length) return null;
  if (!Number.isFinite(atr14) || atr14 <= 0) return null;

  const entryPrice = klines[entryBarIdx].open;
  if (!Number.isFinite(entryPrice) || entryPrice <= 0) return null;

  const stopDist = STOP_ATR_MULTIPLE * atr14;
  const tpDist = stopDist * REWARD_RISK_RATIO;
  if (stopDist <= 0) return null;

  const stopLoss = side === 'LONG' ? entryPrice - stopDist : entryPrice + stopDist;
  const takeProfit = side === 'LONG' ? entryPrice + tpDist : entryPrice - tpDist;
  const costR = (entryPrice * ROUND_TRIP_COST_PCT) / stopDist;

  const maxIdx = Math.min(klines.length - 1, entryBarIdx + MAX_HOLDING_BARS - 1);

  for (let j = entryBarIdx; j <= maxIdx; j++) {
    const bar = klines[j];
    const hitSl = side === 'LONG' ? bar.low <= stopLoss : bar.high >= stopLoss;
    const hitTp = side === 'LONG' ? bar.high >= takeProfit : bar.low <= takeProfit;

    if (hitSl && hitTp) {
      // Conservative rule: same-bar conflict always counts as LOSS (SL hit first)
      return {
        exitBarIndex: j,
        trade: {
          signalBarIndex: signalIdx,
          signalTimeMs: klines[signalIdx].openTime,
          side,
          regime,
          entryPrice,
          stopLoss,
          takeProfit,
          exitPrice: stopLoss,
          outcome: 'LOSS',
          netR: round2(-1 - costR),
          holdingBars: j - entryBarIdx + 1,
        },
      };
    }

    if (hitSl) {
      return {
        exitBarIndex: j,
        trade: {
          signalBarIndex: signalIdx,
          signalTimeMs: klines[signalIdx].openTime,
          side,
          regime,
          entryPrice,
          stopLoss,
          takeProfit,
          exitPrice: stopLoss,
          outcome: 'LOSS',
          netR: round2(-1 - costR),
          holdingBars: j - entryBarIdx + 1,
        },
      };
    }

    if (hitTp) {
      return {
        exitBarIndex: j,
        trade: {
          signalBarIndex: signalIdx,
          signalTimeMs: klines[signalIdx].openTime,
          side,
          regime,
          entryPrice,
          stopLoss,
          takeProfit,
          exitPrice: takeProfit,
          outcome: 'WIN',
          netR: round2(REWARD_RISK_RATIO - costR),
          holdingBars: j - entryBarIdx + 1,
        },
      };
    }
  }

  // Timeout at maxIdx: settle at close price of the 24th (or final available) bar
  const exitBar = klines[maxIdx];
  const exitPrice = exitBar.close;
  const rawGrossR =
    side === 'LONG'
      ? (exitPrice - entryPrice) / stopDist
      : (entryPrice - exitPrice) / stopDist;
  const netR = round2(rawGrossR - costR);

  return {
    exitBarIndex: maxIdx,
    trade: {
      signalBarIndex: signalIdx,
      signalTimeMs: klines[signalIdx].openTime,
      side,
      regime,
      entryPrice,
      stopLoss,
      takeProfit,
      exitPrice,
      outcome: netR > 0 ? 'TIMEOUT_WIN' : 'TIMEOUT_LOSS',
      netR,
      holdingBars: maxIdx - entryBarIdx + 1,
    },
  };
}

function summarizeModel(
  modelId: FitnessModelId,
  trades: ModelFitnessTradeRecord[],
  currentRegime: MarketRegimeType
): ModelFitnessModelResult {
  const meta = MODEL_META[modelId];
  const totalTrades = trades.length;
  const wins = trades.filter((t) => t.netR > 0).length;
  const losses = totalTrades - wins;
  const totalNetR = round2(trades.reduce((sum, t) => sum + t.netR, 0));
  const avgNetR = totalTrades > 0 ? round2(totalNetR / totalTrades) : null;
  const winRatePct = totalTrades > 0 ? round1((wins / totalTrades) * 100) : null;

  const longList = trades.filter((t) => t.side === 'LONG');
  const shortList = trades.filter((t) => t.side === 'SHORT');
  const longWins = longList.filter((t) => t.netR > 0).length;
  const shortWins = shortList.filter((t) => t.netR > 0).length;

  const regimes: MarketRegimeType[] = ['BULLISH', 'BEARISH', 'RANGING'];
  const byRegime = {} as Record<MarketRegimeType, ModelFitnessRegimeStats>;

  let bestRegime: MarketRegimeType | null = null;
  let bestRegimeScore = -Infinity;

  for (const r of regimes) {
    const rTrades = trades.filter((t) => t.regime === r);
    const rWins = rTrades.filter((t) => t.netR > 0).length;
    const rNetR = round2(rTrades.reduce((s, t) => s + t.netR, 0));
    const rWinRate = rTrades.length > 0 ? round1((rWins / rTrades.length) * 100) : null;
    const sufficient = rTrades.length >= MIN_REGIME_SAMPLES;

    byRegime[r] = {
      regime: r,
      labelZh: REGIME_LABELS[r],
      trades: rTrades.length,
      wins: rWins,
      losses: rTrades.length - rWins,
      winRatePct: rWinRate,
      totalNetR: rNetR,
      avgNetR: rTrades.length > 0 ? round2(rNetR / rTrades.length) : null,
      sufficientSample: sufficient,
    };

    if (sufficient && rNetR > 0 && rNetR > bestRegimeScore) {
      bestRegimeScore = rNetR;
      bestRegime = r;
    }
  }

  const curStats = byRegime[currentRegime];

  return {
    modelId,
    labelZh: meta.labelZh,
    isProxy: meta.isProxy,
    proxyNoteZh: meta.proxyNoteZh,
    trades: totalTrades,
    wins,
    losses,
    winRatePct,
    totalNetR,
    avgNetR,
    insufficientSample: totalTrades < MIN_OVERALL_SAMPLES,
    longTrades: longList.length,
    longWinRatePct:
      longList.length > 0 ? round1((longWins / longList.length) * 100) : null,
    longNetR: round2(longList.reduce((s, t) => s + t.netR, 0)),
    shortTrades: shortList.length,
    shortWinRatePct:
      shortList.length > 0 ? round1((shortWins / shortList.length) * 100) : null,
    shortNetR: round2(shortList.reduce((s, t) => s + t.netR, 0)),
    byRegime,
    bestRegimeTagZh: bestRegime ? REGIME_SPECIALTY_TAGS[bestRegime] : null,
    currentRegimeNetR: curStats.totalNetR,
    currentRegimeWinRatePct: curStats.winRatePct,
    currentRegimeTrades: curStats.trades,
    recentTrades: trades.slice(-5).reverse(),
  };
}

export function evaluateSymbolModelFitness(params: {
  symbol: string;
  timeframe: Timeframe;
  klines: Kline[];
  lookbackBars: number;
  cached?: boolean;
}): SymbolModelFitnessReport {
  const t0 = Date.now();
  const { symbol, timeframe, lookbackBars, cached = false } = params;

  // Strictly closed bars, chronologically sorted & deduplicated by openTime
  const dedup = new Map<number, Kline>();
  for (const k of params.klines) {
    if (k.isClosed !== true) continue;
    dedup.set(k.openTime, k);
  }
  const closedKlines = Array.from(dedup.values()).sort(
    (a, b) => a.openTime - b.openTime
  );

  const regimeSeries = classifyMarketRegimeSeries(closedKlines);
  const lastIdx = closedKlines.length - 1;
  const lastPoint = lastIdx >= 0 ? regimeSeries[lastIdx] : null;
  const currentRegimeType: MarketRegimeType = lastPoint?.regime ?? 'RANGING';

  const currentRegime: MarketRegimeSnapshot = {
    regime: currentRegimeType,
    labelZh: REGIME_LABELS[currentRegimeType],
    ema20: lastPoint?.ema20 != null ? round2(lastPoint.ema20) : null,
    ema50: lastPoint?.ema50 != null ? round2(lastPoint.ema50) : null,
    atr14: lastPoint?.atr14 != null ? round2(lastPoint.atr14) : null,
    adx14: lastPoint?.adx14 != null ? round1(lastPoint.adx14) : null,
    emaSpreadAtr:
      lastPoint?.emaSpreadAtr != null ? round2(lastPoint.emaSpreadAtr) : null,
    barTimeMs: lastIdx >= 0 ? closedKlines[lastIdx].openTime : null,
  };

  // Evaluation window: last `lookbackBars` closed bars (leaving at least 1 bar for next-bar open entry)
  const evalEndIdx = closedKlines.length - 2; // need at least i+1 to open
  const evalStartIdx = Math.max(
    WARMUP_BARS,
    closedKlines.length - lookbackBars
  );

  const regimeDistribution: Record<MarketRegimeType, number> = {
    BULLISH: 0,
    BEARISH: 0,
    RANGING: 0,
  };

  const tradesByModel: Record<FitnessModelId, ModelFitnessTradeRecord[]> = {
    SMC: [],
    IFVG: [],
    ICT: [],
    ORDER_FLOW: [],
  };

  const lockedUntilBar: Record<FitnessModelId, number> = {
    SMC: -1,
    IFVG: -1,
    ICT: -1,
    ORDER_FLOW: -1,
  };

  const SLICE_WINDOW = 90; // Sufficient for SMC/IFVG/ICT/OF without O(N^2) blowup

  let evaluatedBars = 0;
  for (let i = evalStartIdx; i <= evalEndIdx; i++) {
    evaluatedBars++;
    const rp = regimeSeries[i];
    if (!rp || rp.atr14 === null || rp.atr14 <= 0) continue;
    regimeDistribution[rp.regime] += 1;

    const sliceStart = Math.max(0, i + 1 - SLICE_WINDOW);
    const slice = closedKlines.slice(sliceStart, i + 1);
    if (slice.length < 40) continue;

    // 1. SMC Model
    if (i > lockedUntilBar.SMC) {
      const smc = evaluateSmcStructure({
        symbol,
        primaryTimeframe: timeframe,
        klinesByTimeframe: { [timeframe]: slice },
        openInterest: null,
        requireFullMultiTimeframe: false,
        provenance: {
          source: 'ModelFitnessEvaluator',
          fetchedAt: new Date(closedKlines[i].closeTime).toISOString(),
          stale: false,
          fallback: false,
          missingData: [],
          isDemo: false,
        },
      });
      let smcSide: 'LONG' | 'SHORT' | null = null;
      if (smc.actionState === 'LONG CANDIDATE') smcSide = 'LONG';
      else if (smc.actionState === 'SHORT CANDIDATE') smcSide = 'SHORT';
      if (smcSide) {
        const settled = settleUnifiedTrade(
          closedKlines,
          i,
          smcSide,
          rp.atr14,
          rp.regime
        );
        if (settled) {
          tradesByModel.SMC.push(settled.trade);
          lockedUntilBar.SMC = settled.exitBarIndex;
        }
      }
    }

    // 2. IFVG Model (independent detection)
    if (i > lockedUntilBar.IFVG) {
      const ifvg = detectInverseFairValueGaps(slice, { atr14: rp.atr14 });
      let ifvgSide: 'LONG' | 'SHORT' | null = null;
      if (ifvg.detected && ifvg.primaryZone) {
        if (ifvg.primaryZone.direction === 'BULL_IFVG') ifvgSide = 'LONG';
        else if (ifvg.primaryZone.direction === 'BEAR_IFVG') ifvgSide = 'SHORT';
      }
      if (ifvgSide) {
        const settled = settleUnifiedTrade(
          closedKlines,
          i,
          ifvgSide,
          rp.atr14,
          rp.regime
        );
        if (settled) {
          tradesByModel.IFVG.push(settled.trade);
          lockedUntilBar.IFVG = settled.exitBarIndex;
        }
      }
    }

    // 3. ICT Model (independent detection)
    if (i > lockedUntilBar.ICT) {
      const ict = analyzeIctConcepts({
        symbol,
        timeframe,
        klines: slice,
        atr14: rp.atr14,
      });
      let ictSide: 'LONG' | 'SHORT' | null = null;
      if (ict.available && ict.score >= 55 && ict.bias !== 'NEUTRAL') {
        ictSide = ict.bias === 'BULLISH' ? 'LONG' : 'SHORT';
      }
      if (ictSide) {
        const settled = settleUnifiedTrade(
          closedKlines,
          i,
          ictSide,
          rp.atr14,
          rp.regime
        );
        if (settled) {
          tradesByModel.ICT.push(settled.trade);
          lockedUntilBar.ICT = settled.exitBarIndex;
        }
      }
    }

    // 4. Order Flow Model (historical Taker Buy Delta / CVD / VP proxy; no historical L2 book)
    if (i > lockedUntilBar.ORDER_FLOW) {
      const of = analyzeOrderFlow({
        symbol,
        timeframe,
        klines: slice,
        atr14: rp.atr14,
        microstructure: null,
      });
      let ofSide: 'LONG' | 'SHORT' | null = null;
      if (
        of.available &&
        of.bias !== 'NEUTRAL' &&
        of.setupType !== 'NONE' &&
        of.score >= 60
      ) {
        ofSide = of.bias === 'BULLISH' ? 'LONG' : 'SHORT';
      }
      if (ofSide) {
        const settled = settleUnifiedTrade(
          closedKlines,
          i,
          ofSide,
          rp.atr14,
          rp.regime
        );
        if (settled) {
          tradesByModel.ORDER_FLOW.push(settled.trade);
          lockedUntilBar.ORDER_FLOW = settled.exitBarIndex;
        }
      }
    }
  }

  const modelIds: FitnessModelId[] = ['SMC', 'IFVG', 'ICT', 'ORDER_FLOW'];
  const models = modelIds.map((id) =>
    summarizeModel(id, tradesByModel[id], currentRegimeType)
  );

  // Top Pick Selection:
  // 1) Prefer models with >= 3 samples in the CURRENT regime (ranked by currentRegimeNetR, tie-break by winRatePct)
  // 2) If none qualify in current regime, fall back to overall models with >= 5 samples (ranked by totalNetR, tie-break by winRatePct)
  // 3) Require positive Net R (> 0) to crown a Top Pick; otherwise honestly report no clear edge.
  let topPickModelId: FitnessModelId | null = null;
  let topPickLabelZh: string | null = null;
  let topPickBasis: 'CURRENT_REGIME' | 'OVERALL_FALLBACK' | 'NONE' = 'NONE';
  let topPickNoteZh = '近區間各模型有效樣本不足或尚無正期望值優勢';

  const regimeCandidates = models
    .filter((m) => m.currentRegimeTrades >= MIN_REGIME_SAMPLES)
    .sort((a, b) => {
      if (b.currentRegimeNetR !== a.currentRegimeNetR) {
        return b.currentRegimeNetR - a.currentRegimeNetR;
      }
      return (b.currentRegimeWinRatePct ?? 0) - (a.currentRegimeWinRatePct ?? 0);
    });

  if (regimeCandidates.length > 0 && regimeCandidates[0].currentRegimeNetR > 0) {
    const winner = regimeCandidates[0];
    topPickModelId = winner.modelId;
    topPickLabelZh = winner.labelZh;
    topPickBasis = 'CURRENT_REGIME';
    topPickNoteZh = `在目前「${currentRegime.labelZh}」下表現最佳（${winner.currentRegimeTrades} 次 · 勝率 ${winner.currentRegimeWinRatePct ?? 0}% · ${winner.currentRegimeNetR >= 0 ? '+' : ''}${winner.currentRegimeNetR}R）`;
  } else {
    const overallCandidates = models
      .filter((m) => !m.insufficientSample)
      .sort((a, b) => {
        if (b.totalNetR !== a.totalNetR) return b.totalNetR - a.totalNetR;
        return (b.winRatePct ?? 0) - (a.winRatePct ?? 0);
      });

    if (overallCandidates.length > 0 && overallCandidates[0].totalNetR > 0) {
      const winner = overallCandidates[0];
      topPickModelId = winner.modelId;
      topPickLabelZh = winner.labelZh;
      topPickBasis = 'OVERALL_FALLBACK';
      topPickNoteZh = `當前市況樣本不足 (<${MIN_REGIME_SAMPLES})，改採全區間最佳（${winner.trades} 次 · 勝率 ${winner.winRatePct ?? 0}% · +${winner.totalNetR}R）`;
    } else if (regimeCandidates.length > 0 || overallCandidates.length > 0) {
      topPickBasis = 'NONE';
      topPickNoteZh = '本區間四套模型淨期望值皆 ≤ 0R，建議觀望或切換其他週期';
    }
  }

  const approxDays = round1((lookbackBars * timeframeMinutes(timeframe)) / 1440);

  return {
    symbol,
    timeframe,
    lookbackBars,
    actualBarsEvaluated: evaluatedBars,
    approxDays,
    currentRegime,
    regimeDistribution,
    models,
    topPickModelId,
    topPickLabelZh,
    topPickBasis,
    topPickNoteZh,
    settlementConfig: {
      stopAtrMultiple: STOP_ATR_MULTIPLE,
      rewardRiskRatio: REWARD_RISK_RATIO,
      maxHoldingBars: MAX_HOLDING_BARS,
      roundTripCostPct: round2(ROUND_TRIP_COST_PCT * 100),
      minOverallSamples: MIN_OVERALL_SAMPLES,
      minRegimeSamples: MIN_REGIME_SAMPLES,
    },
    orderFlowProxyDisclosureZh:
      'Order Flow 歷史回測採用 Binance K 線主動買入成交額 (Taker Buy Quote Volume) 代理計算 Delta / CVD / 放量吸收與 Volume Profile，不含歷史 L2 掛單簿深度。',
    computedAt: new Date().toISOString(),
    cached,
    computeMs: Date.now() - t0,
  };
}
