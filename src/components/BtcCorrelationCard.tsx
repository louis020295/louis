import React, { useEffect, useMemo, useState } from 'react';
import { ChevronDown, GitCompareArrows } from 'lucide-react';
import {
  BtcKlineCorrelationAnalysis,
  BtcTimeframeCorrelationMetric,
  Timeframe,
} from '../types/market.ts';

interface BtcCorrelationCardProps {
  symbol: string;
  primaryTimeframe: Timeframe;
  analysis?: BtcKlineCorrelationAnalysis | null;
}

const TIMEFRAME_ORDER: Timeframe[] = ['15m', '1h', '5m', '4h'];

function getTierPillClass(analysis?: BtcKlineCorrelationAnalysis | null): string {
  if (!analysis || analysis.status !== 'READY') return '';
  switch (analysis.tier) {
    case 'BENCHMARK_BTC':
    case 'HIGH_COUPLED':
      return 'hud-skill-pill-amber';
    case 'MODERATE_COUPLED':
    case 'INVERSE':
      return 'hud-skill-pill-on';
    case 'LOW_INDEPENDENT':
      return 'hud-skill-pill-green';
    default:
      return '';
  }
}

export const BtcCorrelationCard: React.FC<BtcCorrelationCardProps> = ({
  symbol,
  primaryTimeframe,
  analysis,
}) => {
  const defaultTf = useMemo<Timeframe>(() => {
    if (analysis?.byTimeframe?.[primaryTimeframe]?.status === 'READY') {
      return primaryTimeframe;
    }
    if (analysis?.byTimeframe?.['15m']?.status === 'READY') {
      return '15m';
    }
    if (analysis?.byTimeframe?.['1h']?.status === 'READY') {
      return '1h';
    }
    return primaryTimeframe === '5m' || primaryTimeframe === '4h'
      ? primaryTimeframe
      : '15m';
  }, [analysis, primaryTimeframe]);

  const [chartTf, setChartTf] = useState<Timeframe>(defaultTf);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  useEffect(() => {
    setChartTf(defaultTf);
    setHoverIdx(null);
  }, [symbol, defaultTf]);

  const availableTimeframes = useMemo<Timeframe[]>(() => {
    if (!analysis?.byTimeframe) return ['15m', '1h'];
    return TIMEFRAME_ORDER.filter((tf) => {
      const m = analysis.byTimeframe[tf];
      return tf === '15m' || tf === '1h' || (m && m.alignedBarCount > 0);
    });
  }, [analysis]);

  if (!analysis) {
    return (
      <div className="hud-glass p-4 text-xs text-slate-400">
        與比特幣 (BTCUSDT) 過去 K 線重合性分析資料尚未載入。
      </div>
    );
  }

  const metric: BtcTimeframeCorrelationMetric | undefined =
    analysis.byTimeframe[chartTf] ??
    analysis.byTimeframe['15m'] ??
    analysis.byTimeframe['1h'];

  const series = metric?.series ?? [];
  const tierPillClass = getTierPillClass(analysis);

  // SVG chart coordinate math
  const width = 820;
  const height = 220;
  const padTop = 18;
  const padBottom = 26;
  const padLeft = 14;
  const padRight = 64;
  const plotWidth = width - padLeft - padRight;
  const plotHeight = height - padTop - padBottom;

  const allValues = series.flatMap((pt) => [
    0,
    pt.btcReturnPct,
    pt.symbolReturnPct,
  ]);
  const rawMin = allValues.length > 0 ? Math.min(...allValues) : -1;
  const rawMax = allValues.length > 0 ? Math.max(...allValues) : 1;
  const paddingRange = Math.max((rawMax - rawMin) * 0.12, 0.25);
  const minVal = rawMin - paddingRange;
  const maxVal = rawMax + paddingRange;
  const valSpan = Math.max(maxVal - minVal, 0.5);

  const valToY = (v: number) =>
    padTop + plotHeight - ((v - minVal) / valSpan) * plotHeight;
  const idxToX = (idx: number) =>
    series.length <= 1
      ? padLeft + plotWidth / 2
      : padLeft + (idx / (series.length - 1)) * plotWidth;

  const btcPath = series
    .map(
      (pt, i) =>
        `${i === 0 ? 'M' : 'L'} ${idxToX(i).toFixed(2)} ${valToY(
          pt.btcReturnPct
        ).toFixed(2)}`
    )
    .join(' ');
  const symPath = series
    .map(
      (pt, i) =>
        `${i === 0 ? 'M' : 'L'} ${idxToX(i).toFixed(2)} ${valToY(
          pt.symbolReturnPct
        ).toFixed(2)}`
    )
    .join(' ');

  const gridValues = [
    maxVal,
    minVal + valSpan * 0.75,
    0,
    minVal + valSpan * 0.25,
    minVal,
  ].filter((v, idx, arr) => {
    if (v === 0) return true;
    return Math.abs(v) > valSpan * 0.06 && arr.indexOf(v) === idx;
  });

  const activePoint =
    hoverIdx !== null && hoverIdx >= 0 && hoverIdx < series.length
      ? series[hoverIdx]
      : series.length > 0
        ? series[series.length - 1]
        : null;

  const overlapPct = metric?.directionalOverlapRate ?? 0;
  const downsidePct = metric?.downsideOverlapRate ?? 0;
  const absPearsonPct =
    metric?.pearsonCorrelation !== null && metric?.pearsonCorrelation !== undefined
      ? Math.min(100, Math.max(4, Math.abs(metric.pearsonCorrelation) * 100))
      : 0;

  return (
    <div
      id="btc-correlation-panel"
      className="@container hud-glass p-4 space-y-3.5 overflow-hidden"
    >
      <div className="cyber-scanline absolute top-0 left-0 right-0" />

      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs min-w-0">
          <GitCompareArrows className="h-3.5 w-3.5 text-cyan-400 shrink-0" />
          <h4 className="font-bold text-slate-100 tracking-wide truncate">
            BTCUSDT K 線重合性 &amp; 連動風險分析
          </h4>
          <span
            className={`hud-skill-pill !py-0.5 !text-[10px] shrink-0 ${tierPillClass}`}
            title={analysis.tradingHintZh}
          >
            {analysis.tierLabelZh}
          </span>
        </div>

        {/* Capsule Timeframe Switcher */}
        <div className="inline-flex items-center rounded-full border border-cyan-400/20 bg-slate-950/75 p-0.5 shrink-0">
          {availableTimeframes.map((tf) => (
            <button
              key={tf}
              type="button"
              onClick={() => {
                setChartTf(tf);
                setHoverIdx(null);
              }}
              className={`rounded-full px-2.5 py-0.5 text-[11px] font-mono transition-all cursor-pointer active:scale-95 whitespace-nowrap ${
                chartTf === tf
                  ? 'bg-cyan-500/25 text-cyan-200 border border-cyan-400/50 font-semibold shadow-[0_0_10px_rgba(0,240,255,0.2)]'
                  : 'text-slate-400 hover:text-slate-200 border border-transparent'
              }`}
            >
              {tf}
            </button>
          ))}
        </div>
      </div>

      {/* Template 3 + Template 4: Frameless 4-Column KPI Strip with Energy Bars */}
      <div className="hud-metric-strip">
        <div className="grid grid-cols-2 @2xl:grid-cols-4 hud-metric-divider font-mono tabular-nums text-xs">
          <div className="hud-metric-cell !py-2.5 !px-3 min-w-0">
            <div className="font-sans text-[10px] text-slate-400/80 truncate">
              Pearson 相關係數 ({chartTf})
            </div>
            <div className="mt-0.5 text-sm font-extrabold text-slate-100 truncate">
              {metric?.pearsonCorrelation !== null &&
              metric?.pearsonCorrelation !== undefined
                ? `${metric.pearsonCorrelation >= 0 ? '+' : ''}${metric.pearsonCorrelation.toFixed(2)}`
                : '樣本不足'}
            </div>
            <div className="mt-1.5 h-1.5 w-full rounded-full bg-slate-900/90 overflow-hidden">
              <div
                className="h-full rounded-full bg-gradient-to-r from-cyan-400 to-sky-400 transition-all duration-500"
                style={{ width: `${absPearsonPct}%` }}
              />
            </div>
            <div className="mt-1 text-[10px] text-slate-400 truncate">
              15m {analysis.pearson15m !== null ? analysis.pearson15m.toFixed(2) : 'N/A'} · 1h{' '}
              {analysis.pearson1h !== null ? analysis.pearson1h.toFixed(2) : 'N/A'}
            </div>
          </div>

          <div className="hud-metric-cell !py-2.5 !px-3 min-w-0">
            <div className="font-sans text-[10px] text-slate-400/80 truncate">
              K 線同向重疊率 ({chartTf})
            </div>
            <div className="mt-0.5 text-sm font-extrabold text-amber-300 truncate">
              {metric?.directionalOverlapRate !== null &&
              metric?.directionalOverlapRate !== undefined
                ? `${metric.directionalOverlapRate.toFixed(1)}%`
                : '樣本不足'}
            </div>
            <div className="mt-1.5 h-1.5 w-full rounded-full bg-slate-900/90 overflow-hidden">
              <div
                className="h-full rounded-full bg-gradient-to-r from-amber-500 to-yellow-300 transition-all duration-500"
                style={{ width: `${Math.min(100, Math.max(0, overlapPct))}%` }}
              />
            </div>
            <div className="mt-1 text-[10px] text-slate-400 truncate">
              上漲同步{' '}
              {metric?.upsideOverlapRate !== null &&
              metric?.upsideOverlapRate !== undefined
                ? `${metric.upsideOverlapRate.toFixed(1)}%`
                : 'N/A'}
            </div>
          </div>

          <div className="hud-metric-cell !py-2.5 !px-3 min-w-0">
            <div className="font-sans text-[10px] text-slate-400/80 truncate">
              BTC 下跌同步率 ({chartTf})
            </div>
            <div
              className={`mt-0.5 text-sm font-extrabold truncate ${
                downsidePct >= 75 ? 'text-rose-300' : 'text-slate-100'
              }`}
            >
              {metric?.downsideOverlapRate !== null &&
              metric?.downsideOverlapRate !== undefined
                ? `${metric.downsideOverlapRate.toFixed(1)}%`
                : '樣本不足'}
            </div>
            <div className="mt-1.5 h-1.5 w-full rounded-full bg-slate-900/90 overflow-hidden">
              <div
                className={`h-full rounded-full transition-all duration-500 ${
                  downsidePct >= 75
                    ? 'bg-gradient-to-r from-rose-500 to-amber-400 shadow-[0_0_8px_rgba(244,63,94,0.5)]'
                    : 'bg-gradient-to-r from-emerald-500/80 to-cyan-400/80'
                }`}
                style={{ width: `${Math.min(100, Math.max(0, downsidePct))}%` }}
              />
            </div>
            <div className="mt-1 text-[10px] text-slate-400 truncate">
              BTC 收跌時同步收跌比例
            </div>
          </div>

          <div className="hud-metric-cell !py-2.5 !px-3 min-w-0">
            <div className="font-sans text-[10px] text-slate-400/80 truncate">
              Beta 連動倍數 / 對齊數
            </div>
            <div className="mt-0.5 text-sm font-extrabold text-cyan-300 truncate">
              {metric?.beta !== null && metric?.beta !== undefined
                ? `${metric.beta.toFixed(2)}x`
                : 'N/A'}
            </div>
            <div className="mt-1 text-[10px] text-slate-400 truncate">
              已對齊 {metric?.alignedBarCount ?? 0} 根 (≥ {metric?.minRequiredBars ?? 15})
            </div>
          </div>
        </div>
      </div>

      {/* Normalized Cumulative Return Overlay Chart (Symbol vs BTCUSDT) */}
      {metric?.status === 'READY' && series.length >= 2 ? (
        <div className="pt-2.5 border-t border-cyan-400/15 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
            <div className="flex flex-wrap items-center gap-3 font-mono tabular-nums">
              <span className="text-amber-400">━━ BTCUSDT 基準 (%)</span>
              {!analysis.isBenchmark && (
                <span className="text-cyan-300">━━ {symbol} 相對走勢 (%)</span>
              )}
              <span className="text-slate-500">--- 0% 基準</span>
            </div>
            {activePoint && (
              <div className="flex flex-wrap items-center gap-2 font-mono tabular-nums text-[11px] text-slate-200">
                <span className="text-slate-400">{activePoint.label}</span>
                <span>·</span>
                <span className="text-amber-300">
                  BTC {activePoint.btcReturnPct >= 0 ? '+' : ''}
                  {activePoint.btcReturnPct.toFixed(2)}%
                </span>
                {!analysis.isBenchmark && (
                  <>
                    <span>·</span>
                    <span className="text-cyan-300">
                      {symbol} {activePoint.symbolReturnPct >= 0 ? '+' : ''}
                      {activePoint.symbolReturnPct.toFixed(2)}%
                    </span>
                    <span>·</span>
                    <span
                      className={
                        activePoint.sameDirection
                          ? 'text-emerald-300 font-semibold'
                          : 'text-rose-300 font-semibold'
                      }
                    >
                      {activePoint.sameDirection ? '同向' : '背離'}
                    </span>
                  </>
                )}
              </div>
            )}
          </div>

          <div className="relative w-full overflow-hidden rounded-2xl bg-[#070b14] border border-cyan-400/15 p-2">
            <svg
              viewBox={`0 0 ${width} ${height}`}
              className="h-52 w-full select-none"
              role="img"
              aria-label={`${symbol} 與 BTCUSDT ${chartTf} K線歸一化走勢重疊圖`}
              onMouseLeave={() => setHoverIdx(null)}
              onMouseMove={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                if (rect.width <= 0 || series.length === 0) return;
                const relX =
                  ((e.clientX - rect.left) / rect.width) * width - padLeft;
                const clamped = Math.max(0, Math.min(plotWidth, relX));
                const idx = Math.round(
                  (clamped / Math.max(plotWidth, 1)) * (series.length - 1)
                );
                setHoverIdx(Math.max(0, Math.min(series.length - 1, idx)));
              }}
            >
              {/* Horizontal Grid & Zero Line */}
              {gridValues.map((gv, idx) => {
                const y = valToY(gv);
                const isZero = Math.abs(gv) < 1e-6;
                return (
                  <g key={idx}>
                    <line
                      x1={padLeft}
                      y1={y}
                      x2={width - padRight}
                      y2={y}
                      stroke={
                        isZero
                          ? 'rgba(0, 240, 255, 0.3)'
                          : 'rgba(148, 163, 184, 0.14)'
                      }
                      strokeDasharray={isZero ? '4 3' : '2 3'}
                      strokeWidth={isZero ? 1.1 : 1}
                    />
                    <text
                      x={width - padRight + 6}
                      y={y + 3}
                      fill={isZero ? '#e2e8f0' : '#94a3b8'}
                      fontSize="10.5"
                      fontFamily="SF Mono, JetBrains Mono, monospace"
                    >
                      {gv >= 0 ? '+' : ''}
                      {gv.toFixed(2)}%
                    </text>
                  </g>
                );
              })}

              {/* BTCUSDT Reference Curve */}
              <path
                d={btcPath}
                fill="none"
                stroke="#f59e0b"
                strokeWidth={1.9}
                strokeLinejoin="round"
                strokeLinecap="round"
                opacity={analysis.isBenchmark ? 1 : 0.85}
              />

              {/* Target Altcoin Overlay Curve */}
              {!analysis.isBenchmark && (
                <path
                  d={symPath}
                  fill="none"
                  stroke="#00f0ff"
                  strokeWidth={2.1}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
              )}

              {/* Hover Crosshair */}
              {hoverIdx !== null && series[hoverIdx] && (
                <g>
                  <line
                    x1={idxToX(hoverIdx)}
                    y1={padTop}
                    x2={idxToX(hoverIdx)}
                    y2={height - padBottom}
                    stroke="rgba(0, 240, 255, 0.35)"
                    strokeDasharray="2 2"
                    strokeWidth={1}
                  />
                  <circle
                    cx={idxToX(hoverIdx)}
                    cy={valToY(series[hoverIdx].btcReturnPct)}
                    r={3.5}
                    fill="#f59e0b"
                  />
                  {!analysis.isBenchmark && (
                    <circle
                      cx={idxToX(hoverIdx)}
                      cy={valToY(series[hoverIdx].symbolReturnPct)}
                      r={3.8}
                      fill="#00f0ff"
                    />
                  )}
                </g>
              )}

              {/* Start / Middle / End X-axis labels */}
              {[0, Math.floor((series.length - 1) / 2), series.length - 1]
                .filter((v, i, a) => a.indexOf(v) === i && series[v])
                .map((idx) => (
                  <text
                    key={idx}
                    x={idxToX(idx)}
                    y={height - 7}
                    textAnchor={
                      idx === 0
                        ? 'start'
                        : idx === series.length - 1
                          ? 'end'
                          : 'middle'
                    }
                    fill="#94a3b8"
                    fontSize="10"
                    fontFamily="SF Mono, JetBrains Mono, monospace"
                  >
                    {series[idx].label}
                  </text>
                ))}
            </svg>
          </div>
        </div>
      ) : (
        <div className="pt-2.5 border-t border-cyan-400/15 py-4 text-center text-xs text-slate-400">
          {chartTf} 週期已對齊之 BTCUSDT 已收盤 K 線不足 {metric?.minRequiredBars ?? 15} 根（目前 {metric?.alignedBarCount ?? 0} 根），無法繪製重疊曲線。
        </div>
      )}

      {/* Template 5: Slim Collapsible Intel Drawer for Summary & Practical Trading Hint */}
      <details className="hud-intel-drawer px-3 py-1.5 text-[11px]">
        <summary className="cursor-pointer select-none flex items-center justify-between gap-2 text-cyan-200/90 font-medium">
          <span className="truncate">{analysis.summaryZh}</span>
          <ChevronDown className="w-3.5 h-3.5 text-cyan-300/70 shrink-0" />
        </summary>
        <div className="mt-2 pt-2 border-t border-cyan-400/15 space-y-1 text-slate-300 leading-relaxed">
          <div>{analysis.tradingHintZh}</div>
          <div className="text-[10px] text-slate-500">
            純風險輔助資訊（不影響 SMC / 6-Gate 評分）
          </div>
        </div>
      </details>
    </div>
  );
};
