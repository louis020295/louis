import {
  DealingRangeLabel,
  DealingRangeZone,
  Kline,
  PremiumDiscountRange,
  Timeframe,
} from '../../src/types/market.ts';
import { findConfirmedSwingPoints } from './SmcRuleEngine.ts';

const OTE_SHALLOW = 0.62;
const OTE_DEEP = 0.79;
const OTE_SWEET = 0.705;

/** Default closed-bar window. 59 bars missed ZEC's 676–761 range; 69 bars contained it. */
export const DEFAULT_DEALING_RANGE_LOOKBACK = 120;

/** Extra bars so a swing at the edge of the lookback can still confirm. */
export const DEALING_RANGE_CONFIRMATION_PAD = 2;

/**
 * Closed bars the live cache and cold fetch must keep.
 * 120 lookback + confirmation, otherwise the picker is silently cut to 60.
 */
export const SMC_CLOSED_BAR_RETENTION =
  DEFAULT_DEALING_RANGE_LOOKBACK + DEALING_RANGE_CONFIRMATION_PAD;

export function timeframeStepMs(timeframe: Timeframe): number {
  if (timeframe === '5m') return 300_000;
  if (timeframe === '15m') return 900_000;
  if (timeframe === '1h') return 3_600_000;
  if (timeframe === '4h') return 14_400_000;
  return 900_000;
}

/** True when every consecutive closed bar is exactly one timeframe step apart. */
export function closedKlinesAreContiguous(klines: Kline[], timeframe: Timeframe): boolean {
  const closed = klines
    .filter((candle) => candle.isClosed !== false && Number.isFinite(candle.openTime))
    .sort((a, b) => a.openTime - b.openTime);
  if (closed.length < 2) return closed.length === 1;
  const step = timeframeStepMs(timeframe);
  for (let i = 1; i < closed.length; i++) {
    if (closed[i].openTime - closed[i - 1].openTime !== step) return false;
  }
  return true;
}

/**
 * Incremental append is safe only when the new closed bars overlap the prior
 * series or start on the very next bar, and the merged series has no hole.
 */
export function incrementalKlinesJoin(
  prior: Kline[],
  fetched: Kline[],
  timeframe: Timeframe
): boolean {
  if (!closedKlinesAreContiguous(prior, timeframe)) return false;
  const step = timeframeStepMs(timeframe);
  const sortedPrior = prior
    .filter((candle) => candle.isClosed !== false)
    .sort((a, b) => a.openTime - b.openTime);
  const sortedFetched = fetched
    .filter((candle) => candle.isClosed !== false)
    .sort((a, b) => a.openTime - b.openTime);
  if (sortedPrior.length === 0 || sortedFetched.length === 0) return false;
  const priorLast = sortedPrior[sortedPrior.length - 1].openTime;
  const fetchedFirst = sortedFetched[0].openTime;
  const overlaps = sortedFetched.some((candle) => candle.openTime <= priorLast);
  const abuts = fetchedFirst === priorLast + step;
  if (!overlaps && !abuts) return false;
  const byOpenTime = new Map<number, Kline>();
  for (const candle of sortedPrior) byOpenTime.set(candle.openTime, candle);
  for (const candle of sortedFetched) byOpenTime.set(candle.openTime, candle);
  return closedKlinesAreContiguous([...byOpenTime.values()], timeframe);
}

/**
 * A tiny retrace is ignored when its span is below this fraction of the largest
 * price-bracketing swing pair in the lookback. Keeps the impulse (BTW 0.936→1.199)
 * instead of the last 15m leg (1.199→1.0667).
 */
const DOMINANT_SPAN_FRACTION = 0.55;

export interface DealingRangeImpulse {
  low: number;
  high: number;
  /** LONG impulse prints the high later. SHORT impulse prints the low later. */
  direction?: 'LONG' | 'SHORT';
}

export interface PremiumDiscountInput {
  candles: Kline[];
  price: number;
  swingConfirmationBars?: number;
  timeframe?: Timeframe;
  /** How many of the most recent closed bars may define the dealing range. */
  lookbackBars?: number;
  /**
   * Impulse that printed the event sequence, when one exists.
   * Used when it still brackets price and is not a micro leg.
   */
  impulse?: DealingRangeImpulse | null;
}

interface SwingPoint {
  index: number;
  price: number;
  time: number;
}

interface Bracket {
  high: SwingPoint;
  low: SwingPoint;
  span: number;
  later: number;
}

function bracketsPrice(low: number, high: number, price: number): boolean {
  return high > low && price >= low && price <= high;
}

/**
 * Dealing range inside the lookback.
 * Drop micro retraces (span under 55% of the widest bracket that still contains
 * price). Among the remaining valid ranges, pick the most recent one, not the widest.
 * An explicit sequence impulse is used when it is one of those valid brackets;
 * its high and low must already be the leg's wick extremes.
 */
