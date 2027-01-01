import React, { useEffect, useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import type { ScannedCandidate, Timeframe } from '../types/market.ts';

export interface CyberRadarFilterOption {
  key: string;
  label: string;
}

interface CyberRadarSidebarProps {
  candidates: ScannedCandidate[];
  selectedSymbol: string;
  selectedTimeframe: Timeframe;
  searchQuery: string;
  onSearchChange: (q: string) => void;
  categoryFilter: string;
  onSelectCategory: (key: string) => void;
  filterOptions: CyberRadarFilterOption[];
  watchlist: string[];
  onToggleWatchlist: (symbol: string) => void;
  onSelectSymbol: (symbol: string) => void;
  scanLoading: boolean;
  scanError: string | null;
  formatPrice: (price: number) => string;
}

const INITIAL_RENDER_LIMIT = 60;

export const CyberRadarSidebar: React.FC<CyberRadarSidebarProps> = React.memo(({
  candidates,
  selectedSymbol,
  selectedTimeframe,
  searchQuery,
  onSearchChange,
  categoryFilter,
  onSelectCategory,
  filterOptions,
  watchlist,
  onToggleWatchlist,
  onSelectSymbol,
  scanLoading,
  scanError,
  formatPrice,
}) => {
  const [visibleLimit, setVisibleLimit] = useState(INITIAL_RENDER_LIMIT);
  const watchlistSet = useMemo(() => new Set(watchlist), [watchlist]);

  useEffect(() => {
    setVisibleLimit(INITIAL_RENDER_LIMIT);
  }, [categoryFilter, searchQuery]);

  const renderedCandidates = useMemo(
    () => candidates.slice(0, visibleLimit),
    [candidates, visibleLimit]
  );
  const remainingCount = Math.max(0, candidates.length - renderedCandidates.length);

  return (
    <aside className="xl:col-span-3 xl:!sticky xl:top-[72px] xl:h-[calc(100vh-88px)] flex flex-col hud-glass overflow-hidden min-w-0 min-h-0">
      <div className="cyber-scanline absolute top-0 left-0 right-0" />
      <div className="relative z-20 shrink-0 space-y-2.5 border-b border-cyan-400/15 p-3 bg-slate-950">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-xs font-extrabold tracking-wide text-white flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-full border border-cyan-300 border-t-transparent hud-radar-spin inline-block" />
            <span>自動機會雷達 ({candidates.length})</span>
          </h2>
          <span className="text-[10px] font-mono text-slate-400">
            {selectedTimeframe} · 紅綠燈排序
          </span>
        </div>

        {/* Built-in Symbol Search */}
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-cyan-400/60" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="搜尋幣種 (SOL, SUI, BTC)..."
            className="w-full rounded-full border border-cyan-400/20 bg-slate-950/90 py-1.5 pl-8 pr-3 text-xs text-slate-100 placeholder-slate-500 focus:border-cyan-400/60 focus:outline-none"
          />
        </div>

        {/* Streamlined Core Filter Pills */}
        <div className="flex flex-wrap items-center gap-1 text-[11px]">
          {filterOptions.map((f) => (
            <button
              key={f.key}
              type="button"
              onClick={() => onSelectCategory(f.key)}
              className={`hud-skill-pill !px-2.5 !py-0.5 !text-[11px] active:scale-95 cursor-pointer whitespace-nowrap ${
                categoryFilter === f.key ? 'hud-skill-pill-on' : ''
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>
      </div>

      {/* Scrollable Neon Opportunity Cards */}
      <div className="relative z-0 min-h-0 flex-1 overflow-y-auto overscroll-contain p-2.5 space-y-1.5 max-h-[540px] xl:max-h-none">
        {scanLoading ? (
          Array.from({ length: 8 }).map((_, idx) => (
            <div
              key={idx}
              className="h-16 rounded-xl bg-slate-900/60 border border-slate-800/60 animate-pulse"
            />
          ))
        ) : candidates.length === 0 ? (
          <div className="py-12 text-center text-xs text-slate-400 px-3">
            {scanError
              ? '即時資料不可用，請重試連線或切換 Demo 驗證模式。'
              : '無符合目前篩選條件之合約標的。'}
          </div>
        ) : (
          <>
          {renderedCandidates.map((c) => {
            const isSelected = c.symbol === selectedSymbol;
            const inWatchlist = watchlistSet.has(c.symbol);
            const pb = c.playbookDecision;
            const light = pb?.trafficLight ?? 'RED';
            const dotColor =
              light === 'GREEN'
                ? '#34d399'
                : light === 'YELLOW'
                  ? '#fbbf24'
                  : '#64748b';
            const rsVal = c.relativeBtcStrength;

            return (
              <div
                key={c.symbol}
                onClick={() => onSelectSymbol(c.symbol)}
                className={`rounded-xl p-2.5 cursor-pointer select-none ${
                  isSelected ? 'cyber-radar-card-active' : 'cyber-radar-card'
                }`}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span
                      className="h-2 w-2 rounded-full shrink-0"
                      style={{
                        backgroundColor: dotColor,
                        boxShadow:
                          light !== 'RED' ? `0 0 8px ${dotColor}` : undefined,
                      }}
                    />
                    <span className="font-mono text-xs font-extrabold text-white truncate">
                      {c.symbol.replace(/USDT$/, '')}
                      <span className="text-[10px] font-normal text-slate-500">
                        /USDT
                      </span>
                    </span>
                    {pb?.grade && pb.grade !== 'NONE' && (
                      <span
                        className={`px-1.5 py-0 rounded text-[10px] font-bold ${
                          light === 'GREEN'
                            ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-400/40'
                            : 'bg-amber-500/15 text-amber-300 border border-amber-400/30'
                        }`}
                      >
                        {pb.grade}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span
                      className={`font-mono text-xs font-bold tabular-nums ${
                        c.priceChangePercent24h >= 0
                          ? 'text-emerald-400'
                          : 'text-rose-400'
                      }`}
                    >
                      {c.priceChangePercent24h >= 0 ? '+' : ''}
                      {c.priceChangePercent24h.toFixed(2)}%
                    </span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleWatchlist(c.symbol);
                      }}
                      className={`text-xs cursor-pointer ${
                        inWatchlist
                          ? 'text-amber-400'
                          : 'text-slate-600 hover:text-slate-300'
                      }`}
                      title={inWatchlist ? '移出自選' : '加入自選'}
                    >
                      ★
                    </button>
                  </div>
                </div>

                <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums">
                  <span className="text-slate-200 font-semibold">
                    ${formatPrice(c.lastPrice)}
                  </span>
                  <div className="flex items-center gap-2 text-[10px]">
                    {rsVal !== null && rsVal !== undefined && (
                      <span
                        className={
                          rsVal >= 0 ? 'text-emerald-300/90' : 'text-rose-300/90'
                        }
                      >
                        RS {rsVal >= 0 ? '+' : ''}
                        {rsVal.toFixed(1)}%
                      </span>
                    )}
                    <span className="rounded bg-slate-900/90 border border-slate-800 px-1.5 py-0.5 text-slate-300">
                      {c.score}分
                    </span>
                  </div>
                </div>

                {(c.earlyIgnition?.status !== 'NONE' || pb?.primaryPlaybook) && (
                  <div className="mt-1.5 flex flex-wrap items-center gap-1 text-[10px]">
                    {c.earlyIgnition?.status !== 'NONE' && (
                      <span className="rounded bg-cyan-500/15 border border-cyan-400/30 px-1.5 py-0.5 text-cyan-300 font-semibold">
                        ⚡ 早鳥
                      </span>
                    )}
                    {pb?.primaryPlaybook && (
                      <span className="rounded bg-sky-500/10 border border-sky-400/25 px-1.5 py-0.5 text-sky-300 truncate max-w-[165px]">
                        {pb.primaryPlaybook}
                      </span>
                    )}
                  </div>
                )}
              </div>
            );
          })}
          {remainingCount > 0 && (
            <button
              type="button"
              onClick={() => setVisibleLimit((prev) => prev + 60)}
              className="w-full hud-skill-pill justify-center !py-2 !text-xs active:scale-95 cursor-pointer"
            >
              顯示更多標的（尚餘 {remainingCount} 檔）
            </button>
          )}
          </>
        )}
      </div>
    </aside>
  );
});
