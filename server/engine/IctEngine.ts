import {
  IctAmdPhase,
  IctAnalysis,
  IctAsianRange,
  IctBreakerBlock,
  IctJudasSwing,
  IctKillzoneId,
  IctLiquidityDraw,
  IctSetupType,
  IctSilverBulletWindow,
  IfvgAnalysis,
  Kline,
  PremiumDiscountRange,
  SmcFvgEvidence,
  Timeframe,
} from '../../src/types/market.ts';
import { selectClosedCandles } from '../market/ClosedCandleSeries.ts';

function roundPrice(value: number): number {
  if (!Number.isFinite(value) || value === 0) return 0;
  const abs = Math.abs(value);
  if (abs >= 1000) return Number(value.toFixed(2));
  if (abs >= 1) return Number(value.toFixed(4));
  return Number(value.toPrecision(6));
}

function roundTo(value: number, decimals = 2): number {
  if (!Number.isFinite(value)) return 0;
  const f = Math.pow(10, decimals);
  return Math.round(value * f) / f;
}

export interface AnalyzeIctInput {
  symbol: string;
  timeframe: Timeframe;
  klines: Kline[];
  atr14?: number | null;
  premiumDiscount?: PremiumDiscountRange | null;
  fvg?: SmcFvgEvidence | null;
  ifvgAnalysis?: IfvgAnalysis | null;
  swingConfirmationBars?: number;
}

function classifyIctKillzone(utcHour: number): {
  killzone: IctKillzoneId;
  killzoneLabelZh: string;
  inKillzone: boolean;
  silverBullet: IctSilverBulletWindow;
  silverBulletLabelZh: string;
} {
  let killzone: IctKillzoneId = 'OFF_KILLZONE';
  let killzoneLabelZh = '非主要機構 Killzone 時段';
  let inKillzone = false;

  if (utcHour >= 0 && utcHour < 7) {
    killzone = 'ASIA_RANGE';
    killzoneLabelZh = '亞洲盤累積區間 (UTC 00–07)';
    inKillzone = false;
  } else if (utcHour >= 7 && utcHour < 10) {
    killzone = 'LONDON_KILLZONE';
    killzoneLabelZh = '倫敦開盤 Killzone (UTC 07–10)';
    inKillzone = true;
  } else if (utcHour >= 12 && utcHour < 15) {
    killzone = 'NY_AM_KILLZONE';
    killzoneLabelZh = '紐約早盤 Killzone (UTC 12–15)';
    inKillzone = true;
  } else if (utcHour >= 18 && utcHour < 20) {
    killzone = 'NY_PM_KILLZONE';
    killzoneLabelZh = '紐約午後 Killzone (UTC 18–20)';
    inKillzone = true;
  }

  let silverBullet: IctSilverBulletWindow = 'NONE';
  let silverBulletLabelZh = '非 Silver Bullet 窗口';
  if (utcHour === 7) {
    silverBullet = 'LONDON_SB';
    silverBulletLabelZh = '倫敦 Silver Bullet (UTC 07–08)';
  } else if (utcHour === 14) {
    silverBullet = 'NY_AM_SB';
    silverBulletLabelZh = '紐約早盤 Silver Bullet (UTC 14–15)';
  } else if (utcHour === 18) {
    silverBullet = 'NY_PM_SB';
    silverBulletLabelZh = '紐約午後 Silver Bullet (UTC 18–19)';
  }

  return {
    killzone,
    killzoneLabelZh,
    inKillzone,
    silverBullet,
    silverBulletLabelZh,
  };
}

interface ConfirmedSwing {
  index: number;
  type: 'HIGH' | 'LOW';
  price: number;
  time: number;
}

/**
 * Strictly confirmed swings using right-side lag `i + n <= lastIdx` (zero lookahead).
 */
function findZeroLookaheadSwings(bars: Kline[], n: number): ConfirmedSwing[] {
  const out: ConfirmedSwing[] = [];
  const lastIdx = bars.length - 1;
  for (let i = n; i <= lastIdx - n; i++) {
    let isHigh = true;
    let isLow = true;
    for (let k = 1; k <= n; k++) {
      if (bars[i].high <= bars[i - k].high || bars[i].high < bars[i + k].high) {
        isHigh = false;
      }
      if (bars[i].low >= bars[i - k].low || bars[i].low > bars[i + k].low) {
        isLow = false;
      }
      if (!isHigh && !isLow) break;
    }
    if (isHigh) {
      out.push({ index: i, type: 'HIGH', price: bars[i].high, time: bars[i].openTime });
    }
    if (isLow) {
      out.push({ index: i, type: 'LOW', price: bars[i].low, time: bars[i].openTime });
    }
  }
  return out;
}

