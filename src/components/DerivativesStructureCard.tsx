import React, { useState } from 'react';
import { ChevronDown, Flame } from 'lucide-react';
import { DerivativesStructureAnalysis } from '../types/market.ts';

interface DerivativesStructureCardProps {
  symbol: string;
  analysis?: DerivativesStructureAnalysis | null;
}

function formatCompactUsdSigned(v: number): string {
  const sign = v > 0 ? '+' : v < 0 ? '-' : '';
  const abs = Math.abs(v);
  if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(1)}K`;
  return `${sign}$${abs.toFixed(0)}`;
}

function formatCompactUsd(v: number): string {
  const abs = Math.abs(v);
  if (abs >= 1e9) return `$${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `$${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `$${(abs / 1e3).toFixed(1)}K`;
  return `$${abs.toFixed(0)}`;
}

function formatPrice(p: number): string {
  if (p >= 1000) return p.toFixed(1);
  if (p >= 10) return p.toFixed(3);
  if (p >= 1) return p.toFixed(4);
  return p.toPrecision(4);
}

export const DerivativesStructureCard: React.FC<
  DerivativesStructureCardProps
> = ({ symbol, analysis }) => {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  if (!analysis) {
    return (
      <div
        id="derivatives-structure-panel"
        className="hud-glass p-4 text-xs text-slate-400"
      >
        衍生品資金結構與清算流動性指標尚未載入。
      </div>
    );
  }

  const { oiRegime, cvd, funding, liquidityClusters, series } = analysis;

  const regimePillClass =
    oiRegime.regime === 'LONG_BUILDUP'
      ? 'hud-skill-pill-green'
      : oiRegime.regime === 'SHORT_BUILDUP'
        ? 'hud-skill-pill-rose'
        : oiRegime.regime === 'SHORT_COVERING' ||
            oiRegime.regime === 'LONG_LIQUIDATION'
          ? 'hud-skill-pill-amber'
          : '';

  const cvdPoints = series.filter((pt) => pt.cumulativeCvdUsd !== null);
  const width = 820;
  const height = 145;
  const padLeft = 10;
  const padRight = 72;
  const padTop = 14;
  const padBottom = 20;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const cvdVals = cvdPoints.map((p) => p.cumulativeCvdUsd ?? 0);
  const minCvd = cvdVals.length > 0 ? Math.min(0, ...cvdVals) : -1;
  const maxCvd = cvdVals.length > 0 ? Math.max(0, ...cvdVals) : 1;
  const spanCvd = Math.max(maxCvd - minCvd, 1);
  const cvdToY = (v: number) =>
    padTop + plotH - ((v - minCvd) / spanCvd) * plotH;
  const idxToX = (i: number) =>
    cvdPoints.length <= 1
      ? padLeft + plotW / 2
      : padLeft + (i / (cvdPoints.length - 1)) * plotW;

  const cvdPath = cvdPoints
    .map(
      (pt, i) =>
        `${i === 0 ? 'M' : 'L'} ${idxToX(i).toFixed(2)} ${cvdToY(
          pt.cumulativeCvdUsd ?? 0
        ).toFixed(2)}`
    )
    .join(' ');

  const activePoint =
    hoverIdx !== null && hoverIdx >= 0 && hoverIdx < cvdPoints.length
      ? cvdPoints[hoverIdx]
      : cvdPoints.length > 0
        ? cvdPoints[cvdPoints.length - 1]
        : null;

  return (
    <div
      id="derivatives-structure-panel"
      className="@container hud-glass p-4 space-y-3.5 overflow-hidden"
    >
      <div className="cyber-scanline absolute top-0 left-0 right-0" />

      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs min-w-0">
          <Flame className="h-3.5 w-3.5 text-amber-400 shrink-0" />
          <h4 className="font-bold text-slate-100 tracking-wide truncate">
            衍生品資金結構 &amp; 清算流動性 ({symbol} · {analysis.timeframe})
          </h4>
          <span
            className={`hud-skill-pill !py-0.5 !text-[10px] shrink-0 ${regimePillClass}`}
            title={oiRegime.interpretationZh}
          >
            {oiRegime.regimeLabelZh}
          </span>
        </div>
        <span className="text-[10px] font-mono text-slate-400">
          純結構輔助參考
        </span>
      </div>

      {/* Template 3: Frameless 3-Column Derivatives KPI Strip */}
      <div className="hud-metric-strip">
        <div className="grid grid-cols-1 @xl:grid-cols-3 hud-metric-divider text-xs font-mono tabular-nums">
          <div
            className="hud-metric-cell !py-2.5 !px-3 space-y-1 min-w-0"
            title={oiRegime.interpretationZh}
          >
            <div className="font-sans text-[10px] text-slate-400/80 truncate">
              OI × 價格四象限 ({oiRegime.sampleCount} 筆)
            </div>
            <div className="text-sm font-extrabold text-slate-100 truncate">
              {oiRegime.status === 'READY'
                ? `價 ${oiRegime.priceChangePct !== null && oiRegime.priceChangePct >= 0 ? '+' : ''}${oiRegime.priceChangePct}% · OI ${oiRegime.oiChangePct !== null && oiRegime.oiChangePct >= 0 ? '+' : ''}${oiRegime.oiChangePct}%`
                : '歷史 OI 缺失'}
            </div>
            <div className="font-sans text-[10px] text-slate-400 truncate">
              {oiRegime.regimeLabelZh}
            </div>
          </div>

          <div
            className="hud-metric-cell !py-2.5 !px-3 space-y-1 min-w-0"
            title={cvd.divergenceLabelZh}
          >
            <div className="font-sans text-[10px] text-slate-400/80 truncate">
              累積主動 Delta (CVD · {cvd.barCount} 根)
            </div>
            <div
              className={`text-sm font-extrabold truncate ${
                cvd.status !== 'READY'
                  ? 'text-slate-400'
                  : (cvd.netDeltaUsd ?? 0) >= 0
                    ? 'text-emerald-400'
                    : 'text-rose-400'
              }`}
            >
              {cvd.status === 'READY' && cvd.netDeltaUsd !== null
                ? `${formatCompactUsdSigned(cvd.netDeltaUsd)} · 買 ${cvd.takerBuyRatioPct}%`
                : 'Taker Buy 缺失'}
            </div>
            <div className="font-sans text-[10px] text-slate-400 truncate">
              {cvd.divergenceLabelZh}
            </div>
          </div>

          <div
            className="hud-metric-cell !py-2.5 !px-3 space-y-1 min-w-0"
            title={`${funding.squeezeLabelZh}${funding.deltaBps !== null ? ` · 較均值 ${funding.deltaBps >= 0 ? '+' : ''}${funding.deltaBps} bps` : ''}`}
          >
            <div className="font-sans text-[10px] text-slate-400/80 truncate">
              資金費率 &amp; 擠壓傾向
            </div>
            <div
              className={`text-sm font-extrabold truncate ${
                funding.squeezeBias === 'SHORT_SQUEEZE_RISK'
                  ? 'text-amber-300'
                  : funding.squeezeBias === 'LONG_SQUEEZE_RISK'
                    ? 'text-rose-400'
                    : 'text-slate-100'
              }`}
            >
              {funding.status === 'READY' && funding.currentRate !== null
                ? `${(funding.currentRate * 100).toFixed(4)}% (年化 ${funding.annualizedPct}%${
                    funding.fundingIntervalHours
                      ? `·${funding.fundingIntervalHours}h`
                      : ''
                  })`
                : 'Funding 缺失'}
            </div>
            <div className="font-sans text-[10px] text-slate-400 truncate">
              {funding.squeezeLabelZh}
              {funding.deltaBps !== null
                ? ` · ${funding.deltaBps >= 0 ? '+' : ''}${funding.deltaBps} bps`
                : ''}
            </div>
          </div>
        </div>
      </div>

      {/* Seamless CVD Mini Curve */}
      {cvd.status === 'READY' && cvdPoints.length >= 4 && (
        <div className="pt-2.5 border-t border-cyan-400/15 space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-slate-300">
            <span className="font-sans text-slate-400">
              累積主動買賣差 (CVD) 走勢 ({cvdPoints.length} 根收盤)
            </span>
            {activePoint && activePoint.cumulativeCvdUsd !== null && (
              <span className="text-cyan-200">
                {activePoint.label} · Delta{' '}
                {formatCompactUsdSigned(activePoint.barDeltaUsd ?? 0)} · 累積{' '}
                {formatCompactUsdSigned(activePoint.cumulativeCvdUsd)}
              </span>
            )}
          </div>
          <svg
            viewBox={`0 0 ${width} ${height}`}
            className="h-32 w-full select-none"
            onMouseMove={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              if (rect.width <= 0 || cvdPoints.length <= 1) return;
              const xSvg = ((e.clientX - rect.left) / rect.width) * width;
              const ratio = Math.max(0, Math.min(1, (xSvg - padLeft) / plotW));
              setHoverIdx(Math.round(ratio * (cvdPoints.length - 1)));
            }}
            onMouseLeave={() => setHoverIdx(null)}
          >
            <line
              x1={padLeft}
              y1={cvdToY(0)}
              x2={width - padRight}
              y2={cvdToY(0)}
              stroke="rgba(0, 240, 255, 0.22)"
              strokeDasharray="3 3"
            />
            <text
              x={width - padRight + 6}
              y={cvdToY(0) + 3}
              fill="#94a3b8"
              fontSize="10"
              fontFamily="SF Mono, JetBrains Mono, monospace"
            >
              $0
            </text>
            <text
              x={width - padRight + 6}
              y={padTop + 6}
              fill="#94a3b8"
              fontSize="10"
              fontFamily="SF Mono, JetBrains Mono, monospace"
            >
              {formatCompactUsdSigned(maxCvd)}
            </text>
            <path
              d={cvdPath}
              fill="none"
              stroke={(cvd.netDeltaUsd ?? 0) >= 0 ? '#10b981' : '#f43f5e'}
              strokeWidth={2}
            />
          </svg>
        </div>
      )}

      {/* Template 2: Glowing Status Pill Grid for Swing-Derived BSL / SSL Liquidation Pools */}
      <div className="pt-2.5 border-t border-cyan-400/15 space-y-2">
        <div className="flex items-center justify-between gap-2 text-[11px]">
          <span className="font-semibold text-slate-200">
            BSL / SSL 潛在清算流動性區間
          </span>
          <span className="font-mono text-[10px] text-slate-400">
            {liquidityClusters.length} 個推估區間 · 懸停看明細
          </span>
        </div>

        {liquidityClusters.length === 0 ? (
          <div className="text-[11px] text-slate-500 py-1">
            近端 K 線未形成足夠明顯之波段止損高低點流動性池。
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2 font-mono tabular-nums">
            {liquidityClusters.map((pool) => {
              const isBuy = pool.side === 'BUY_SIDE_LIQ';
              const estStr =
                pool.estimatedClusterUsd !== null
                  ? `估 ${formatCompactUsd(pool.estimatedClusterUsd)}`
                  : `強度 ${pool.strengthScore}`;
              return (
                <span
                  key={pool.id}
                  className={`hud-skill-pill !px-3 !py-1 !text-[11px] ${
                    isBuy ? 'hud-skill-pill-amber' : 'hud-skill-pill-on'
                  }`}
                  title={`${isBuy ? 'BSL 上方空單清算區' : 'SSL 下方多單清算區'} @ $${formatPrice(pool.price)} (${pool.distancePercent >= 0 ? '+' : ''}${pool.distancePercent}%)\n依據：${pool.basisLabel}\n推估規模：${estStr}`}
                >
                  <span className={isBuy ? 'text-amber-300 font-bold' : 'text-purple-300 font-bold'}>
                    {isBuy ? 'BSL' : 'SSL'}
                  </span>
                  <span className="text-slate-100 font-bold">
                    ${formatPrice(pool.price)}
                  </span>
                  <span className="text-slate-300/85">
                    ({pool.distancePercent >= 0 ? '+' : ''}
                    {pool.distancePercent}%)
                  </span>
                  <span className="text-[10px] text-slate-400">
                    · {estStr}
                  </span>
                </span>
              );
            })}
          </div>
        )}
      </div>

      {/* Template 5: Slim Collapsible Intel Drawer for OI Interpretation & Pool Basis */}
      <details className="hud-intel-drawer px-3 py-1.5 text-[11px]">
        <summary className="cursor-pointer select-none flex items-center justify-between text-cyan-200/85 font-medium">
          <span>OI 結構判讀與清算池推估依據</span>
          <ChevronDown className="w-3.5 h-3.5 text-cyan-300/70" />
        </summary>
        <div className="mt-2 pt-2 border-t border-cyan-400/15 space-y-1.5 text-slate-300 leading-relaxed">
          <div>
            <span className="text-cyan-300 font-semibold mr-1.5">OI 判讀：</span>
            {oiRegime.interpretationZh}
          </div>
          {liquidityClusters.length > 0 && (
            <div className="text-[10px] text-slate-400 space-y-0.5 pt-1 border-t border-cyan-400/10">
              {liquidityClusters.map((pool) => (
                <div key={`note-${pool.id}`}>
                  • {pool.side === 'BUY_SIDE_LIQ' ? 'BSL' : 'SSL'} ${formatPrice(pool.price)}：{pool.basisLabel}
                </div>
              ))}
            </div>
          )}
        </div>
      </details>
    </div>
  );
};
