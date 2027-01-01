/**
 * One trade plan for scan, detail, backtest, and the outcome tracker.
 * Pure and deterministic: no I/O, no clock, no exchange calls.
 * Paper-only. Nothing here places an order.
 */
import { createHash } from 'node:crypto';
import type {
  EntryZoneAnalysis,
  EntryAnchor,
  EntryPricing,
  Kline,
  PremiumDiscountRange,
  SmcEventSequenceState,
  SmcFvgEvidence,
  SmcOrderBlockEvidence,
  StopAnchor,
  TargetSource,
  Timeframe,
  TradePlan,
  TradePlanExitReason,
  TradePlanOutcomeStatus,
  TradePlanRejectReason,
  SkippedLiquidityLevel,
  TradePlanTarget,
  TradingCostConfig,
} from '../../src/types/market.ts';
import {
  DEFAULT_FUNDING_INTERVAL_HOURS,
  resolveFundingInterval,
  sanitizeFundingIntervalHours,
} from '../market/FundingInterval.ts';
import type { SmcStructurePresetName } from './SmcStructureConfig.ts';
import { normalizeSmcStructurePreset } from './SmcStructureConfig.ts';
import {
  calculateTradeTradingCosts,
  normalizeTradingCostConfig,
  type TradeCostCalculationResult,
} from './TradingCostModel.ts';
import {
  collectSwingLiquidityPools,
  findConfirmedSwingPoints,
  swingEqualityTolerance,
} from './SmcRuleEngine.ts';

export interface TradePlanConfig {
  preset: SmcStructurePresetName;
  entryPricing: EntryPricing;
  expiresAfterBars: number;
  stopModel: 'SWEEP_WICK' | 'POI_FAR_EDGE';
  stopBufferAtr: number;
  /** Reject when |entry − stop| / entry exceeds this. 0.025 = 2.5%. */
  maxRiskPct: number;
  maxRiskAtr: number;
  /** Stops tighter than this are widened out to the floor. Not a reject. */
  minRiskAtr: number;
  /**
   * Levels whose gross R differs by at most this amount are one target.
   * The farther level is kept and the nearer source is recorded on it.
   */
  targetMergeRr: number;
  /** Gross R below this is noise and cannot be TP1. */
  minTp1GrossRr: number;
  /** Kept for presets. TP1 is the nearest level that clears minTp1GrossRr. */
  minTargetRr: number;
  /** Formal gate: net TP1 R must clear this. */
  minNetRr: number;
  closePct: [number, number, number];
  breakevenTriggerR: number;
  maxBarsAfterFill: number;
  /** |net R| inside this band is FLAT (time stop) or BREAKEVEN (stop moved to cost). */
  flatBandR: number;
  fundingEstimateMaxPeriods: number;
  costs: TradingCostConfig;
}

const STANDARD_COSTS: TradingCostConfig = normalizeTradingCostConfig({
  entryOrderType: 'LIMIT',
});

export const TRADE_PLAN_PRESETS: Record<SmcStructurePresetName, TradePlanConfig> = {
  standard: {
    preset: 'standard',
    entryPricing: 'MID',
    expiresAfterBars: 8,
    stopModel: 'SWEEP_WICK',
    stopBufferAtr: 0.25,
    maxRiskPct: 0.025,
    maxRiskAtr: 4,
    minRiskAtr: 0.5,
    targetMergeRr: 0.15,
    minTp1GrossRr: 0.5,
    minTargetRr: 1,
    minNetRr: 1.5,
    closePct: [100, 0, 0],
    breakevenTriggerR: 1,
    maxBarsAfterFill: 32,
    flatBandR: 0.05,
    fundingEstimateMaxPeriods: 3,
    costs: STANDARD_COSTS,
  },
  conservative: {
    preset: 'conservative',
    entryPricing: 'DISTAL',
    expiresAfterBars: 6,
    stopModel: 'SWEEP_WICK',
    stopBufferAtr: 0.35,
    maxRiskPct: 0.018,
    maxRiskAtr: 3,
    minRiskAtr: 0.6,
    targetMergeRr: 0.15,
    minTp1GrossRr: 0.5,
    minTargetRr: 1.2,
    minNetRr: 2,
    closePct: [100, 0, 0],
    breakevenTriggerR: 1,
    maxBarsAfterFill: 24,
    flatBandR: 0.05,
    fundingEstimateMaxPeriods: 2,
    costs: STANDARD_COSTS,
  },
  aggressive: {
    preset: 'aggressive',
    entryPricing: 'PROXIMAL',
    expiresAfterBars: 12,
    stopModel: 'SWEEP_WICK',
    stopBufferAtr: 0.15,
    maxRiskPct: 0.035,
    maxRiskAtr: 5,
    minRiskAtr: 0.35,
    targetMergeRr: 0.15,
    minTp1GrossRr: 0.5,
    minTargetRr: 0.8,
    minNetRr: 1.2,
    closePct: [100, 0, 0],
    breakevenTriggerR: 0.8,
    maxBarsAfterFill: 48,
    flatBandR: 0.05,
    fundingEstimateMaxPeriods: 3,
    costs: STANDARD_COSTS,
  },
};

export function resolveTradePlanConfig(input?: {
  preset?: unknown;
  overrides?: Partial<TradePlanConfig> | null;
} | null): TradePlanConfig {
  const preset = normalizeSmcStructurePreset(
    input?.preset ?? process.env.SMC_STRUCTURE_PRESET
  );
  const base = TRADE_PLAN_PRESETS[preset];
  const over = input?.overrides ?? {};
  const closePct = normalizeClosePct(over.closePct ?? base.closePct);
  return {
    ...base,
    ...over,
    preset,
    closePct,
    costs: normalizeTradingCostConfig({
      ...base.costs,
      ...over.costs,
      entryOrderType: 'LIMIT',
    }),
  };
}

function normalizeClosePct(
  value: Partial<TradePlanConfig['closePct']> | undefined
): [number, number, number] {
  const raw = [value?.[0], value?.[1], value?.[2]].map((n) =>
    typeof n === 'number' && Number.isFinite(n) ? Math.max(0, n) : 0
  );
  const sum = raw[0] + raw[1] + raw[2];
  if (sum <= 0) return [100, 0, 0];
  return [
    Number(((raw[0] / sum) * 100).toFixed(4)),
    Number(((raw[1] / sum) * 100).toFixed(4)),
    Number(((raw[2] / sum) * 100).toFixed(4)),
  ];
}

export interface TradePlanInput {
  symbol: string;
  timeframe: Timeframe;
  side: 'LONG' | 'SHORT';
  confirmedKlines: Kline[];
  htfKlines?: { '1h'?: Kline[] | null; '4h'?: Kline[] | null };
  eventSequence?: SmcEventSequenceState | null;
  fvg?: SmcFvgEvidence | null;
  orderBlock?: SmcOrderBlockEvidence | null;
  premiumDiscount?: PremiumDiscountRange | null;
  atr14?: number | null;
  fundingRate?: number | null;
  fundingIntervalHours?: number | null;
  createdAtBarCloseMs?: number | null;
  /** Optional precomputed swings. Otherwise derived from confirmedKlines. */
  swingConfirmationBars?: number;
}

export interface TradePlanOutcome {
  status: TradePlanOutcomeStatus;
  fillBarIdx: number | null;
  exitBarIdx: number | null;
  exitPrice: number | null;
  exitReason: TradePlanExitReason;
  grossR: number;
  netR: number;
  costs: TradeCostCalculationResult | null;
  mfeR: number;
  maeR: number;
  filled: boolean;
}

interface LiquidityCandidate {
  price: number;
  source: TargetSource;
  sourceRef: string;
  mergedFrom?: number[];
}