/**
 * Detects ICT Breaker Blocks (failed opposing swing / OB broken decisively by closed body).
 * Zero lookahead: only uses confirmed swings with `pivot.index + n <= breakIdx`.
 */
function detectIctBreakerBlocks(
  bars: Kline[],
  swings: ConfirmedSwing[],
  swingBars: number,
  atr: number
): IctBreakerBlock[] {
  const lastIdx = bars.length - 1;
  const lastClose = bars[lastIdx].close;
  const minLookbackIdx = Math.max(0, lastIdx - 60);
  const candidates: IctBreakerBlock[] = [];

  const highs = swings.filter((s) => s.type === 'HIGH' && s.index >= minLookbackIdx);
  const lows = swings.filter((s) => s.type === 'LOW' && s.index >= minLookbackIdx);

  // 1. Bullish Breaker Block:
  // A prior swing high (preceded by a lower low sweep) gets decisively broken upward.
  for (let hIdx = 0; hIdx < highs.length; hIdx++) {
    const sh = highs[hIdx];
    const originBar = bars[sh.index];
    // Confirm there was a lower low after sh (the sweep leg that trapped shorts)
    const sweepLow = lows.find((l) => l.index > sh.index && l.index <= sh.index + 16);
    if (!sweepLow) continue;

    const zoneLow = Math.min(originBar.open, originBar.close);
    const zoneHigh = originBar.high;
    if (zoneHigh <= zoneLow) continue;
    const minWidth = atr > 0 ? atr * 0.12 : originBar.close * 0.0005;
    if (zoneHigh - zoneLow < minWidth) continue;

    const earliestBreak = Math.max(sweepLow.index + 1, sh.index + swingBars);
    let brokenIdx = -1;
    for (let j = earliestBreak; j <= lastIdx; j++) {
      const b = bars[j];
      const body = b.close - b.open;
      const range = Math.max(b.high - b.low, 1e-9);
      const minBody = atr > 0 ? atr * 0.4 : b.close * 0.002;
      if (b.close > zoneHigh && body >= minBody && body / range >= 0.45) {
        brokenIdx = j;
        break;
      }
    }
    if (brokenIdx < 0 || lastIdx - brokenIdx > 16) continue;

    let invalidated = false;
    let retested = false;
    for (let k = brokenIdx + 1; k <= lastIdx; k++) {
      if (bars[k].close < zoneLow) {
        invalidated = true;
        break;
      }
      if (bars[k].low <= zoneHigh && bars[k].high >= zoneLow) {
        retested = true;
      }
    }
    if (invalidated) continue;

    const midpoint = (zoneLow + zoneHigh) / 2;
    candidates.push({
      direction: 'BULL_BREAKER',
      low: roundPrice(zoneLow),
      high: roundPrice(zoneHigh),
      midpoint: roundPrice(midpoint),
      originTime: originBar.openTime,
      brokenTime: bars[brokenIdx].openTime,
      brokenBarIndex: brokenIdx,
      ageBars: lastIdx - brokenIdx,
      retested,
      invalidated: false,
      distancePct: lastClose > 0 ? roundTo(((lastClose - midpoint) / lastClose) * 100, 3) : 0,
    });
  }

  // 2. Bearish Breaker Block:
  // A prior swing low (followed by a higher high sweep) gets decisively broken downward.
  for (let lIdx = 0; lIdx < lows.length; lIdx++) {
    const sl = lows[lIdx];
    const originBar = bars[sl.index];
    const sweepHigh = highs.find((h) => h.index > sl.index && h.index <= sl.index + 16);
    if (!sweepHigh) continue;

    const zoneLow = originBar.low;
    const zoneHigh = Math.max(originBar.open, originBar.close);
    if (zoneHigh <= zoneLow) continue;
    const minWidth = atr > 0 ? atr * 0.12 : originBar.close * 0.0005;
    if (zoneHigh - zoneLow < minWidth) continue;

    const earliestBreak = Math.max(sweepHigh.index + 1, sl.index + swingBars);
    let brokenIdx = -1;
    for (let j = earliestBreak; j <= lastIdx; j++) {
      const b = bars[j];
      const body = b.open - b.close;
      const range = Math.max(b.high - b.low, 1e-9);
      const minBody = atr > 0 ? atr * 0.4 : b.close * 0.002;
      if (b.close < zoneLow && body >= minBody && body / range >= 0.45) {
        brokenIdx = j;
        break;
      }
    }
    if (brokenIdx < 0 || lastIdx - brokenIdx > 16) continue;

    let invalidated = false;
    let retested = false;
    for (let k = brokenIdx + 1; k <= lastIdx; k++) {
      if (bars[k].close > zoneHigh) {
        invalidated = true;
        break;
      }
      if (bars[k].high >= zoneLow && bars[k].low <= zoneHigh) {
        retested = true;
      }
    }
    if (invalidated) continue;

    const midpoint = (zoneLow + zoneHigh) / 2;
    candidates.push({
      direction: 'BEAR_BREAKER',
      low: roundPrice(zoneLow),
      high: roundPrice(zoneHigh),
      midpoint: roundPrice(midpoint),
      originTime: originBar.openTime,
      brokenTime: bars[brokenIdx].openTime,
      brokenBarIndex: brokenIdx,
      ageBars: lastIdx - brokenIdx,
      retested,
      invalidated: false,
      distancePct: lastClose > 0 ? roundTo(((midpoint - lastClose) / lastClose) * 100, 3) : 0,
    });
  }

  // Most recently flipped first, deduplicate overlapping zones of the same direction
  candidates.sort((a, b) => b.brokenBarIndex - a.brokenBarIndex);
  const kept: IctBreakerBlock[] = [];
  for (const c of candidates) {
    const overlaps = kept.some(
      (k) =>
        k.direction === c.direction &&
        Math.min(k.high, c.high) >= Math.max(k.low, c.low)
    );
    if (!overlaps) {
      kept.push(c);
      if (kept.length >= 4) break;
    }
  }
  return kept;
}

