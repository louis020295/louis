import React from 'react';
import { BookOpen, ChevronDown, Layers } from 'lucide-react';
import { MarketMicrostructureAnalysis } from '../types/market.ts';

interface MicrostructureCardProps {
  data: MarketMicrostructureAnalysis | null | undefined;
}

function formatUsdCompact(val: number | null): string {
  if (val === null || !Number.isFinite(val)) return 'N/A';
  const abs = Math.abs(val);
  const sign = val < 0 ? '-' : '';
  if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(1)}K`;
  return `${sign}$${abs.toFixed(0)}`;
}

function formatPriceShort(p: number | null): string {
  if (p === null || !Number.isFinite(p)) return 'N/A';
  if (p >= 1000) return p.toFixed(1);
  if (p >= 10) return p.toFixed(3);
  if (p >= 1) return p.toFixed(4);
  return p.toPrecision(4);
}

export const MicrostructureCard: React.FC<MicrostructureCardProps> = ({
  data,
}) => {
  if (!data) return null;

  const { spotPerpBasis, orderbook } = data;

  const basisColorClass =
    spotPerpBasis.regime === 'SPOT_LED_HEALTHY'
      ? 'text-emerald-400'
      : spotPerpBasis.regime === 'PERP_OVERHEATED_PREMIUM'
        ? 'text-rose-400'
        : spotPerpBasis.regime === 'PERP_DISCOUNT_FEAR'
          ? 'text-amber-300'
          : 'text-slate-200';

  const basisPillClass =
    spotPerpBasis.regime === 'SPOT_LED_HEALTHY'
      ? 'hud-skill-pill-green'
      : spotPerpBasis.regime === 'PERP_OVERHEATED_PREMIUM'
        ? 'hud-skill-pill-rose'
        : spotPerpBasis.regime === 'PERP_DISCOUNT_FEAR'
          ? 'hud-skill-pill-amber'
          : '';

  const bidDepth50 = orderbook.bidDepth50bpsUsd ?? 0;
  const askDepth50 = orderbook.askDepth50bpsUsd ?? 0;
  const totalDepth50 = bidDepth50 + askDepth50;
  const bidShare50 =
    totalDepth50 > 0 ? Math.min(95, Math.max(5, (bidDepth50 / totalDepth50) * 100)) : 50;

  return (
    <div
      id="microstructure-panel"
      className="@container hud-glass p-4 space-y-3.5 overflow-hidden"
    >
      <div className="cyber-scanline absolute top-0 left-0 right-0" />

      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs min-w-0">
          <Layers className="h-3.5 w-3.5 text-cyan-400 shrink-0" />
          <h4 className="font-bold text-slate-100 tracking-wide truncate">
            期現基差 &amp; 盤口微結構 ({data.symbol})
          </h4>
        </div>
        <span className="hud-skill-pill hud-skill-pill-on !py-0.5 !text-[10px] font-mono tabular-nums shrink-0">
          {orderbook.status === 'READY' && orderbook.spreadBps !== null
            ? `盤口價差 ${orderbook.spreadBps.toFixed(2)} bps`
            : '即時深度狀態'}
        </span>
      </div>

      {/* Main Frameless 2-Column Split */}
      <div className="grid grid-cols-1 gap-4 @3xl:grid-cols-2">
        {/* Column 1: Spot vs Perp Basis & Volume Ratio */}
        <div className="min-w-0 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-bold text-slate-200">
              1. 現貨 vs 合約基差結構
            </span>
            <span
              className={`hud-skill-pill !py-0.5 !text-[10px] shrink-0 ${basisPillClass}`}
              title={spotPerpBasis.interpretationZh}
            >
              {spotPerpBasis.regimeLabelZh}
            </span>
          </div>

          {spotPerpBasis.status === 'READY' ? (
            <div className="hud-metric-strip">
              <div className="grid grid-cols-1 @sm:grid-cols-3 hud-metric-divider font-mono tabular-nums text-xs">
                <div
                  className="hud-metric-cell !py-2.5 !px-3 min-w-0"
                  title={spotPerpBasis.interpretationZh}
                >
                  <div className="font-sans text-[10px] text-slate-400/80 truncate">
                    期現基差 Basis
                  </div>
                  <div className={`mt-0.5 text-sm font-extrabold truncate ${basisColorClass}`}>
                    {spotPerpBasis.basisPct !== null
                      ? `${spotPerpBasis.basisPct >= 0 ? '+' : ''}${spotPerpBasis.basisPct.toFixed(3)}%`
                      : 'N/A'}
                  </div>
                  <div className="text-[10px] text-slate-500 truncate">
                    {spotPerpBasis.basisBps !== null
                      ? `${spotPerpBasis.basisBps >= 0 ? '+' : ''}${spotPerpBasis.basisBps.toFixed(1)} bps`
                      : '—'}
                  </div>
                </div>

                <div className="hud-metric-cell !py-2.5 !px-3 min-w-0">
                  <div className="font-sans text-[10px] text-slate-400/80 truncate">
                    合約 / 現貨量比
                  </div>
                  <div
                    className={`mt-0.5 text-sm font-extrabold truncate ${
                      spotPerpBasis.perpToSpotVolumeRatio !== null &&
                      spotPerpBasis.perpToSpotVolumeRatio >= 6
                        ? 'text-amber-300'
                        : spotPerpBasis.perpToSpotVolumeRatio !== null &&
                            spotPerpBasis.perpToSpotVolumeRatio <= 2.2
                          ? 'text-emerald-400'
                          : 'text-slate-100'
                    }`}
                  >
                    {spotPerpBasis.perpToSpotVolumeRatio !== null
                      ? `${spotPerpBasis.perpToSpotVolumeRatio.toFixed(2)}x`
                      : 'N/A'}
                  </div>
                  <div className="text-[10px] text-slate-500 truncate">
                    現貨 {formatUsdCompact(spotPerpBasis.spotQuoteVolume24h)}
                  </div>
                </div>

                <div className="hud-metric-cell !py-2.5 !px-3 min-w-0">
                  <div className="font-sans text-[10px] text-slate-400/80 truncate">
                    現貨 ({spotPerpBasis.spotSymbol})
                  </div>
                  <div className="mt-0.5 text-sm font-extrabold text-slate-100 truncate">
                    {formatPriceShort(spotPerpBasis.spotPrice)}
                  </div>
                  <div className="text-[10px] text-slate-500 truncate">
                    合約 {formatPriceShort(spotPerpBasis.perpPrice)}
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <div className="text-xs text-slate-400 py-2 break-words">
              {spotPerpBasis.interpretationZh}
            </div>
          )}
        </div>

        {/* Column 2: Orderbook Depth OBI & Frameless Whale Walls */}
        <div className="min-w-0 space-y-2.5 @3xl:border-l @3xl:border-cyan-400/15 @3xl:pl-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="inline-flex items-center gap-1.5 font-bold text-slate-200 min-w-0">
              <BookOpen className="h-3.5 w-3.5 text-amber-400 shrink-0" />
              <span className="truncate">2. 盤口掛單失衡 (OBI) 與巨鯨牆</span>
            </span>
            <span
              className={`hud-skill-pill !py-0.5 !text-[10px] shrink-0 ${
                (orderbook.obi50bpsPct ?? 0) >= 10
                  ? 'hud-skill-pill-green'
                  : (orderbook.obi50bpsPct ?? 0) <= -10
                    ? 'hud-skill-pill-rose'
                    : ''
              }`}
              title={orderbook.interpretationZh}
            >
              {orderbook.imbalanceLabelZh}
            </span>
          </div>

          {orderbook.status === 'READY' ? (
            <>
              {/* Template 4: Bidirectional OBI Energy Tug-of-War Bar (±0.5% depth) */}
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 font-mono text-[11px] tabular-nums">
                  <span className="text-emerald-300 font-semibold">
                    買盤 ±0.5%: {formatUsdCompact(orderbook.bidDepth50bpsUsd)}
                  </span>
                  <span className="font-bold text-cyan-200">
                    OBI{' '}
                    {orderbook.obi50bpsPct !== null
                      ? `${orderbook.obi50bpsPct >= 0 ? '+' : ''}${orderbook.obi50bpsPct.toFixed(1)}%`
                      : 'N/A'}
                  </span>
                  <span className="text-rose-300 font-semibold">
                    賣盤 ±0.5%: {formatUsdCompact(orderbook.askDepth50bpsUsd)}
                  </span>
                </div>
                <div className="hud-tug-track flex">
                  <div
                    className="h-full bg-gradient-to-r from-emerald-500/80 via-emerald-400 to-cyan-300 transition-all duration-500 shadow-[0_0_12px_rgba(52,211,153,0.55)]"
                    style={{ width: `${bidShare50.toFixed(1)}%` }}
                  />
                  <div
                    className="h-full bg-gradient-to-l from-rose-500/80 via-rose-400 to-amber-400/80 transition-all duration-500 shadow-[0_0_12px_rgba(244,63,94,0.5)]"
                    style={{ width: `${(100 - bidShare50).toFixed(1)}%` }}
                  />
                  <div className="absolute inset-y-0 left-1/2 w-[1.5px] -translate-x-1/2 bg-white/70" />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 font-mono text-[10px] tabular-nums text-slate-400">
                  <span>±1.0% 買盤 {formatUsdCompact(orderbook.bidDepth100bpsUsd)}</span>
                  <span>
                    ±1.0% OBI{' '}
                    {orderbook.obi100bpsPct !== null
                      ? `${orderbook.obi100bpsPct >= 0 ? '+' : ''}${orderbook.obi100bpsPct.toFixed(1)}%`
                      : 'N/A'}
                  </span>
                  <span>±1.0% 賣盤 {formatUsdCompact(orderbook.askDepth100bpsUsd)}</span>
                </div>
              </div>

              {/* Template 3: Frameless 2-Column Whale Walls Strip */}
              <div className="hud-metric-strip">
                <div className="grid grid-cols-1 @lg:grid-cols-2 hud-metric-divider font-mono tabular-nums text-[11px]">
                  <div className="hud-metric-cell !py-2 !px-3 space-y-1 min-w-0">
                    <div className="font-sans text-[10px] font-semibold text-emerald-300">
                      下方買單牆 (支撐)
                    </div>
                    {orderbook.bidWalls.length > 0 ? (
                      orderbook.bidWalls.slice(0, 2).map((w, idx) => (
                        <div
                          key={`bw-${idx}`}
                          className="flex items-center justify-between gap-2 text-[11px] min-w-0"
                        >
                          <span className="text-slate-200 truncate">
                            {formatPriceShort(w.price)}{' '}
                            <span className="text-slate-400">
                              ({w.distancePct.toFixed(2)}%)
                            </span>
                          </span>
                          <span className="font-bold text-emerald-400 shrink-0">
                            {formatUsdCompact(w.notionalUsd)}
                          </span>
                        </div>
                      ))
                    ) : (
                      <div className="font-sans text-[10px] text-slate-500">
                        ±2.5% 內無顯著買牆
                      </div>
                    )}
                  </div>

                  <div className="hud-metric-cell !py-2 !px-3 space-y-1 min-w-0">
                    <div className="font-sans text-[10px] font-semibold text-rose-300">
                      上方賣單牆 (反壓)
                    </div>
                    {orderbook.askWalls.length > 0 ? (
                      orderbook.askWalls.slice(0, 2).map((w, idx) => (
                        <div
                          key={`aw-${idx}`}
                          className="flex items-center justify-between gap-2 text-[11px] min-w-0"
                        >
                          <span className="text-slate-200 truncate">
                            {formatPriceShort(w.price)}{' '}
                            <span className="text-slate-400">
                              (+{w.distancePct.toFixed(2)}%)
                            </span>
                          </span>
                          <span className="font-bold text-rose-400 shrink-0">
                            {formatUsdCompact(w.notionalUsd)}
                          </span>
                        </div>
                      ))
                    ) : (
                      <div className="font-sans text-[10px] text-slate-500">
                        ±2.5% 內無顯著賣牆
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </>
          ) : (
            <div className="py-2 text-xs text-slate-400 break-words">
              {orderbook.interpretationZh}
            </div>
          )}
        </div>
      </div>

      {/* Template 3: Frameless Slippage Simulation Strip */}
      {orderbook.status === 'READY' && orderbook.slippageTiers.length > 0 && (
        <div className="pt-2.5 border-t border-cyan-400/15 space-y-2">
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="font-semibold text-slate-200">
              市價單即時深度滑點預估 (Orderbook Walk)
            </span>
            <span className="font-mono text-[10px] text-slate-400">
              {orderbook.slippageTiers.length} 檔規模模擬
            </span>
          </div>
          <div className="hud-metric-strip">
            <div className="grid grid-cols-1 @lg:grid-cols-3 hud-metric-divider font-mono tabular-nums text-xs">
              {orderbook.slippageTiers.map((tier) => (
                <div
                  key={tier.notionalUsd}
                  className="hud-metric-cell !py-2 !px-3 flex items-center justify-between gap-2 min-w-0"
                >
                  <span className="font-bold text-slate-200 shrink-0">
                    {formatUsdCompact(tier.notionalUsd)}
                  </span>
                  <div className="flex items-center gap-2.5 shrink-0 text-[11px]">
                    <span
                      className={
                        (tier.buySlippageBps ?? 0) >= 15
                          ? 'text-rose-400 font-bold'
                          : 'text-emerald-300 font-semibold'
                      }
                    >
                      買 {tier.buySlippageBps !== null ? `${tier.buySlippageBps.toFixed(1)}bp` : 'N/A'}
                      {!tier.buyDepthCovered ? '+' : ''}
                    </span>
                    <span
                      className={
                        (tier.sellSlippageBps ?? 0) >= 15
                          ? 'text-rose-400 font-bold'
                          : 'text-cyan-300 font-semibold'
                      }
                    >
                      賣 {tier.sellSlippageBps !== null ? `${tier.sellSlippageBps.toFixed(1)}bp` : 'N/A'}
                      {!tier.sellDepthCovered ? '+' : ''}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Template 5: Slim Collapsible Intel Drawer for Basis & Orderbook Interpretations */}
      <details className="hud-intel-drawer px-3 py-1.5 text-[11px]">
        <summary className="cursor-pointer select-none flex items-center justify-between text-cyan-200/85 font-medium">
          <span>微結構判讀說明（期現基差 · 盤口深度）</span>
          <ChevronDown className="w-3.5 h-3.5 text-cyan-300/70" />
        </summary>
        <div className="mt-2 pt-2 border-t border-cyan-400/15 space-y-1.5 text-slate-300 leading-relaxed">
          <div>
            <span className="text-cyan-300 font-semibold mr-1.5">基差判讀：</span>
            {spotPerpBasis.interpretationZh}
          </div>
          <div>
            <span className="text-amber-300 font-semibold mr-1.5">盤口判讀：</span>
            {orderbook.interpretationZh}
          </div>
        </div>
      </details>
    </div>
  );
};