function timeframeMs(timeframe: Timeframe): number {
  switch (timeframe) {
    case '5m':
      return 5 * 60_000;
    case '15m':
      return 15 * 60_000;
    case '1h':
      return 60 * 60_000;
    case '4h':
      return 4 * 60 * 60_000;
    default:
      return 15 * 60_000;
  }
}

function roundPrice(price: number): number {
  if (!Number.isFinite(price)) return price;
  const abs = Math.abs(price);
  const digits = abs >= 1000 ? 6 : abs >= 1 ? 8 : 10;
  return Number(price.toPrecision(digits));
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function hashInputs(value: unknown): string {
  return createHash('sha1').update(stableStringify(value)).digest('hex');
}

function emptyPlan(params: {
  input: TradePlanInput;
  cfg: TradePlanConfig;
  status: TradePlan['status'];
  reasons: TradePlanRejectReason[];
  createdAt: number;
  atr: number;
}): TradePlan {
  const fundingRate =
    typeof params.input.fundingRate === 'number' && Number.isFinite(params.input.fundingRate)
      ? params.input.fundingRate
      : params.cfg.costs.defaultFundingRatePer8h;
  const interval = sanitizeFundingIntervalHours(
    params.input.fundingIntervalHours ?? DEFAULT_FUNDING_INTERVAL_HOURS
  );
  return {
    planVersion: 'tp-v1',
    status: params.status,
    rejectReasons: params.reasons,
    symbol: params.input.symbol,
    timeframe: params.input.timeframe,
    side: params.input.side,
    createdAtBarCloseMs: params.createdAt,
    entry: {
      anchor: 'FVG',
      zoneLow: 0,
      zoneHigh: 0,
      pricing: params.cfg.entryPricing === 'CE_50' ? 'MID' : params.cfg.entryPricing,
      price: 0,
      orderType: 'LIMIT',
      expiresAfterBars: params.cfg.expiresAfterBars,
      cancelIf: { stopTouchedBeforeFill: true, tp1TouchedBeforeFill: true },
    },
    stop: {
      anchor: 'SWEEP_WICK',
      anchorPrice: 0,
      bufferAtr: params.cfg.stopBufferAtr,
      price: 0,
      riskPct: 0,
      riskAtr: 0,
      widenedToMinRisk: false,
    },
    targets: [],
    skippedLevels: [],
    rr: { tp1: 0, weighted: 0, netTp1: 0 },
    breakeven: { triggerR: params.cfg.breakevenTriggerR, price: 0, coversPct: 0 },
    timeStop: { maxBarsAfterFill: params.cfg.maxBarsAfterFill },
    costs: params.cfg.costs,
    atr14: params.atr,
    fundingRate,
    fundingIntervalHours: interval,
    inputsHash: hashInputs({
      symbol: params.input.symbol,
      timeframe: params.input.timeframe,
      side: params.input.side,
      createdAt: params.createdAt,
      reasons: params.reasons,
      preset: params.cfg.preset,
    }),
  };
}

function limitPrice(
  side: 'LONG' | 'SHORT',
  low: number,
  high: number,
  pricing: EntryPricing
): number {
  const mid = (low + high) / 2;
  if (pricing === 'MID' || pricing === 'CE_50') return mid;
  if (pricing === 'PROXIMAL') return side === 'LONG' ? high : low;
  return side === 'LONG' ? low : high;
}

function entryWasTapped(
  input: TradePlanInput,
  entry: number,
  poiBarIndex: number | null
): boolean {
  if (!(entry > 0)) return false;
  const start = poiBarIndex == null ? 0 : poiBarIndex + 1;
  const bars = input.confirmedKlines;
  for (let i = Math.max(0, start); i < bars.length; i++) {
    const candle = bars[i];
    if (!candle || candle.isClosed === false) continue;
    if (candle.low <= entry && candle.high >= entry) return true;
  }
  return false;
}

function currentPriceOf(input: TradePlanInput): number {
  const last = input.confirmedKlines.filter((bar) => bar && bar.isClosed !== false).at(-1);
  return last && last.close > 0 ? last.close : 0;
}

/**
 * A fallback FVG/OB is only usable when it sits between the sweep wick and the
 * current price. A gap beyond the wick puts the stop on the wrong side of entry.
 */
function fallbackZoneBetweenWickAndPrice(
  side: 'LONG' | 'SHORT',
  low: number,
  high: number,
  wick: number | null | undefined,
  price: number
): boolean {
  if (wick == null || !Number.isFinite(wick) || !(price > 0)) return false;
  const mid = (low + high) / 2;
  if (side === 'LONG') return mid > wick && mid < price;
  return mid < wick && mid > price;
}

function selectZone(input: TradePlanInput): {
  anchor: EntryAnchor;
  low: number;
  high: number;
  mitigated: boolean;
  barIndex: number | null;
  fallback: boolean;
} | null {
  const sequence = input.eventSequence;
  const sequenceForSide = sequence && sequence.direction === input.side ? sequence : null;
  const poi = sequenceForSide?.poi;
  if (poi && poi.high > poi.low && Number.isFinite(poi.low) && Number.isFinite(poi.high)) {
    return {
      anchor: poi.type === 'OB' ? 'SEQUENCE_OB' : 'SEQUENCE_FVG',
      low: poi.low,
      high: poi.high,
      mitigated: false,
      barIndex: poi.barIndex,
      fallback: false,
    };
  }

  const wick = sequenceForSide?.sweepExtreme ?? null;
  const price = currentPriceOf(input);
  const fvg = input.fvg;
  const want = input.side === 'LONG' ? 'BULL' : 'BEAR';
  const zones = (fvg?.zones ?? []).filter(
    (zone) =>
      !zone.mitigated &&
      zone.direction === want &&
      zone.top > zone.bottom &&
      fallbackZoneBetweenWickAndPrice(input.side, zone.bottom, zone.top, wick, price)
  );
  if (zones.length > 0) {
    const nearest = [...zones].sort(
      (a, b) =>
        Math.abs((a.top + a.bottom) / 2 - price) - Math.abs((b.top + b.bottom) / 2 - price)
    )[0];
    const barIndex = input.confirmedKlines.findIndex((bar) => bar.openTime === nearest.candleTime);
    return {
      anchor: 'FVG',
      low: nearest.bottom,
      high: nearest.top,
      mitigated: false,
      barIndex: barIndex >= 0 ? barIndex : null,
      fallback: true,
    };
  }
  if (
    fvg &&
    fvg.detected &&
    !fvg.mitigated &&
    fvg.direction === want &&
    fvg.bottom != null &&
    fvg.top != null &&
    fvg.top > fvg.bottom &&
    fallbackZoneBetweenWickAndPrice(input.side, fvg.bottom, fvg.top, wick, price)
  ) {
    const barIndex = input.confirmedKlines.findIndex((bar) => bar.openTime === fvg.candleTime);
    return {
      anchor: 'FVG',
      low: fvg.bottom,
      high: fvg.top,
      mitigated: false,
      barIndex: barIndex >= 0 ? barIndex : null,
      fallback: true,
    };
  }

  const ob = input.orderBlock;
  if (
    ob &&
    ob.detected &&
    ob.mitigated !== true &&
    ob.direction === want &&
    ob.low != null &&
    ob.high != null &&
    ob.high > ob.low &&
    fallbackZoneBetweenWickAndPrice(input.side, ob.low, ob.high, wick, price)
  ) {
    const barIndex = input.confirmedKlines.findIndex((bar) => bar.openTime === ob.candleTime);
    return {
      anchor: 'OB',
      low: ob.low,
      high: ob.high,
      mitigated: false,
      barIndex: barIndex >= 0 ? barIndex : null,
      fallback: true,
    };
  }
  if (
    ob &&
    ob.mitigated === true &&
    ob.direction === want &&
    ob.low != null &&
    ob.high != null &&
    fallbackZoneBetweenWickAndPrice(input.side, ob.low, ob.high, wick, price)
  ) {
    return { anchor: 'OB', low: ob.low, high: ob.high, mitigated: true, barIndex: null, fallback: true };
  }
  return null;
}

function isoFromMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return 'unknown';
  try {
    return new Date(ms).toISOString();
  } catch {
    return 'unknown';
  }
}

