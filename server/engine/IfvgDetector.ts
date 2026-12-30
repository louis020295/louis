import { IfvgAnalysis, IfvgZone, Kline } from '../../src/types/market.ts';
import { selectClosedCandles } from '../market/ClosedCandleSeries.ts';

function roundPrice(value: number): number {
  if (!Number.isFinite(value) || value === 0) return 0;
  const abs = Math.abs(value);
  if (abs >= 1000) return Number(value.toFixed(2));
  if (abs >= 1) return Number(value.toFixed(4));
  return Number(value.toPrecision(6));
}

export interface DetectIfvgOptions {
  atr14?: number | null;
  lookbackBars?: number;
  minGapAtrRatio?: number;
  maxZones?: number;
}

/**
 * Inverse Fair Value Gap (IFVG) detector using strictly closed candles.
 *
 * - A bearish FVG `[c[i+1].high, c[i-1].low]` flips into a BULL_IFVG (demand/support)
 *   on the first subsequent closed bar `j > i + 1` whose body closes decisively above `fvgHigh`.
 * - A bullish FVG `[c[i-1].high, c[i+1].low]` flips into a BEAR_IFVG (supply/resistance)
 *   on the first subsequent closed bar `j > i + 1` whose body closes decisively below `fvgLow`.
 * - Zero lookahead: only uses closed bars; tracks post-inversion retests and invalidation.
 */