function selectDominantBracket(
  swingHighs: SwingPoint[],
  swingLows: SwingPoint[],
  price: number,
  impulse?: DealingRangeImpulse | null
): {
  highPrice: number;
  lowPrice: number;
  highIndex: number | null;
  lowIndex: number | null;
  highTime: number | null;
  lowTime: number | null;
  laterIsHigh: boolean;
} | null {
  const pairs: Bracket[] = [];
  for (const high of swingHighs) {
    for (const low of swingLows) {
      if (!bracketsPrice(low.price, high.price, price)) continue;
      pairs.push({
        high,
        low,
        span: high.price - low.price,
        later: Math.max(high.index, low.index),
      });
    }
  }
  if (impulse && bracketsPrice(impulse.low, impulse.high, price)) {
    const span = impulse.high - impulse.low;
    const maxSpan = pairs.reduce((max, pair) => Math.max(max, pair.span), span);
    if (span >= maxSpan * DOMINANT_SPAN_FRACTION) {
      return {
        highPrice: impulse.high,
        lowPrice: impulse.low,
        highIndex: null,
        lowIndex: null,
        highTime: null,
        lowTime: null,
        laterIsHigh: impulse.direction !== 'SHORT',
      };
    }
  }
  if (pairs.length === 0) return null;
  const maxSpan = Math.max(...pairs.map((pair) => pair.span));
  const significant = pairs.filter((pair) => pair.span + 1e-12 >= maxSpan * DOMINANT_SPAN_FRACTION);
  significant.sort((a, b) => b.later - a.later || b.span - a.span);
  const chosen = significant[0];
  return {
    highPrice: chosen.high.price,
    lowPrice: chosen.low.price,
    highIndex: chosen.high.index,
    lowIndex: chosen.low.index,
    highTime: chosen.high.time,
    lowTime: chosen.low.time,
    laterIsHigh: chosen.high.index >= chosen.low.index,
  };
}

function mostRecentSwing<T extends { index: number }>(points: T[]): T {
  return points.reduce((best, point) => (point.index > best.index ? point : best));
}

function extremeSinceAnchor(
  confirmed: Kline[],
  allCandles: Kline[],
  anchorIndex: number,
  side: 'HIGH' | 'LOW'
): number {
  let extreme = side === 'HIGH' ? confirmed[anchorIndex].high : confirmed[anchorIndex].low;
  for (let i = anchorIndex; i < confirmed.length; i++) {
    extreme =
      side === 'HIGH'
        ? Math.max(extreme, confirmed[i].high)
        : Math.min(extreme, confirmed[i].low);
  }
  const anchorTime = confirmed[anchorIndex]?.openTime ?? 0;
  for (const bar of allCandles) {
    if (!bar || bar.isClosed !== false) continue;
    if (bar.openTime < anchorTime) continue;
    extreme = side === 'HIGH' ? Math.max(extreme, bar.high) : Math.min(extreme, bar.low);
  }
  return extreme;
}

/**
 * When price has left every confirmed swing, anchor the range on the last
 * confirmed swing before the impulse and take the extreme since that anchor,
 * including bars that are not yet a confirmed pivot.
 */
function buildProvisionalRange(
  swingHighs: SwingPoint[],
  swingLows: SwingPoint[],
  confirmed: Kline[],
  allCandles: Kline[],
  price: number
): {
  highPrice: number;
  lowPrice: number;
  highIndex: number | null;
  lowIndex: number | null;
  highTime: number | null;
  lowTime: number | null;
  laterIsHigh: boolean;
  provisionalEdge: 'HIGH' | 'LOW';
  provisionalSinceTime: number | null;
} | null {
  if (swingHighs.length === 0 || swingLows.length === 0 || confirmed.length === 0) return null;
  const maxHigh = Math.max(...swingHighs.map((swing) => swing.price));
  const minLow = Math.min(...swingLows.map((swing) => swing.price));
  const upside = price > maxHigh;
  const downside = price < minLow;
  if (upside === downside) return null;

  if (upside) {
    const broken = mostRecentSwing(swingHighs);
    const priorLows = swingLows.filter((swing) => swing.index < broken.index);
    const anchor = mostRecentSwing(priorLows.length > 0 ? priorLows : swingLows);
    const edge = extremeSinceAnchor(confirmed, allCandles, anchor.index, 'HIGH');
    if (!(edge > anchor.price)) return null;
    return {
      highPrice: edge,
      lowPrice: anchor.price,
      highIndex: null,
      lowIndex: anchor.index,
      highTime: null,
      lowTime: anchor.time,
      laterIsHigh: true,
      provisionalEdge: 'HIGH',
      provisionalSinceTime: anchor.time,
    };
  }

  const broken = mostRecentSwing(swingLows);
  const priorHighs = swingHighs.filter((swing) => swing.index < broken.index);
  const anchor = mostRecentSwing(priorHighs.length > 0 ? priorHighs : swingHighs);
  const edge = extremeSinceAnchor(confirmed, allCandles, anchor.index, 'LOW');
  if (!(anchor.price > edge)) return null;
  return {
    highPrice: anchor.price,
    lowPrice: edge,
    highIndex: anchor.index,
    lowIndex: null,
    highTime: anchor.time,
    lowTime: null,
    laterIsHigh: false,
    provisionalEdge: 'LOW',
    provisionalSinceTime: anchor.time,
  };
}