function untestedSwings(
  klines: Kline[],
  side: 'HIGH' | 'LOW',
  confirmationBars: number
): Array<{ price: number; index: number; time: number }> {
  if (klines.length < confirmationBars * 2 + 1) return [];
  const { swingHighs, swingLows } = findConfirmedSwingPoints(klines, confirmationBars);
  const swings = side === 'HIGH' ? swingHighs : swingLows;
  return swings.filter((swing) => {
    for (let i = swing.index + 1; i < klines.length; i++) {
      if (side === 'HIGH' && klines[i].high > swing.price) return false;
      if (side === 'LOW' && klines[i].low < swing.price) return false;
    }
    return true;
  });
}

function collectTargets(params: {
  input: TradePlanInput;
  entry: number;
  atr: number;
}): LiquidityCandidate[] {
  const { input, entry, atr } = params;
  const side = input.side;
  const ref = entry > 0 ? entry : input.confirmedKlines.at(-1)?.close ?? 0;
  const tolerance = swingEqualityTolerance(ref, atr);
  const confirmation = Math.max(1, input.swingConfirmationBars ?? 2);
  const beyond = (price: number) =>
    side === 'LONG' ? price > entry + tolerance * 0.25 : price < entry - tolerance * 0.25;

  const candidates: LiquidityCandidate[] = [];
  const primarySide = side === 'LONG' ? 'HIGH' : 'LOW';
  const swings = untestedSwings(input.confirmedKlines, primarySide, confirmation);
  const pools = collectSwingLiquidityPools(swings, primarySide, tolerance);
  for (const pool of pools) {
    if (!beyond(pool.price)) continue;
    const formed = swings.find((swing) => swing.index === pool.formedAtIndex);
    const when = isoFromMs(formed?.time);
    if (pool.memberCount >= 2) {
      candidates.push({
        price: pool.price,
        source: 'EQUAL_LEVELS',
        sourceRef: `${input.timeframe} ${primarySide === 'HIGH' ? 'EQH' : 'EQL'} @ ${when}`,
      });
    } else {
      candidates.push({
        price: pool.price,
        source: 'SWING',
        sourceRef: `${input.timeframe} swing ${primarySide === 'HIGH' ? 'high' : 'low'} @ ${when}`,
      });
    }
  }

  const range = input.premiumDiscount;
  const rangeEdge = side === 'LONG' ? range?.rangeHigh : range?.rangeLow;
  const edgeIsProvisional =
    range?.provisional === true &&
    ((side === 'LONG' && range.provisionalEdge === 'HIGH') ||
      (side === 'SHORT' && range.provisionalEdge === 'LOW'));
  if (
    rangeEdge != null &&
    Number.isFinite(rangeEdge) &&
    beyond(rangeEdge) &&
    !edgeIsProvisional
  ) {
    candidates.push({
      price: rangeEdge,
      source: 'RANGE_EDGE',
      sourceRef: `${input.timeframe} dealing-range ${side === 'LONG' ? 'high' : 'low'}`,
    });
  }

  for (const tf of ['1h', '4h'] as const) {
    const series = (input.htfKlines?.[tf] ?? []).filter((bar) => bar && bar.isClosed !== false);
    const htfSwings = untestedSwings(series, primarySide, confirmation);
    for (const swing of htfSwings) {
      if (!beyond(swing.price)) continue;
      candidates.push({
        price: swing.price,
        source: 'HTF_SWING',
        sourceRef: `${tf} swing ${primarySide === 'HIGH' ? 'high' : 'low'} @ ${isoFromMs(swing.time)}`,
      });
    }
  }

  candidates.sort((a, b) => Math.abs(a.price - entry) - Math.abs(b.price - entry));
  const deduped: LiquidityCandidate[] = [];
  for (const candidate of candidates) {
    if (deduped.some((kept) => Math.abs(kept.price - candidate.price) <= tolerance)) continue;
    deduped.push(candidate);
  }
  return deduped;
}

const SOURCE_RANK: Record<string, number> = {
  HTF_SWING: 5,
  EQUAL_LEVELS: 4,
  SWING: 3,
  RANGE_EDGE: 2,
  PREMIUM_EXTREME: 2,
  R_MULTIPLE_FALLBACK: 0,
};

/**
 * Cluster on the nearest member. A level joins only while
 * |level − anchor| / risk ≤ targetMergeRr, so 0.1R steps cannot chain past 0.15R.
 * The farthest member is the price. sourceRef lists members once, not nested.
 */
export function mergeLiquidityTargets(params: {
  levels: LiquidityCandidate[];
  side: 'LONG' | 'SHORT';
  entry: number;
  stop: number;
  mergeRr: number;
  minGrossRr: number;
}): { targets: LiquidityCandidate[]; skippedLevels: SkippedLiquidityLevel[] } {
  const risk = Math.abs(params.entry - params.stop);
  const annotated = params.levels.map((level) => ({
    ...level,
    rr: risk > 0 ? grossR(params.side, params.entry, params.stop, level.price) : 0,
  }));
  const skippedLevels: SkippedLiquidityLevel[] = annotated
    .filter((level) => level.rr > 1e-12 && level.rr + 1e-12 < params.minGrossRr)
    .sort((a, b) => a.rr - b.rr || a.price - b.price)
    .slice(0, 3)
    .map((level) => ({
      price: level.price,
      rr: Number(level.rr.toFixed(4)),
      source: level.source,
    }));
  const eligible = annotated
    .filter((level) => level.rr + 1e-12 >= params.minGrossRr)
    .sort((a, b) => Math.abs(a.price - params.entry) - Math.abs(b.price - params.entry));
  const clusters: Array<Array<(typeof eligible)[number]>> = [];
  for (const level of eligible) {
    const cluster = clusters[clusters.length - 1];
    const anchor = cluster?.[0];
    const spanR =
      anchor && risk > 0 ? Math.abs(level.price - anchor.price) / risk : Infinity;
    if (cluster && anchor && spanR <= params.mergeRr + 1e-12) {
      cluster.push(level);
    } else {
      clusters.push([level]);
    }
  }
  const targets = clusters.map((cluster) => {
    const farthest = cluster.reduce((best, level) =>
      Math.abs(level.price - params.entry) > Math.abs(best.price - params.entry) ? level : best
    );
    const moreSignificant = cluster.reduce((best, level) => {
      const bestRank = SOURCE_RANK[best.source] ?? 0;
      const rank = SOURCE_RANK[level.source] ?? 0;
      if (rank > bestRank) return level;
      if (rank < bestRank) return best;
      return Math.abs(level.price - params.entry) >= Math.abs(best.price - params.entry)
        ? level
        : best;
    });
    const others = cluster.filter((level) => level !== farthest);
    return {
      price: farthest.price,
      source: moreSignificant.source,
      sourceRef: others.length
        ? `${farthest.sourceRef} (merged ${others.map((level) => level.sourceRef).join('; ')})`
        : farthest.sourceRef,
      mergedFrom: cluster.map((level) => level.price),
    };
  });
  return { targets, skippedLevels };
}

function grossR(
  side: 'LONG' | 'SHORT',
  entry: number,
  stop: number,
  price: number
): number {
  const risk = Math.abs(entry - stop);
  if (!(risk > 0) || !(entry > 0)) return 0;
  const diff = side === 'LONG' ? price - entry : entry - price;
  return diff / risk;
}