export function detectInverseFairValueGaps(
  klines: Kline[] | undefined | null,
  options?: DetectIfvgOptions
): IfvgAnalysis {
  const confirmed = selectClosedCandles(klines ?? []);
  const empty: IfvgAnalysis = {
    detected: false,
    activeZones: [],
    primaryZone: null,
    bullishCount: 0,
    bearishCount: 0,
    summaryZh: '近期已收盤 K 線未偵測到有效 IFVG（反轉失衡缺口）',
  };
  if (confirmed.length < 6) return empty;

  const atr = options?.atr14 && options.atr14 > 0 ? options.atr14 : 0;
  const minGapAtr = options?.minGapAtrRatio ?? 0.45;
  const lookback = Math.max(12, options?.lookbackBars ?? 48);
  const maxZones = Math.max(1, options?.maxZones ?? 4);
  const startIdx = Math.max(1, confirmed.length - lookback);
  const lastIdx = confirmed.length - 1;
  const lastClose = confirmed[lastIdx].close;

  const candidates: IfvgZone[] = [];

  for (let i = startIdx; i < confirmed.length - 2; i++) {
    const prev = confirmed[i - 1];
    const curr = confirmed[i];
    const next = confirmed[i + 1];

    // 1. Original Bearish FVG -> can invert into BULL_IFVG
    if (next.high < prev.low) {
      const gapLow = next.high;
      const gapHigh = prev.low;
      const gapSize = gapHigh - gapLow;
      const gapAtrRatio = atr > 0 ? gapSize / atr : 0;
      const minAbsGap = atr > 0 ? atr * minGapAtr : curr.close * 0.0015;
      if (gapSize >= minAbsGap) {
        let invertedIdx = -1;
        for (let j = i + 2; j < confirmed.length; j++) {
          const bar = confirmed[j];
          const barRange = Math.max(bar.high - bar.low, 1e-12);
          const bodyRatio = Math.abs(bar.close - bar.open) / barRange;
          if (bar.close > gapHigh && bar.close > bar.open && bodyRatio >= 0.45) {
            invertedIdx = j;
            break;
          }
        }
        if (invertedIdx >= 0) {
          let invalidated = false;
          let retested = false;
          for (let k = invertedIdx + 1; k < confirmed.length; k++) {
            const post = confirmed[k];
            if (post.close < gapLow) {
              invalidated = true;
              break;
            }
            if (post.low <= gapHigh && post.high >= gapLow) {
              retested = true;
            }
          }
          if (!invalidated) {
            const mid = (gapLow + gapHigh) / 2;
            const distancePct =
              lastClose > 0 ? Number((((lastClose - mid) / lastClose) * 100).toFixed(3)) : 0;
            candidates.push({
              direction: 'BULL_IFVG',
              originalFvgDirection: 'BEAR_FVG',
              low: roundPrice(gapLow),
              high: roundPrice(gapHigh),
              midpoint: roundPrice(mid),
              originTime: curr.openTime,
              invertedTime: confirmed[invertedIdx].openTime,
              invertedBarIndex: invertedIdx,
              ageBars: lastIdx - invertedIdx,
              gapAtrRatio: Number(gapAtrRatio.toFixed(2)),
              retested,
              invalidated: false,
              distancePct,
            });
          }
        }
      }
    }

    // 2. Original Bullish FVG -> can invert into BEAR_IFVG
    if (next.low > prev.high) {
      const gapLow = prev.high;
      const gapHigh = next.low;
      const gapSize = gapHigh - gapLow;
      const gapAtrRatio = atr > 0 ? gapSize / atr : 0;
      const minAbsGap = atr > 0 ? atr * minGapAtr : curr.close * 0.0015;
      if (gapSize >= minAbsGap) {
        let invertedIdx = -1;
        for (let j = i + 2; j < confirmed.length; j++) {
          const bar = confirmed[j];
          const barRange = Math.max(bar.high - bar.low, 1e-12);
          const bodyRatio = Math.abs(bar.close - bar.open) / barRange;
          if (bar.close < gapLow && bar.close < bar.open && bodyRatio >= 0.45) {
            invertedIdx = j;
            break;
          }
        }
        if (invertedIdx >= 0) {
          let invalidated = false;
          let retested = false;
          for (let k = invertedIdx + 1; k < confirmed.length; k++) {
            const post = confirmed[k];
            if (post.close > gapHigh) {
              invalidated = true;
              break;
            }
            if (post.high >= gapLow && post.low <= gapHigh) {
              retested = true;
            }
          }
          if (!invalidated) {
            const mid = (gapLow + gapHigh) / 2;
            const distancePct =
              lastClose > 0 ? Number((((mid - lastClose) / lastClose) * 100).toFixed(3)) : 0;
            candidates.push({
              direction: 'BEAR_IFVG',
              originalFvgDirection: 'BULL_FVG',
              low: roundPrice(gapLow),
              high: roundPrice(gapHigh),
              midpoint: roundPrice(mid),
              originTime: curr.openTime,
              invertedTime: confirmed[invertedIdx].openTime,
              invertedBarIndex: invertedIdx,
              ageBars: lastIdx - invertedIdx,
              gapAtrRatio: Number(gapAtrRatio.toFixed(2)),
              retested,
              invalidated: false,
              distancePct,
            });
          }
        }
      }
    }
  }

  if (candidates.length === 0) return empty;

  // Most recently inverted first; deduplicate overlapping zones with the same direction
  candidates.sort((a, b) => b.invertedBarIndex - a.invertedBarIndex);
  const activeZones: IfvgZone[] = [];
  for (const z of candidates) {
    const duplicate = activeZones.some(
      (kept) =>
        kept.direction === z.direction &&
        Math.min(kept.high, z.high) >= Math.max(kept.low, z.low)
    );
    if (!duplicate) {
      activeZones.push(z);
      if (activeZones.length >= maxZones) break;
    }
  }

  const primaryZone = activeZones[0] ?? null;
  const bullishCount = activeZones.filter((z) => z.direction === 'BULL_IFVG').length;
  const bearishCount = activeZones.filter((z) => z.direction === 'BEAR_IFVG').length;

  const summaryZh = primaryZone
    ? primaryZone.direction === 'BULL_IFVG'
      ? `偵測到多頭 IFVG 支撐區 [${primaryZone.low}–${primaryZone.high}]（${primaryZone.ageBars} 根前強勢收盤貫穿原空頭 FVG${primaryZone.retested ? '，已回測守住' : '，尚未回測'}）`
      : `偵測到空頭 IFVG 阻力區 [${primaryZone.low}–${primaryZone.high}]（${primaryZone.ageBars} 根前強勢收盤跌穿原多頭 FVG${primaryZone.retested ? '，已回測受阻' : '，尚未回測'}）`
    : empty.summaryZh;

  return {
    detected: activeZones.length > 0,
    activeZones,
    primaryZone,
    bullishCount,
    bearishCount,
    summaryZh,
  };
}