/**
 * Detects ICT Equal Highs (EQH), Equal Lows (EQL), and unswept session/day draws on liquidity.
 */
function detectLiquidityDraws(params: {
  swings: ConfirmedSwing[];
  lastClose: number;
  atr: number;
  asianRange: IctAsianRange | null;
  pdh: number | null;
  pdl: number | null;
}): IctLiquidityDraw[] {
  const { swings, lastClose, atr, asianRange, pdh, pdl } = params;
  if (!(lastClose > 0)) return [];

  const draws: IctLiquidityDraw[] = [];
  const tol = Math.max(lastClose * 0.0018, atr > 0 ? atr * 0.3 : 0);

  // Cluster resting EQH above price
  const restingHighs = swings
    .filter((s) => s.type === 'HIGH' && s.price > lastClose * 1.0015)
    .slice(-14);
  const usedHigh = new Set<number>();
  for (let i = 0; i < restingHighs.length; i++) {
    if (usedHigh.has(i)) continue;
    const cluster = [restingHighs[i]];
    for (let j = i + 1; j < restingHighs.length; j++) {
      if (usedHigh.has(j)) continue;
      if (Math.abs(restingHighs[j].price - restingHighs[i].price) <= tol) {
        cluster.push(restingHighs[j]);
        usedHigh.add(j);
      }
    }
    if (cluster.length >= 2) {
      usedHigh.add(i);
      const maxPrice = Math.max(...cluster.map((c) => c.price));
      const distPct = roundTo(((maxPrice - lastClose) / lastClose) * 100, 2);
      draws.push({
        type: 'EQH',
        side: 'BUY_SIDE',
        price: roundPrice(maxPrice),
        distancePct: distPct,
        touchCount: cluster.length,
        labelZh: `等高點買方流動性 EQH (${cluster.length} 次觸頂)`,
      });
    }
  }

  // Cluster resting EQL below price
  const restingLows = swings
    .filter((s) => s.type === 'LOW' && s.price < lastClose * 0.9985)
    .slice(-14);
  const usedLow = new Set<number>();
  for (let i = 0; i < restingLows.length; i++) {
    if (usedLow.has(i)) continue;
    const cluster = [restingLows[i]];
    for (let j = i + 1; j < restingLows.length; j++) {
      if (usedLow.has(j)) continue;
      if (Math.abs(restingLows[j].price - restingLows[i].price) <= tol) {
        cluster.push(restingLows[j]);
        usedLow.add(j);
      }
    }
    if (cluster.length >= 2) {
      usedLow.add(i);
      const minPrice = Math.min(...cluster.map((c) => c.price));
      const distPct = roundTo(((minPrice - lastClose) / lastClose) * 100, 2);
      draws.push({
        type: 'EQL',
        side: 'SELL_SIDE',
        price: roundPrice(minPrice),
        distancePct: distPct,
        touchCount: cluster.length,
        labelZh: `等低點賣方流動性 EQL (${cluster.length} 次觸底)`,
      });
    }
  }

  if (asianRange && asianRange.complete) {
    if (!asianRange.sweptHigh && asianRange.high > lastClose * 1.0015) {
      draws.push({
        type: 'ASIAN_HIGH',
        side: 'BUY_SIDE',
        price: asianRange.high,
        distancePct: roundTo(((asianRange.high - lastClose) / lastClose) * 100, 2),
        touchCount: 1,
        labelZh: '未掃亞洲盤高點 (Asian High BSL)',
      });
    }
    if (!asianRange.sweptLow && asianRange.low < lastClose * 0.9985) {
      draws.push({
        type: 'ASIAN_LOW',
        side: 'SELL_SIDE',
        price: asianRange.low,
        distancePct: roundTo(((asianRange.low - lastClose) / lastClose) * 100, 2),
        touchCount: 1,
        labelZh: '未掃亞洲盤低點 (Asian Low SSL)',
      });
    }
  }

  if (pdh && pdh > lastClose * 1.0015) {
    draws.push({
      type: 'PDH',
      side: 'BUY_SIDE',
      price: roundPrice(pdh),
      distancePct: roundTo(((pdh - lastClose) / lastClose) * 100, 2),
      touchCount: 1,
      labelZh: '前日高點買方流動性 (PDH)',
    });
  }
  if (pdl && pdl < lastClose * 0.9985) {
    draws.push({
      type: 'PDL',
      side: 'SELL_SIDE',
      price: roundPrice(pdl),
      distancePct: roundTo(((pdl - lastClose) / lastClose) * 100, 2),
      touchCount: 1,
      labelZh: '前日低點賣方流動性 (PDL)',
    });
  }

  draws.sort((a, b) => Math.abs(a.distancePct) - Math.abs(b.distancePct));
  return draws.slice(0, 6);
}