function fundingEstimateFraction(params: {
  fundingRate: number;
  intervalHours: number;
  expectedHoldHours: number;
  maxPeriods: number;
}): number {
  const interval = Math.max(1, params.intervalHours);
  const periods = Math.min(
    params.maxPeriods,
    Math.max(1, Math.ceil(params.expectedHoldHours / interval))
  );
  return Math.abs(params.fundingRate) * periods;
}

function intervalHoursFor(symbol: string, explicit?: number | null): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) {
    return sanitizeFundingIntervalHours(explicit);
  }
  if (symbol) {
    const resolved = resolveFundingInterval({ symbol });
    if (resolved.fundingIntervalHours > 0 && resolved.source !== 'fallback') {
      return sanitizeFundingIntervalHours(resolved.fundingIntervalHours);
    }
  }
  return DEFAULT_FUNDING_INTERVAL_HOURS;
}

export function breakevenPrice(params: {
  side: 'LONG' | 'SHORT';
  entryPrice: number;
  entryOrderType?: 'MARKET' | 'LIMIT';
  fundingRate?: number | null;
  fundingIntervalHours?: number | null;
  expectedHoldHours?: number | null;
  maxFundingPeriods?: number;
  costConfig?: Partial<TradingCostConfig> | null;
  symbol?: string;
}): { price: number; coversPct: number; coversFraction: number } {
  const cfg = normalizeTradingCostConfig(params.costConfig);
  const entryType = params.entryOrderType ?? cfg.entryOrderType ?? 'LIMIT';
  const entryFee = (entryType === 'LIMIT' ? cfg.makerFeeBps : cfg.takerFeeBps) / 10_000;
  const exitFee = cfg.takerFeeBps / 10_000;
  const exitSlip = cfg.slippageBps / 10_000;
  const fundingRate =
    typeof params.fundingRate === 'number' && Number.isFinite(params.fundingRate)
      ? params.fundingRate
      : cfg.defaultFundingRatePer8h;
  const interval = intervalHoursFor(params.symbol ?? '', params.fundingIntervalHours);
  const expectedHoldHours =
    typeof params.expectedHoldHours === 'number' && params.expectedHoldHours > 0
      ? params.expectedHoldHours
      : 8;
  const funding = fundingEstimateFraction({
    fundingRate,
    intervalHours: interval,
    expectedHoldHours,
    maxPeriods: params.maxFundingPeriods ?? 3,
  });
  const coversFraction = entryFee + exitFee + exitSlip + funding;
  const entry = Math.max(params.entryPrice, 1e-8);
  const price =
    params.side === 'LONG'
      ? entry * (1 + coversFraction)
      : entry * (1 - coversFraction);
  return {
    price: roundPrice(price),
    coversPct: Number((coversFraction * 100).toFixed(4)),
    coversFraction,
  };
}

function netRrAt(params: {
  side: 'LONG' | 'SHORT';
  entry: number;
  stop: number;
  target: number;
  createdAt: number;
  holdMs: number;
  fundingRate: number;
  fundingIntervalHours: number;
  costs: TradingCostConfig;
  exitIsLimitFill: boolean;
}): number {
  const result = calculateTradeTradingCosts({
    direction: params.side,
    entryPrice: params.entry,
    invalidationPrice: params.stop,
    exitPrice: params.target,
    entryTimeMs: params.createdAt,
    exitTimeMs: params.createdAt + Math.max(params.holdMs, 1),
    entryOrderType: 'LIMIT',
    exitIsLimitFill: params.exitIsLimitFill,
    fundingRatePer8h: params.fundingRate,
    fundingIntervalHours: params.fundingIntervalHours,
    fundingIntervalFallback: false,
    costConfig: params.costs,
  });
  return result.netRMultiple;
}

