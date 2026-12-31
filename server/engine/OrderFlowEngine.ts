import {
  Kline,
  MarketMicrostructureAnalysis,
  OrderFlowAbsorptionEvent,
  OrderFlowAnalysis,
  OrderFlowBar,
  OrderFlowBookSummary,
  OrderFlowImbalanceEvent,
  OrderFlowSetupType,
  Timeframe,
  VolumeProfileBin,
  VolumeProfileSummary,
} from '../../src/types/market.ts';
import { selectClosedCandles } from '../market/ClosedCandleSeries.ts';
import { analyseCvdFromKlines } from './SignalConfidence.ts';

function roundTo(val: number, decimals = 2): number {
  if (!Number.isFinite(val)) return 0;
  const f = Math.pow(10, decimals);
  return Math.round(val * f) / f;
}

function roundPrice(val: number): number {
  if (!Number.isFinite(val) || val === 0) return 0;
  const abs = Math.abs(val);
  if (abs >= 1000) return Number(val.toFixed(2));
  if (abs >= 1) return Number(val.toFixed(4));
  return Number(val.toPrecision(6));
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export interface AnalyzeOrderFlowInput {
  symbol: string;
  timeframe: Timeframe;
  klines: Kline[];
  atr14?: number | null;
  microstructure?: MarketMicrostructureAnalysis | null;
  windowBars?: number;
  profileBins?: number;
}

function resolveBarBuySellQuote(k: Kline): {
  totalQuote: number;
  buyQuote: number;
  sellQuote: number;
  hasTaker: boolean;
} {
  const totalQuote =
    Number.isFinite(k.quoteVolume) && k.quoteVolume > 0
      ? k.quoteVolume
      : Number.isFinite(k.volume) && k.volume > 0 && k.close > 0
        ? k.volume * k.close
        : 0;
  if (totalQuote <= 0) {
    return { totalQuote: 0, buyQuote: 0, sellQuote: 0, hasTaker: false };
  }
  if (typeof k.takerBuyQuoteVolume === 'number' && Number.isFinite(k.takerBuyQuoteVolume) && k.takerBuyQuoteVolume >= 0) {
    const buy = Math.min(totalQuote, k.takerBuyQuoteVolume);
    return { totalQuote, buyQuote: buy, sellQuote: Math.max(0, totalQuote - buy), hasTaker: true };
  }
  if (
    typeof k.takerBuyVolume === 'number' &&
    Number.isFinite(k.takerBuyVolume) &&
    k.takerBuyVolume >= 0 &&
    k.volume > 0
  ) {
    const ratio = Math.min(1, Math.max(0, k.takerBuyVolume / k.volume));
    const buy = totalQuote * ratio;
    return { totalQuote, buyQuote: buy, sellQuote: Math.max(0, totalQuote - buy), hasTaker: true };
  }
  return { totalQuote, buyQuote: totalQuote / 2, sellQuote: totalQuote / 2, hasTaker: false };
}

function buildVolumeProfile(
  bars: Array<{ bar: Kline; totalQuote: number; buyQuote: number; sellQuote: number }>,
  lastPrice: number,
  numBins: number
): VolumeProfileSummary | null {
  if (bars.length < 8) return null;
  let minLow = Infinity;
  let maxHigh = -Infinity;
  for (const item of bars) {
    if (item.bar.low < minLow) minLow = item.bar.low;
    if (item.bar.high > maxHigh) maxHigh = item.bar.high;
  }
  if (!Number.isFinite(minLow) || !Number.isFinite(maxHigh) || maxHigh <= minLow) return null;

  const binCount = Math.max(10, Math.min(32, numBins));
  const step = (maxHigh - minLow) / binCount;
  const bins: VolumeProfileBin[] = Array.from({ length: binCount }, (_, idx) => {
    const priceLow = minLow + idx * step;
    const priceHigh = priceLow + step;
    return {
      priceLow: roundPrice(priceLow),
      priceHigh: roundPrice(priceHigh),
      priceMid: roundPrice((priceLow + priceHigh) / 2),
      totalQuoteVolume: 0,
      buyQuoteVolume: 0,
      sellQuoteVolume: 0,
      deltaQuoteVolume: 0,
      volumeSharePct: 0,
      isPoc: false,
      inValueArea: false,
    };
  });

  let grandTotal = 0;
  for (const item of bars) {
    if (item.totalQuote <= 0) continue;
    const loIdx = Math.max(0, Math.min(binCount - 1, Math.floor((item.bar.low - minLow) / step)));
    const hiIdx = Math.max(loIdx, Math.min(binCount - 1, Math.floor((item.bar.high - minLow) / step)));
    const span = hiIdx - loIdx + 1;
    const totalPerBin = item.totalQuote / span;
    const buyPerBin = item.buyQuote / span;
    const sellPerBin = item.sellQuote / span;
    for (let b = loIdx; b <= hiIdx; b++) {
      bins[b].totalQuoteVolume += totalPerBin;
      bins[b].buyQuoteVolume += buyPerBin;
      bins[b].sellQuoteVolume += sellPerBin;
    }
    grandTotal += item.totalQuote;
  }

  if (grandTotal <= 0) return null;

  let pocIdx = 0;
  for (let i = 0; i < bins.length; i++) {
    bins[i].totalQuoteVolume = roundTo(bins[i].totalQuoteVolume, 2);
    bins[i].buyQuoteVolume = roundTo(bins[i].buyQuoteVolume, 2);
    bins[i].sellQuoteVolume = roundTo(bins[i].sellQuoteVolume, 2);
    bins[i].deltaQuoteVolume = roundTo(bins[i].buyQuoteVolume - bins[i].sellQuoteVolume, 2);
    bins[i].volumeSharePct = roundTo((bins[i].totalQuoteVolume / grandTotal) * 100, 2);
    if (bins[i].totalQuoteVolume > bins[pocIdx].totalQuoteVolume) {
      pocIdx = i;
    }
  }
  bins[pocIdx].isPoc = true;

  // Value Area (70% of total volume expanding outward from POC)
  let vaLowIdx = pocIdx;
  let vaHighIdx = pocIdx;
  let accVol = bins[pocIdx].totalQuoteVolume;
  const targetVol = grandTotal * 0.7;
  while (accVol < targetVol && (vaLowIdx > 0 || vaHighIdx < binCount - 1)) {
    const downVol = vaLowIdx > 0 ? bins[vaLowIdx - 1].totalQuoteVolume : -1;
    const upVol = vaHighIdx < binCount - 1 ? bins[vaHighIdx + 1].totalQuoteVolume : -1;
    if (upVol >= downVol && vaHighIdx < binCount - 1) {
      vaHighIdx++;
      accVol += bins[vaHighIdx].totalQuoteVolume;
    } else if (vaLowIdx > 0) {
      vaLowIdx--;
      accVol += bins[vaLowIdx].totalQuoteVolume;
    } else {
      break;
    }
  }
  for (let i = vaLowIdx; i <= vaHighIdx; i++) {
    bins[i].inValueArea = true;
  }

  const poc = bins[pocIdx].priceMid;
  const val = bins[vaLowIdx].priceLow;
  const vah = bins[vaHighIdx].priceHigh;
  const pricePosition: VolumeProfileSummary['pricePosition'] =
    lastPrice > vah ? 'ABOVE_VAH' : lastPrice < val ? 'BELOW_VAL' : 'INSIDE_VA';

  return {
    windowBars: bars.length,
    poc,
    vah,
    val,
    pricePosition,
    distanceToPocPct: lastPrice > 0 ? roundTo(((lastPrice - poc) / lastPrice) * 100, 3) : 0,
    bins,
  };
}

function summarizeL2Book(micro: MarketMicrostructureAnalysis | null | undefined): OrderFlowBookSummary {
  const ob = micro?.orderbook;
  if (!ob || ob.status !== 'READY') {
    return {
      available: false,
      obi50bpsPct: null,
      obi100bpsPct: null,
      bookBias: 'UNAVAILABLE',
      nearestBidWall: null,
      nearestAskWall: null,
      summaryZh: '即時 L2 訂單簿不可用，僅顯示已收盤 K 線主動買賣流與 Volume Profile',
    };
  }
  const obi50 = ob.obi50bpsPct ?? null;
  const obi100 = ob.obi100bpsPct ?? null;
  const effectiveObi = obi50 ?? obi100 ?? 0;
  const bookBias: OrderFlowBookSummary['bookBias'] =
    effectiveObi >= 15
      ? 'BID_HEAVY'
      : effectiveObi <= -15
        ? 'ASK_HEAVY'
        : 'BALANCED';

  const nearestBidWall =
    [...(ob.bidWalls ?? [])].sort((a, b) => Math.abs(a.distancePct) - Math.abs(b.distancePct))[0] ?? null;
  const nearestAskWall =
    [...(ob.askWalls ?? [])].sort((a, b) => Math.abs(a.distancePct) - Math.abs(b.distancePct))[0] ?? null;

  const summaryZh =
    bookBias === 'BID_HEAVY'
      ? `盤口買盤偏重（±0.5% OBI ${obi50 !== null ? `${obi50 > 0 ? '+' : ''}${obi50.toFixed(1)}%` : 'N/A'}）${nearestBidWall ? `，下方支撐牆 @ ${nearestBidWall.price}` : ''}`
      : bookBias === 'ASK_HEAVY'
        ? `盤口賣壓偏重（±0.5% OBI ${obi50 !== null ? `${obi50 > 0 ? '+' : ''}${obi50.toFixed(1)}%` : 'N/A'}）${nearestAskWall ? `，上方阻力牆 @ ${nearestAskWall.price}` : ''}`
        : `盤口買賣相對均衡（±0.5% OBI ${obi50 !== null ? `${obi50.toFixed(1)}%` : 'N/A'}）`;

  return {
    available: true,
    obi50bpsPct: obi50,
    obi100bpsPct: obi100,
    bookBias,
    nearestBidWall: nearestBidWall
      ? {
          price: nearestBidWall.price,
          notionalUsd: nearestBidWall.notionalUsd,
          distancePct: nearestBidWall.distancePct,
        }
      : null,
    nearestAskWall: nearestAskWall
      ? {
          price: nearestAskWall.price,
          notionalUsd: nearestAskWall.notionalUsd,
          distancePct: nearestAskWall.distancePct,
        }
      : null,
    summaryZh,
  };
}

/**
 * Pure, independent Order Flow analyzer.
 * Never mutates or reads SMC gates — strictly analyzes closed-bar taker delta,
 * CVD divergence, absorption, aggressive initiative imbalance, Volume Profile,
 * and live L2 orderbook pressure.
 */
export function analyzeOrderFlow(input: AnalyzeOrderFlowInput): OrderFlowAnalysis {
  const confirmed = selectClosedCandles(input.klines ?? []);
  const windowBars = Math.max(16, Math.min(80, input.windowBars ?? 48));
  const recent = confirmed.slice(-windowBars);
  const book = summarizeL2Book(input.microstructure);

  if (recent.length < 8) {
    return {
      symbol: input.symbol,
      timeframe: input.timeframe,
      available: false,
      takerDataAvailable: false,
      bias: 'UNAVAILABLE',
      score: 0,
      setupType: 'NONE',
      cvdDivergence: 'UNAVAILABLE',
      cvdChangeQuote: 0,
      latestDeltaQuote: 0,
      latestDeltaPct: 0,
      stackedInitiativeSide: 'NONE',
      stackedInitiativeCount: 0,
      bars: [],
      absorptionEvents: [],
      imbalanceEvents: [],
      volumeProfile: null,
      book,
      keySignalZh: '已收盤 K 線不足，暫無法計算獨立 Order Flow',
      evidenceZh: [],
      dataDisclosureZh: '資料不足（需至少 8 根已收盤 K 線）；絕不捏造逐筆 Tick Footprint 數據。',
    };
  }

  const parsed = recent.map((bar) => ({
    bar,
    ...resolveBarBuySellQuote(bar),
  }));
  const takerBarsCount = parsed.filter((p) => p.hasTaker).length;
  const takerDataAvailable = takerBarsCount >= Math.max(8, Math.floor(recent.length * 0.7));

  let runningCvd = 0;
  const bars: OrderFlowBar[] = parsed.map((p) => {
    const deltaQuote = takerDataAvailable ? p.buyQuote - p.sellQuote : 0;
    const deltaPct =
      takerDataAvailable && p.totalQuote > 0 ? (deltaQuote / p.totalQuote) * 100 : 0;
    runningCvd += deltaQuote;
    return {
      openTime: p.bar.openTime,
      closeTime: p.bar.closeTime,
      close: p.bar.close,
      totalQuoteVolume: roundTo(p.totalQuote, 2),
      buyQuoteVolume: roundTo(p.buyQuote, 2),
      sellQuoteVolume: roundTo(p.sellQuote, 2),
      deltaQuote: roundTo(deltaQuote, 2),
      deltaPct: roundTo(deltaPct, 2),
      cvdQuote: roundTo(runningCvd, 2),
    };
  });

  const lastPrice = recent[recent.length - 1].close;
  const volumeProfile = buildVolumeProfile(parsed, lastPrice, input.profileBins ?? 20);

  // Calibrated 32-bar CVD divergence (shared math with SignalConfidence, read-only)
  const cvdStat = takerDataAvailable
    ? analyseCvdFromKlines(confirmed, { atr14: input.atr14 })
    : { divergence: 'UNAVAILABLE' as const, netDelta: null, periodPricePct: null, validBars: 0 };

  // Median quote volume over prior baseline bars for relative volume check
  const medVol = median(parsed.map((p) => p.totalQuote).filter((v) => v > 0));
  const absorptionEvents: OrderFlowAbsorptionEvent[] = [];
  const imbalanceEvents: OrderFlowImbalanceEvent[] = [];

  const scanStart = Math.max(0, parsed.length - 12);
  for (let i = scanStart; i < parsed.length; i++) {
    const item = parsed[i];
    const bar = item.bar;
    const barOf = bars[i];
    const range = Math.max(bar.high - bar.low, 1e-12);
    const body = Math.abs(bar.close - bar.open);
    const bodyRatio = body / range;
    const closePos = (bar.close - bar.low) / range; // 0 = low, 1 = high
    const lowerWickRatio = (Math.min(bar.open, bar.close) - bar.low) / range;
    const upperWickRatio = (bar.high - Math.max(bar.open, bar.close)) / range;
    const rvol = medVol > 0 ? item.totalQuote / medVol : 1;

    if (takerDataAvailable && rvol >= 1.45) {
      // Buyer Absorption: aggressive selling (negative delta) absorbed near lows -> closes upper half
      if (barOf.deltaPct <= -10 && (closePos >= 0.55 || lowerWickRatio >= 0.42) && bodyRatio <= 0.55) {
        absorptionEvents.push({
          side: 'BUYER_ABSORPTION',
          openTime: bar.openTime,
          price: roundPrice(bar.low),
          closePrice: roundPrice(bar.close),
          rvol: roundTo(rvol, 2),
          deltaPct: barOf.deltaPct,
          descriptionZh: `低位買方吸收：放量 ${rvol.toFixed(1)}x 且主動賣盤佔優 (${barOf.deltaPct.toFixed(1)}%)，但下影線承接收於高半部`,
        });
      }
      // Seller Absorption: aggressive buying (positive delta) absorbed near highs -> closes lower half
      if (barOf.deltaPct >= 10 && (closePos <= 0.45 || upperWickRatio >= 0.42) && bodyRatio <= 0.55) {
        absorptionEvents.push({
          side: 'SELLER_ABSORPTION',
          openTime: bar.openTime,
          price: roundPrice(bar.high),
          closePrice: roundPrice(bar.close),
          rvol: roundTo(rvol, 2),
          deltaPct: barOf.deltaPct,
          descriptionZh: `高位賣方吸收：放量 ${rvol.toFixed(1)}x 且主動買盤佔優 (+${barOf.deltaPct.toFixed(1)}%)，但上影線受阻收於低半部`,
        });
      }
      // Aggressive Initiative Imbalance
      if (Math.abs(barOf.deltaPct) >= 20 && bodyRatio >= 0.48) {
        const isBuy = barOf.deltaPct > 0 && bar.close > bar.open;
        const isSell = barOf.deltaPct < 0 && bar.close < bar.open;
        if (isBuy || isSell) {
          imbalanceEvents.push({
            side: isBuy ? 'AGGRESSIVE_BUY' : 'AGGRESSIVE_SELL',
            openTime: bar.openTime,
            price: roundPrice(bar.close),
            rvol: roundTo(rvol, 2),
            deltaPct: barOf.deltaPct,
            descriptionZh: isBuy
              ? `主動買盤失衡推升：量能 ${rvol.toFixed(1)}x，Delta +${barOf.deltaPct.toFixed(1)}%`
              : `主動賣盤失衡下砸：量能 ${rvol.toFixed(1)}x，Delta ${barOf.deltaPct.toFixed(1)}%`,
          });
        }
      }
    }
  }

  // Detect trailing stacked aggressive initiative bars
  let stackedSide: 'BUY' | 'SELL' | 'NONE' = 'NONE';
  let stackedCount = 0;
  if (takerDataAvailable && bars.length >= 2) {
    const lastDelta = bars[bars.length - 1].deltaPct;
    if (Math.abs(lastDelta) >= 12) {
      const wantBuy = lastDelta > 0;
      for (let i = bars.length - 1; i >= Math.max(0, bars.length - 6); i--) {
        if (wantBuy ? bars[i].deltaPct >= 10 : bars[i].deltaPct <= -10) {
          stackedCount++;
        } else {
          break;
        }
      }
      if (stackedCount >= 2) {
        stackedSide = wantBuy ? 'BUY' : 'SELL';
      }
    }
  }

  // Independent Order Flow Score (0-100) & Bias
  let bullPts = 0;
  let bearPts = 0;
  const evidenceZh: string[] = [];

  if (cvdStat.divergence === 'BULLISH_ABSORPTION') {
    bullPts += 28;
    evidenceZh.push('32 根 CVD 呈多頭吸收背離（價格偏弱但主動買流累積）');
  } else if (cvdStat.divergence === 'BEARISH_EXHAUSTION') {
    bearPts += 28;
    evidenceZh.push('32 根 CVD 呈空頭衰竭背離（價格偏高但主動買力下滑）');
  } else if (cvdStat.divergence === 'CONFIRMED_TREND') {
    if ((cvdStat.periodPricePct ?? 0) > 0 && (cvdStat.netDelta ?? 0) > 0) {
      bullPts += 20;
      evidenceZh.push('32 根價格與 CVD 同步上行（趨勢買盤確認）');
    } else if ((cvdStat.periodPricePct ?? 0) < 0 && (cvdStat.netDelta ?? 0) < 0) {
      bearPts += 20;
      evidenceZh.push('32 根價格與 CVD 同步下行（趨勢賣盤確認）');
    }
  }

  const latestAbs = absorptionEvents[absorptionEvents.length - 1] ?? null;
  if (latestAbs) {
    if (latestAbs.side === 'BUYER_ABSORPTION') {
      bullPts += 24;
      evidenceZh.push(latestAbs.descriptionZh);
    } else {
      bearPts += 24;
      evidenceZh.push(latestAbs.descriptionZh);
    }
  }

  const latestImb = imbalanceEvents[imbalanceEvents.length - 1] ?? null;
  if (latestImb) {
    if (latestImb.side === 'AGGRESSIVE_BUY') {
      bullPts += 18;
      evidenceZh.push(latestImb.descriptionZh);
    } else {
      bearPts += 18;
      evidenceZh.push(latestImb.descriptionZh);
    }
  }

  if (stackedSide === 'BUY' && stackedCount >= 2) {
    bullPts += Math.min(16, stackedCount * 5);
    evidenceZh.push(`連續 ${stackedCount} 根主動買盤 Delta 堆疊`);
  } else if (stackedSide === 'SELL' && stackedCount >= 2) {
    bearPts += Math.min(16, stackedCount * 5);
    evidenceZh.push(`連續 ${stackedCount} 根主動賣盤 Delta 堆疊`);
  }

  if (book.available) {
    if (book.bookBias === 'BID_HEAVY') {
      bullPts += 16;
      evidenceZh.push(book.summaryZh);
    } else if (book.bookBias === 'ASK_HEAVY') {
      bearPts += 16;
      evidenceZh.push(book.summaryZh);
    }
    if (book.nearestBidWall && Math.abs(book.nearestBidWall.distancePct) <= 1.2) {
      bullPts += 10;
    }
    if (book.nearestAskWall && Math.abs(book.nearestAskWall.distancePct) <= 1.2) {
      bearPts += 10;
    }
  }

  if (volumeProfile) {
    if (volumeProfile.pricePosition === 'ABOVE_VAH') {
      bullPts += 8;
      evidenceZh.push(`現價位於 Volume Profile VAH (${volumeProfile.vah}) 上方（突破價值區）`);
    } else if (volumeProfile.pricePosition === 'BELOW_VAL') {
      bearPts += 8;
      evidenceZh.push(`現價位於 Volume Profile VAL (${volumeProfile.val}) 下方（跌破價值區）`);
    } else if (Math.abs(volumeProfile.distanceToPocPct) <= 0.35) {
      evidenceZh.push(`現價貼近最大成交控制點 POC (${volumeProfile.poc})`);
    }
  }

  const isAvailable = takerDataAvailable || book.available;
  const netDiff = bullPts - bearPts;
  const dominantPts = Math.max(bullPts, bearPts);
  const score = isAvailable
    ? Math.max(0, Math.min(100, Math.round(dominantPts)))
    : 0;
  const bias: OrderFlowAnalysis['bias'] =
    !isAvailable
      ? 'UNAVAILABLE'
      : netDiff >= 14
        ? 'BULLISH'
        : netDiff <= -14
          ? 'BEARISH'
          : 'NEUTRAL';

  let setupType: OrderFlowSetupType = 'NONE';
  if (latestAbs && ((bias === 'BULLISH' && latestAbs.side === 'BUYER_ABSORPTION') || (bias === 'BEARISH' && latestAbs.side === 'SELLER_ABSORPTION'))) {
    setupType = 'ABSORPTION_REVERSAL';
  } else if (
    book.available &&
    ((bias === 'BULLISH' && book.bookBias === 'BID_HEAVY' && book.nearestBidWall) ||
      (bias === 'BEARISH' && book.bookBias === 'ASK_HEAVY' && book.nearestAskWall))
  ) {
    setupType = 'LIMIT_WALL_DEFENSE';
  } else if (cvdStat.divergence === 'BULLISH_ABSORPTION' || cvdStat.divergence === 'BEARISH_EXHAUSTION') {
    setupType = 'CVD_DIVERGENCE';
  } else if (latestImb || stackedCount >= 2) {
    setupType = 'INITIATIVE_BREAKOUT';
  }

  const lastBar = bars[bars.length - 1];
  const keySignalZh =
    bias === 'BULLISH'
      ? `獨立訂單流偏多（${score} 分）：${evidenceZh[0] ?? '主動買盤與盤口承接佔優'}`
      : bias === 'BEARISH'
        ? `獨立訂單流偏空（${score} 分）：${evidenceZh[0] ?? '主動賣盤與上方壓單佔優'}`
        : bias === 'NEUTRAL'
          ? `獨立訂單流中性平衡（買 ${bullPts} / 賣 ${bearPts}）：尚未出現明顯單邊失衡`
          : '交易所未提供主動買賣量與 L2 盤口，無法判讀訂單流';

  return {
    symbol: input.symbol,
    timeframe: input.timeframe,
    available: takerDataAvailable || book.available,
    takerDataAvailable,
    bias,
    score,
    setupType,
    cvdDivergence: cvdStat.divergence,
    cvdChangeQuote: roundTo(runningCvd, 2),
    latestDeltaQuote: lastBar?.deltaQuote ?? 0,
    latestDeltaPct: lastBar?.deltaPct ?? 0,
    stackedInitiativeSide: stackedSide,
    stackedInitiativeCount: stackedCount,
    bars,
    absorptionEvents: absorptionEvents.slice(-5).reverse(),
    imbalanceEvents: imbalanceEvents.slice(-5).reverse(),
    volumeProfile,
    book,
    keySignalZh,
    evidenceZh,
    dataDisclosureZh: takerDataAvailable
      ? '基於已收盤 K 線主動買賣量（Taker Buy/Sell Quote Volume）與即時 L2 訂單簿計算，與 SMC 結構引擎完全獨立。'
      : '此交易所 K 線未附主動買賣量，僅以即時 L2 訂單簿與量價分布輔助判讀。',
  };
}