/**
 * Pure, zero-lookahead ICT (Inner Circle Trader) analysis engine.
 * Combines UTC Killzones / Silver Bullet, Power of 3 (AMD + Judas Swing),
 * Midnight Open Discount/Premium, Breaker Blocks, EQH/EQL Draw on Liquidity,
 * and OTE + FVG/IFVG confluence without mutating SMC gates.
 */
export function analyzeIctConcepts(input: AnalyzeIctInput): IctAnalysis {
  const confirmed = selectClosedCandles(input.klines ?? []);
  const nowIso = new Date().toISOString();

  if (confirmed.length < 12) {
    return {
      symbol: input.symbol,
      timeframe: input.timeframe,
      available: false,
      bias: 'NEUTRAL',
      score: 0,
      setupType: 'NONE',
      killzone: 'OFF_KILLZONE',
      killzoneLabelZh: '資料不足',
      inKillzone: false,
      silverBullet: 'NONE',
      silverBulletLabelZh: '資料不足',
      amdPhase: 'NEUTRAL',
      amdLabelZh: '已收盤 K 線不足，無法計算 ICT 結構',
      midnightOpen: null,
      priceVsMidnightOpen: 'UNKNOWN',
      asianRange: null,
      pdh: null,
      pdl: null,
      judasSwing: {
        detected: false,
        direction: 'NONE',
        sweptLevelType: 'NONE',
        sweptLevelPrice: null,
        sweepExtremePrice: null,
        sweepBarTime: null,
        reclaimed: false,
        ageBars: null,
        summaryZh: 'K 線數量不足，尚未偵測到 Judas Swing',
      },
      breakerBlocks: [],
      primaryBreaker: null,
      liquidityDraws: [],
      primaryDraw: null,
      oteAligned: false,
      ifvgOrFvgAligned: false,
      headlineZh: 'ICT 結構樣本不足',
      evidenceZh: [],
      evaluatedAt: nowIso,
    };
  }

  const lastIdx = confirmed.length - 1;
  const lastBar = confirmed[lastIdx];
  const lastClose = lastBar.close;
  const atr =
    input.atr14 && input.atr14 > 0
      ? input.atr14
      : Math.max(lastClose * 0.004, Math.abs(lastBar.high - lastBar.low));

  const barAnchorMs = lastBar.closeTime > 0 ? lastBar.closeTime : lastBar.openTime;
  const anchorDate = new Date(barAnchorMs);
  const utcHour = anchorDate.getUTCHours();
  const dayStartMs = Date.UTC(
    anchorDate.getUTCFullYear(),
    anchorDate.getUTCMonth(),
    anchorDate.getUTCDate(),
    0,
    0,
    0,
    0
  );
  const prevDayStartMs = dayStartMs - 86_400_000;
  const asiaEndMs = dayStartMs + 7 * 3_600_000;

  const kz = classifyIctKillzone(utcHour);

  // Midnight Open & Previous Day High/Low strictly from closed bars
  const todayBars = confirmed.filter((b) => b.openTime >= dayStartMs);
  const prevDayBars = confirmed.filter(
    (b) => b.openTime >= prevDayStartMs && b.openTime < dayStartMs
  );
  const midnightOpen = todayBars.length > 0 ? roundPrice(todayBars[0].open) : null;
  const pdh =
    prevDayBars.length > 0
      ? roundPrice(Math.max(...prevDayBars.map((b) => b.high)))
      : null;
  const pdl =
    prevDayBars.length > 0
      ? roundPrice(Math.min(...prevDayBars.map((b) => b.low)))
      : null;

  const priceVsMidnightOpen: IctAnalysis['priceVsMidnightOpen'] =
    midnightOpen === null
      ? 'UNKNOWN'
      : lastClose < midnightOpen * 0.9995
        ? 'DISCOUNT_BELOW_MO'
        : lastClose > midnightOpen * 1.0005
          ? 'PREMIUM_ABOVE_MO'
          : 'AT_MO';

  // Asian Session Range (UTC 00:00-07:00)
  const asiaBars = todayBars.filter((b) => b.openTime < asiaEndMs);
  const postAsiaBars = todayBars.filter((b) => b.openTime >= asiaEndMs);
  let asianRange: IctAsianRange | null = null;
  if (asiaBars.length >= 2) {
    const aHigh = Math.max(...asiaBars.map((b) => b.high));
    const aLow = Math.min(...asiaBars.map((b) => b.low));
    const aMid = (aHigh + aLow) / 2;
    const sweptHigh = postAsiaBars.some((b) => b.high > aHigh);
    const sweptLow = postAsiaBars.some((b) => b.low < aLow);
    asianRange = {
      high: roundPrice(aHigh),
      low: roundPrice(aLow),
      mid: roundPrice(aMid),
      rangePct: aMid > 0 ? roundTo(((aHigh - aLow) / aMid) * 100, 2) : 0,
      barCount: asiaBars.length,
      complete: utcHour >= 7,
      sweptHigh,
      sweptLow,
    };
  }

  // Power of 3 (AMD) Judas Swing detection (strictly closed bars within recent 18 bars)
  let judasSwing: IctJudasSwing = {
    detected: false,
    direction: 'NONE',
    sweptLevelType: 'NONE',
    sweptLevelPrice: null,
    sweepExtremePrice: null,
    sweepBarTime: null,
    reclaimed: false,
    ageBars: null,
    summaryZh: '近期尚未形成明確的 ICT Power of 3（獵殺流動性後收回）形態',
  };

  const recentStart = Math.max(0, lastIdx - 18);
  const checkBullSweep = (levelPrice: number, levelType: 'ASIAN_LOW' | 'PDL'): IctJudasSwing | null => {
    let sweepIdx = -1;
    let lowest = Infinity;
    for (let i = lastIdx; i >= recentStart; i--) {
      if (levelType === 'ASIAN_LOW' && confirmed[i].openTime < asiaEndMs) break;
      if (levelType === 'PDL' && confirmed[i].openTime < dayStartMs) break;
      if (confirmed[i].low < levelPrice) {
        if (confirmed[i].low < lowest) lowest = confirmed[i].low;
        if (sweepIdx < 0) sweepIdx = i;
      }
    }
    if (sweepIdx < 0) return null;
    const reclaimed = lastClose > levelPrice;
    if (!reclaimed) return null;
    return {
      detected: true,
      direction: 'BULL_REVERSAL',
      sweptLevelType: levelType,
      sweptLevelPrice: roundPrice(levelPrice),
      sweepExtremePrice: roundPrice(lowest),
      sweepBarTime: confirmed[sweepIdx].openTime,
      reclaimed: true,
      ageBars: lastIdx - sweepIdx,
      summaryZh: `多頭 Judas Swing：向下掃穿 ${levelType === 'ASIAN_LOW' ? '亞洲盤低點' : '前日低點 PDL'} (${roundPrice(levelPrice)}) 至 ${roundPrice(lowest)} 後強勢收回上方`,
    };
  };

  const checkBearSweep = (levelPrice: number, levelType: 'ASIAN_HIGH' | 'PDH'): IctJudasSwing | null => {
    let sweepIdx = -1;
    let highest = -Infinity;
    for (let i = lastIdx; i >= recentStart; i--) {
      if (levelType === 'ASIAN_HIGH' && confirmed[i].openTime < asiaEndMs) break;
      if (levelType === 'PDH' && confirmed[i].openTime < dayStartMs) break;
      if (confirmed[i].high > levelPrice) {
        if (confirmed[i].high > highest) highest = confirmed[i].high;
        if (sweepIdx < 0) sweepIdx = i;
      }
    }
    if (sweepIdx < 0) return null;
    const reclaimed = lastClose < levelPrice;
    if (!reclaimed) return null;
    return {
      detected: true,
      direction: 'BEAR_REVERSAL',
      sweptLevelType: levelType,
      sweptLevelPrice: roundPrice(levelPrice),
      sweepExtremePrice: roundPrice(highest),
      sweepBarTime: confirmed[sweepIdx].openTime,
      reclaimed: true,
      ageBars: lastIdx - sweepIdx,
      summaryZh: `空頭 Judas Swing：向上掃穿 ${levelType === 'ASIAN_HIGH' ? '亞洲盤高點' : '前日高點 PDH'} (${roundPrice(levelPrice)}) 至 ${roundPrice(highest)} 後強勢跌回下方`,
    };
  };

  const judasCandidates: IctJudasSwing[] = [];
  if (asianRange && asianRange.complete) {
    const b = checkBullSweep(asianRange.low, 'ASIAN_LOW');
    if (b) judasCandidates.push(b);
    const s = checkBearSweep(asianRange.high, 'ASIAN_HIGH');
    if (s) judasCandidates.push(s);
  }
  if (pdl !== null) {
    const b = checkBullSweep(pdl, 'PDL');
    if (b) judasCandidates.push(b);
  }
  if (pdh !== null) {
    const s = checkBearSweep(pdh, 'PDH');
    if (s) judasCandidates.push(s);
  }
  if (judasCandidates.length > 0) {
    judasCandidates.sort((a, b) => (a.ageBars ?? 99) - (b.ageBars ?? 99));
    judasSwing = judasCandidates[0];
  }

  // AMD Phase classification
  let amdPhase: IctAmdPhase = 'NEUTRAL';
  let amdLabelZh = '結構過渡／等待明確 AMD 誘導';
  if (kz.killzone === 'ASIA_RANGE') {
    amdPhase = 'ACCUMULATION';
    amdLabelZh = 'A — 亞洲盤籌碼累積期（標記高低點等待歐美盤獵殺）';
  } else if (judasSwing.detected && judasSwing.direction === 'BULL_REVERSAL') {
    const brokeAboveMo = midnightOpen !== null && lastClose >= midnightOpen;
    amdPhase = brokeAboveMo ? 'DISTRIBUTION_BULL' : 'MANIPULATION_SWEEP_LOW';
    amdLabelZh = brokeAboveMo
      ? 'D — 多頭派發啟動（已掃低點並站回 Midnight Open 之上）'
      : 'M — 多頭誘導完成（掃穿低點流動性並收回，折價區佈局窗口）';
  } else if (judasSwing.detected && judasSwing.direction === 'BEAR_REVERSAL') {
    const brokeBelowMo = midnightOpen !== null && lastClose <= midnightOpen;
    amdPhase = brokeBelowMo ? 'DISTRIBUTION_BEAR' : 'MANIPULATION_SWEEP_HIGH';
    amdLabelZh = brokeBelowMo
      ? 'D — 空頭派發啟動（已掃高點並跌破 Midnight Open 之下）'
      : 'M — 空頭誘導完成（掃穿高點流動性並跌回，溢價區佈局窗口）';
  }

  // Zero-lookahead swings -> Breaker Blocks + Draw on Liquidity (EQH/EQL)
  const swingBars = Math.max(2, input.swingConfirmationBars ?? 2);
  const swings = findZeroLookaheadSwings(confirmed, swingBars);
  const breakerBlocks = detectIctBreakerBlocks(confirmed, swings, swingBars, atr);
  const primaryBreaker = breakerBlocks[0] ?? null;
  const liquidityDraws = detectLiquidityDraws({
    swings,
    lastClose,
    atr,
    asianRange,
    pdh,
    pdl,
  });

  // Directional ICT scoring (Bull vs Bear points, completely independent of SMC hard gates)
  let bullScore = 0;
  let bearScore = 0;
  const evidenceZh: string[] = [];

  if (judasSwing.detected) {
    if (judasSwing.direction === 'BULL_REVERSAL') {
      bullScore += 32;
      evidenceZh.push(judasSwing.summaryZh);
    } else if (judasSwing.direction === 'BEAR_REVERSAL') {
      bearScore += 32;
      evidenceZh.push(judasSwing.summaryZh);
    }
  }

  if (primaryBreaker && primaryBreaker.ageBars <= 18) {
    const pts = primaryBreaker.retested ? 26 : 20;
    if (primaryBreaker.direction === 'BULL_BREAKER') {
      bullScore += pts;
      evidenceZh.push(
        `多頭 ICT Breaker Block [${primaryBreaker.low}–${primaryBreaker.high}]（${primaryBreaker.retested ? '已回測守住' : '剛完成反轉突破'}）`
      );
    } else {
      bearScore += pts;
      evidenceZh.push(
        `空頭 ICT Breaker Block [${primaryBreaker.low}–${primaryBreaker.high}]（${primaryBreaker.retested ? '已回測受阻' : '剛完成跌破翻空'}）`
      );
    }
  }

  const pd = input.premiumDiscount ?? null;
  const bullOte = Boolean(
    pd && (pd.inOte && pd.oteDirection === 'BULL' || pd.zone === 'DISCOUNT')
  );
  const bearOte = Boolean(
    pd && (pd.inOte && pd.oteDirection === 'BEAR' || pd.zone === 'PREMIUM')
  );
  if (pd?.inOte) {
    if (pd.oteDirection === 'BULL') {
      bullScore += 18;
      evidenceZh.push(`價格位於 ICT OTE 多頭黃金回撤區 (0.62–0.79 / 0.705)`);
    } else if (pd.oteDirection === 'BEAR') {
      bearScore += 18;
      evidenceZh.push(`價格位於 ICT OTE 空頭黃金回撤區 (0.62–0.79 / 0.705)`);
    }
  } else if (priceVsMidnightOpen === 'DISCOUNT_BELOW_MO') {
    bullScore += 8;
  } else if (priceVsMidnightOpen === 'PREMIUM_ABOVE_MO') {
    bearScore += 8;
  }

  // FVG / IFVG confluence
  const bullFvg = Boolean(
    (input.ifvgAnalysis?.primaryZone?.direction === 'BULL_IFVG' &&
      input.ifvgAnalysis.primaryZone.ageBars <= 16) ||
      (input.fvg?.detected && !input.fvg.mitigated && input.fvg.direction === 'BULL')
  );
  const bearFvg = Boolean(
    (input.ifvgAnalysis?.primaryZone?.direction === 'BEAR_IFVG' &&
      input.ifvgAnalysis.primaryZone.ageBars <= 16) ||
      (input.fvg?.detected && !input.fvg.mitigated && input.fvg.direction === 'BEAR')
  );
  if (bullFvg) bullScore += 14;
  if (bearFvg) bearScore += 14;

  // Draw on Liquidity magnet
  const buySideDraw = liquidityDraws.find((d) => d.side === 'BUY_SIDE') ?? null;
  const sellSideDraw = liquidityDraws.find((d) => d.side === 'SELL_SIDE') ?? null;
  if (buySideDraw) bullScore += buySideDraw.type === 'EQH' ? 12 : 8;
  if (sellSideDraw) bearScore += sellSideDraw.type === 'EQL' ? 12 : 8;

  // Resolve bias before applying Killzone / Silver Bullet timing boost
  let bias: IctAnalysis['bias'] = 'NEUTRAL';
  let rawScore = 0;
  if (bullScore >= bearScore + 12 && bullScore >= 30) {
    bias = 'BULLISH';
    rawScore = bullScore;
  } else if (bearScore >= bullScore + 12 && bearScore >= 30) {
    bias = 'BEARISH';
    rawScore = bearScore;
  } else {
    rawScore = Math.max(bullScore, bearScore);
  }

  // Killzone & Silver Bullet timing amplifier (moderate bonus for 24/7 crypto so clock alone does not inflate weak setups)
  if (bias !== 'NEUTRAL') {
    if (kz.silverBullet !== 'NONE') {
      rawScore += 8;
      evidenceZh.unshift(`處於 ${kz.silverBulletLabelZh} 高機率時窗`);
    } else if (kz.inKillzone) {
      rawScore += 5;
      evidenceZh.unshift(`處於 ${kz.killzoneLabelZh}`);
    }
  }

  const score = Math.min(100, Math.round(rawScore));
  const oteAligned = bias === 'BULLISH' ? bullOte : bias === 'BEARISH' ? bearOte : false;
  const ifvgOrFvgAligned = bias === 'BULLISH' ? bullFvg : bias === 'BEARISH' ? bearFvg : false;
  const primaryDraw =
    bias === 'BULLISH'
      ? buySideDraw ?? liquidityDraws[0] ?? null
      : bias === 'BEARISH'
        ? sellSideDraw ?? liquidityDraws[0] ?? null
        : liquidityDraws[0] ?? null;

  if (primaryDraw && bias !== 'NEUTRAL') {
    evidenceZh.push(
      `ICT 流動性磁鐵 (DOL)：${primaryDraw.labelZh} @ ${primaryDraw.price} (${primaryDraw.distancePct > 0 ? '+' : ''}${primaryDraw.distancePct}%)`
    );
  }

  let setupType: IctSetupType = 'NONE';
  if (bias !== 'NEUTRAL') {
    if (judasSwing.detected && ((bias === 'BULLISH' && judasSwing.direction === 'BULL_REVERSAL') || (bias === 'BEARISH' && judasSwing.direction === 'BEAR_REVERSAL'))) {
      setupType = 'PO3_JUDAS_REVERSAL';
    } else if (kz.silverBullet !== 'NONE' && ifvgOrFvgAligned) {
      setupType = 'SILVER_BULLET_FVG';
    } else if (primaryBreaker && oteAligned) {
      setupType = 'BREAKER_OTE_CONFLUENCE';
    } else if (kz.inKillzone && primaryDraw && ifvgOrFvgAligned) {
      setupType = 'KILLZONE_LIQUIDITY_DRAW';
    }
  }

  const headlineZh =
    setupType === 'PO3_JUDAS_REVERSAL'
      ? `ICT Power of 3 ${bias === 'BULLISH' ? '多頭' : '空頭'}反轉（${kz.inKillzone ? kz.killzoneLabelZh : '已完成流動性獵殺收回'}）`
      : setupType === 'SILVER_BULLET_FVG'
        ? `ICT ${kz.silverBulletLabelZh} ${bias === 'BULLISH' ? '多頭' : '空頭'}失衡缺口機會`
        : setupType === 'BREAKER_OTE_CONFLUENCE'
          ? `ICT Breaker Block + OTE 黃金回撤${bias === 'BULLISH' ? '多頭' : '空頭'}共振`
          : setupType === 'KILLZONE_LIQUIDITY_DRAW'
            ? `ICT Killzone 指向 ${primaryDraw?.labelZh ?? '流動性目標'}`
            : `${kz.killzoneLabelZh} · 尚未形成高確定性 ICT 機構型態`;

  return {
    symbol: input.symbol,
    timeframe: input.timeframe,
    available: true,
    bias,
    score,
    setupType,
    killzone: kz.killzone,
    killzoneLabelZh: kz.killzoneLabelZh,
    inKillzone: kz.inKillzone,
    silverBullet: kz.silverBullet,
    silverBulletLabelZh: kz.silverBulletLabelZh,
    amdPhase,
    amdLabelZh,
    midnightOpen,
    priceVsMidnightOpen,
    asianRange,
    pdh,
    pdl,
    judasSwing,
    breakerBlocks,
    primaryBreaker,
    liquidityDraws,
    primaryDraw,
    oteAligned,
    ifvgOrFvgAligned,
    headlineZh,
    evidenceZh,
    evaluatedAt: nowIso,
  };
}