export function buildTradePlan(
  input: TradePlanInput,
  cfgInput?: Partial<TradePlanConfig> | { preset?: unknown; overrides?: Partial<TradePlanConfig> } | null
): TradePlan {
  const resolved = resolveTradePlanConfig(normalizeConfigArg(cfgInput));

  const last = input.confirmedKlines.filter((bar) => bar && bar.isClosed !== false).at(-1);
  const createdAt =
    typeof input.createdAtBarCloseMs === 'number' && input.createdAtBarCloseMs > 0
      ? input.createdAtBarCloseMs
      : last?.closeTime ?? last?.openTime ?? 0;
  const atr =
    typeof input.atr14 === 'number' && Number.isFinite(input.atr14) && input.atr14 > 0
      ? input.atr14
      : 0;

  if (input.side !== 'LONG' && input.side !== 'SHORT') {
    return emptyPlan({
      input,
      cfg: resolved,
      status: 'NO_SETUP',
      reasons: ['NO_POI'],
      createdAt,
      atr,
    });
  }
  if (!(atr > 0)) {
    return emptyPlan({
      input,
      cfg: resolved,
      status: 'NO_SETUP',
      reasons: ['NO_ATR'],
      createdAt,
      atr,
    });
  }

  const reasons: TradePlanRejectReason[] = [];
  const sequence = input.eventSequence;
  const sequenceForSide = sequence && sequence.direction === input.side ? sequence : null;
  if (sequenceForSide?.invalidated) {
    reasons.push('SEQUENCE_INVALID');
    if (/FVG|Order Block|OB/i.test(sequenceForSide.invalidationReasonZh ?? '')) {
      reasons.push('POI_MITIGATED');
    }
  } else if (
    sequenceForSide &&
    !sequenceForSide.isComplete &&
    sequenceForSide.invalidationReasonZh
  ) {
    reasons.push('SEQUENCE_STALE');
  }

  const zone = selectZone(input);
  if (!zone) {
    reasons.push('NO_POI');
    return finishRejected({
      input,
      cfg: resolved,
      reasons,
      createdAt,
      atr,
      status: 'NO_SETUP',
    });
  }
  if (zone.mitigated) reasons.push('POI_MITIGATED');
  const sequenceFormal =
    !!sequenceForSide &&
    sequenceForSide.isComplete === true &&
    !sequenceForSide.invalidated &&
    !sequenceForSide.invalidationReasonZh &&
    !zone.fallback;
  if (!sequenceFormal) reasons.push('SEQUENCE_INCOMPLETE');

  const pricing: EntryPricing =
    resolved.entryPricing === 'CE_50' ? 'MID' : resolved.entryPricing;
  const entry = roundPrice(limitPrice(input.side, zone.low, zone.high, pricing));
  const fundingRate =
    typeof input.fundingRate === 'number' && Number.isFinite(input.fundingRate)
      ? input.fundingRate
      : resolved.costs.defaultFundingRatePer8h;
  const interval = intervalHoursFor(input.symbol, input.fundingIntervalHours);
  const barMs = timeframeMs(input.timeframe);
  const expectedHoldHours = (resolved.maxBarsAfterFill * barMs) / 3_600_000;

  let anchorPrice: number | null = null;
  let stopAnchor: StopAnchor = 'SWEEP_WICK';
  if (resolved.stopModel === 'POI_FAR_EDGE') {
    anchorPrice = input.side === 'LONG' ? zone.low : zone.high;
    stopAnchor = zone.anchor === 'SEQUENCE_OB' || zone.anchor === 'OB' ? 'OB_FAR_EDGE' : 'FVG_FAR_EDGE';
  } else if (
    sequenceForSide &&
    typeof sequenceForSide.sweepExtreme === 'number' &&
    Number.isFinite(sequenceForSide.sweepExtreme)
  ) {
    anchorPrice = sequenceForSide.sweepExtreme;
    stopAnchor = 'SWEEP_WICK';
  }

  if (anchorPrice == null) {
    reasons.push('NO_STOP_ANCHOR');
    return finishRejected({
      input,
      cfg: resolved,
      reasons,
      createdAt,
      atr,
      status: 'REJECTED',
      zone,
      entry,
      pricing,
      fundingRate,
      interval,
    });
  }

  const buffer = Math.max(resolved.stopBufferAtr * atr, entry * 0.0005);
  let stop = input.side === 'LONG' ? anchorPrice - buffer : anchorPrice + buffer;
  let widenedToMinRisk = false;
  const wrongSideBeforeFloor =
    (input.side === 'LONG' && stop >= entry) || (input.side === 'SHORT' && stop <= entry);
  const minDist = resolved.minRiskAtr * atr;
  if (!wrongSideBeforeFloor && Math.abs(entry - stop) + 1e-12 < minDist) {
    widenedToMinRisk = true;
    stop = input.side === 'LONG' ? entry - minDist : entry + minDist;
  }
  stop = roundPrice(Math.max(stop, 1e-8));
  const riskDist = Math.abs(entry - stop);
  const riskPct = entry > 0 ? riskDist / entry : 0;
  const riskAtr = atr > 0 ? riskDist / atr : 0;
  if (
    (input.side === 'LONG' && stop >= entry) ||
    (input.side === 'SHORT' && stop <= entry)
  ) {
    reasons.push('STOP_WRONG_SIDE');
  } else if (riskPct > resolved.maxRiskPct + 1e-12 || riskAtr > resolved.maxRiskAtr + 1e-12) {
    reasons.push('STOP_TOO_WIDE');
  }

  if (entryWasTapped(input, entry, zone.barIndex)) {
    reasons.push('POI_TAPPED');
  }

  const be = breakevenPrice({
    side: input.side,
    entryPrice: entry,
    entryOrderType: 'LIMIT',
    fundingRate,
    fundingIntervalHours: interval,
    expectedHoldHours,
    maxFundingPeriods: resolved.fundingEstimateMaxPeriods,
    costConfig: resolved.costs,
    symbol: input.symbol,
  });

  const liquidity = mergeLiquidityTargets({
    levels: collectTargets({ input, entry, atr }),
    side: input.side,
    entry,
    stop,
    mergeRr: resolved.targetMergeRr,
    minGrossRr: resolved.minTp1GrossRr,
  });
  const chosen = liquidity.targets;
  const skippedLevels = liquidity.skippedLevels;
  const labels = ['TP1', 'TP2', 'TP3'] as const;
  const holdMs = resolved.maxBarsAfterFill * barMs;
  let targets: TradePlanTarget[] = chosen.slice(0, 3).map((level, index) => {
    const rr = Number(grossR(input.side, entry, stop, level.price).toFixed(4));
    const net = netRrAt({
      side: input.side,
      entry,
      stop,
      target: level.price,
      createdAt,
      holdMs,
      fundingRate,
      fundingIntervalHours: interval,
      costs: resolved.costs,
      exitIsLimitFill: true,
    });
    return {
      label: labels[index],
      price: roundPrice(level.price),
      source: level.source,
      sourceRef: level.sourceRef,
      rr,
      netRr: net,
      closePct: resolved.closePct[index] ?? 0,
      mergedFrom: level.mergedFrom,
    };
  });

  if (targets.length === 0) {
    const fallbackPrice =
      input.side === 'LONG' ? entry + riskDist * 2 : entry - riskDist * 2;
    const rr = 2;
    const net = netRrAt({
      side: input.side,
      entry,
      stop,
      target: fallbackPrice,
      createdAt,
      holdMs,
      fundingRate,
      fundingIntervalHours: interval,
      costs: resolved.costs,
      exitIsLimitFill: true,
    });
    targets = [
      {
        label: 'TP1',
        price: roundPrice(fallbackPrice),
        source: 'R_MULTIPLE_FALLBACK',
        sourceRef: 'display-only 2R fallback; no opposing liquidity',
        rr,
        netRr: net,
        closePct: resolved.closePct[0] ?? 100,
        displayOnly: true,
      },
    ];
    reasons.push('NO_TARGET');
  } else if ((targets[0].netRr ?? 0) + 1e-12 < resolved.minNetRr) {
    reasons.push('RR_BELOW_MIN');
  }

  const tp1 = targets[0];
  const weighted = Number(
    (
      targets.reduce((sum, target) => sum + (target.closePct / 100) * target.rr, 0)
    ).toFixed(4)
  );
  const uniqueReasons = [...new Set(reasons)];
  const status: TradePlan['status'] = uniqueReasons.length === 0 ? 'VALID' : 'REJECTED';

  const plan: TradePlan = {
    planVersion: 'tp-v1',
    status,
    rejectReasons: uniqueReasons,
    symbol: input.symbol,
    timeframe: input.timeframe,
    side: input.side,
    createdAtBarCloseMs: createdAt,
    entry: {
      anchor: zone.anchor,
      zoneLow: roundPrice(zone.low),
      zoneHigh: roundPrice(zone.high),
      pricing,
      price: entry,
      orderType: 'LIMIT',
      expiresAfterBars: resolved.expiresAfterBars,
      cancelIf: { stopTouchedBeforeFill: true, tp1TouchedBeforeFill: true },
    },
    stop: {
      anchor: stopAnchor,
      anchorPrice: roundPrice(anchorPrice),
      bufferAtr: resolved.stopBufferAtr,
      price: stop,
      riskPct: Number((riskPct * 100).toFixed(4)),
      riskAtr: Number(riskAtr.toFixed(4)),
      widenedToMinRisk,
    },
    targets,
    skippedLevels,
    rr: {
      tp1: tp1?.rr ?? 0,
      weighted,
      netTp1: tp1?.netRr ?? 0,
    },
    breakeven: {
      triggerR: resolved.breakevenTriggerR,
      price: be.price,
      coversPct: be.coversPct,
    },
    timeStop: { maxBarsAfterFill: resolved.maxBarsAfterFill },
    flatBandR: resolved.flatBandR,
    costs: resolved.costs,
    atr14: atr,
    fundingRate,
    fundingIntervalHours: interval,
    inputsHash: '',
  };
  plan.inputsHash = hashInputs(planFingerprint(input, resolved, plan));
  return plan;
}

function normalizeConfigArg(
  cfgInput?: Partial<TradePlanConfig> | { preset?: unknown; overrides?: Partial<TradePlanConfig> } | null
): { preset?: unknown; overrides?: Partial<TradePlanConfig> } {
  if (!cfgInput) return {};
  const record = cfgInput as Partial<TradePlanConfig> & {
    preset?: unknown;
    overrides?: Partial<TradePlanConfig>;
  };
  const { preset, overrides, ...rest } = record;
  const restKeys = Object.keys(rest).filter((key) => key !== 'costs' || rest.costs);
  const plain: Partial<TradePlanConfig> = {};
  for (const key of restKeys) {
    (plain as Record<string, unknown>)[key] = (rest as Record<string, unknown>)[key];
  }
  return {
    preset,
    overrides: { ...plain, ...overrides },
  };
}

function planFingerprint(
  input: TradePlanInput,
  cfg: TradePlanConfig,
  plan: TradePlan
): unknown {
  const last = input.confirmedKlines.at(-1);
  return {
    symbol: input.symbol,
    timeframe: input.timeframe,
    side: input.side,
    preset: cfg.preset,
    entryPricing: cfg.entryPricing,
    stopModel: cfg.stopModel,
    stopBufferAtr: cfg.stopBufferAtr,
    maxRiskPct: cfg.maxRiskPct,
    maxRiskAtr: cfg.maxRiskAtr,
    minRiskAtr: cfg.minRiskAtr,
    minTargetRr: cfg.minTargetRr,
    minNetRr: cfg.minNetRr,
    closePct: cfg.closePct,
    expiresAfterBars: cfg.expiresAfterBars,
    maxBarsAfterFill: cfg.maxBarsAfterFill,
    atr: plan.atr14,
    createdAt: plan.createdAtBarCloseMs,
    lastOpen: last?.openTime ?? null,
    sweepExtreme: input.eventSequence?.sweepExtreme ?? null,
    sweepLevel: input.eventSequence?.sweepLevel ?? null,
    poi: input.eventSequence?.poi ?? null,
    invalidated: input.eventSequence?.invalidated ?? false,
    zone: [plan.entry.zoneLow, plan.entry.zoneHigh, plan.entry.anchor],
    range: [
      input.premiumDiscount?.rangeHigh ?? null,
      input.premiumDiscount?.rangeLow ?? null,
    ],
    fundingRate: plan.fundingRate,
    fundingIntervalHours: plan.fundingIntervalHours,
    costs: cfg.costs,
    targets: plan.targets.map((target) => [target.price, target.source]),
    skipped: (plan.skippedLevels ?? []).map((level) => [level.price, level.rr]),
  };
}

