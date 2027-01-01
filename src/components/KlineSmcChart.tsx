import React, { useEffect, useMemo, useRef, useState } from 'react';
import { RotateCcw, Ruler } from 'lucide-react';
import {
  IctAnalysis,
  IfvgAnalysis,
  KeyLevelsAndSessionAnalysis,
  Kline,
  LiquidityPoolLevel,
  SmcAnalysisResult,
  Timeframe,
} from '../types/market.ts';
import { TAIPEI_TIME_ZONE } from '../utils/taipeiTime.ts';

interface KlineSmcChartProps {
  symbol: string;
  timeframe: Timeframe;
  klines: Kline[];
  smcAnalysis?: SmcAnalysisResult | null;
  ifvgAnalysis?: IfvgAnalysis | null;
  ictAnalysis?: IctAnalysis | null;
  liquidityPools?: LiquidityPoolLevel[];
  keyLevels?: KeyLevelsAndSessionAnalysis | null;
  compact?: boolean;
  titleOverride?: string;
}

const shortTaipeiFmt = new Intl.DateTimeFormat('zh-TW', {
  timeZone: TAIPEI_TIME_ZONE,
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function formatShortTime(tsMs: number): string {
  const d = new Date(tsMs);
  if (!Number.isFinite(d.getTime())) return '';
  return shortTaipeiFmt.format(d);
}

/** Estimate pill width in px for monospace/CJK mixed SVG labels */
function estimateTagWidth(text: string, fontSize: number): number {
  let units = 0;
  for (let i = 0; i < text.length; i++) {
    units += text.charCodeAt(i) > 255 ? 1.05 : 0.62;
  }
  return Math.ceil(units * fontSize) + 16;
}

type PlacedTagBox = { x: number; y: number; w: number };

function tagsOverlapX(a: PlacedTagBox, b: PlacedTagBox): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x;
}

function tagsCollide(a: PlacedTagBox, b: PlacedTagBox, minGap: number): boolean {
  return tagsOverlapX(a, b) && Math.abs(a.y - b.y) < minGap;
}

/** Place labels in price order, then sweep again so every overlapping pill is at least one line apart. */
function resolveTagYs(
  tags: Array<{ x: number; w: number; anchorY: number }>,
  minY: number,
  maxY: number,
  minGap: number
): number[] {
  const gap = Math.max(18, minGap);
  const order = tags
    .map((tag, index) => ({ tag, index }))
    .sort((a, b) => a.tag.anchorY - b.tag.anchorY || a.index - b.index);
  const placed: Array<PlacedTagBox & { index: number }> = [];
  const ys = new Array<number>(tags.length);

  for (const item of order) {
    let y = Math.max(minY, Math.min(maxY, item.tag.anchorY));
    for (let iter = 0; iter < 64; iter++) {
      const conflict = placed.find((box) =>
        tagsCollide(box, { x: item.tag.x, y, w: item.tag.w }, gap)
      );
      if (!conflict) break;
      const down = conflict.y + gap;
      const up = conflict.y - gap;
      if (down <= maxY) y = down;
      else if (up >= minY) y = up;
      else break;
    }
    ys[item.index] = y;
    placed.push({ x: item.tag.x, y, w: item.tag.w, index: item.index });
  }

  for (let pass = 0; pass < 8; pass++) {
    let moved = false;
    for (let i = 0; i < tags.length; i++) {
      for (let j = i + 1; j < tags.length; j++) {
        const a = { x: tags[i].x, y: ys[i], w: tags[i].w };
        const b = { x: tags[j].x, y: ys[j], w: tags[j].w };
        if (!tagsCollide(a, b, gap)) continue;
        if (ys[j] >= ys[i]) {
          const next = Math.min(maxY, ys[i] + gap);
          if (next !== ys[j]) {
            ys[j] = next;
            moved = true;
          }
        } else {
          const next = Math.max(minY, ys[j] + gap);
          if (next !== ys[i]) {
            ys[i] = next;
            moved = true;
          }
        }
      }
    }
    if (!moved) break;
  }
  return ys;
}

export const KlineSmcChart: React.FC<KlineSmcChartProps> = ({
  symbol,
  timeframe,
  klines,
  smcAnalysis,
  ifvgAnalysis = null,
  ictAnalysis = null,
  liquidityPools = [],
  keyLevels = null,
  compact = false,
  titleOverride,
}) => {
  const defaultVisible = compact ? 42 : 64;
  const [visibleCount, setVisibleCount] = useState<number>(defaultVisible);
  const [panFromEnd, setPanFromEnd] = useState<number>(0);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [showLiquidityPools, setShowLiquidityPools] = useState<boolean>(true);
  const [showKeyLevels, setShowKeyLevels] = useState<boolean>(true);
  const [rulerMode, setRulerMode] = useState<boolean>(false);
  const [rulerStart, setRulerStart] = useState<{
    index: number;
    price: number;
  } | null>(null);
  const [rulerEnd, setRulerEnd] = useState<{
    index: number;
    price: number;
  } | null>(null);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [chartSize, setChartSize] = useState<{ width: number; height: number }>({
    width: compact ? 640 : 1120,
    height: compact ? 340 : 600,
  });

  const dragStateRef = useRef<{
    active: boolean;
    startX: number;
    startPan: number;
    moved: boolean;
  }>({ active: false, startX: 0, startPan: 0, moved: false });

  useEffect(() => {
    setVisibleCount(defaultVisible);
    setPanFromEnd(0);
    setHoverIdx(null);
    setRulerStart(null);
    setRulerEnd(null);
    dragStateRef.current = { active: false, startX: 0, startPan: 0, moved: false };
  }, [symbol, timeframe, compact, defaultVisible]);

  // Dynamically match SVG coordinate space 1:1 to container pixels (eliminates side whitespace & font shrinking)
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 120 && rect.height > 120) {
        setChartSize((prev) => {
          const nextW = Math.round(rect.width);
          const nextH = Math.round(rect.height);
          if (Math.abs(prev.width - nextW) <= 2 && Math.abs(prev.height - nextH) <= 2) {
            return prev;
          }
          return { width: nextW, height: nextH };
        });
      }
    };
    updateSize();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(updateSize);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', updateSize);
    return () => window.removeEventListener('resize', updateSize);
  }, [compact]);

  const totalKlines = klines.length;

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const onNativeWheel = (e: WheelEvent) => {
      if (totalKlines <= 15) return;
      e.preventDefault();
      const delta = e.deltaY > 0 ? 6 : -6;
      setVisibleCount((prev) =>
        Math.max(15, Math.min(totalKlines, prev + delta))
      );
    };
    svg.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => svg.removeEventListener('wheel', onNativeWheel);
  }, [totalKlines]);

  const clampedVisibleCount = Math.min(
    Math.max(15, visibleCount),
    Math.max(15, totalKlines)
  );
  const maxPan = Math.max(0, totalKlines - clampedVisibleCount);
  const clampedPan = Math.min(Math.max(0, panFromEnd), maxPan);

  const visibleKlines = useMemo(() => {
    if (totalKlines === 0) return [];
    const endIdx = totalKlines - clampedPan;
    const startIdx = Math.max(0, endIdx - clampedVisibleCount);
    return klines.slice(startIdx, endIdx);
  }, [klines, totalKlines, clampedPan, clampedVisibleCount]);

  if (visibleKlines.length === 0) {
    return (
      <div className="hud-glass flex h-64 items-center justify-center p-6 text-sm text-slate-400">
        無可用 K 線資料（禁止繪製虛構走勢）
      </div>
    );
  }

  const width = Math.max(360, chartSize.width);
  const height = Math.max(compact ? 300 : 540, chartSize.height);
  const padTop = 24;
  const padBottom = 34;
  const padLeft = 8;
  const padRight = compact ? 78 : 94;

  const plotWidth = Math.max(120, width - padLeft - padRight);
  const plotHeight = Math.max(120, height - padTop - padBottom);

  const axisFontSize = compact ? 11 : 12.5;
  const tagFontSize = compact ? 10.5 : 12;
  const tagHeight = compact ? 18 : 21;
  const minTagGap = tagHeight + 4;

  const poolPrices =
    showLiquidityPools && liquidityPools.length > 0
      ? liquidityPools.map((p) => p.price)
      : [];
  const rawMinLow = Math.min(...visibleKlines.map((k) => k.low));
  const rawMaxHigh = Math.max(...visibleKlines.map((k) => k.high));
  const spanPad = Math.max((rawMaxHigh - rawMinLow) * 0.06, rawMaxHigh * 0.001);
  // Only expand bounds softly if a liquidity pool is close (within 15% of range)
  const nearPools = poolPrices.filter(
    (p) => p >= rawMinLow - spanPad * 3 && p <= rawMaxHigh + spanPad * 3
  );
  const minLow =
    nearPools.length > 0
      ? Math.min(rawMinLow, ...nearPools) - spanPad * 0.45
      : rawMinLow - spanPad * 0.45;
  const maxHigh =
    nearPools.length > 0
      ? Math.max(rawMaxHigh, ...nearPools) + spanPad * 0.45
      : rawMaxHigh + spanPad * 0.45;

  const priceRange = Math.max(maxHigh - minLow, maxHigh * 0.001, 1e-6);

  const priceToY = (price: number) => {
    const ratio = (price - minLow) / priceRange;
    return padTop + plotHeight - ratio * plotHeight;
  };

  const yToPrice = (y: number) => {
    const clampedY = Math.min(padTop + plotHeight, Math.max(padTop, y));
    const ratio = (padTop + plotHeight - clampedY) / plotHeight;
    return minLow + ratio * priceRange;
  };

  const stepX = plotWidth / visibleKlines.length;
  const candleWidth = Math.max(3.5, Math.min(18, stepX * 0.68));

  const formatPrice = (p: number) => {
    if (p >= 1000) return p.toFixed(1);
    if (p >= 10) return p.toFixed(3);
    if (p >= 1) return p.toFixed(4);
    return p.toPrecision(4);
  };

  const gridPrices = [
    maxHigh,
    minLow + priceRange * 0.8,
    minLow + priceRange * 0.6,
    minLow + priceRange * 0.4,
    minLow + priceRange * 0.2,
    minLow,
  ];

  // Bottom time axis ticks (evenly spaced, ~6-8 ticks)
  const timeTickCount = compact ? 5 : 8;
  const timeTickStep = Math.max(1, Math.floor(visibleKlines.length / timeTickCount));
  const timeTicks: Array<{ idx: number; x: number; label: string }> = [];
  for (let i = 0; i < visibleKlines.length; i += timeTickStep) {
    const x = padLeft + i * stepX + stepX / 2;
    if (x < padLeft + 36 || x > width - padRight - 36) continue;
    timeTicks.push({
      idx: i,
      x,
      label: formatShortTime(visibleKlines[i].openTime),
    });
  }

  const bosOrMss = smcAnalysis?.bosOrMss;
  const fvg = smcAnalysis?.fvg;
  const orderBlock = smcAnalysis?.orderBlock;
  const liquiditySweep = smcAnalysis?.liquiditySweep;

  const latestKline = visibleKlines[visibleKlines.length - 1];
  const activeKline =
    hoverIdx !== null && hoverIdx >= 0 && hoverIdx < visibleKlines.length
      ? visibleKlines[hoverIdx]
      : latestKline;

  const activeBarPct =
    activeKline && activeKline.open > 0
      ? ((activeKline.close - activeKline.open) / activeKline.open) * 100
      : 0;
  const activeTakerBuyPct =
    activeKline &&
    typeof activeKline.takerBuyQuoteVolume === 'number' &&
    activeKline.quoteVolume > 0
      ? (activeKline.takerBuyQuoteVolume / activeKline.quoteVolume) * 100
      : null;

  const pointerToSvg = (clientX: number, clientY: number) => {
    const svg = svgRef.current;
    if (!svg) return null;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const x = ((clientX - rect.left) / rect.width) * width;
    const y = ((clientY - rect.top) / rect.height) * height;
    const rawIdx = Math.floor((x - padLeft) / stepX);
    const idx = Math.max(0, Math.min(visibleKlines.length - 1, rawIdx));
    return { x, y, idx, price: yToPrice(y) };
  };

  const handlePointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (rulerMode) {
      const pt = pointerToSvg(e.clientX, e.clientY);
      if (!pt) return;
      if (!rulerStart || (rulerStart && rulerEnd)) {
        setRulerStart({ index: pt.idx, price: pt.price });
        setRulerEnd(null);
      } else {
        setRulerEnd({ index: pt.idx, price: pt.price });
      }
      return;
    }
    dragStateRef.current = {
      active: true,
      startX: e.clientX,
      startPan: clampedPan,
      moved: false,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const pt = pointerToSvg(e.clientX, e.clientY);
    if (pt) {
      setHoverIdx(pt.idx);
    }
    if (dragStateRef.current.active && !rulerMode && svgRef.current) {
      const dx = e.clientX - dragStateRef.current.startX;
      if (Math.abs(dx) > 4) {
        dragStateRef.current.moved = true;
      }
      const rectWidth = svgRef.current.getBoundingClientRect().width || width;
      const barsPerPx = clampedVisibleCount / Math.max(100, rectWidth * 0.85);
      const barShift = Math.round(dx * barsPerPx);
      setPanFromEnd(Math.max(0, Math.min(maxPan, dragStateRef.current.startPan + barShift)));
    }
  };

  const handlePointerUpOrLeave = () => {
    dragStateRef.current.active = false;
  };

  const rulerActiveEnd =
    rulerEnd ??
    (rulerMode && rulerStart && hoverIdx !== null
      ? { index: hoverIdx, price: visibleKlines[hoverIdx]?.close ?? rulerStart.price }
      : null);

  const isDefaultView =
    clampedPan === 0 && clampedVisibleCount === defaultVisible;

  // Anti-overlap: collect every pill first, then nudge any pair closer than one text line.
  const minTagY = padTop + tagHeight / 2 + 2;
  const maxTagY = padTop + plotHeight - tagHeight / 2 - 2;
  const minTagGapPx = Math.max(18, minTagGap);
  type PendingTag = {
    key: string;
    text: string;
    anchorY: number;
    lane: 'left' | 'center' | 'right';
    color: string;
    borderColor?: string;
    bgColor?: string;
    x: number;
    w: number;
  };
  const pendingTags: PendingTag[] = [];

  const renderPillTag = (opts: {
    key: string;
    text: string;
    anchorY: number;
    lane: 'left' | 'center' | 'right';
    color: string;
    borderColor?: string;
    bgColor?: string;
  }) => {
    const w = estimateTagWidth(opts.text, tagFontSize);
    const x =
      opts.lane === 'left'
        ? padLeft + 8
        : opts.lane === 'center'
          ? Math.max(padLeft + 10, padLeft + plotWidth * 0.32)
          : Math.max(padLeft + 10, width - padRight - w - 8);
    pendingTags.push({ ...opts, x, w });
    return null;
  };

  // Collect all overlay tag descriptors so they render crisply ABOVE candles and lines
  const overlayTags: React.ReactNode[] = [];

  if (orderBlock?.detected && orderBlock.high !== null && orderBlock.low !== null) {
    const obTopY = Math.min(priceToY(orderBlock.high), priceToY(orderBlock.low));
    overlayTags.push(
      renderPillTag({
        key: 'tag-ob',
        text: `${orderBlock.direction} OB [${formatPrice(orderBlock.low)}–${formatPrice(orderBlock.high)}]`,
        anchorY: obTopY + tagHeight / 2 + 2,
        lane: 'left',
        color: orderBlock.direction === 'BULL' ? '#6ee7b7' : '#fda4af',
      })
    );
  }

  if (fvg?.detected && fvg.top !== null && fvg.bottom !== null) {
    const fvgTopY = Math.min(priceToY(fvg.top), priceToY(fvg.bottom));
    overlayTags.push(
      renderPillTag({
        key: 'tag-fvg',
        text: `${fvg.direction} FVG ${fvg.mitigated ? '(已回補)' : '(未回補)'}`,
        anchorY: fvgTopY - tagHeight / 2 - 2,
        lane: 'center',
        color: '#60a5fa',
      })
    );
  }

  (ifvgAnalysis?.activeZones ?? smcAnalysis?.ifvgAnalysis?.activeZones ?? [])
    .slice(0, 2)
    .forEach((iz, idx) => {
      const topY = Math.min(priceToY(iz.high), priceToY(iz.low));
      const isBull = iz.direction === 'BULL_IFVG';
      overlayTags.push(
        renderPillTag({
          key: `tag-ifvg-${iz.originTime}-${idx}`,
          text: `${isBull ? 'BULL IFVG' : 'BEAR IFVG'} [${formatPrice(iz.low)}–${formatPrice(iz.high)}]`,
          anchorY: topY - tagHeight / 2 - 2,
          lane: 'center',
          color: isBull ? '#d8b4fe' : '#fdba74',
        })
      );
    });

  const resolvedIct = ictAnalysis ?? smcAnalysis?.ictAnalysis ?? null;
  const inRange = (p: number | null | undefined): p is number =>
    typeof p === 'number' && Number.isFinite(p) && p >= minLow && p <= maxHigh;

  if (resolvedIct?.available) {
    resolvedIct.breakerBlocks.slice(0, 2).forEach((brk, idx) => {
      const topY = Math.min(priceToY(brk.high), priceToY(brk.low));
      const isBull = brk.direction === 'BULL_BREAKER';
      overlayTags.push(
        renderPillTag({
          key: `tag-ict-brk-${brk.originTime}-${idx}`,
          text: `${isBull ? 'ICT BULL BRK' : 'ICT BEAR BRK'} [${formatPrice(brk.low)}–${formatPrice(brk.high)}]`,
          anchorY: topY - tagHeight / 2 - 2,
          lane: 'center',
          color: isBull ? '#5eead4' : '#fde047',
        })
      );
    });
    if (inRange(resolvedIct.midnightOpen)) {
      overlayTags.push(
        renderPillTag({
          key: 'tag-ict-mo',
          text: `ICT Midnight Open ${formatPrice(resolvedIct.midnightOpen)}`,
          anchorY: priceToY(resolvedIct.midnightOpen) - tagHeight / 2 - 2,
          lane: 'left',
          color: '#7dd3fc',
        })
      );
    }
    if (resolvedIct.asianRange && inRange(resolvedIct.asianRange.high)) {
      overlayTags.push(
        renderPillTag({
          key: 'tag-asia-h',
          text: `ASIA H ${formatPrice(resolvedIct.asianRange.high)}`,
          anchorY: priceToY(resolvedIct.asianRange.high) - tagHeight / 2 - 2,
          lane: 'right',
          color: '#fcd34d',
        })
      );
    }
    if (resolvedIct.asianRange && inRange(resolvedIct.asianRange.low)) {
      overlayTags.push(
        renderPillTag({
          key: 'tag-asia-l',
          text: `ASIA L ${formatPrice(resolvedIct.asianRange.low)}`,
          anchorY: priceToY(resolvedIct.asianRange.low) + tagHeight / 2 + 2,
          lane: 'right',
          color: '#fcd34d',
        })
      );
    }
  }

  if (bosOrMss?.detected && bosOrMss.brokenLevel !== null && inRange(bosOrMss.brokenLevel)) {
    overlayTags.push(
      renderPillTag({
        key: 'tag-bos-mss',
        text: `${bosOrMss.type} @ ${formatPrice(bosOrMss.brokenLevel)}`,
        anchorY: priceToY(bosOrMss.brokenLevel) - tagHeight / 2 - 2,
        lane: 'left',
        color: '#fcd34d',
      })
    );
  }

  if (liquiditySweep?.detected && liquiditySweep.sweptLevel !== null && inRange(liquiditySweep.sweptLevel)) {
    overlayTags.push(
      renderPillTag({
        key: 'tag-sweep',
        text: `Sweep (${liquiditySweep.side}) @ ${formatPrice(liquiditySweep.sweptLevel)}`,
        anchorY: priceToY(liquiditySweep.sweptLevel) - tagHeight / 2 - 2,
        lane: 'right',
        color: '#38bdf8',
      })
    );
  }

  if (showLiquidityPools) {
    liquidityPools.forEach((pool) => {
      if (pool.price < minLow || pool.price > maxHigh) return;
      const isBuySide = pool.side === 'BUY_SIDE_LIQ';
      overlayTags.push(
        renderPillTag({
          key: `tag-pool-${pool.id}`,
          text: `${isBuySide ? 'BSL 清算池' : 'SSL 清算池'} @ ${formatPrice(pool.price)}`,
          anchorY: priceToY(pool.price) - tagHeight / 2 - 2,
          lane: 'right',
          color: isBuySide ? '#fbbf24' : '#c084fc',
        })
      );
    });
  }

  const keyLevelColorMap: Record<string, string> = {
    PDH: '#fb7185',
    PDL: '#34d399',
    DAILY_OPEN: '#38bdf8',
    WEEKLY_OPEN: '#a78bfa',
    VWAP: '#fbbf24',
  };

  if (showKeyLevels && keyLevels) {
    keyLevels.anchors.forEach((anchor) => {
      if (anchor.price < minLow || anchor.price > maxHigh) return;
      const strokeCol = keyLevelColorMap[anchor.key] ?? '#cbd5e1';
      overlayTags.push(
        renderPillTag({
          key: `tag-anchor-${anchor.key}`,
          text: `${anchor.shortLabel} ${formatPrice(anchor.price)}`,
          anchorY: priceToY(anchor.price) - tagHeight / 2 - 2,
          lane: 'left',
          color: strokeCol,
        })
      );
    });
  }

  const resolvedTagYs = resolveTagYs(pendingTags, minTagY, maxTagY, minTagGapPx);
  pendingTags.forEach((tag, index) => {
    const cy = resolvedTagYs[index];
    overlayTags.push(
      <g key={tag.key} pointerEvents="none">
        <rect
          x={tag.x}
          y={cy - tagHeight / 2}
          width={tag.w}
          height={tagHeight}
          rx={5}
          fill={tag.bgColor ?? 'rgba(6, 11, 20, 0.90)'}
          stroke={tag.borderColor ?? tag.color}
          strokeOpacity={0.65}
          strokeWidth={1}
        />
        <text
          x={tag.x + 8}
          y={cy + tagFontSize * 0.35}
          fill={tag.color}
          fontSize={tagFontSize}
          fontWeight={600}
          fontFamily="SF Mono, JetBrains Mono, monospace"
        >
          {tag.text}
        </text>
      </g>
    );
  });

  return (
    <div className="hud-glass p-3.5 sm:p-4 space-y-2.5 w-full min-w-0">
      {/* Top Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs sm:text-sm text-[var(--apple-text-secondary)]">
        <div className="flex flex-wrap items-center gap-2 tabular-nums">
          <span className="font-bold text-slate-100 tracking-wide">
            {titleOverride ?? `${symbol} · ${timeframe} 互動結構圖`}
          </span>
          {smcAnalysis && !compact && (
            <>
              <span aria-hidden="true" className="text-slate-600">·</span>
              <span className="text-xs text-slate-300">已收盤 {smcAnalysis.confirmedKlineCount} 根</span>
              {smcAnalysis.atr14 !== null && (
                <>
                  <span aria-hidden="true" className="text-slate-600">·</span>
                  <span className="text-xs font-mono text-cyan-300/90">
                    ATR(14): {smcAnalysis.atr14} ({smcAnalysis.atrPercent}%)
                  </span>
                </>
              )}
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <button
            type="button"
            onClick={() => {
              setRulerMode((v) => !v);
              setRulerStart(null);
              setRulerEnd(null);
            }}
            className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 cursor-pointer transition-colors ${
              rulerMode
                ? 'border-amber-400/70 bg-amber-500/20 text-amber-200 font-semibold'
                : 'border-cyan-400/20 bg-slate-900/70 text-slate-300 hover:text-slate-100 hover:border-cyan-400/45'
            }`}
            title="啟用測距尺：點擊圖上兩點計算價格幅與 K 線根數"
          >
            <Ruler className="h-3.5 w-3.5" />
            <span>{rulerMode ? '測距中 (點兩點)' : '測距尺'}</span>
          </button>
          {liquidityPools.length > 0 && (
            <button
              type="button"
              onClick={() => setShowLiquidityPools((v) => !v)}
              className={`rounded-full border px-2.5 py-1 cursor-pointer transition-colors ${
                showLiquidityPools
                  ? 'border-cyan-400/60 bg-cyan-500/15 text-cyan-200'
                  : 'border-slate-700 bg-slate-900/70 text-slate-400'
              }`}
            >
              清算池 {showLiquidityPools ? '開' : '關'}
            </button>
          )}
          {keyLevels && keyLevels.anchors.length > 0 && (
            <button
              type="button"
              onClick={() => setShowKeyLevels((v) => !v)}
              className={`rounded-full border px-2.5 py-1 cursor-pointer transition-colors ${
                showKeyLevels
                  ? 'border-violet-400/60 bg-violet-500/15 text-violet-200'
                  : 'border-slate-700 bg-slate-900/70 text-slate-400'
              }`}
              title="切換顯示前日高低點 (PDH/PDL)、日/週線開盤價與日內 VWAP"
            >
              關鍵位/VWAP {showKeyLevels ? '開' : '關'}
            </button>
          )}
          {!isDefaultView && (
            <button
              type="button"
              onClick={() => {
                setVisibleCount(defaultVisible);
                setPanFromEnd(0);
              }}
              className="inline-flex items-center gap-1 rounded-full border border-cyan-400/25 bg-slate-900/70 px-2.5 py-1 text-slate-200 hover:text-white cursor-pointer"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>重置視角</span>
            </button>
          )}
        </div>
      </div>

      {/* Live Crosshair OHLCV + Taker Buy HUD */}
      {activeKline && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-cyan-400/15 bg-slate-950/80 px-3 py-1.5 text-xs font-mono tabular-nums text-slate-200">
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-slate-400">
              {formatShortTime(activeKline.openTime)} 台北
            </span>
            <span>O:{formatPrice(activeKline.open)}</span>
            <span>H:{formatPrice(activeKline.high)}</span>
            <span>L:{formatPrice(activeKline.low)}</span>
            <span
              className={
                activeBarPct >= 0
                  ? 'text-emerald-400 font-bold'
                  : 'text-rose-400 font-bold'
              }
            >
              C:{formatPrice(activeKline.close)} ({activeBarPct >= 0 ? '+' : ''}
              {activeBarPct.toFixed(2)}%)
            </span>
            {activeTakerBuyPct !== null && (
              <span
                className={
                  activeTakerBuyPct >= 52
                    ? 'text-emerald-300 font-semibold'
                    : activeTakerBuyPct <= 48
                      ? 'text-rose-300 font-semibold'
                      : 'text-slate-300'
                }
              >
                Taker買:{activeTakerBuyPct.toFixed(0)}%
              </span>
            )}
          </div>
          {!compact && (
            <span className="font-sans text-[11px] text-slate-400">
              滾輪縮放 ({visibleKlines.length} 根) · 拖曳平移 · 懸停十字線
            </span>
          )}
        </div>
      )}

      {/* Full-Width Edge-to-Edge Interactive SVG Canvas */}
      <div
        ref={containerRef}
        className={`relative w-full overflow-hidden rounded-xl bg-[#070b14] border border-cyan-400/15 ${
          compact ? 'h-[340px]' : 'h-[580px] sm:h-[620px] xl:h-[640px] min-h-[60vh]'
        }`}
      >
        <svg
          ref={svgRef}
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          className={`block h-full w-full select-none ${
            rulerMode ? 'cursor-crosshair' : 'cursor-grab active:cursor-grabbing'
          }`}
          role="img"
          aria-label={`${symbol} ${timeframe} 互動 K 線與 SMC/ICT 結構圖`}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUpOrLeave}
          onPointerLeave={() => {
            handlePointerUpOrLeave();
            setHoverIdx(null);
          }}
        >
          {/* Subtle Right Price Axis Divider */}
          <line
            x1={width - padRight}
            y1={padTop}
            x2={width - padRight}
            y2={padTop + plotHeight}
            stroke="rgba(148, 163, 184, 0.16)"
            strokeWidth={1}
          />

          {/* Horizontal Price Grid + Enlarged Right Price Axis */}
          {gridPrices.map((gp, idx) => {
            const y = priceToY(gp);
            return (
              <g key={idx}>
                <line
                  x1={padLeft}
                  y1={y}
                  x2={width - padRight}
                  y2={y}
                  stroke="rgba(148, 163, 184, 0.14)"
                  strokeDasharray="3 4"
                  strokeWidth={1}
                />
                <text
                  x={width - padRight + 8}
                  y={y + axisFontSize * 0.35}
                  fill="#cbd5e1"
                  fontSize={axisFontSize}
                  fontWeight={600}
                  fontFamily="SF Mono, JetBrains Mono, monospace"
                >
                  {formatPrice(gp)}
                </text>
              </g>
            );
          })}

          {/* Bottom Time Axis Ticks */}
          {timeTicks.map((tk) => (
            <g key={`tick-${tk.idx}`}>
              <line
                x1={tk.x}
                y1={padTop + plotHeight}
                x2={tk.x}
                y2={padTop + plotHeight + 5}
                stroke="rgba(148, 163, 184, 0.35)"
                strokeWidth={1}
              />
              <text
                x={tk.x}
                y={height - 10}
                textAnchor="middle"
                fill="#94a3b8"
                fontSize={compact ? 10.5 : 11.5}
                fontFamily="SF Mono, JetBrains Mono, monospace"
              >
                {tk.label}
              </text>
            </g>
          ))}

          {/* Order Block Zone */}
          {orderBlock?.detected &&
            orderBlock.high !== null &&
            orderBlock.low !== null && (
              <rect
                x={padLeft}
                y={Math.min(priceToY(orderBlock.high), priceToY(orderBlock.low))}
                width={plotWidth}
                height={Math.max(
                  4,
                  Math.abs(priceToY(orderBlock.low) - priceToY(orderBlock.high))
                )}
                fill={
                  orderBlock.direction === 'BULL'
                    ? 'rgba(16, 185, 129, 0.14)'
                    : 'rgba(244, 63, 94, 0.14)'
                }
                stroke={
                  orderBlock.direction === 'BULL'
                    ? 'rgba(16, 185, 129, 0.55)'
                    : 'rgba(244, 63, 94, 0.55)'
                }
                strokeWidth={1}
              />
            )}

          {/* Fair Value Gap (FVG) Zone */}
          {fvg?.detected && fvg.top !== null && fvg.bottom !== null && (
            <rect
              x={padLeft + plotWidth * 0.25}
              y={Math.min(priceToY(fvg.top), priceToY(fvg.bottom))}
              width={plotWidth * 0.75}
              height={Math.max(
                4,
                Math.abs(priceToY(fvg.bottom) - priceToY(fvg.top))
              )}
              fill="rgba(10, 132, 255, 0.16)"
              stroke="rgba(59, 130, 246, 0.65)"
              strokeDasharray="4 3"
              strokeWidth={1}
            />
          )}

          {/* Inverse Fair Value Gap (IFVG) Active Zones */}
          {(ifvgAnalysis?.activeZones ?? smcAnalysis?.ifvgAnalysis?.activeZones ?? [])
            .slice(0, 2)
            .map((iz, idx) => {
              const topY = Math.min(priceToY(iz.high), priceToY(iz.low));
              const rectH = Math.max(
                4,
                Math.abs(priceToY(iz.low) - priceToY(iz.high))
              );
              const isBull = iz.direction === 'BULL_IFVG';
              return (
                <rect
                  key={`ifvg-${iz.originTime}-${idx}`}
                  x={padLeft + plotWidth * 0.35}
                  y={topY}
                  width={plotWidth * 0.65}
                  height={rectH}
                  fill={
                    isBull
                      ? 'rgba(168, 85, 247, 0.18)'
                      : 'rgba(249, 115, 22, 0.18)'
                  }
                  stroke={
                    isBull
                      ? 'rgba(192, 132, 252, 0.8)'
                      : 'rgba(251, 146, 60, 0.8)'
                  }
                  strokeDasharray="4 2"
                  strokeWidth={1.1}
                />
              );
            })}

          {/* ICT Breaker Blocks & Asian Range / Midnight Open Lines */}
          {resolvedIct?.available && (
            <g>
              {resolvedIct.breakerBlocks.slice(0, 2).map((brk, idx) => {
                const topY = Math.min(priceToY(brk.high), priceToY(brk.low));
                const rectH = Math.max(4, Math.abs(priceToY(brk.low) - priceToY(brk.high)));
                const isBull = brk.direction === 'BULL_BREAKER';
                return (
                  <rect
                    key={`ict-brk-${brk.originTime}-${idx}`}
                    x={padLeft + plotWidth * 0.42}
                    y={topY}
                    width={plotWidth * 0.58}
                    height={rectH}
                    fill={isBull ? 'rgba(20, 184, 166, 0.15)' : 'rgba(234, 179, 8, 0.15)'}
                    stroke={isBull ? 'rgba(45, 212, 191, 0.8)' : 'rgba(250, 204, 21, 0.8)'}
                    strokeDasharray="3 3"
                    strokeWidth={1.1}
                  />
                );
              })}
              {inRange(resolvedIct.midnightOpen) && (
                <line
                  x1={padLeft}
                  y1={priceToY(resolvedIct.midnightOpen)}
                  x2={padLeft + plotWidth}
                  y2={priceToY(resolvedIct.midnightOpen)}
                  stroke="rgba(56, 189, 248, 0.65)"
                  strokeWidth={1.1}
                  strokeDasharray="3 3"
                />
              )}
              {resolvedIct.asianRange && inRange(resolvedIct.asianRange.high) && (
                <line
                  x1={padLeft}
                  y1={priceToY(resolvedIct.asianRange.high)}
                  x2={padLeft + plotWidth}
                  y2={priceToY(resolvedIct.asianRange.high)}
                  stroke="rgba(251, 191, 36, 0.55)"
                  strokeWidth={1.1}
                  strokeDasharray="5 3"
                />
              )}
              {resolvedIct.asianRange && inRange(resolvedIct.asianRange.low) && (
                <line
                  x1={padLeft}
                  y1={priceToY(resolvedIct.asianRange.low)}
                  x2={padLeft + plotWidth}
                  y2={priceToY(resolvedIct.asianRange.low)}
                  stroke="rgba(251, 191, 36, 0.55)"
                  strokeWidth={1.1}
                  strokeDasharray="5 3"
                />
              )}
            </g>
          )}

          {/* BOS / MSS Structural Level Line */}
          {bosOrMss?.detected && bosOrMss.brokenLevel !== null && inRange(bosOrMss.brokenLevel) && (
            <line
              x1={padLeft}
              y1={priceToY(bosOrMss.brokenLevel)}
              x2={width - padRight}
              y2={priceToY(bosOrMss.brokenLevel)}
              stroke="#f59e0b"
              strokeDasharray="6 3"
              strokeWidth={1.4}
            />
          )}

          {/* Liquidity Sweep Level Line */}
          {liquiditySweep?.detected && liquiditySweep.sweptLevel !== null && inRange(liquiditySweep.sweptLevel) && (
            <line
              x1={padLeft}
              y1={priceToY(liquiditySweep.sweptLevel)}
              x2={width - padRight}
              y2={priceToY(liquiditySweep.sweptLevel)}
              stroke="#38bdf8"
              strokeDasharray="3 2"
              strokeWidth={1.2}
            />
          )}

          {/* Optional Estimated Liquidation Pool Lines */}
          {showLiquidityPools &&
            liquidityPools.map((pool) => {
              if (pool.price < minLow || pool.price > maxHigh) return null;
              const py = priceToY(pool.price);
              const isBuySide = pool.side === 'BUY_SIDE_LIQ';
              return (
                <line
                  key={pool.id}
                  x1={padLeft}
                  y1={py}
                  x2={width - padRight}
                  y2={py}
                  stroke={isBuySide ? 'rgba(251, 191, 36, 0.78)' : 'rgba(192, 132, 252, 0.78)'}
                  strokeDasharray="5 4"
                  strokeWidth={1.2}
                />
              );
            })}

          {/* Optional Key Level Anchors (PDH / PDL / DO / WO / VWAP) Lines */}
          {showKeyLevels &&
            keyLevels &&
            keyLevels.anchors.map((anchor) => {
              if (anchor.price < minLow || anchor.price > maxHigh) return null;
              const ay = priceToY(anchor.price);
              const strokeCol = keyLevelColorMap[anchor.key] ?? '#cbd5e1';
              return (
                <line
                  key={anchor.key}
                  x1={padLeft}
                  y1={ay}
                  x2={width - padRight}
                  y2={ay}
                  stroke={strokeCol}
                  strokeOpacity={anchor.key === 'VWAP' ? 0.9 : 0.7}
                  strokeDasharray={anchor.key === 'VWAP' ? undefined : '6 4'}
                  strokeWidth={anchor.key === 'VWAP' ? 1.5 : 1.1}
                />
              );
            })}

          {/* Candlesticks */}
          {visibleKlines.map((k, index) => {
            const centerX = padLeft + index * stepX + stepX / 2;
            const isBull = k.close >= k.open;
            const color = !k.isClosed
              ? '#94a3b8'
              : isBull
                ? '#10b981'
                : '#f43f5e';
            const highY = priceToY(k.high);
            const lowY = priceToY(k.low);
            const openY = priceToY(k.open);
            const closeY = priceToY(k.close);
            const bodyTop = Math.min(openY, closeY);
            const bodyHeight = Math.max(2, Math.abs(closeY - openY));

            return (
              <g key={k.openTime} opacity={k.isClosed ? 1 : 0.5}>
                <line
                  x1={centerX}
                  y1={highY}
                  x2={centerX}
                  y2={lowY}
                  stroke={color}
                  strokeWidth={1.5}
                />
                <rect
                  x={centerX - candleWidth / 2}
                  y={bodyTop}
                  width={candleWidth}
                  height={bodyHeight}
                  rx={1}
                  fill={color}
                  stroke={!k.isClosed ? '#e2e8f0' : 'none'}
                  strokeDasharray={!k.isClosed ? '2 1' : undefined}
                />
              </g>
            );
          })}

          {/* Latest Close Price Badge on Right Axis */}
          {latestKline && (() => {
            const ly = priceToY(latestKline.close);
            const isBull = latestKline.close >= latestKline.open;
            return (
              <g pointerEvents="none">
                <line
                  x1={padLeft}
                  y1={ly}
                  x2={width - padRight}
                  y2={ly}
                  stroke={isBull ? 'rgba(16, 185, 129, 0.45)' : 'rgba(244, 63, 94, 0.45)'}
                  strokeDasharray="2 3"
                  strokeWidth={1}
                />
                <rect
                  x={width - padRight + 2}
                  y={ly - 10}
                  width={padRight - 6}
                  height={20}
                  rx={4}
                  fill={isBull ? '#059669' : '#e11d48'}
                />
                <text
                  x={width - padRight + 8}
                  y={ly + 4}
                  fill="#ffffff"
                  fontSize={axisFontSize}
                  fontWeight={700}
                  fontFamily="SF Mono, JetBrains Mono, monospace"
                >
                  {formatPrice(latestKline.close)}
                </text>
              </g>
            );
          })()}

          {/* Crisp Anti-Overlap Pill Labels (rendered above candles & lines) */}
          {overlayTags}

          {/* Ruler Measurement Overlay */}
          {rulerStart && rulerActiveEnd && (() => {
            const x1 = padLeft + rulerStart.index * stepX + stepX / 2;
            const x2 = padLeft + rulerActiveEnd.index * stepX + stepX / 2;
            const y1 = priceToY(rulerStart.price);
            const y2 = priceToY(rulerActiveEnd.price);
            const pctDiff =
              rulerStart.price > 0
                ? ((rulerActiveEnd.price - rulerStart.price) /
                    rulerStart.price) *
                  100
                : 0;
            const barDiff = Math.abs(rulerActiveEnd.index - rulerStart.index);
            const rulerLabel = `${pctDiff >= 0 ? '+' : ''}${pctDiff.toFixed(2)}% (${barDiff}根)`;
            const rw = estimateTagWidth(rulerLabel, tagFontSize);
            const rx = Math.min(width - padRight - rw - 8, Math.max(padLeft + 8, (x1 + x2) / 2 - rw / 2));
            const ry = Math.max(padTop + 4, Math.min(y1, y2) - tagHeight - 6);
            return (
              <g pointerEvents="none">
                <rect
                  x={Math.min(x1, x2)}
                  y={Math.min(y1, y2)}
                  width={Math.max(4, Math.abs(x2 - x1))}
                  height={Math.max(4, Math.abs(y2 - y1))}
                  fill={
                    pctDiff >= 0
                      ? 'rgba(16, 185, 129, 0.16)'
                      : 'rgba(244, 63, 94, 0.16)'
                  }
                  stroke={pctDiff >= 0 ? '#10b981' : '#f43f5e'}
                  strokeDasharray="3 2"
                  strokeWidth={1.3}
                />
                <line
                  x1={x1}
                  y1={y1}
                  x2={x2}
                  y2={y2}
                  stroke="#f8fafc"
                  strokeWidth={1.2}
                />
                <rect
                  x={rx}
                  y={ry}
                  width={rw}
                  height={tagHeight}
                  rx={5}
                  fill="rgba(6, 11, 20, 0.92)"
                  stroke={pctDiff >= 0 ? '#10b981' : '#f43f5e'}
                  strokeWidth={1}
                />
                <text
                  x={rx + 8}
                  y={ry + tagHeight / 2 + tagFontSize * 0.35}
                  fill="#f8fafc"
                  fontSize={tagFontSize}
                  fontWeight={700}
                  fontFamily="SF Mono, JetBrains Mono, monospace"
                >
                  {rulerLabel}
                </text>
              </g>
            );
          })()}

          {/* Interactive Crosshair */}
          {hoverIdx !== null && visibleKlines[hoverIdx] && (
            <g pointerEvents="none">
              <line
                x1={padLeft + hoverIdx * stepX + stepX / 2}
                y1={padTop}
                x2={padLeft + hoverIdx * stepX + stepX / 2}
                y2={padTop + plotHeight}
                stroke="rgba(0, 240, 255, 0.40)"
                strokeDasharray="3 3"
              />
              <line
                x1={padLeft}
                y1={priceToY(visibleKlines[hoverIdx].close)}
                x2={width - padRight}
                y2={priceToY(visibleKlines[hoverIdx].close)}
                stroke="rgba(0, 240, 255, 0.35)"
                strokeDasharray="3 3"
              />
            </g>
          )}
        </svg>
      </div>
    </div>
  );
};
