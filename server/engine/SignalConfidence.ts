/**
 * Confidence score and required-gate resolution.
 *
 * Formulas (standard preset; conservative / aggressive scale the same expressions
 * with the weights in SignalGatingConfig):
 *
 * Location
 *   position = (price − rangeLow) / (rangeHigh − rangeLow) × 100
 *   long passes when zone is DISCOUNT, or IN_OTE and oteDirection is not BEAR
 *   short passes when zone is PREMIUM, or IN_OTE and oteDirection is not BULL
 *
 * Liquidity gate (d). The standard absolute floor stays minQuoteVolume24h ($3M, configurable).
 *   fail if spread% > maxSpreadPercent (missing spread does not fail)
 *   pass if quoteVolume24h >= minQuoteVolume24h
 *   standard stops there: the $3M floor is strict, median rescue is off
 *   when medianRescueEnabled: pass if quoteVolume24h >= max(hardDust, median × minMedianMultiple)
 *   when medianRescueEnabled: pass if depth within ±1% >= minDepth and volume >= hard dust
 *   otherwise fail. Volume under the dust floor cannot be rescued.
 *
 * OI versus price (same windows as DerivativesStructureEngine)
 *   oiChange% = (oiEnd − oiStart) / oiStart × 100
 *   priceChange% = (closeEnd − closeStart) / closeStart × 100
 *   confirm: price in the trade direction by >= 0.25% AND oiChange >= +0.5% → +oiConfirm
 *   weaker: |price| >= 0.25% AND oiChange <= −0.5% → oiFalling (falling OI is not new positioning)
 *
 * CVD (last 32 closed primary bars, same window for price and imbalance; confidence only)
 *   priceThresholdPct = max(1.0, 0.5 × atrPercent), atrPercent = atr14 / lastClose × 100
 *   imbalance = netDelta / quoteVolume on that window; minimum absolute imbalance 0.08
 *   bullish absorption: price ≤ −threshold and imbalance ≥ +0.08, supports long
 *   bearish exhaustion: price ≥ +threshold and imbalance ≤ −0.08, supports short
 *   confirmed trend: same sign past both thresholds, aligned to this window's price
 *
 * OBI at ±0.5% / ±1% / ±2% of mid
 *   OBI(band) = (bidNotional − askNotional) / (bidNotional + askNotional) × 100
 *   primary band is ±1%; ±0.5% and ±2% confirm or halve it
 *   |OBI| < 10 → 0; 10–25 → ±3; 25–45 → ±5; > 45 → ±obiStrong
 *   positive OBI supports long, negative OBI supports short
 *
 * Funding crowding
 *   |rate| >= fundingCrowdAbs and the sign crowds this side (positive crowds longs,
 *   negative crowds shorts) → fundingCrowded and a soft veto
 *   the opposite sign is a small tailwind (half of fundingHealthy)
 *
 * 24h momentum is context, not a blanket veto
 *   |change| >= extremeAbsChangePct
 *   continuation (trade side matches the 24h sign) → continuationPenalty
 *   reversal with a complete same-side sequence at a discount/premium extreme or in OTE
 *     → reversalBonus, never a veto
 *   other extreme reversals → incompleteReversalPenalty
 *   a penalty soft-vetoes FORMAL only when confidence after the penalty < softVetoBelow
 *
 * Side confidence = clamp(0, 100, round(raw / (100 − unavailable max) × 100))
 * Formal and WATCH thresholds compare that same rounded integer.
 * Headline radar score adds smcQuality and then applies scoreCaps so WAIT / WATCH
 * cannot outrank a formal candidate without an explicit cap reason.
 */

import type {
  CvdDivergenceType,
  Kline,
  MarketRadarCategory,
  PremiumDiscountRange,
  SignalDecision,
  SignalScoreComponent,
  SmcActionState,
  SmcEventSequenceState,
  SmcMtfAlignment,
  Timeframe,
} from '../../src/types/market.ts';
import {
  resolveSignalGatingConfig,
  type SignalGatingConfig,
} from './SignalGatingConfig.ts';

export const LIGHTER_PATH_ID = 'TRIGGER_BOS_MSS_AND_POI' as const;

export const LIGHTER_PATH_DOC_ZH =
  '輕量路徑 TRIGGER_BOS_MSS_AND_POI：觸發週期已有同向 BOS 或 MSS，且同向存在未回補 FVG 或有效 Order Block。掃流動性與位移 K 改列信心分數，不再各算一道硬閘門。完整序列（掃流動性 → MSS/CHoCH → 位移 → FVG/OB，且落在設定窗口內）仍直接滿足序列閘門，並比輕量路徑得分更高。保守預設關閉輕量路徑。';

export interface LiquidityInput {
  quoteVolume24h: number;
  spreadPercent?: number | null;
  medianQuoteVolume24h?: number | null;
  depthUsdWithin1Pct?: number | null;
  config: SignalGatingConfig;
}

export interface LiquidityVerdict {
  passed: boolean;
  reasonZh: string;
  path: 'ABSOLUTE' | 'RELATIVE_TO_MEDIAN' | 'DEPTH' | 'SPREAD' | 'DUST' | 'BELOW_FLOOR';
}

export interface SideStructureFlags {
  bosOrMss: boolean;
  sweep: boolean;
  displacement: boolean;
  fvgOrOb: boolean;
}

export interface ResolveSignalInput {
  preset?: unknown;
  config?: SignalGatingConfig;
  primaryTimeframe: Timeframe;
  mtfAlignment: SmcMtfAlignment;
  eventSequence: SmcEventSequenceState | null | undefined;
  premiumDiscount: PremiumDiscountRange | null | undefined;
  longFlags: SideStructureFlags;
  shortFlags: SideStructureFlags;
  isLowLiquidity?: boolean;
  extremeFunding?: boolean;
  lowLiquidityHighVolatility?: boolean;
  /** Hard data problems. These force WAIT (or stay behind HIGH RISK) and are always listed. */
  dataBlockers?: string[];
  quoteVolume24h?: number | null;
  spreadPercent?: number | null;
  medianQuoteVolume24h?: number | null;
  depthUsdWithin1Pct?: number | null;
  fundingRate?: number | null;
  priceChangePercent24h?: number | null;
  oiChangePct?: number | null;
  oiPriceChangePct?: number | null;
  cvdDivergence?: CvdDivergenceType | null;
  obi50bpsPct?: number | null;
  obi100bpsPct?: number | null;
  obi200bpsPct?: number | null;
  /** Closed candles used only when cvdDivergence was not supplied. */
  klinesForCvd?: Kline[] | null;
  /**
   * Confirmed ATR14 (analysis.atr14). CVD's price floor is
   * max(1%, 0.5 × atr14 / lastClose × 100). Omitted values are computed
   * from the confirmed series ending at the last window bar.
   */
  atr14?: number | null;
  openInterestPresent?: boolean;
  /** Body/ATR of the displacement that belongs to this side. Continuous, not a boolean. */
  displacementBodyToAtrLong?: number | null;
  displacementBodyToAtrShort?: number | null;
  fvgAtrMultipleLong?: number | null;
  fvgAtrMultipleShort?: number | null;
  distanceToPoiAtrLong?: number | null;
  distanceToPoiAtrShort?: number | null;
  /**
   * Omit to skip the trade-plan gate (synthetic gate tests).
   * SmcRuleEngine always supplies both sides. A formal candidate needs status VALID.
   */
  tradePlanLong?: { valid: boolean; reasonZh: string } | null;
  tradePlanShort?: { valid: boolean; reasonZh: string } | null;
  /** @deprecated Use tradePlanLong. Still accepted so older call sites keep the gate. */
  entryZoneLong?: { valid: boolean; reasonZh: string } | null;
  /** @deprecated Use tradePlanShort. */
  entryZoneShort?: { valid: boolean; reasonZh: string } | null;
}

interface SideScore {
  side: 'LONG' | 'SHORT';
  confidence: number;
  components: SignalScoreComponent[];
  requiredFailed: string[];
  requiredPassed: SignalDecision['requiredGates'];
  lighterPathUsed: boolean;
  sequenceComplete: boolean;
  structureEvidence: boolean;
  softVeto: { code: string; reasonZh: string } | null;
}