function finishRejected(params: {
  input: TradePlanInput;
  cfg: TradePlanConfig;
  reasons: TradePlanRejectReason[];
  createdAt: number;
  atr: number;
  status: TradePlan['status'];
  zone?: { anchor: EntryAnchor; low: number; high: number };
  entry?: number;
  pricing?: EntryPricing;
  fundingRate?: number;
  interval?: number;
}): TradePlan {
  const plan = emptyPlan({
    input: params.input,
    cfg: params.cfg,
    status: params.status,
    reasons: [...new Set(params.reasons)],
    createdAt: params.createdAt,
    atr: params.atr,
  });
  if (params.zone && params.entry != null) {
    plan.entry = {
      ...plan.entry,
      anchor: params.zone.anchor,
      zoneLow: roundPrice(params.zone.low),
      zoneHigh: roundPrice(params.zone.high),
      pricing: params.pricing ?? plan.entry.pricing,
      price: params.entry,
    };
  }
  if (params.fundingRate != null) plan.fundingRate = params.fundingRate;
  if (params.interval != null) plan.fundingIntervalHours = params.interval;
  plan.inputsHash = hashInputs(planFingerprint(params.input, params.cfg, plan));
  return plan;
}

export function deriveEntryZoneFromPlan(
  plan: TradePlan | null | undefined,
  currentPrice: number
): EntryZoneAnalysis | null {
  if (!plan || !(currentPrice > 0)) return null;
  if (plan.status === 'NO_SETUP' && plan.entry.price <= 0) {
    return {
      status: 'NO_CLEAR_ZONE',
      direction: plan.side,
      anchorType: 'NONE',
      anchorLabel: '沒有可執行的交易計畫',
      zoneLow: null,
      zoneHigh: null,
      idealPullbackEntry: null,
      stopLossPrice: null,
      targetPrice: null,
      currentPrice,
      distanceToZonePct: null,
      distanceToZoneAtr: null,
      chaseRR: null,
      pullbackRR: null,
      netPullbackRR: null,
      riskPct: null,
      planStatus: plan.status,
      rejectReasons: plan.rejectReasons,
      planTargets: [],
      headlineZh: `沒有交易計畫（${plan.rejectReasons.join(', ') || 'NO_SETUP'}）`,
      actionAdviceZh: '正式候選需要結構止損、流動性目標，以及足夠的淨盈虧比。',
    };
  }

  const anchorType =
    plan.entry.anchor === 'SEQUENCE_OB' || plan.entry.anchor === 'OB' ? 'ORDER_BLOCK' : 'FVG';
  const zoneLow = plan.entry.zoneLow;
  const zoneHigh = plan.entry.zoneHigh;
  const entry = plan.entry.price;
  const stop = plan.stop.price > 0 ? plan.stop.price : null;
  const target = plan.targets[0]?.price ?? null;
  const atr = plan.atr14 > 0 ? plan.atr14 : currentPrice * 0.012;
  const distanceToEdge =
    plan.side === 'LONG'
      ? Math.max(0, currentPrice - zoneHigh)
      : Math.max(0, zoneLow - currentPrice);
  const distanceToZonePct = Number(((distanceToEdge / currentPrice) * 100).toFixed(2));
  const distanceToZoneAtr = Number((distanceToEdge / atr).toFixed(2));
  const inside = currentPrice >= zoneLow * 0.999 && currentPrice <= zoneHigh * 1.001;
  const status =
    inside || distanceToZoneAtr <= 0.35
      ? 'NEAR_POI'
      : distanceToZoneAtr <= 1.65
        ? 'NEAR_PULLBACK_ZONE'
        : 'OVEREXTENDED';
  const pullbackRisk = stop != null ? Math.abs(entry - stop) : 0;
  const chaseRisk = stop != null ? Math.abs(currentPrice - stop) : 0;
  const pullbackReward =
    target != null ? (plan.side === 'LONG' ? target - entry : entry - target) : 0;
  const chaseReward =
    target != null ? (plan.side === 'LONG' ? target - currentPrice : currentPrice - target) : 0;
  const reason =
    plan.status === 'VALID'
      ? `計畫有效。限價 ${entry}，止損 ${stop}，TP1 ${target}，淨 R:R 1:${plan.rr.netTp1}`
      : `計畫 ${plan.status}：${plan.rejectReasons.join(', ')}`;
  return {
    status,
    direction: plan.side,
    anchorType,
    anchorLabel:
      plan.entry.anchor === 'SEQUENCE_FVG'
        ? '序列位移 FVG'
        : plan.entry.anchor === 'SEQUENCE_OB'
          ? '序列位移 Order Block'
          : plan.entry.anchor === 'OB'
            ? '未失效 Order Block'
            : '未回補 FVG',
    zoneLow,
    zoneHigh,
    idealPullbackEntry: entry > 0 ? entry : null,
    stopLossPrice: stop,
    targetPrice: target,
    currentPrice: Number(currentPrice.toPrecision(6)),
    distanceToZonePct,
    distanceToZoneAtr,
    chaseRR: chaseRisk > 0 ? Number((Math.max(0, chaseReward) / chaseRisk).toFixed(2)) : null,
    pullbackRR: pullbackRisk > 0 ? Number((Math.max(0, pullbackReward) / pullbackRisk).toFixed(2)) : null,
    netPullbackRR: plan.rr.netTp1,
    riskPct: plan.stop.riskPct,
    planStatus: plan.status,
    rejectReasons: plan.rejectReasons,
    planTargets: plan.targets.map((targetLevel) => ({
      label: targetLevel.label,
      price: targetLevel.price,
      netRr: targetLevel.netRr,
      source: targetLevel.source,
    })),
    skippedLevels: plan.skippedLevels ?? [],
    headlineZh: reason,
    actionAdviceZh:
      plan.status === 'VALID'
        ? `限價掛在 ${entry}（${plan.entry.pricing}），${plan.entry.expiresAfterBars} 根未成交即失效。止損 ${stop}（風險 ${plan.stop.riskPct}%），TP1 ${target}，淨盈虧比 1:${plan.rr.netTp1}。`
        : `不列入正式候選。${plan.rejectReasons.join(', ') || '計畫未通過'}。`,
  };
}

function barsForSimulation(plan: TradePlan, bars: Kline[]): Kline[] {
  const closed = (bars ?? []).filter((bar) => bar && bar.isClosed !== false && bar.high >= bar.low);
  if (!(plan.createdAtBarCloseMs > 0)) return closed;
  return closed.filter((bar) => bar.openTime > plan.createdAtBarCloseMs);
}

type PendingHit = 'NONE' | 'FILL' | 'FILL_STOP' | 'CANCEL_STOP' | 'CANCEL_TP';