/**
 * Dealing range = the dominant swing leg that still contains price, not the
 * tightest recent 15m retrace. Position 0 is the range low, 100 is the range high.
 *
 * OTE is the 0.62–0.79 retracement of that impulse:
 * - later swing is the high → bullish retracement (OTE sits in discount)
 * - later swing is the low → bearish retracement (OTE sits in premium)
 *
 * Price outside every confirmed swing becomes a provisional range. The far
 * edge is unconfirmed and is not a trade target. Too few bars stay UNAVAILABLE.
 */
export function computePremiumDiscount(input: PremiumDiscountInput): PremiumDiscountRange {
  const timeframe = input.timeframe;
  const empty = (zone: DealingRangeZone): PremiumDiscountRange => ({
    timeframe,
    rangeHigh: null,
    rangeLow: null,
    equilibrium: null,
    pricePositionPct: null,
    zone,
    labels: [],
    inOte: false,
    oteLow: null,
    oteHigh: null,
    oteSweetSpot: null,
    oteDirection: 'NONE',
  });

  const price = input.price;
  if (!Number.isFinite(price) || price <= 0) return empty('UNAVAILABLE');

  const allCandles = input.candles ?? [];
  const confirmedAll = allCandles.filter((k) => k && k.isClosed !== false);
  const lookback = Math.max(8, Math.round(input.lookbackBars ?? DEFAULT_DEALING_RANGE_LOOKBACK));
  const confirmed = confirmedAll.slice(-lookback);
  if (confirmed.length < 5) return empty('UNAVAILABLE');

  const bars = input.swingConfirmationBars ?? 2;
  const { swingHighs, swingLows } = findConfirmedSwingPoints(confirmed, bars);
  const confirmedBracket = selectDominantBracket(swingHighs, swingLows, price, input.impulse);
  const provisionalRange = confirmedBracket
    ? null
    : buildProvisionalRange(swingHighs, swingLows, confirmed, allCandles, price);
  const chosen = confirmedBracket ?? provisionalRange;
  if (!chosen) return empty('UNAVAILABLE');
  const provisional = provisionalRange != null;
  let highPrice = chosen.highPrice;
  let lowPrice = chosen.lowPrice;
  if (!provisional && chosen.highIndex != null && chosen.lowIndex != null) {
    const from = Math.min(chosen.highIndex, chosen.lowIndex);
    const to = Math.max(chosen.highIndex, chosen.lowIndex);
    for (let i = from; i <= to && i < confirmed.length; i++) {
      highPrice = Math.max(highPrice, confirmed[i].high);
      lowPrice = Math.min(lowPrice, confirmed[i].low);
    }
  }
  const high = { price: highPrice, index: chosen.highIndex, time: chosen.highTime };
  const low = { price: lowPrice, index: chosen.lowIndex, time: chosen.lowTime };

  const span = high.price - low.price;
  const position = ((price - low.price) / span) * 100;
  const pricePositionPct = Number(position.toFixed(4));
  let zone: DealingRangeZone;
  if (Math.abs(pricePositionPct - 50) < 0.0001) zone = 'EQUILIBRIUM';
  else if (pricePositionPct < 50) zone = 'DISCOUNT';
  else zone = 'PREMIUM';

  const bullishRetrace = chosen.laterIsHigh;
  const oteDirection: 'BULL' | 'BEAR' = bullishRetrace ? 'BULL' : 'BEAR';
  const shallow = bullishRetrace
    ? high.price - OTE_SHALLOW * span
    : low.price + OTE_SHALLOW * span;
  const deep = bullishRetrace
    ? high.price - OTE_DEEP * span
    : low.price + OTE_DEEP * span;
  const sweet = bullishRetrace
    ? high.price - OTE_SWEET * span
    : low.price + OTE_SWEET * span;
  const oteLow = Number(Math.min(shallow, deep).toFixed(8));
  const oteHigh = Number(Math.max(shallow, deep).toFixed(8));
  const oteSweetSpot = Number(sweet.toFixed(8));
  const inOte = price >= oteLow && price <= oteHigh;

  const labels: DealingRangeLabel[] = [];
  if (zone === 'DISCOUNT') labels.push('IN_DISCOUNT');
  else if (zone === 'PREMIUM') labels.push('IN_PREMIUM');
  else labels.push('AT_EQUILIBRIUM');
  if (inOte) labels.push('IN_OTE');
  if (provisional) labels.push('PROVISIONAL_EDGE');

  return {
    timeframe,
    rangeHigh: high.price,
    rangeLow: low.price,
    equilibrium: Number(((high.price + low.price) / 2).toFixed(8)),
    pricePositionPct,
    zone,
    labels,
    inOte,
    oteLow,
    oteHigh,
    oteSweetSpot,
    oteDirection,
    swingHighIndex: high.index,
    swingLowIndex: low.index,
    swingHighTime: high.time,
    swingLowTime: low.time,
    provisional,
    provisionalEdge: provisional ? provisionalRange?.provisionalEdge ?? null : null,
    provisionalSinceTime: provisional ? provisionalRange?.provisionalSinceTime ?? null : null,
  };
}