function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function component(
  key: string,
  labelZh: string,
  points: number,
  maxPoints: number,
  reasonZh: string,
  unavailable = false
): SignalScoreComponent {
  return {
    key,
    labelZh,
    points: Math.round(points),
    maxPoints,
    reasonZh,
    unavailable,
  };
}

/** Rounded 0–100 score. Thresholds and the displayed confidence both use this integer. */
export function scaleSignalConfidence(rawPoints: number, unavailableMax: number): number {
  const denom = Math.max(1, 100 - Math.max(0, unavailableMax));
  return clampScore((rawPoints / denom) * 100);
}

function confidenceFromComponents(rows: SignalScoreComponent[]): number {
  const raw = rows.reduce((sum, row) => sum + row.points, 0);
  const dropped = rows
    .filter((row) => row.unavailable)
    .reduce((sum, row) => sum + Math.max(0, row.maxPoints), 0);
  return scaleSignalConfidence(raw, dropped);
}

/**
 * Directional radar labels are for WATCH and formal candidates.
 * WAIT goes back to 準備觀察. HIGH RISK keeps the bucket it already has.
 */
export function radarCategoryForDecision(
  current: MarketRadarCategory,
  side: 'LONG' | 'SHORT' | 'NONE' | null | undefined,
  actionState: string
): MarketRadarCategory {
  if (actionState === 'HIGH RISK') return current;
  if (actionState === 'WAIT' || actionState === 'PENDING') return '準備觀察';
  if (
    side === 'LONG' &&
    (actionState === 'WATCH' || actionState === 'LONG CANDIDATE')
  ) {
    return '雷達多頭觀察';
  }
  if (
    side === 'SHORT' &&
    (actionState === 'WATCH' || actionState === 'SHORT CANDIDATE')
  ) {
    return '雷達空頭觀察';
  }
  return current;
}

export function evaluateTradableLiquidity(input: LiquidityInput): LiquidityVerdict {
  const { config } = input;
  const volume = Number.isFinite(input.quoteVolume24h) ? input.quoteVolume24h : 0;
  const spread = input.spreadPercent;
  const liq = config.liquidity;
  const absLabel = formatUsd(liq.minQuoteVolume24h);
  const dustLabel = formatUsd(liq.hardDustQuoteVolume24h);

  if (spread != null && Number.isFinite(spread) && spread > liq.maxSpreadPercent) {
    return {
      passed: false,
      path: 'SPREAD',
      reasonZh: `盤口價差 ${spread.toFixed(3)}% 寬於 ${liq.maxSpreadPercent}% ，未達可交易流動性`,
    };
  }
  // Standard is a strict absolute floor. Median and depth rescue stay available
  // only when the preset turns medianRescueEnabled on (aggressive, conservative).
  const median = input.medianQuoteVolume24h;
  const rescueFloor =
    liq.medianRescueEnabled && median != null && Number.isFinite(median) && median > 0
      ? Math.max(liq.hardDustQuoteVolume24h, median * liq.minMedianMultiple)
      : null;
  if (volume >= liq.minQuoteVolume24h) {
    return {
      passed: true,
      path: 'ABSOLUTE',
      reasonZh: `24h 成交額 ${formatUsd(volume)} 達到絕對可交易門檻 ${absLabel}`,
    };
  }
  if (!liq.medianRescueEnabled) {
    return {
      passed: false,
      path: volume < liq.hardDustQuoteVolume24h ? 'DUST' : 'BELOW_FLOOR',
      reasonZh: `24h 成交額 ${formatUsd(volume)} 低於絕對門檻 ${absLabel}。此預設不使用中位數或深度救援`,
    };
  }
  if (rescueFloor != null && volume >= rescueFloor) {
    return {
      passed: true,
      path: 'RELATIVE_TO_MEDIAN',
      reasonZh: `24h 成交額 ${formatUsd(volume)} 低於絕對門檻 ${absLabel}，但達到救援門檻 ${formatUsd(rescueFloor)}（max(灰塵 ${dustLabel}, 中位數 × ${liq.minMedianMultiple})）`,
    };
  }
  const depth = input.depthUsdWithin1Pct;
  if (
    volume >= liq.hardDustQuoteVolume24h &&
    depth != null &&
    Number.isFinite(depth) &&
    depth >= liq.minDepthUsdWithin1Pct
  ) {
    return {
      passed: true,
      path: 'DEPTH',
      reasonZh: `24h 成交額 ${formatUsd(volume)} 未達絕對門檻 ${absLabel}，但 ±1% 盤口深度 ${formatUsd(depth)} 達到 ${formatUsd(liq.minDepthUsdWithin1Pct)}`,
    };
  }
  return {
    passed: false,
    path: volume < liq.hardDustQuoteVolume24h ? 'DUST' : 'BELOW_FLOOR',
    reasonZh:
      volume < liq.hardDustQuoteVolume24h
        ? `24h 成交額 ${formatUsd(volume)} 低於硬性灰塵門檻 ${dustLabel}，深度與相對排名都不能補過`
        : `24h 成交額 ${formatUsd(volume)} 低於絕對門檻 ${absLabel}，也低於救援門檻 ${rescueFloor == null ? '（沒有全市場中位數）' : formatUsd(rescueFloor)}，且沒有足夠的 ±1% 深度`,
  };
}

function callerLowLiquidityReason(
  input: Pick<ResolveSignalInput, 'quoteVolume24h' | 'spreadPercent'>,
  config: SignalGatingConfig
): string {
  const liq = config.liquidity;
  const volume = input.quoteVolume24h;
  const spread = input.spreadPercent;
  const volumeFail =
    volume != null && Number.isFinite(volume) && volume < liq.minQuoteVolume24h;
  const spreadFail =
    spread != null && Number.isFinite(spread) && spread > liq.maxSpreadPercent;
  if (volumeFail && spreadFail) {
    return `24h 成交額 ${formatUsd(volume)} 低於 ${formatUsd(liq.minQuoteVolume24h)}，且買賣價差 ${spread.toFixed(3)}% 過大（上限 ${liq.maxSpreadPercent}%）`;
  }
  if (volumeFail) {
    return `24h 成交額 ${formatUsd(volume)} 低於 ${formatUsd(liq.minQuoteVolume24h)}`;
  }
  if (spreadFail) {
    return `買賣價差 ${spread.toFixed(3)}% 過大（上限 ${liq.maxSpreadPercent}%）`;
  }
  return '呼叫端標記低流動性，不列入正式候選';
}