function pendingHit(
  side: 'LONG' | 'SHORT',
  bar: Kline,
  entry: number,
  stop: number,
  tp1: number | null
): PendingHit {
  if (side === 'LONG') {
    if (tp1 != null && bar.open >= tp1) return 'CANCEL_TP';
    const tradedLimit = bar.low <= entry && bar.high >= entry;
    const hitStop = bar.low <= stop;
    const hitTp = tp1 != null && bar.high >= tp1;
    if (hitStop && tradedLimit) return 'FILL_STOP';
    if (hitStop && !tradedLimit) return 'CANCEL_STOP';
    if (hitTp && !tradedLimit) return 'CANCEL_TP';
    if (tradedLimit || (bar.open <= entry && bar.high >= entry)) return 'FILL';
    if (bar.open <= entry && bar.open > stop) return 'FILL';
    return 'NONE';
  }
  if (tp1 != null && bar.open <= tp1) return 'CANCEL_TP';
  const tradedLimit = bar.high >= entry && bar.low <= entry;
  const hitStop = bar.high >= stop;
  const hitTp = tp1 != null && bar.low <= tp1;
  if (hitStop && tradedLimit) return 'FILL_STOP';
  if (hitStop && !tradedLimit) return 'CANCEL_STOP';
  if (hitTp && !tradedLimit) return 'CANCEL_TP';
  if (tradedLimit || (bar.open >= entry && bar.low <= entry)) return 'FILL';
  if (bar.open >= entry && bar.open < stop) return 'FILL';
  return 'NONE';
}

function blankOutcome(
  status: TradePlanOutcomeStatus,
  exitReason: TradePlanExitReason,
  extra?: Partial<TradePlanOutcome>
): TradePlanOutcome {
  return {
    status,
    fillBarIdx: null,
    exitBarIdx: null,
    exitPrice: null,
    exitReason,
    grossR: 0,
    netR: 0,
    costs: null,
    mfeR: 0,
    maeR: 0,
    filled: false,
    ...extra,
  };
}

function settleNumbers(params: {
  plan: TradePlan;
  fillBar: Kline;
  exitBar: Kline;
  exitPrice: number;
  exitIsLimitFill: boolean;
  mfeR: number;
  maeR: number;
  fillBarIdx: number;
  exitBarIdx: number;
  exitReason: TradePlanExitReason;
  atBreakeven: boolean;
}): TradePlanOutcome {
  const costs = calculateTradeTradingCosts({
    direction: params.plan.side,
    entryPrice: params.plan.entry.price,
    invalidationPrice: params.plan.stop.price,
    exitPrice: params.exitPrice,
    entryTimeMs: params.fillBar.openTime,
    exitTimeMs: params.exitBar.closeTime || params.exitBar.openTime,
    entryOrderType: params.plan.entry.orderType === 'MARKET' ? 'MARKET' : 'LIMIT',
    exitIsLimitFill: params.exitIsLimitFill,
    fundingRatePer8h: params.plan.fundingRate,
    fundingIntervalHours: params.plan.fundingIntervalHours,
    fundingIntervalFallback: false,
    symbol: params.plan.symbol,
    costConfig: params.plan.costs,
  });
  const netR = costs.netRMultiple;
  const grossR = costs.grossRMultiple;
  const band = params.plan.flatBandR ?? 0.05;
  let status: TradePlanOutcomeStatus;
  let exitReason = params.exitReason;
  if (params.atBreakeven || params.exitReason === 'BREAKEVEN') {
    exitReason = 'BREAKEVEN';
    if (Math.abs(netR) <= band) status = 'BREAKEVEN';
    else if (netR > 0) status = 'CLOSED_WIN';
    else status = 'CLOSED_LOSS';
  } else if (params.exitReason === 'TIME_STOP') {
    if (netR > band) status = 'CLOSED_WIN';
    else if (netR < -band) status = 'CLOSED_LOSS';
    else status = 'FLAT';
  } else if (netR > 0) {
    status = 'CLOSED_WIN';
  } else {
    status = 'CLOSED_LOSS';
  }
  return {
    status,
    fillBarIdx: params.fillBarIdx,
    exitBarIdx: params.exitBarIdx,
    exitPrice: roundPrice(params.exitPrice),
    exitReason,
    grossR,
    netR,
    costs,
    mfeR: Number(params.mfeR.toFixed(4)),
    maeR: Number(params.maeR.toFixed(4)),
    filled: true,
  };
}

/**
 * Shared fill and exit engine. Backtest and the outcome tracker both call this.
 * Bars are the candles after the signal. The plan's createdAtBarCloseMs drops anything earlier.
 */
