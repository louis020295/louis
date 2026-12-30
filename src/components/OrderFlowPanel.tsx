import React, { useMemo } from 'react';
import { Activity, Layers, ShieldAlert, TrendingDown, TrendingUp } from 'lucide-react';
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
  NONE: '中性無明顯形態',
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
      <div className="apple-subcard rounded-2xl border border-slate-800/80 p-4 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
            <Activity className="w-4 h-4 text-sky-400" />
            <span>Order Flow 獨立訂單流面板</span>
          </div>
          <span className="rounded-full border border-slate-700 bg-slate-800/70 px-2 py-0.5 text-[11px] text-slate-400">
            UNAVAILABLE
          </span>
        </div>
        <p className="text-xs text-slate-400">
          {orderFlow?.keySignalZh ?? '尚未載入此幣種的收盤主動買賣流與 L2 訂單簿資料。'}
        </p>
      </div>
    );
  }

  const biasColor =
    orderFlow.bias === 'BULLISH'
      ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
      : orderFlow.bias === 'BEARISH'
        ? 'border-rose-500/40 bg-rose-500/15 text-rose-300'
        : 'border-slate-600/60 bg-slate-800/70 text-slate-300';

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

  // Build SVG coordinates for Delta bars + CVD line
  const svgW = 520;
  const svgH = 160;
  const midY = 82;
  const deltaMaxH = 56;

  return (
    <div className="cyber-glass relative overflow-hidden rounded-2xl border border-sky-400/35 p-4 space-y-3.5 shadow-[0_0_24px_-10px_rgba(56,189,248,0.35)]">
      <div className="cyber-scanline absolute top-0 left-0 right-0" />
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Activity className="w-4 h-4 text-sky-400" />
          <span className="text-sm font-semibold text-slate-100">
            Order Flow 獨立訂單流面板
          </span>
          <span className="rounded-md bg-sky-500/10 border border-sky-500/25 px-1.5 py-0.5 text-[10px] font-mono text-sky-300">
            與 SMC 獨立運算
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className={`rounded-full border px-2.5 py-0.5 text-xs font-semibold ${biasColor}`}>
            {biasLabel} · {orderFlow.score} 分
          </span>
          <span className="rounded-full border border-slate-700 bg-slate-900/70 px-2 py-0.5 text-[11px] text-slate-300">
            {SETUP_LABELS[orderFlow.setupType]}
          </span>
        </div>
      </div>

      {/* SMC <-> Order Flow Confluence Strip */}
      {confluence && (
        <div
          className={`rounded-xl border px-3 py-2 text-xs flex items-start gap-2 ${
            confluence.status === 'ALIGNED'
              ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-200'
              : confluence.status === 'CONFLICTING'
                ? 'border-amber-500/40 bg-amber-500/10 text-amber-200'
                : 'border-slate-700/70 bg-slate-900/50 text-slate-300'
          }`}
        >
          {confluence.status === 'CONFLICTING' ? (
            <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" />
          ) : confluence.orderFlowSide === 'LONG' ? (
            <TrendingUp className="w-4 h-4 shrink-0 mt-0.5 text-emerald-400" />
          ) : (
            <TrendingDown className="w-4 h-4 shrink-0 mt-0.5 text-sky-400" />
          )}
          <div>
            <span className="font-semibold mr-1.5">
              {confluence.status === 'ALIGNED'
                ? 'SMC × Order Flow 同向共振：'
                : confluence.status === 'CONFLICTING'
                  ? 'SMC × Order Flow 訊號分歧：'
                  : 'SMC × Order Flow 互補對照：'}
            </span>
            <span>{confluence.summaryZh}</span>
          </div>
        </div>
      )}

      {/* Key Metrics Strip */}
      <div className="grid grid-cols-2 @md:grid-cols-4 gap-2 text-xs">
        <div className="rounded-xl bg-slate-900/60 border border-slate-800/80 p-2.5">
          <div className="text-[10px] text-slate-400">最新收盤 Delta%</div>
          <div
            className={`mt-0.5 font-mono font-semibold text-sm ${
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
        <div className="rounded-xl bg-slate-900/60 border border-slate-800/80 p-2.5">
          <div className="text-[10px] text-slate-400">32-Bar CVD 狀態</div>
          <div className="mt-0.5 font-mono font-semibold text-xs text-sky-300 truncate">
            {orderFlow.cvdDivergence}
          </div>
          <div className="text-[10px] text-slate-500 font-mono">
            累計 {fmtUsdCompact(orderFlow.cvdChangeQuote)}
          </div>
        </div>
        <div className="rounded-xl bg-slate-900/60 border border-slate-800/80 p-2.5">
          <div className="text-[10px] text-slate-400">連續主動失衡</div>
          <div className="mt-0.5 font-mono font-semibold text-sm text-slate-100">
            {orderFlow.stackedInitiativeSide === 'NONE'
              ? '無堆疊'
              : `${orderFlow.stackedInitiativeSide === 'BUY' ? '連買' : '連賣'} ×${orderFlow.stackedInitiativeCount}`}
          </div>
          <div className="text-[10px] text-slate-500">
            吸收 {orderFlow.absorptionEvents.length} / 失衡 {orderFlow.imbalanceEvents.length}
          </div>
        </div>
        <div className="rounded-xl bg-slate-900/60 border border-slate-800/80 p-2.5">
          <div className="text-[10px] text-slate-400">L2 盤口壓力 (±0.5%)</div>
          <div
            className={`mt-0.5 font-mono font-semibold text-sm ${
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
                  : '無即時深度'}
          </div>
        </div>
      </div>

      {/* Pure-SVG Delta Histogram + CVD Curve */}
      {chartData && (
        <div className="rounded-xl bg-slate-950/70 border border-slate-800/80 p-3">
          <div className="flex items-center justify-between text-[11px] text-slate-400 mb-1.5">
            <span>單根主動買賣 Delta 柱狀圖 ＋ CVD 累計曲線（近 {chartData.bars.length} 根收盤）</span>
            <span className="font-mono text-sky-300">藍線: CVD</span>
          </div>
          <svg
            viewBox={`0 0 ${svgW} ${svgH}`}
            className="w-full h-36 select-none"
            role="img"
            aria-label="Order Flow Delta and CVD Chart"
          >
            <line
              x1={8}
              y1={midY}
              x2={svgW - 8}
              y2={midY}
              stroke="rgba(148,163,184,0.28)"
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
                  rx={1}
                  fill={b.deltaQuote >= 0 ? 'rgba(16,185,129,0.72)' : 'rgba(244,63,94,0.72)'}
                >
                  <title>
                    {`${formatTaipeiTime(b.openTime)} | Delta: ${fmtUsdCompact(b.deltaQuote)} (${b.deltaPct.toFixed(1)}%) | CVD: ${fmtUsdCompact(b.cvdQuote)}`}
                  </title>
                </rect>
              );
            })}
            <polyline
              fill="none"
              stroke="#38bdf8"
              strokeWidth={1.8}
              points={chartData.bars
                .map((b, idx) => {
                  const slotW = (svgW - 16) / Math.max(1, chartData.bars.length);
                  const x = 8 + idx * slotW + slotW / 2;
                  const norm = (b.cvdQuote - chartData.minCvd) / chartData.cvdSpan;
                  const y = svgH - 14 - norm * (svgH - 28);
                  return `${x.toFixed(1)},${y.toFixed(1)}`;
                })
                .join(' ')}
            />
          </svg>
        </div>
      )}

      {/* Horizontal Volume Profile (POC / VAH / VAL) */}
      {vp && (
        <div className="rounded-xl bg-slate-950/70 border border-slate-800/80 p-3 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <div className="flex items-center gap-1.5 text-slate-300 font-medium">
              <Layers className="w-3.5 h-3.5 text-amber-400" />
              <span>可見區間 Volume Profile（{vp.windowBars} 根）</span>
            </div>
            <div className="flex items-center gap-2 font-mono text-[10px]">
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
                  className={`flex items-center gap-2 text-[10px] font-mono ${
                    bin.isPoc ? 'text-amber-300 font-semibold' : 'text-slate-400'
                  }`}
                >
                  <span className="w-16 text-right shrink-0">
                    {fmtPrice(bin.priceMid)}
                  </span>
                  <div className="flex-1 h-2.5 rounded bg-slate-900 overflow-hidden relative">
                    <div
                      className="h-full flex"
                      style={{
                        width: `${totalPct}%`,
                        opacity: bin.inValueArea ? 0.95 : 0.45,
                      }}
                    >
                      <div
                        className="h-full bg-emerald-500/80"
                        style={{ width: `${buyRatio}%` }}
                      />
                      <div
                        className="h-full bg-rose-500/80"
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

      {/* L2 Walls + Absorption / Imbalance Events */}
      <div className="grid grid-cols-1 @md:grid-cols-2 gap-2.5 text-xs">
        <div className="rounded-xl bg-slate-900/60 border border-slate-800/80 p-2.5 space-y-1.5">
          <div className="text-[11px] font-semibold text-slate-300">
            L2 盤口巨鯨掛單牆
          </div>
          {orderFlow.book.available ? (
            <div className="space-y-1 text-[11px] font-mono">
              <div className="flex justify-between text-emerald-300">
                <span>下方買牆 (Bid Wall)</span>
                <span>
                  {orderFlow.book.nearestBidWall
                    ? `${fmtPrice(orderFlow.book.nearestBidWall.price)} (${fmtUsdCompact(orderFlow.book.nearestBidWall.notionalUsd)})`
                    : '無顯著大單'}
                </span>
              </div>
              <div className="flex justify-between text-rose-300">
                <span>上方賣牆 (Ask Wall)</span>
                <span>
                  {orderFlow.book.nearestAskWall
                    ? `${fmtPrice(orderFlow.book.nearestAskWall.price)} (${fmtUsdCompact(orderFlow.book.nearestAskWall.notionalUsd)})`
                    : '無顯著大單'}
                </span>
              </div>
            </div>
          ) : (
            <div className="text-[11px] text-slate-500">無即時深度快照</div>
          )}
        </div>

        <div className="rounded-xl bg-slate-900/60 border border-slate-800/80 p-2.5 space-y-1.5">
          <div className="text-[11px] font-semibold text-slate-300">
            近期吸收與失衡事件
          </div>
          {orderFlow.absorptionEvents.length === 0 &&
          orderFlow.imbalanceEvents.length === 0 ? (
            <div className="text-[11px] text-slate-500">近 12 根無顯著放量吸收／失衡事件</div>
          ) : (
            <ul className="space-y-1 text-[11px] text-slate-300">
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
                        ? 'text-sky-400 font-semibold mr-1'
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
        </div>
      </div>

      <div className="text-[10px] text-slate-500 border-t border-slate-800/70 pt-2">
        {orderFlow.dataDisclosureZh}
      </div>
    </div>
  );
};