function formatUsd(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1_000_000) return `$${(value / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `$${(value / 1_000).toFixed(0)}K`;
  return `$${Math.round(value)}`;
}

export function htfLtfAgrees(
  side: 'LONG' | 'SHORT',
  mtf: SmcMtfAlignment,
  primary: Timeframe,
  config: SignalGatingConfig
): { passed: boolean; reasonZh: string } {
  const want = side === 'LONG' ? 'BULL' : 'BEAR';
  const oppose = side === 'LONG' ? 'BEAR' : 'BULL';
  const sideZh = side === 'LONG' ? '多' : '空';
  const by = mtf.byTimeframe;
  const trigger = by[primary];
  const htf1 = by['1h'];
  const htf4 = by['4h'];
  if (
    (htf1 === 'BULL' && htf4 === 'BEAR') ||
    (htf1 === 'BEAR' && htf4 === 'BULL')
  ) {
    return {
      passed: false,
      reasonZh: `高週期 1h（${htf1}）與 4h（${htf4}）方向衝突，觸發週期無法達成協議`,
    };
  }
  if (trigger === oppose) {
    return {
      passed: false,
      reasonZh: `觸發週期 ${primary} 結構為 ${trigger}，與${sideZh}單方向相反`,
    };
  }
  const htfs = [htf1, htf4].filter(
    (bias) => bias && bias !== 'MISSING'
  ) as Array<'BULL' | 'BEAR' | 'NEUTRAL'>;
  if (htfs.some((bias) => bias === oppose)) {
    return {
      passed: false,
      reasonZh: `高週期存在與${sideZh}單相反的方向`,
    };
  }
  if (htfs.length === 0) {
    if (config.htf.allowSingleTimeframeSelfAgreement && trigger === want) {
      return {
        passed: true,
        reasonZh: `僅有觸發週期 ${primary}，其結構與${sideZh}單同向（單週期自我協議）`,
      };
    }
    return {
      passed: false,
      reasonZh: `缺少 1h/4h，且觸發週期未明確同向，不視為 HTF/LTF 協議`,
    };
  }
  const htfAgrees = htfs.some((bias) => bias === want);
  if (trigger === want && (htfAgrees || htfs.every((bias) => bias === 'NEUTRAL'))) {
    return {
      passed: true,
      reasonZh: `觸發週期 ${primary} 與高週期同為${want === 'BULL' ? '多頭' : '空頭'}`,
    };
  }
  if (trigger === 'NEUTRAL' && htfAgrees) {
    return {
      passed: true,
      reasonZh: `觸發週期中性，高週期已同向${sideZh}方，視為方向協議`,
    };
  }
  if ((trigger === 'MISSING' || trigger == null) && htfAgrees) {
    return {
      passed: false,
      reasonZh: `高週期偏${sideZh}，但觸發週期本身沒有同向結構`,
    };
  }
  return {
    passed: false,
    reasonZh: `觸發週期 ${primary}（${trigger ?? 'MISSING'}）與高週期尚未形成${sideZh}方協議`,
  };
}

export function locationAllows(
  side: 'LONG' | 'SHORT',
  range: PremiumDiscountRange | null | undefined,
  config?: Pick<SignalGatingConfig, 'formalMinLocationDepth'> | null
): {
  passed: boolean;
  inOte: boolean;
  quality: 'OTE' | 'ZONE' | 'UNAVAILABLE' | 'WRONG' | 'PROVISIONAL';
  reasonZh: string;
} {
  if (!range || range.zone === 'UNAVAILABLE' || range.pricePositionPct == null) {
    return {
      passed: false,
      inOte: false,
      quality: 'UNAVAILABLE',
      reasonZh: 'location unavailable：折價／溢價區間無法測量（價格已離開所有已確認擺動），位置閘門不通過',
    };
  }
  if (range.provisional) {
    const withBreakout =
      (range.provisionalEdge === 'HIGH' && side === 'LONG') ||
      (range.provisionalEdge === 'LOW' && side === 'SHORT');
    if (!withBreakout) {
      const edgeWord = range.provisionalEdge === 'LOW' ? '低點' : '高點';
      return {
        passed: false,
        inOte: false,
        quality: 'PROVISIONAL',
        reasonZh: `突破中，暫定${edgeWord}未確認，不做逆勢`,
      };
    }
  }
  const depth = config?.formalMinLocationDepth ?? 38.2;
  const position = range.pricePositionPct;
  const inOte = Boolean(range.inOte || range.labels?.includes('IN_OTE'));
  const inDiscount = range.zone === 'DISCOUNT' || range.labels?.includes('IN_DISCOUNT');
  const inPremium = range.zone === 'PREMIUM' || range.labels?.includes('IN_PREMIUM');
  const longDeepEnough = position <= depth + 1e-9;
  const shortDeepEnough = position + 1e-9 >= 100 - depth;
  if (side === 'LONG') {
    const oteForLong = inOte && range.oteDirection !== 'BEAR' && !inPremium;
    if (oteForLong || (inDiscount && longDeepEnough)) {
      const usedOte = inOte && (inDiscount || oteForLong);
      const quality = range.provisional ? 'PROVISIONAL' : usedOte ? 'OTE' : 'ZONE';
      return {
        passed: true,
        inOte: usedOte,
        quality,
        reasonZh: range.provisional
          ? `突破暫定區間內的深折價（位置 ${position.toFixed(1)}%，暫定高點未確認）`
          : usedOte
            ? `價格在折價區的 OTE（位置 ${position.toFixed(1)}%）`
            : `價格在深折價（位置 ${position.toFixed(1)}%，正式多單需 ≤ ${depth}% 或 OTE）`,
      };
    }
    const shallow = inDiscount && !longDeepEnough;
    return {
      passed: false,
      inOte: false,
      quality: 'WRONG',
      reasonZh: shallow
        ? `多單位置過淺（${position.toFixed(1)}%），正式候選需要 ≤ ${depth}% 或 OTE`
        : `多單只允許深折價（≤ ${depth}%）或 OTE，目前在${range.zone === 'PREMIUM' ? '溢價' : '均衡'}區（${position.toFixed(1)}%）`,
    };
  }
  const oteForShort = inOte && range.oteDirection !== 'BULL' && !inDiscount;
  if (oteForShort || (inPremium && shortDeepEnough)) {
    const usedOte = inOte && (inPremium || oteForShort);
    const quality = range.provisional ? 'PROVISIONAL' : usedOte ? 'OTE' : 'ZONE';
    return {
      passed: true,
      inOte: usedOte,
      quality,
      reasonZh: range.provisional
        ? `突破暫定區間內的深溢價（位置 ${position.toFixed(1)}%，暫定低點未確認）`
        : usedOte
          ? `價格在溢價區的 OTE（位置 ${position.toFixed(1)}%）`
          : `價格在深溢價（位置 ${position.toFixed(1)}%，正式空單需 ≥ ${(100 - depth).toFixed(1)}% 或 OTE）`,
    };
  }
  const shallow = inPremium && !shortDeepEnough;
  return {
    passed: false,
    inOte: false,
    quality: 'WRONG',
    reasonZh: shallow
      ? `空單位置過淺（${position.toFixed(1)}%），正式候選需要 ≥ ${(100 - depth).toFixed(1)}% 或 OTE`
      : `空單只允許深溢價（≥ ${(100 - depth).toFixed(1)}%）或 OTE，目前在${range.zone === 'DISCOUNT' ? '折價' : '均衡'}區（${position.toFixed(1)}%）`,
  };
}

function sequenceForSide(
  side: 'LONG' | 'SHORT',
  sequence: SmcEventSequenceState | null | undefined,
  flags: SideStructureFlags,
  config: SignalGatingConfig
): { passed: boolean; mode: 'COMPLETE' | 'LIGHTER' | 'PARTIAL' | 'NONE'; reasonZh: string } {
  if (sequence?.invalidated && sequence.direction === side) {
    return {
      passed: false,
      mode: 'NONE',
      reasonZh: sequence.invalidationReasonZh ?? '事件序列已失效',
    };
  }
  const complete =
    Boolean(sequence?.isComplete) && sequence?.direction === side && !sequence?.invalidated;
  if (complete) {
    return {
      passed: true,
      mode: 'COMPLETE',
      reasonZh: '事件序列已完成：掃流動性 → MSS/CHoCH → 位移 → FVG/OB',
    };
  }
  const sequenceOwnsOtherSide =
    sequence?.direction === 'LONG' || sequence?.direction === 'SHORT'
      ? sequence.direction !== side
      : false;
  const lighter =
    config.lighterPathEnabled &&
    flags.bosOrMss &&
    flags.fvgOrOb &&
    !sequenceOwnsOtherSide;
  if (lighter) {
    return {
      passed: true,
      mode: 'LIGHTER',
      reasonZh: LIGHTER_PATH_DOC_ZH,
    };
  }
  const steps = sequence?.direction === side ? sequence.completedStepCount : 0;
  if (config.partialSequenceSatisfiesGate && steps >= 3) {
    return {
      passed: true,
      mode: 'PARTIAL',
      reasonZh: `積極預設：同向序列已完成 ${steps}/4 步，視為序列閘門通過`,
    };
  }
  const missing: string[] = [];
  if (!flags.bosOrMss) missing.push('BOS/MSS');
  if (!flags.fvgOrOb) missing.push('FVG 或 OB');
  if (sequenceOwnsOtherSide) {
    return {
      passed: false,
      mode: 'NONE',
      reasonZh: `事件序列方向是 ${sequence?.direction}，輕量路徑不能拿來做反向`,
    };
  }
  const ageNote =
    sequence?.direction === side && sequence.invalidationReasonZh && !sequence.invalidated
      ? sequence.invalidationReasonZh
      : null;
  if (!config.lighterPathEnabled) {
    return {
      passed: false,
      mode: 'NONE',
      reasonZh: ageNote ?? '保守預設只接受完整四步序列，目前序列未完成',
    };
  }
  return {
    passed: false,
    mode: 'NONE',
    reasonZh: ageNote
      ? ageNote
      : missing.length > 0
        ? `序列未完成，輕量路徑也缺少 ${missing.join('、')}`
        : '序列未完成，且輕量路徑條件不足',
  };
}

/** Last closed primary bars used for CVD. On 15m this is 8 hours. */
export const CVD_WINDOW_BARS = 32;
/** Fewer valid taker-buy bars than this is UNAVAILABLE. 16–31 use every valid bar. */
export const CVD_MIN_VALID_BARS = 16;
/** Minimum absolute window price move, in percent, before ATR can raise it. */
export const CVD_PRICE_PCT_MIN = 1.0;
/** priceThresholdPct = max(CVD_PRICE_PCT_MIN, CVD_PRICE_ATR_MULT × atrPercent). */
export const CVD_PRICE_ATR_MULT = 0.5;
/** Minimum |netDelta / quoteVolume| on the same window. 0.08 is a 54/46 taker split. */
export const CVD_IMBALANCE_MIN = 0.08;
/** Confirmed-trend support / oppose. Absorption still uses the config weights (+6 / −4). */
export const CVD_CONFIRMED_SUPPORT = 4;
export const CVD_CONFIRMED_OPPOSE = -3;

export interface AnalyseCvdOptions {
  /** Caller-confirmed ATR14. Computed from the series when omitted or not positive. */
  atr14?: number | null;
}

export interface CvdKlineAnalysis {
  divergence: CvdDivergenceType;
  /** Closed bars in the capped window (at most CVD_WINDOW_BARS). */
  windowBars: number;
  /** Bars inside that window with usable taker-buy quote volume. */
  validBars: number;
  periodPricePct: number | null;
  /** netDelta / quoteVolume over the same valid bars. */
  imbalance: number | null;
  netDelta: number | null;
  quoteVolume: number | null;
  priceThresholdPct: number | null;
  imbalanceMin: number;
  atr14: number | null;
  atrPercent: number | null;
}

function unavailableCvd(windowBars: number, validBars: number): CvdKlineAnalysis {
  return {
    divergence: 'UNAVAILABLE',
    windowBars,
    validBars,
    periodPricePct: null,
    imbalance: null,
    netDelta: null,
    quoteVolume: null,
    priceThresholdPct: null,
    imbalanceMin: CVD_IMBALANCE_MIN,
    atr14: null,
    atrPercent: null,
  };
}

function isValidCvdBar(k: Kline): boolean {
  return (
    typeof k.takerBuyQuoteVolume === 'number' &&
    Number.isFinite(k.takerBuyQuoteVolume) &&
    Number.isFinite(k.quoteVolume) &&
    k.quoteVolume > 0 &&
    Number.isFinite(k.close) &&
    k.close > 0
  );
}

/** Same 14-bar mean true range as SmcRuleEngine.calculateConfirmedAtr14. */
function confirmedAtr14(series: Kline[]): number | null {
  if (series.length < 15) return null;
  const trs: number[] = [];
  for (let i = 1; i < series.length; i++) {
    const curr = series[i];
    const prev = series[i - 1];
    if (
      !Number.isFinite(curr.high) ||
      !Number.isFinite(curr.low) ||
      !Number.isFinite(curr.close) ||
      !Number.isFinite(prev.close)
    ) {
      continue;
    }
    trs.push(
      Math.max(
        curr.high - curr.low,
        Math.abs(curr.high - prev.close),
        Math.abs(curr.low - prev.close)
      )
    );
  }
  const recent14 = trs.slice(-14);
  if (recent14.length < 14) return null;
  return recent14.reduce((acc, value) => acc + value, 0) / recent14.length;
}

/**
 * One CVD reading for the score and the derivatives card.
 * The window is applied here, so a caller that passes 122 bars cannot widen it.
 * Price and imbalance are measured on that same window. There is no
 * period-or-second-half rule and no any-sign second-half delta.
 */
export function analyseCvdFromKlines(
  klines: Kline[] | null | undefined,
  opts?: AnalyseCvdOptions
): CvdKlineAnalysis {
  const closed = (klines ?? [])
    .filter((k) => k && k.isClosed !== false && Number.isFinite(k.openTime))
    .sort((a, b) => a.openTime - b.openTime);
  const window = closed.slice(-CVD_WINDOW_BARS);
  const valid = window.filter(isValidCvdBar);
  if (valid.length < CVD_MIN_VALID_BARS) {
    return unavailableCvd(window.length, valid.length);
  }

  const firstClose = valid[0].close;
  const lastClose = valid[valid.length - 1].close;
  let netDelta = 0;
  let quoteVolume = 0;
  for (const bar of valid) {
    const buy = Math.max(0, Math.min(bar.quoteVolume, bar.takerBuyQuoteVolume as number));
    netDelta += buy - (bar.quoteVolume - buy);
    quoteVolume += bar.quoteVolume;
  }
  if (!(firstClose > 0) || !(lastClose > 0) || !(quoteVolume > 0)) {
    return unavailableCvd(window.length, valid.length);
  }

  const periodPricePct = ((lastClose - firstClose) / firstClose) * 100;
  const imbalance = netDelta / quoteVolume;
  const callerAtr =
    opts?.atr14 != null && Number.isFinite(opts.atr14) && opts.atr14 > 0 ? opts.atr14 : null;
  const atr14 = callerAtr ?? confirmedAtr14(closed);
  const atrPercent = atr14 != null && lastClose > 0 ? (atr14 / lastClose) * 100 : null;
  const atrFloor =
    atrPercent != null && Number.isFinite(atrPercent) ? CVD_PRICE_ATR_MULT * atrPercent : 0;
  const priceThresholdPct = Math.max(CVD_PRICE_PCT_MIN, atrFloor);

  const priceDown = periodPricePct <= -priceThresholdPct;
  const priceUp = periodPricePct >= priceThresholdPct;
  const imbBuy = imbalance >= CVD_IMBALANCE_MIN;
  const imbSell = imbalance <= -CVD_IMBALANCE_MIN;
  let divergence: CvdDivergenceType = 'NONE';
  if (priceDown && imbBuy) divergence = 'BULLISH_ABSORPTION';
  else if (priceUp && imbSell) divergence = 'BEARISH_EXHAUSTION';
  else if ((priceUp && imbBuy) || (priceDown && imbSell)) divergence = 'CONFIRMED_TREND';

  return {
    divergence,
    windowBars: window.length,
    validBars: valid.length,
    periodPricePct,
    imbalance,
    netDelta,
    quoteVolume,
    priceThresholdPct,
    imbalanceMin: CVD_IMBALANCE_MIN,
    atr14,
    atrPercent,
  };
}

export function classifyCvdFromKlines(
  klines: Kline[] | null | undefined,
  opts?: AnalyseCvdOptions
): CvdDivergenceType {
  return analyseCvdFromKlines(klines, opts).divergence;
}

function signedPct(value: number): string {
  const text = value.toFixed(2);
  return value > 0 ? `+${text}` : text;
}

/** Window, price %, imbalance %, and thresholds for score reasons and the card. */
export function formatCvdDiagnostics(analysis: CvdKlineAnalysis): string {
  if (
    analysis.periodPricePct == null ||
    analysis.imbalance == null ||
    analysis.priceThresholdPct == null
  ) {
    return `窗口 ${analysis.windowBars} 根、有效 ${analysis.validBars} 根，少於 ${CVD_MIN_VALID_BARS} 根有效 takerBuyQuoteVolume，不推估主動買賣盤`;
  }
  return `近 ${analysis.validBars} 根窗口價格 ${signedPct(analysis.periodPricePct)}%（門檻 ${analysis.priceThresholdPct.toFixed(2)}%），失衡 ${signedPct(analysis.imbalance * 100)}%（門檻 ${(analysis.imbalanceMin * 100).toFixed(2)}%）`;
}

export function describeCvdAnalysis(analysis: CvdKlineAnalysis): {
  divergenceLabelZh: string;
  interpretationZh: string;
} {
  const facts = formatCvdDiagnostics(analysis);
  switch (analysis.divergence) {
    case 'UNAVAILABLE':
      return {
        divergenceLabelZh: '主動買賣量 (Taker Buy) 資料不可用',
        interpretationZh: `未計分：${facts}`,
      };
    case 'BULLISH_ABSORPTION':
      return {
        divergenceLabelZh: '看漲吸收背離 (Bullish Absorption)',
        interpretationZh: `${facts}。價格回落且主動買盤失衡達標（看漲吸收）`,
      };
    case 'BEARISH_EXHAUSTION':
      return {
        divergenceLabelZh: '看跌派發背離 (Bearish Exhaustion)',
        interpretationZh: `${facts}。價格墊高且主動賣盤失衡達標（看跌派發）`,
      };
    case 'CONFIRMED_TREND':
      return {
        divergenceLabelZh: '主動流量順勢確認 (Confirmed Trend)',
        interpretationZh: `${facts}。CVD 與窗口價格同向`,
      };
    default:
      return {
        divergenceLabelZh: '買賣盤大致均衡 (無背離)',
        interpretationZh: `${facts}。CVD 與價格沒有達標背離，這項不加不減`,
      };
  }
}

export function computeObiPct(
  bids: Array<{ price: number; quantity: number }> | null | undefined,
  asks: Array<{ price: number; quantity: number }> | null | undefined,
  bandPct: number
): number | null {
  if (!bids?.length || !asks?.length) return null;
  const bestBid = Math.max(...bids.map((level) => level.price));
  const bestAsk = Math.min(...asks.map((level) => level.price));
  if (!(bestBid > 0) || !(bestAsk > 0)) return null;
  const mid = (bestBid + bestAsk) / 2;
  const notional = (levels: Array<{ price: number; quantity: number }>) =>
    levels.reduce((acc, level) => {
      if (!(level.price > 0) || !(level.quantity > 0)) return acc;
      const dist = Math.abs(level.price - mid) / mid;
      return dist <= bandPct ? acc + level.price * level.quantity : acc;
    }, 0);
  const bid = notional(bids);
  const ask = notional(asks);
  if (bid + ask <= 0) return null;
  return ((bid - ask) / (bid + ask)) * 100;
}

function obiPoints(
  side: 'LONG' | 'SHORT',
  obi50: number | null | undefined,
  obi100: number | null | undefined,
  obi200: number | null | undefined,
  maxPoints: number
): SignalScoreComponent {
  const primary = obi100 ?? obi50 ?? obi200 ?? null;
  if (primary == null || !Number.isFinite(primary)) {
    return component(
      'obi',
      '盤口失衡 OBI',
      0,
      maxPoints,
      'unavailable：±0.5%／1%／2% 盤口深度未提供，此項不進分母',
      true
    );
  }
  const abs = Math.abs(primary);
  let magnitude = 0;
  if (abs >= 45) magnitude = maxPoints;
  else if (abs >= 25) magnitude = Math.min(maxPoints, 5);
  else if (abs >= 10) magnitude = 3;
  const supports = side === 'LONG' ? primary > 0 : primary < 0;
  let points = supports ? magnitude : -magnitude;
  const confirmA = obi50;
  const confirmB = obi200;
  const agrees = (value: number | null | undefined) =>
    value == null || !Number.isFinite(value) || value === 0
      ? null
      : side === 'LONG'
        ? value > 0
        : value < 0;
  const a = agrees(confirmA);
  const b = agrees(confirmB);
  if (points !== 0 && a === false && b === false) points = Math.round(points / 2);
  else if (points > 0 && (a === true || b === true)) points = Math.min(maxPoints, points + 1);
  const sign = primary >= 0 ? '+' : '';
  return component(
    'obi',
    '盤口失衡 OBI',
    points,
    maxPoints,
    points === 0
      ? `OBI ±1% 為 ${sign}${primary.toFixed(1)}%，未達加減分門檻（|OBI| < 10）`
      : `OBI（主帶 ±1%）${sign}${primary.toFixed(1)}%${supports ? '順向' : '逆向'}本筆${side === 'LONG' ? '多' : '空'}單；±0.5%／±2% 用來確認或減半`
  );
}

function oiComponent(
  side: 'LONG' | 'SHORT',
  oiChangePct: number | null | undefined,
  oiPriceChangePct: number | null | undefined,
  config: SignalGatingConfig,
  openInterestPresent: boolean
): SignalScoreComponent {
  const max = config.weights.oiConfirm;
  if (oiChangePct == null || oiPriceChangePct == null || !Number.isFinite(oiChangePct) || !Number.isFinite(oiPriceChangePct)) {
    return component(
      'oi',
      'OI 與價格',
      0,
      max,
      openInterestPresent
        ? 'unavailable：只有單點未平倉，沒有 OI 變化，此項不進分母'
        : 'unavailable：未平倉量缺失，此項不進分母',
      true
    );
  }
  const priceMin = config.derivatives.oiConfirmAbsPricePct;
  const oiMin = config.derivatives.oiConfirmAbsOiPct;
  const priceUp = oiPriceChangePct >= priceMin;
  const priceDown = oiPriceChangePct <= -priceMin;
  const oiUp = oiChangePct >= oiMin;
  const oiDown = oiChangePct <= -oiMin;
  const confirm =
    (side === 'LONG' && priceUp && oiUp) || (side === 'SHORT' && priceDown && oiUp);
  const falling =
    (side === 'LONG' && priceUp && oiDown) || (side === 'SHORT' && priceDown && oiDown);
  if (confirm) {
    return component(
      'oi',
      'OI 與價格',
      max,
      max,
      `價格${oiPriceChangePct.toFixed(2)}% 且 OI ${oiChangePct.toFixed(2)}%：同向增倉，確認${side === 'LONG' ? '多' : '空'}方新倉`
    );
  }
  if (falling) {
    return component(
      'oi',
      'OI 與價格',
      config.weights.oiFalling,
      max,
      `價格${oiPriceChangePct.toFixed(2)}% 但 OI ${oiChangePct.toFixed(2)}%：OI 下降，較像回補或平倉，確認度較弱`
    );
  }
  return component(
    'oi',
    'OI 與價格',
    0,
    max,
    `價格 ${oiPriceChangePct.toFixed(2)}% 、OI ${oiChangePct.toFixed(2)}% 未同時跨過確認門檻（價格 ${priceMin}% 、OI ${oiMin}%）`
  );
}

function cvdComponent(
  side: 'LONG' | 'SHORT',
  divergence: CvdDivergenceType,
  analysis: CvdKlineAnalysis,
  config: SignalGatingConfig
): SignalScoreComponent {
  const max = config.weights.cvdSupport;
  const described = describeCvdAnalysis(
    divergence === analysis.divergence ? analysis : { ...analysis, divergence }
  );
  if (divergence === 'UNAVAILABLE') {
    // Stay in the denominator (unavailable stays false), same as before step 5.
    // NONE is also zero and still available.
    return component('cvd', 'CVD 背離', 0, max, described.interpretationZh);
  }
  if (divergence === 'NONE') {
    return component('cvd', 'CVD 背離', 0, max, described.interpretationZh);
  }
  if (divergence === 'BULLISH_ABSORPTION') {
    const points = side === 'LONG' ? max : config.weights.cvdOppose;
    return component('cvd', 'CVD 背離', points, max, described.interpretationZh);
  }
  if (divergence === 'BEARISH_EXHAUSTION') {
    const points = side === 'SHORT' ? max : config.weights.cvdOppose;
    return component('cvd', 'CVD 背離', points, max, described.interpretationZh);
  }
  // Confirmed trend follows this window's price, not the 24h or OI price change.
  const windowPrice = analysis.periodPricePct ?? 0;
  const trendSupports = side === 'LONG' ? windowPrice >= 0 : windowPrice < 0;
  return component(
    'cvd',
    'CVD 背離',
    trendSupports ? Math.min(CVD_CONFIRMED_SUPPORT, max) : CVD_CONFIRMED_OPPOSE,
    max,
    trendSupports
      ? `${described.interpretationZh}，順勢確認本筆${side === 'LONG' ? '多' : '空'}單`
      : `${described.interpretationZh}，順勢方向與本筆相反`
  );
}

function fundingComponent(
  side: 'LONG' | 'SHORT',
  fundingRate: number | null | undefined,
  config: SignalGatingConfig
): { component: SignalScoreComponent; crowdedAgainst: boolean } {
  const max = config.weights.fundingHealthy;
  if (fundingRate == null || !Number.isFinite(fundingRate)) {
    return {
      crowdedAgainst: false,
      component: component('funding', '資金費率擁擠', 0, Math.abs(config.weights.fundingCrowded), '未計分：資金費率缺失'),
    };
  }
  const crowdedLong = fundingRate >= config.derivatives.fundingCrowdAbs;
  const crowdedShort = fundingRate <= -config.derivatives.fundingCrowdAbs;
  const against = (side === 'LONG' && crowdedLong) || (side === 'SHORT' && crowdedShort);
  const tailwind = (side === 'LONG' && crowdedShort) || (side === 'SHORT' && crowdedLong);
  if (against) {
    return {
      crowdedAgainst: true,
      component: component(
        'funding',
        '資金費率擁擠',
        config.weights.fundingCrowded,
        Math.abs(config.weights.fundingCrowded),
        `資金費率 ${(fundingRate * 100).toFixed(4)}% 與${side === 'LONG' ? '多' : '空'}單同向擁擠，列為軟性減分`
      ),
    };
  }
  if (tailwind) {
    return {
      crowdedAgainst: false,
      component: component(
        'funding',
        '資金費率擁擠',
        Math.round(max / 2),
        max,
        `資金費率 ${(fundingRate * 100).toFixed(4)}% 偏向對側擁擠，對本筆是軋倉順風而非追價`
      ),
    };
  }
  return {
    crowdedAgainst: false,
    component: component(
      'funding',
      '資金費率擁擠',
      Math.abs(fundingRate) <= 0.0002 ? max : Math.round(max / 2),
      max,
      `資金費率 ${(fundingRate * 100).toFixed(4)}% 未達擁擠門檻`
    ),
  };
}

function geometryComponent(
  side: 'LONG' | 'SHORT',
  input: ResolveSignalInput,
  displacementDetected: boolean
): SignalScoreComponent {
  const ratio = side === 'LONG' ? input.displacementBodyToAtrLong : input.displacementBodyToAtrShort;
  const fvg = side === 'LONG' ? input.fvgAtrMultipleLong : input.fvgAtrMultipleShort;
  const dist = side === 'LONG' ? input.distanceToPoiAtrLong : input.distanceToPoiAtrShort;
  let points = 0;
  const parts: string[] = [];
  if (ratio != null && Number.isFinite(ratio) && ratio > 0) {
    const earned = Math.max(1, Math.min(5, Math.round(ratio * 1.6)));
    points += earned;
    parts.push(`位移實體 ${ratio.toFixed(2)}×ATR +${earned}`);
  } else if (displacementDetected) {
    points += 2;
    parts.push('有同向位移但沒有幅度，先給 +2');
  }
  if (fvg != null && Number.isFinite(fvg) && fvg > 0) {
    const earned = Math.max(1, Math.min(4, Math.round(fvg * 3)));
    points += earned;
    parts.push(`FVG ${fvg.toFixed(2)}×ATR +${earned}`);
  }
  if (dist != null && Number.isFinite(dist)) {
    const earned = dist <= 0.2 ? 4 : dist <= 0.8 ? 2 : dist <= 1.6 ? 0 : -3;
    points += earned;
    parts.push(`距 POI ${dist.toFixed(2)} ATR ${earned >= 0 ? '+' : ''}${earned}`);
  }
  return component(
    'setupGeometry',
    '結構連續量',
    points,
    13,
    parts.length > 0 ? parts.join('；') : '沒有可區分的位移幅度、FVG 大小或 POI 距離'
  );
}

function atLocationExtreme(
  side: 'LONG' | 'SHORT',
  range: PremiumDiscountRange | null | undefined,
  locationPassed: boolean,
  config: SignalGatingConfig
): boolean {
  if (!locationPassed || !range || range.pricePositionPct == null) return false;
  if (range.inOte || range.labels?.includes('IN_OTE')) return true;
  if (side === 'LONG') return range.pricePositionPct <= config.momentum.discountExtremePct;
  return range.pricePositionPct >= config.momentum.premiumExtremePct;
}

function scoreSide(
  side: 'LONG' | 'SHORT',
  input: ResolveSignalInput,
  config: SignalGatingConfig,
  liquidity: LiquidityVerdict
): SideScore {
  const flags = side === 'LONG' ? input.longFlags : input.shortFlags;
  const weights = config.weights;
  const htf = htfLtfAgrees(side, input.mtfAlignment, input.primaryTimeframe, config);
  const sequence = sequenceForSide(side, input.eventSequence, flags, config);
  const location = locationAllows(side, input.premiumDiscount, config);
  const liquidityPassed = input.isLowLiquidity ? false : liquidity.passed;
  const liquidityReason = input.isLowLiquidity
    ? callerLowLiquidityReason(input, config)
    : liquidity.reasonZh;

  const requiredFailed: string[] = [];
  const requiredPassed: SignalDecision['requiredGates'] = [
    {
      key: 'HTF_LTF_AGREEMENT',
      labelZh: 'HTF/LTF 方向協議',
      passed: htf.passed,
      reasonZh: htf.reasonZh,
    },
    {
      key: 'EVENT_SEQUENCE_OR_LIGHTER_PATH',
      labelZh: '事件序列或輕量路徑',
      passed: sequence.passed,
      reasonZh: sequence.reasonZh,
    },
    {
      key: side === 'LONG' ? 'LOCATION_DISCOUNT_OR_OTE' : 'LOCATION_PREMIUM_OR_OTE',
      labelZh: side === 'LONG' ? '多單位置（折價或 OTE）' : '空單位置（溢價或 OTE）',
      passed: location.passed,
      reasonZh: location.reasonZh,
    },
    {
      key: 'TRADABLE_LIQUIDITY',
      labelZh: '可交易流動性',
      passed: liquidityPassed,
      reasonZh: liquidityReason,
    },
  ];
  const tradePlan =
    (side === 'LONG' ? input.tradePlanLong : input.tradePlanShort) ??
    (side === 'LONG' ? input.entryZoneLong : input.entryZoneShort);
  if (tradePlan) {
    requiredPassed.push({
      key: 'TRADE_PLAN',
      labelZh: '有效交易計畫（結構止損、流動性目標、淨盈虧比）',
      passed: tradePlan.valid,
      reasonZh: tradePlan.reasonZh,
    });
  }
  for (const gate of requiredPassed) {
    if (!gate.passed) requiredFailed.push(gate.key);
  }

  const sequenceDirection = input.eventSequence?.direction;
  const sequenceSweep =
    sequenceDirection === side &&
    !input.eventSequence?.invalidated &&
    Boolean(
      input.eventSequence?.steps.some((step) => step.key === 'LIQUIDITY_SWEEP' && step.complete)
    );
  const ownSweep =
    sequenceSweep ||
    ((sequenceDirection == null || sequenceDirection === 'NONE') && flags.sweep);

  const htfPoints = htf.passed ? weights.htfAgreement : -8;
  const sequencePoints =
    sequence.mode === 'COMPLETE'
      ? weights.sequenceComplete
      : sequence.mode === 'LIGHTER'
        ? weights.sequenceLighter
        : sequence.mode === 'PARTIAL'
          ? weights.sequencePartial
          : 0;
  const locationPoints =
    location.quality === 'OTE'
      ? weights.locationOte
      : location.quality === 'PROVISIONAL' && location.passed
        ? weights.locationZone * 0.5
        : location.quality === 'ZONE'
          ? weights.locationZone
          : weights.locationWrong;
  const liquidityPoints = liquidityPassed ? weights.liquidityPass : weights.liquidityFail;

  const change = input.priceChangePercent24h;
  const extreme =
    change != null &&
    Number.isFinite(change) &&
    Math.abs(change) >= config.momentum.extremeAbsChangePct;
  const continuation =
    extreme && ((side === 'LONG' && (change as number) > 0) || (side === 'SHORT' && (change as number) < 0));
  const reversal =
    extreme && ((side === 'LONG' && (change as number) < 0) || (side === 'SHORT' && (change as number) > 0));
  const reversalQualified =
    reversal &&
    sequence.mode === 'COMPLETE' &&
    atLocationExtreme(side, input.premiumDiscount, location.passed, config);
  let momentumPoints = 0;
  let momentumReason = '24h 漲跌未達極端門檻，不作為否決';
  if (reversalQualified) {
    momentumPoints = config.momentum.reversalBonus;
    momentumReason = `24h ${change?.toFixed(2)}% 與本筆相反，但完整序列位於${side === 'LONG' ? '折價' : '溢價'}極端，允許反轉、不加否決`;
  } else if (continuation) {
    momentumPoints = -config.momentum.continuationPenalty;
    momentumReason = `24h ${change?.toFixed(2)}% 與本筆同向且達極端，視為延續追價並減分，不是無條件否決`;
  } else if (reversal) {
    momentumPoints = -config.momentum.incompleteReversalPenalty;
    momentumReason = `24h ${change?.toFixed(2)}% 是反向極端，但序列未在溢價／折價極端完成，先減分`;
  }

  const cvdAnalysis = analyseCvdFromKlines(input.klinesForCvd, { atr14: input.atr14 });
  const cvd =
    input.cvdDivergence && input.cvdDivergence !== 'UNAVAILABLE'
      ? input.cvdDivergence
      : cvdAnalysis.divergence;

  const funding = fundingComponent(side, input.fundingRate, config);
  const components: SignalScoreComponent[] = [
    component('htf', 'HTF/LTF 協議', htfPoints, weights.htfAgreement, htf.reasonZh),
    component(
      'sequence',
      '事件序列',
      sequencePoints,
      weights.sequenceComplete,
      sequence.reasonZh
    ),
    component('location', '折價溢價位置', locationPoints, weights.locationOte, location.reasonZh),
    component('liquidity', '可交易流動性', liquidityPoints, weights.liquidityPass, liquidityReason),
    geometryComponent(side, input, flags.displacement),
    component(
      'sweep',
      '流動性掃單',
      ownSweep ? weights.sweep : 0,
      weights.sweep,
      sequenceSweep
        ? '計入事件序列裡的那次掃單，而不是最新一根反向掃單'
        : ownSweep
          ? '沒有定向事件序列，先計入這側自己的掃單'
          : '未計入：這側的事件序列沒有有效掃單'
    ),
    oiComponent(
      side,
      input.oiChangePct,
      input.oiPriceChangePct,
      config,
      input.openInterestPresent !== false
    ),
    cvdComponent(side, cvd, cvdAnalysis, config),
    obiPoints(side, input.obi50bpsPct, input.obi100bpsPct, input.obi200bpsPct, weights.obiStrong),
    funding.component,
    component('momentum24h', '24h 動能背景', momentumPoints, config.momentum.reversalBonus, momentumReason),
  ];

  const confidence = confidenceFromComponents(components);
  let softVeto: SideScore['softVeto'] = null;
  if (funding.crowdedAgainst && Math.abs(input.fundingRate ?? 0) >= config.derivatives.fundingCrowdAbs) {
    softVeto = {
      code: 'FUNDING_CROWDING',
      reasonZh: funding.component.reasonZh,
    };
  }
  if ((continuation || (reversal && !reversalQualified)) && confidence < config.momentum.softVetoBelow) {
    softVeto = {
      code: continuation ? 'MOMENTUM_CONTINUATION_CHASE' : 'MOMENTUM_REVERSAL_INCOMPLETE',
      reasonZh: momentumReason,
    };
  }

  const structureEvidence =
    flags.bosOrMss || flags.sweep || flags.displacement || flags.fvgOrOb || sequence.mode !== 'NONE';

  return {
    side,
    confidence,
    components,
    requiredFailed,
    requiredPassed,
    lighterPathUsed: sequence.mode === 'LIGHTER',
    sequenceComplete: sequence.mode === 'COMPLETE',
    structureEvidence,
    softVeto,
  };
}

function pointsToText(row: SignalScoreComponent, positive: boolean): string | null {
  if (positive && row.points > 0) return `${row.labelZh} +${row.points}：${row.reasonZh}`;
  if (!positive && row.points < 0) return `${row.labelZh} ${row.points}：${row.reasonZh}`;
  if (
    !positive &&
    row.points === 0 &&
    (row.unavailable || row.reasonZh.startsWith('未計分') || row.reasonZh.startsWith('unavailable'))
  ) {
    return `${row.labelZh} 0：${row.reasonZh}`;
  }
  return null;
}

export function resolveSignalDecision(input: ResolveSignalInput): SignalDecision {
  const config = input.config ?? resolveSignalGatingConfig({ preset: input.preset });
  const liquidity =
    input.quoteVolume24h == null
      ? {
          passed: !input.isLowLiquidity,
          path: 'ABSOLUTE' as const,
          reasonZh: input.isLowLiquidity
            ? callerLowLiquidityReason(input, config)
            : '未另附 24h 成交額，沿用呼叫端流動性標記（非低流動性）',
        }
      : evaluateTradableLiquidity({
          quoteVolume24h: input.quoteVolume24h,
          spreadPercent: input.spreadPercent,
          medianQuoteVolume24h: input.medianQuoteVolume24h,
          depthUsdWithin1Pct: input.depthUsdWithin1Pct,
          config,
        });
  const longScore = scoreSide('LONG', input, config, liquidity);
  const shortScore = scoreSide('SHORT', input, config, liquidity);
  const formalReady = (side: SideScore) =>
    side.requiredFailed.length === 0 &&
    !side.softVeto &&
    side.confidence >= config.formalMinConfidence;
  const longReady = formalReady(longScore);
  const shortReady = formalReady(shortScore);
  const winner =
    longReady && !shortReady
      ? longScore
      : shortReady && !longReady
        ? shortScore
        : longScore.confidence >= shortScore.confidence
          ? longScore
          : shortScore;
  const loser = winner.side === 'LONG' ? shortScore : longScore;
  const margin = Math.abs(longScore.confidence - shortScore.confidence);
  const bothMeaningful =
    longScore.confidence >= config.conflict.minMeaningfulScore &&
    shortScore.confidence >= config.conflict.minMeaningfulScore;
  const conflictBlocked =
    bothMeaningful && margin < config.conflict.minScoreMargin && longReady === shortReady;

  const dataBlockers = (input.dataBlockers ?? []).filter((row) => row.trim().length > 0);
  const formulasZh = [
    '信心 = clamp(0, 100, round(有效分項 / (100 − 不可用項上限) × 100))。OI／OBI 缺資料標 unavailable，不假裝 0 分。',
    '必要閘門只有四項：HTF/LTF 協議、完整序列或輕量路徑、多單折價/OTE 或空單溢價/OTE、可交易流動性。',
    LIGHTER_PATH_DOC_ZH,
    'OI 確認：價格同向 ≥ 0.25% 且 OI ≥ +0.5% 加分；OI ≤ −0.5% 則減分。',
    'OBI(band) = (bidNotional − askNotional) / (bidNotional + askNotional) × 100，帶寬 ±0.5%／±1%／±2%。',
    '24h 極端動能只改分數：順向追價減分，反向且完整序列位於極端折價／溢價則允許並小加分。',
    `多空分差低於 ${config.conflict.minScoreMargin} 且兩側都 ≥ ${config.conflict.minMeaningfulScore} 時才 WAIT，並同時報告兩邊分數。`,
  ];

  let actionState: SmcActionState = 'WAIT';
  const missingGates: string[] = [];
  const waitReasons: string[] = [];

  if (input.extremeFunding || input.lowLiquidityHighVolatility) {
    actionState = 'HIGH RISK';
    if (input.extremeFunding) {
      missingGates.push('EXTREME_FUNDING_RISK');
      waitReasons.push('高風險攔截：資金費率極端 (Funding 高風險，禁止列入一般候選)');
    }
    if (input.lowLiquidityHighVolatility) {
      missingGates.push('LOW_LIQUIDITY_HIGH_VOLATILITY');
      waitReasons.push('高風險攔截：低流動性高波動異常 (禁止列入一般候選)');
    }
  } else if (dataBlockers.length > 0) {
    actionState = 'WAIT';
    missingGates.push('DATA_INTEGRITY');
    waitReasons.push(...dataBlockers);
  } else if ((longReady || shortReady) && !conflictBlocked) {
    actionState = winner.side === 'LONG' ? 'LONG CANDIDATE' : 'SHORT CANDIDATE';
  } else if (conflictBlocked) {
    actionState = 'WAIT';
    missingGates.push('DIRECTION_CONFLICT_WITHIN_MARGIN');
    waitReasons.push(
      `多空分數落在衝突邊距內（多 ${longScore.confidence} / 空 ${shortScore.confidence}，差 ${margin} < ${config.conflict.minScoreMargin}），兩邊都列出、暫不選邊`
    );
  } else {
    const belowFormal =
      winner.requiredFailed.length === 0 &&
      !winner.softVeto &&
      winner.confidence < config.formalMinConfidence;
    const requiredFailReasons = winner.requiredPassed
      .filter((gate) => !gate.passed)
      .map((gate) => gate.reasonZh);
    missingGates.push(...winner.requiredFailed);
    waitReasons.push(...requiredFailReasons);
    if (winner.softVeto) {
      missingGates.push(winner.softVeto.code);
      waitReasons.push(winner.softVeto.reasonZh);
    }
    if (belowFormal) {
      missingGates.push('CONFIDENCE_BELOW_FORMAL');
      waitReasons.push(
        `信心 ${winner.confidence} 低於正式候選門檻 ${config.formalMinConfidence}`
      );
    }
    if (winner.requiredFailed.length === 0 && !winner.softVeto && !belowFormal && !winner.structureEvidence) {
      missingGates.push('NO_STRUCTURE');
      waitReasons.push('目前沒有足夠的 SMC 結構證據');
    }
    // Compare the same rounded integer that is returned as confidence.
    const requiredMisses = winner.requiredFailed.length;
    const watch =
      winner.confidence >= config.watchMinConfidence &&
      requiredMisses <= config.watchMaxMissingGates &&
      (requiredMisses > 0 || belowFormal || Boolean(winner.softVeto));
    actionState = watch ? 'WATCH' : 'WAIT';
  }

  if (actionState !== 'LONG CANDIDATE' && actionState !== 'SHORT CANDIDATE') {
    for (const gate of winner.requiredFailed) {
      if (!missingGates.includes(gate)) missingGates.push(gate);
    }
  }

  const plusPoints = winner.components
    .map((row) => pointsToText(row, true))
    .filter((row): row is string => Boolean(row));
  const minusPoints = winner.components
    .map((row) => pointsToText(row, false))
    .filter((row): row is string => Boolean(row));
  if (conflictBlocked) {
    minusPoints.unshift(
      `多空衝突：多方 ${longScore.confidence}、空方 ${shortScore.confidence}，分差 ${margin} 低於邊距 ${config.conflict.minScoreMargin}`
    );
  }

  const sideLabel = winner.side === 'LONG' ? '多方' : '空方';
  let stateReasonZh: string;
  if (actionState === 'LONG CANDIDATE' || actionState === 'SHORT CANDIDATE') {
    const via = winner.sequenceComplete ? '完整事件序列' : winner.lighterPathUsed ? '輕量路徑' : '序列閘門';
    stateReasonZh = `正式${winner.side === 'LONG' ? '多頭' : '空頭'}候選：四項必要閘門通過（HTF/LTF 協議、${via}、${winner.side === 'LONG' ? '折價或 OTE' : '溢價或 OTE'}、可交易流動性），${sideLabel}信心 ${winner.confidence}，對側 ${loser.confidence}，分差 ${margin}`;
    plusPoints.unshift(stateReasonZh);
  } else if (actionState === 'WATCH') {
    stateReasonZh = `WATCH：${sideLabel}信心 ${winner.confidence}、對側 ${loser.confidence}。未升正式候選是因為 ${waitReasons[0] ?? missingGates.join('、')}`;
  } else if (actionState === 'HIGH RISK') {
    stateReasonZh = `HIGH RISK：${waitReasons.join('；') || '極端費率或低流動性高波動'}`;
  } else {
    stateReasonZh = `WAIT：${waitReasons.join('；') || missingGates.join('、') || '沒有可交易結構'}（多方 ${longScore.confidence} / 空方 ${shortScore.confidence}）`;
  }
  if (actionState !== 'LONG CANDIDATE' && actionState !== 'SHORT CANDIDATE' && waitReasons.length === 0) {
    waitReasons.push(stateReasonZh);
  }

  const uniqueMissing = [...new Set(missingGates)];
  return {
    version: 'signal-gating-v1',
    preset: config.preset,
    actionState,
    confidence: winner.confidence,
    side: actionState === 'WAIT' && conflictBlocked ? 'NONE' : winner.side,
    longScore: longScore.confidence,
    shortScore: shortScore.confidence,
    margin,
    conflictMargin: config.conflict.minScoreMargin,
    conflictBlocked,
    requiredGates: winner.requiredPassed,
    missingGates: uniqueMissing,
    waitReasons,
    components: winner.components,
    plusPoints,
    minusPoints,
    stateReasonZh,
    lighterPath: {
      id: LIGHTER_PATH_ID,
      documentedZh: LIGHTER_PATH_DOC_ZH,
      enabled: config.lighterPathEnabled,
      used: actionState !== 'HIGH RISK' && winner.lighterPathUsed,
    },
    formulasZh,
    liquidityPath: liquidity.path,
  };
}

export function smcQualityPoints(
  actionState: SmcActionState,
  confidence: number | null | undefined
): number {
  if (actionState === 'PENDING') return 0;
  const conf = confidence == null || !Number.isFinite(confidence) ? defaultConfidence(actionState) : confidence;
  if (actionState === 'LONG CANDIDATE' || actionState === 'SHORT CANDIDATE') {
    return Math.round(12 + (conf / 100) * 12);
  }
  if (actionState === 'WATCH') return Math.round((conf / 100) * 8);
  if (actionState === 'HIGH RISK') return -18;
  return Math.round(-12 + (conf / 100) * 6);
}

function defaultConfidence(actionState: SmcActionState): number {
  if (actionState === 'LONG CANDIDATE' || actionState === 'SHORT CANDIDATE') return 72;
  if (actionState === 'WATCH') return 45;
  if (actionState === 'HIGH RISK') return 8;
  return 18;
}

export function inferDowngradeCodes(reasons: string[]): string[] {
  const codes: string[] = [];
  const rules: Array<[RegExp, string]> = [
    [/資金費率極端|極端區間|EXTREME_FUNDING|高風險攔截：資金費率/, 'EXTREME_FUNDING_RISK'],
    [/低流動性高波動|低流動性且高波動/, 'LOW_LIQUIDITY_HIGH_VOLATILITY'],
    [/BTC 大盤/, 'BTC_REGIME_FILTER'],
    [/延續追價|MOMENTUM_CONTINUATION/, 'MOMENTUM_CONTINUATION_CHASE'],
    [/序列未在溢價|MOMENTUM_REVERSAL_INCOMPLETE|反向極端/, 'MOMENTUM_REVERSAL_INCOMPLETE'],
    [/第一層市場雷達方向/, 'RADAR_DIRECTION_CONFLICT'],
    [/雙層交易候選/, 'POST_EVAL_DOWNGRADE'],
    [/INSUFFICIENT_HISTORY|BASELINE_UNSTABLE|歷史成交量|已確認收盤 K 線數量不足/, 'HISTORY_BASELINE'],
    [/低流動性|盤口價差|價差過寬|灰塵門檻/, 'LIQUIDITY_SAFETY'],
    [/擁擠/, 'FUNDING_CROWDING'],
    [/資料已過期|基礎欄位缺失|DATA_INTEGRITY/, 'DATA_INTEGRITY'],
  ];
  for (const reason of reasons) {
    for (const [pattern, code] of rules) {
      if (pattern.test(reason) && !codes.includes(code)) codes.push(code);
    }
  }
  return codes;
}

export function ensureBlockedReasonsVisible(
  missingGates: string[],
  waitReasons: string[],
  isFormal: boolean
): string[] {
  if (isFormal) return missingGates;
  const next = [...missingGates];
  for (const code of inferDowngradeCodes(waitReasons)) {
    if (!next.includes(code)) next.push(code);
  }
  if (next.length === 0 && waitReasons.length > 0) next.push('STATE_REASON');
  return next;
}