export function simulateTradePlan(
  plan: TradePlan,
  barsAfterSignal: Kline[],
  cfg?: { closeOpenAtEnd?: boolean } | null
): TradePlanOutcome {
  if (!plan || plan.entry.price <= 0 || plan.stop.price <= 0) {
    return blankOutcome('EXPIRED_UNFILLED', 'UNFILLED');
  }
  const bars = barsForSimulation(plan, barsAfterSignal);
  const side = plan.side;
  const entry = plan.entry.price;
  const initialStop = plan.stop.price;
  const activeTargets = plan.targets.filter((target) => !target.displayOnly && target.closePct > 0);
  const tp1Target = activeTargets[0] ?? null;
  const tp2Target = activeTargets.length >= 2 && tp1Target && tp1Target.closePct < 100 ? activeTargets[1] : null;
  const tp1 = tp1Target?.price ?? null;
  const tp2 = tp2Target?.price ?? null;
  const usePartialTp = tp1 != null && tp2 != null && tp1Target != null && tp1Target.closePct > 0 && tp1Target.closePct < 100;
  const w1 = usePartialTp ? tp1Target!.closePct / 100 : 1;
  const w2 = 1 - w1;
  const expiry = Math.max(1, plan.entry.expiresAfterBars);
  const risk = Math.max(Math.abs(entry - initialStop), 1e-12);

  let fillIdx: number | null = null;
  let filledIntoStop = false;
  const pendingLimit = Math.min(bars.length, expiry);
  for (let i = 0; i < pendingLimit; i++) {
    const hit = pendingHit(side, bars[i], entry, initialStop, tp1);
    if (hit === 'CANCEL_STOP') {
      return blankOutcome('CANCELLED_STOP_TOUCHED', 'CANCELLED', { exitBarIdx: i });
    }
    if (hit === 'CANCEL_TP') {
      return blankOutcome('CANCELLED_TARGET_MISSED', 'CANCELLED', { exitBarIdx: i });
    }
    if (hit === 'FILL' || hit === 'FILL_STOP') {
      fillIdx = i;
      filledIntoStop = hit === 'FILL_STOP';
      break;
    }
  }
  if (fillIdx == null) {
    if (bars.length >= expiry) {
      return blankOutcome('EXPIRED_UNFILLED', 'UNFILLED', { exitBarIdx: expiry - 1 });
    }
    return blankOutcome('PENDING_FILL', 'OPEN');
  }

  let stop = initialStop;
  let armOnNext = false;
  let beArmed = false;
  let tp1Filled = false;
  let leg1Costs: TradeCostCalculationResult | null = null;
  let mfeR = 0;
  let maeR = 0;
  const maxHold = Math.max(1, plan.timeStop.maxBarsAfterFill);
  const bePrice = plan.breakeven.price;

  const combineTwoLegs = (
    leg1: TradeCostCalculationResult,
    leg2Outcome: TradePlanOutcome,
    finalReason: TradePlanExitReason
  ): TradePlanOutcome => {
    const leg2Gross = leg2Outcome.grossR;
    const leg2Net = leg2Outcome.netR;
    const leg2CostR = leg2Outcome.costs?.totalCostR ?? Math.max(0, leg2Gross - leg2Net);
    const grossR = Number((w1 * leg1.grossRMultiple + w2 * leg2Gross).toFixed(4));
    const netR = Number((w1 * leg1.netRMultiple + w2 * leg2Net).toFixed(4));
    const totalCostR = Number((w1 * leg1.totalCostR + w2 * leg2CostR).toFixed(4));
    const band = plan.flatBandR ?? 0.05;
    const status: TradePlanOutcomeStatus =
      netR > band ? 'CLOSED_WIN' : netR < -band ? 'CLOSED_LOSS' : 'BREAKEVEN';
    return {
      ...leg2Outcome,
      status,
      exitReason: finalReason,
      grossR,
      netR,
      costs: leg2Outcome.costs
        ? {
            ...leg2Outcome.costs,
            grossRMultiple: grossR,
            netRMultiple: netR,
            totalCostR,
          }
        : leg2Outcome.costs,
    };
  };

  for (let i = fillIdx; i < bars.length; i++) {
    const bar = bars[i];
    const held = i - fillIdx + 1;
    if (armOnNext) {
      stop = bePrice;
      beArmed = true;
      armOnNext = false;
    }
    const onFillBar = i === fillIdx;
    const gapFill =
      onFillBar && (side === 'LONG' ? bar.open <= entry : bar.open >= entry);
    let fav: number;
    let adv: number;
    if (onFillBar) {
      if (side === 'LONG') {
        fav = gapFill
          ? (bar.high - entry) / risk
          : (Math.max(bar.close, entry) - entry) / risk;
        adv = (entry - bar.low) / risk;
      } else {
        fav = gapFill
          ? (entry - bar.low) / risk
          : (entry - Math.min(bar.close, entry)) / risk;
        adv = (bar.high - entry) / risk;
      }
    } else {
      fav = side === 'LONG' ? (bar.high - entry) / risk : (entry - bar.low) / risk;
      adv = side === 'LONG' ? (entry - bar.low) / risk : (bar.high - entry) / risk;
    }
    mfeR = Math.max(mfeR, Math.max(0, fav));
    maeR = Math.max(maeR, Math.max(0, adv));

    if (!onFillBar) {
      const gapped =
        side === 'LONG' ? bar.open <= stop : bar.open >= stop;
      if (gapped) {
        const atBe = beArmed && Math.abs(stop - bePrice) <= Math.max(Math.abs(bePrice) * 1e-8, 1e-8);
        const leg2 = settleNumbers({
          plan,
          fillBar: bars[fillIdx],
          exitBar: bar,
          exitPrice: bar.open,
          exitIsLimitFill: false,
          mfeR,
          maeR,
          fillBarIdx: fillIdx,
          exitBarIdx: i,
          exitReason: atBe ? 'BREAKEVEN' : 'GAP_STOP',
          atBreakeven: atBe,
        });
        return tp1Filled && leg1Costs ? combineTwoLegs(leg1Costs, leg2, 'TP1') : leg2;
      }
    }

    const hitStop =
      onFillBar && filledIntoStop
        ? true
        : side === 'LONG'
          ? bar.low <= stop
          : bar.high >= stop;
    const hitTp1 =
      !tp1Filled &&
      tp1 != null &&
      (onFillBar && !gapFill
        ? side === 'LONG'
          ? bar.close >= tp1
          : bar.close <= tp1
        : side === 'LONG'
          ? bar.high >= tp1
          : bar.low <= tp1);
    const hitTp2 =
      tp1Filled &&
      tp2 != null &&
      (side === 'LONG' ? bar.high >= tp2 : bar.low <= tp2);

    if (hitStop) {
      const atBe = beArmed && Math.abs(stop - bePrice) <= Math.max(Math.abs(bePrice) * 1e-8, 1e-8);
      const leg2 = settleNumbers({
        plan,
        fillBar: bars[fillIdx],
        exitBar: bar,
        exitPrice: stop,
        exitIsLimitFill: false,
        mfeR,
        maeR,
        fillBarIdx: fillIdx,
        exitBarIdx: i,
        exitReason: atBe ? 'BREAKEVEN' : 'STOP',
        atBreakeven: atBe,
      });
      return tp1Filled && leg1Costs ? combineTwoLegs(leg1Costs, leg2, 'TP1') : leg2;
    }

    if (hitTp1 && tp1 != null) {
      if (!usePartialTp) {
        return settleNumbers({
          plan,
          fillBar: bars[fillIdx],
          exitBar: bar,
          exitPrice: tp1,
          exitIsLimitFill: true,
          mfeR,
          maeR,
          fillBarIdx: fillIdx,
          exitBarIdx: i,
          exitReason: 'TP1',
          atBreakeven: false,
        });
      }
      // Lock in partial leg 1 at TP1 (maker fill) and arm breakeven for remaining runner on next bar
      leg1Costs = calculateTradeTradingCosts({
        direction: plan.side,
        entryPrice: plan.entry.price,
        invalidationPrice: plan.stop.price,
        exitPrice: tp1,
        entryTimeMs: bars[fillIdx].openTime,
        exitTimeMs: bar.closeTime || bar.openTime,
        entryOrderType: plan.entry.orderType === 'MARKET' ? 'MARKET' : 'LIMIT',
        exitIsLimitFill: true,
        fundingRatePer8h: plan.fundingRate,
        fundingIntervalHours: plan.fundingIntervalHours,
        fundingIntervalFallback: false,
        symbol: plan.symbol,
        costConfig: plan.costs,
      });
      tp1Filled = true;
      armOnNext = true;
    }

    if (hitTp2 && tp2 != null && leg1Costs) {
      const leg2 = settleNumbers({
        plan,
        fillBar: bars[fillIdx],
        exitBar: bar,
        exitPrice: tp2,
        exitIsLimitFill: true,
        mfeR,
        maeR,
        fillBarIdx: fillIdx,
        exitBarIdx: i,
        exitReason: 'TP2',
        atBreakeven: false,
      });
      return combineTwoLegs(leg1Costs, leg2, 'TP2');
    }

    if (held >= maxHold) {
      const leg2 = settleNumbers({
        plan,
        fillBar: bars[fillIdx],
        exitBar: bar,
        exitPrice: bar.close,
        exitIsLimitFill: false,
        mfeR,
        maeR,
        fillBarIdx: fillIdx,
        exitBarIdx: i,
        exitReason: 'TIME_STOP',
        atBreakeven: false,
      });
      return tp1Filled && leg1Costs ? combineTwoLegs(leg1Costs, leg2, 'TP1') : leg2;
    }
    const closeR = side === 'LONG' ? (bar.close - entry) / risk : (entry - bar.close) / risk;
    if (!beArmed && !armOnNext && closeR + 1e-12 >= plan.breakeven.triggerR) {
      armOnNext = true;
    }
  }

  const last = bars[bars.length - 1];
  if (cfg?.closeOpenAtEnd && last) {
    const leg2 = settleNumbers({
      plan,
      fillBar: bars[fillIdx],
      exitBar: last,
      exitPrice: last.close,
      exitIsLimitFill: false,
      mfeR,
      maeR,
      fillBarIdx: fillIdx,
      exitBarIdx: bars.length - 1,
      exitReason: 'TIME_STOP',
      atBreakeven: false,
    });
    return tp1Filled && leg1Costs ? combineTwoLegs(leg1Costs, leg2, 'TP1') : leg2;
  }
  return blankOutcome('OPEN', 'OPEN', {
    filled: true,
    fillBarIdx: fillIdx,
    exitBarIdx: null,
    exitPrice: null,
    mfeR: Number(mfeR.toFixed(4)),
    maeR: Number(maeR.toFixed(4)),
  });
}

/** Same function the backtest loop calls. Kept named so the parity test can import it. */
export function evaluateSharedTradePlanForBacktest(
  plan: TradePlan,
  bars: Kline[]
): TradePlanOutcome {
  return simulateTradePlan(plan, bars, { closeOpenAtEnd: true });
}

/** Same function the outcome tracker calls. */
export function evaluateSharedTradePlanForTracker(
  plan: TradePlan,
  bars: Kline[]
): TradePlanOutcome {
  return simulateTradePlan(plan, bars);
}
