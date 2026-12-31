import React, { useMemo } from 'react';
import { Activity, ChevronDown, Layers, ShieldAlert, TrendingDown, TrendingUp } from 'lucide-react';
import { OrderFlowAnalysis, SmcOrderFlowConfluence } from '../types/market';
import { formatTaipeiTime } from '../utils/taipeiTime';

interface OrderFlowPanelProps {
  orderFlow: OrderFlowAnalysis | null | undefined;
  confluence?: SmcOrderFlowConfluence | null;
  lastPrice?: number;
}

function fmtUsdCompact(val: number): string {
  const abs = Math.abs(val);
  const sign = val < 0 ? '-' : '';
  if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(1)}K`;
  return `${sign}$${abs.toFixed(0)}`;
}

function fmtPrice(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  const abs = Math.abs(val);
  if (abs >= 1000) return val.toFixed(2);
  if (abs >= 1) return val.toFixed(4);
  return val.toPrecision(5);
}

const SETUP_LABELS: Record<OrderFlowAnalysis['setupType'], string> = {
  ABSORPTION_REVERSAL: '吸收反轉',
  LIMIT_WALL_DEFENSE: '掛單牆防守',
  INITIATIVE_BREAKOUT: '主動失衡推進',
  CVD_DIVERGENCE: 'CVD 背離',
  NONE: '中性無形態',
};

export const OrderFlowPanel: React.FC<OrderFlowPanelProps> = ({
  orderFlow,
  confluence,
  lastPrice,
}) => {
  const chartData = useMemo(() => {
    const bars = orderFlow?.bars ?? [];
    if (bars.length === 0) return null;
    const maxAbsDelta = Math.max(
      1,
      ...bars.map((b) => Math.abs(b.deltaQuote))
    );
    const cvds = bars.map((b) => b.cvdQuote);
    const minCvd = Math.min(...cvds);
    const maxCvd = Math.max(...cvds);
    const cvdSpan = Math.max(1e-6, maxCvd - minCvd);
    return { bars, maxAbsDelta, minCvd, maxCvd, cvdSpan };
  }, [orderFlow]);

  if (!orderFlow || !orderFlow.available) {
    return (
      <div className="hud-glass p-4 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
            <Activity className="w-4 h-4 text-cyan-400" />
            <span>Order Flow 訂單流</span>
          </div>
          <span className="hud-skill-pill !py-0.5 !text-[10px]">UNAVAILABLE</span>
        </div>
        <p className="text-xs text-slate-400">
          {orderFlow?.keySignalZh ?? '尚未載入此幣種的收盤主動買賣流與 L2 訂單簿資料。'}
        </p>
      </div>
    );
  }

  const biasPill =
    orderFlow.bias === 'BULLISH'
      ? 'hud-skill-pill-green'
      : orderFlow.bias === 'BEARISH'
        ? 'hud-skill-pill-rose'
        : 'hud-skill-pill';

  const biasLabel =
    orderFlow.bias === 'BULLISH'
      ? '訂單流偏多'
      : orderFlow.bias === 'BEARISH'
        ? '訂單流偏空'
        : '訂單流中性';

  const vp = orderFlow.volumeProfile;
  const maxBinVol = vp
    ? Math.max(1, ...vp.bins.map((b) => b.totalQuoteVolume))
    : 1;

  // Template 4: Tug-of-War Buy Share (0–100%) from L2 OBI (fallback to Delta%)
  const rawPressure =
    orderFlow.book.obi50bpsPct !== null
      ? orderFlow.book.obi50bpsPct
      : orderFlow.latestDeltaPct;
  const buySharePct = Math.max(12, Math.min(88, 50 + rawPressure * 0.6));
  const sellSharePct = 100 - buySharePct;

  const totalEvents =
    orderFlow.absorptionEvents.length + orderFlow.imbalanceEvents.length;

  // Build SVG coordinates for Delta bars + CVD line
  const svgW = 520;
  const svgH = 152;
  const midY = 78;
  const deltaMaxH = 54;

  return (
    <div className="hud-glass relative overflow-hidden p-4 space-y-3.5">
      <div className="cyber-scanline absolute top-0 left-0 right-0" />

      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Activity className="w-4 h-4 text-cyan-400" />
          <span className="text-sm font-bold text-slate-100 tracking-wide">
            Order Flow 訂單流
          </span>
          <span className="rounded-full bg-cyan-500/10 border border-cyan-400/25 px-2 py-0.5 text-[10px] font-mono text-cyan-300">
            獨立運算
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className={`hud-skill-pill !py-0.5 !text-[11px] ${biasPill}`}>
            {biasLabel} · {orderFlow.score}
          </span>
          <span className="hud-skill-pill !py-0.5 !text-[11px]">
            {SETUP_LABELS[orderFlow.setupType]}
          </span>
        </div>
      </div>

      {/* Confluence Slim Pill */}
      {confluence && (
        <div
          className={`rounded-full border px-3 py-1.5 text-[11px] flex items-center gap-2 ${
            confluence.status === 'ALIGNED'
              ? 'border-emerald-400/35 bg-emerald-500/10 text-emerald-200'
              : confluence.status === 'CONFLICTING'
                ? 'border-amber-400/40 bg-amber-500/10 text-amber-200'
                : 'border-cyan-400/20 bg-slate-900/50 text-slate-300'
          }`}
          title={confluence.summaryZh}
        >
          {confluence.status === 'CONFLICTING' ? (
            <ShieldAlert className="w-3.5 h-3.5 shrink-0 text-amber-400" />
          ) : confluence.orderFlowSide === 'LONG' ? (
            <TrendingUp className="w-3.5 h-3.5 shrink-0 text-emerald-400" />
          ) : (
            <TrendingDown className="w-3.5 h-3.5 shrink-0 text-cyan-400" />
          )}
          <span className="font-semibold shrink-0">
            {confluence.status === 'ALIGNED'
              ? 'SMC × 訂單流共振'
              : confluence.status === 'CONFLICTING'
                ? 'SMC × 訂單流分歧'
                : 'SMC × 訂單流對照'}
          </span>
          <span className="truncate opacity-85">{confluence.summaryZh}</span>
        </div>
      )}

      {/* Template 4: Bidirectional Buy vs Sell Energy Tug-of-War Bar */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between text-[11px] font-mono">
          <span className="text-emerald-300 font-semibold">
            買方力道 {buySharePct.toFixed(0)}%
          </span>
          <span className="text-[10px] text-slate-400 font-sans">
            {orderFlow.book.obi50bpsPct !== null ? 'L2 盤口 ±0.5% 對抗' : '主動 Delta 對抗'}
          </span>
          <span className="text-rose-300 font-semibold">
            賣方力道 {sellSharePct.toFixed(0)}%
          </span>
        </div>
        <div className="hud-tug-track flex">
          <div
            className="h-full bg-gradient-to-r from-emerald-500/75 via-emerald-400 to-cyan-300 transition-all duration-500 shadow-[0_0_12px_rgba(52,211,153,0.6)]"
            style={{ width: `${buySharePct}%` }}
          />
          <div
            className="h-full bg-gradient-to-l from-rose-500/80 via-rose-400 to-amber-400/80 transition-all duration-500 shadow-[0_0_12px_rgba(244,63,94,0.55)]"
            style={{ width: `${sellSharePct}%` }}
          />
          <div className="absolute inset-y-0 left-1/2 w-[1.5px] -translate-x-1/2 bg-white/70" />
        </div>
      </div>

      {/* Template 3: Frameless 4-Column Metric Strip */}
      <div className="hud-metric-strip">
        <div className="grid grid-cols-2 @md:grid-cols-4 hud-metric-divider">
          <div className="hud-metric-cell !py-2.5 !px-3">
            <div className="text-[10px] text-slate-400/80">收盤 Delta%</div>
            <div
              className={`mt-0.5 font-mono font-bold text-sm tabular-nums ${
                orderFlow.latestDeltaPct > 0
                  ? 'text-emerald-400'
                  : orderFlow.latestDeltaPct < 0
                    ? 'text-rose-400'
                    : 'text-slate-200'
              }`}
            >
              {orderFlow.latestDeltaPct > 0 ? '+' : ''}
              {orderFlow.latestDeltaPct.toFixed(1)}%
            </div>
            <div className="text-[10px] text-slate-500 font-mono">
              {fmtUsdCompact(orderFlow.latestDeltaQuote)}
            </div>
          </div>

          <div className="hud-metric-cell !py-2.5 !px-3" title={orderFlow.cvdDivergence}>
            <div className="text-[10px] text-slate-400/80">32-Bar CVD</div>
            <div className="mt-0.5 font-mono font-bold text-xs text-cyan-300 truncate">
              {orderFlow.cvdDivergence}
            </div>
            <div className="text-[10px] text-slate-500 font-mono">
              {fmtUsdCompact(orderFlow.cvdChangeQuote)}
            </div>
          </div>

          <div className="hud-metric-cell !py-2.5 !px-3">
            <div className="text-[10px] text-slate-400/80">主動失衡堆疊</div>
            <div className="mt-0.5 font-mono font-bold text-sm text-slate-100">
              {orderFlow.stackedInitiativeSide === 'NONE'
                ? '無堆疊'
                : `${orderFlow.stackedInitiativeSide === 'BUY' ? '連買' : '連賣'} ×${orderFlow.stackedInitiativeCount}`}
            </div>
            <div className="text-[10px] text-slate-500 font-mono">
              吸 {orderFlow.absorptionEvents.length} / 失 {orderFlow.imbalanceEvents.length}
            </div>
          </div>

          <div className="hud-metric-cell !py-2.5 !px-3">
            <div className="text-[10px] text-slate-400/80">L2 盤口 OBI</div>
            <div
              className={`mt-0.5 font-mono font-bold text-sm tabular-nums ${
                orderFlow.book.bookBias === 'BID_HEAVY'
                  ? 'text-emerald-400'
                  : orderFlow.book.bookBias === 'ASK_HEAVY'
                    ? 'text-rose-400'
                    : 'text-slate-300'
              }`}
            >
              {orderFlow.book.obi50bpsPct !== null
                ? `${orderFlow.book.obi50bpsPct > 0 ? '+' : ''}${orderFlow.book.obi50bpsPct.toFixed(1)}%`
                : 'N/A'}
            </div>
            <div className="text-[10px] text-slate-500">
              {orderFlow.book.bookBias === 'BID_HEAVY'
                ? '買盤承接強'
                : orderFlow.book.bookBias === 'ASK_HEAVY'
                  ? '賣盤壓制強'
                  : orderFlow.book.available
                    ? '買賣均衡'
                    : '無深度'}
            </div>
          </div>
        </div>
      </div>

      {/* Multi-Column Horizontal Grid: Left = Delta+CVD Chart, Right = Volume Profile + L2 Whale Walls */}
      <div className="pt-3 border-t border-cyan-400/15 grid grid-cols-1 @3xl:grid-cols-12 gap-5 items-start">
        {/* Left Column: Delta Histogram + CVD Curve */}
        {chartData && (
          <div className="@3xl:col-span-6 space-y-1.5 min-w-0">
            <div className="flex items-center justify-between text-xs text-slate-300">
              <span className="font-medium">Delta 柱狀 ＋ CVD 曲線（近 {chartData.bars.length} 根）</span>
              <span className="font-mono text-cyan-300">青線: CVD</span>
            </div>
            <svg
              viewBox={`0 0 ${svgW} ${svgH}`}
              className="w-full h-40 select-none"
              role="img"
              aria-label="Order Flow Delta and CVD Chart"
            >
              <line
                x1={8}
                y1={midY}
                x2={svgW - 8}
                y2={midY}
                stroke="rgba(0,240,255,0.22)"
                strokeDasharray="3 3"
              />
              {chartData.bars.map((b, idx) => {
                const slotW = (svgW - 16) / Math.max(1, chartData.bars.length);
                const barW = Math.max(2, slotW - 2);
                const x = 8 + idx * slotW + 1;
                const h = (Math.abs(b.deltaQuote) / chartData.maxAbsDelta) * deltaMaxH;
                const y = b.deltaQuote >= 0 ? midY - h : midY;
                return (
                  <rect
                    key={b.openTime}
                    x={x}
                    y={y}
                    width={barW}
                    height={Math.max(1, h)}
                    rx={1.5}
                    fill={b.deltaQuote >= 0 ? 'rgba(16,185,129,0.78)' : 'rgba(244,63,94,0.78)'}
                  >
                    <title>
                      {`${formatTaipeiTime(b.openTime)} | Delta: ${fmtUsdCompact(b.deltaQuote)} (${b.deltaPct.toFixed(1)}%) | CVD: ${fmtUsdCompact(b.cvdQuote)}`}
                    </title>
                  </rect>
                );
              })}
              <polyline
                fill="none"
                stroke="#00f0ff"
                strokeWidth={2}
                points={chartData.bars
                  .map((b, idx) => {
                    const slotW = (svgW - 16) / Math.max(1, chartData.bars.length);
                    const x = 8 + idx * slotW + slotW / 2;
                    const norm = (b.cvdQuote - chartData.minCvd) / chartData.cvdSpan;
                    const y = svgH - 12 - norm * (svgH - 24);
                    return `${x.toFixed(1)},${y.toFixed(1)}`;
                  })
                  .join(' ')}
              />
            </svg>
          </div>
        )}

        {/* Right Column: Horizontal Volume Profile (POC / VAH / VAL) + L2 Whale Walls */}
        <div className={`${chartData ? '@3xl:col-span-6' : '@3xl:col-span-12'} space-y-3 min-w-0`}>
          {vp && (
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-1.5 text-slate-200 font-medium">
                  <Layers className="w-3.5 h-3.5 text-amber-400" />
                  <span>Volume Profile（{vp.windowBars} 根）</span>
                </div>
                <div className="flex items-center gap-2.5 font-mono text-[11px]">
                  <span className="text-amber-300">POC {fmtPrice(vp.poc)}</span>
                  <span className="text-emerald-300">VAH {fmtPrice(vp.vah)}</span>
                  <span className="text-rose-300">VAL {fmtPrice(vp.val)}</span>
                </div>
              </div>
              <div className="space-y-1">
                {[...vp.bins].reverse().map((bin, idx) => {
                  const totalPct = Math.max(2, (bin.totalQuoteVolume / maxBinVol) * 100);
                  const buyRatio =
                    bin.totalQuoteVolume > 0
                      ? (bin.buyQuoteVolume / bin.totalQuoteVolume) * 100
                      : 50;
                  const isPriceHere =
                    typeof lastPrice === 'number' &&
                    lastPrice >= bin.priceLow &&
                    lastPrice <= bin.priceHigh;
                  return (
                    <div
                      key={`${bin.priceLow}-${idx}`}
                      className={`flex items-center gap-2 text-[11px] font-mono ${
                        bin.isPoc ? 'text-amber-300 font-semibold' : 'text-slate-300'
                      }`}
                    >
                      <span className="w-18 text-right shrink-0">
                        {fmtPrice(bin.priceMid)}
                      </span>
                      <div className="flex-1 h-2.5 rounded-full bg-slate-900/90 overflow-hidden relative">
                        <div
                          className="h-full flex"
                          style={{
                            width: `${totalPct}%`,
                            opacity: bin.inValueArea ? 0.95 : 0.45,
                          }}
                        >
                          <div
                            className="h-full bg-emerald-400/85"
                            style={{ width: `${buyRatio}%` }}
                          />
                          <div
                            className="h-full bg-rose-400/85"
                            style={{ width: `${100 - buyRatio}%` }}
                          />
                        </div>
                      </div>
                      <span className="w-12 shrink-0 text-right">
                        {bin.isPoc ? 'POC' : isPriceHere ? '◀現價' : `${bin.volumeSharePct.toFixed(0)}%`}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Frameless L2 Whale Walls Strip */}
          <div className="pt-2.5 border-t border-cyan-400/15 grid grid-cols-2 divide-x divide-cyan-400/15 text-xs font-mono">
            <div className="pr-3">
              <div className="text-[11px] font-sans text-slate-400">下方買牆 Bid Wall</div>
              <div className="mt-0.5 text-emerald-300 font-semibold truncate">
                {orderFlow.book.available && orderFlow.book.nearestBidWall
                  ? `${fmtPrice(orderFlow.book.nearestBidWall.price)} (${fmtUsdCompact(orderFlow.book.nearestBidWall.notionalUsd)})`
                  : '無顯著大單'}
              </div>
            </div>
            <div className="pl-3">
              <div className="text-[11px] font-sans text-slate-400">上方賣牆 Ask Wall</div>
              <div className="mt-0.5 text-rose-300 font-semibold truncate">
                {orderFlow.book.available && orderFlow.book.nearestAskWall
                  ? `${fmtPrice(orderFlow.book.nearestAskWall.price)} (${fmtUsdCompact(orderFlow.book.nearestAskWall.notionalUsd)})`
                  : '無顯著大單'}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Template 5: Slim Intel Drawer for Absorption/Imbalance Events & Data Disclosure */}
      <details className="hud-intel-drawer px-3 py-1.5 text-[11px]">
        <summary className="cursor-pointer select-none flex items-center justify-between text-cyan-200/85 font-medium">
          <span>
            吸收與失衡事件（{totalEvents} 筆）· 資料說明
          </span>
          <ChevronDown className="w-3.5 h-3.5 text-cyan-300/70" />
        </summary>
        <div className="mt-2 pt-2 border-t border-cyan-400/15 space-y-2">
          {totalEvents === 0 ? (
            <div className="text-slate-500">近 12 根無顯著放量吸收／失衡事件</div>
          ) : (
            <ul className="space-y-1 text-slate-300">
              {orderFlow.absorptionEvents.slice(0, 2).map((ev) => (
                <li key={`abs-${ev.openTime}`} className="leading-snug">
                  <span
                    className={
                      ev.side === 'BUYER_ABSORPTION'
                        ? 'text-emerald-400 font-semibold mr-1'
                        : 'text-rose-400 font-semibold mr-1'
                    }
                  >
                    [{formatTaipeiTime(ev.openTime)}]
                  </span>
                  {ev.descriptionZh}
                </li>
              ))}
              {orderFlow.imbalanceEvents.slice(0, 2).map((ev) => (
                <li key={`imb-${ev.openTime}`} className="leading-snug">
                  <span
                    className={
                      ev.side === 'AGGRESSIVE_BUY'
                        ? 'text-cyan-400 font-semibold mr-1'
                        : 'text-amber-400 font-semibold mr-1'
                    }
                  >
                    [{formatTaipeiTime(ev.openTime)}]
                  </span>
                  {ev.descriptionZh}
                </li>
              ))}
            </ul>
          )}
          <div className="text-[10px] text-slate-500 border-t border-cyan-400/10 pt-1.5">
            {orderFlow.dataDisclosureZh}
          </div>
        </div>
      </details>
    </div>
  );
};

