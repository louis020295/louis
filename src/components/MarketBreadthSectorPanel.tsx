import React, { useState } from 'react';
import { ChevronDown, ChevronUp, Compass } from 'lucide-react';
import {
  MarketBreadthSummary,
  MarketSectorKey,
  SectorRotationItem,
} from '../types/market.ts';

interface MarketBreadthSectorPanelProps {
  breadth?: MarketBreadthSummary | null;
  sectors?: SectorRotationItem[];
  activeSector: 'ALL' | MarketSectorKey;
  onSelectSector: (sector: 'ALL' | MarketSectorKey) => void;
  onSelectSymbol?: (symbol: string) => void;
}

function formatUsdCompact(v: number): string {
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return v.toFixed(0);
}

export const MarketBreadthSectorPanel: React.FC<
  MarketBreadthSectorPanelProps
> = ({ breadth, sectors = [], activeSector, onSelectSector, onSelectSymbol }) => {
  const [expanded, setExpanded] = useState<boolean>(true);

  if (!breadth || sectors.length === 0) return null;

  const regimePillClass =
    breadth.marketRegime === 'BROAD_RISK_ON'
      ? 'hud-skill-pill-green'
      : breadth.marketRegime === 'BROAD_RISK_OFF'
        ? 'hud-skill-pill-rose'
        : breadth.marketRegime === 'BTC_LED_ROTATION'
          ? 'hud-skill-pill-amber'
          : 'hud-skill-pill-on';

  const advPct = Math.min(95, Math.max(5, breadth.advancingRatioPct));
  const decPct = 100 - advPct;

  return (
    <div
      id="market-breadth-sector-panel"
      className="@container hud-glass p-4 space-y-3 overflow-hidden"
    >
      <div className="cyber-scanline absolute top-0 left-0 right-0" />

      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs min-w-0">
          <Compass className="h-3.5 w-3.5 text-cyan-400 shrink-0" />
          <span className="font-bold text-slate-100 tracking-wide truncate">
            全市場廣度與板塊資金輪動
          </span>
          <span className={`hud-skill-pill !py-0.5 !text-[10px] shrink-0 ${regimePillClass}`}>
            {breadth.marketRegimeLabelZh}
          </span>
        </div>

        <div className="flex items-center gap-1.5 text-xs shrink-0">
          {activeSector !== 'ALL' && (
            <button
              type="button"
              onClick={() => onSelectSector('ALL')}
              className="hud-skill-pill hud-skill-pill-amber !px-2.5 !py-0.5 !text-[11px] font-semibold active:scale-95 cursor-pointer whitespace-nowrap"
            >
              全部板塊
            </button>
          )}
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="hud-skill-pill !px-2.5 !py-0.5 !text-[11px] hover:text-cyan-200 hover:border-cyan-400/45 active:scale-95 cursor-pointer whitespace-nowrap"
          >
            <span>{expanded ? '收合板塊' : '展開板塊'}</span>
            {expanded ? (
              <ChevronUp className="h-3 w-3 shrink-0" />
            ) : (
              <ChevronDown className="h-3 w-3 shrink-0" />
            )}
          </button>
        </div>
      </div>

      {/* Template 4: Advancing vs Declining Market Breadth Tug-of-War Bar */}
      <div className="space-y-1">
        <div className="flex items-center justify-between text-[11px] font-mono tabular-nums">
          <span className="text-emerald-300 font-semibold">
            上漲家數 {breadth.advancingRatioPct}% ({breadth.advancingCount}/{breadth.totalSymbols})
          </span>
          <span className="text-[10px] font-sans text-slate-400">全市場多空廣度對抗</span>
          <span className="text-rose-300 font-semibold">
            下跌 {(100 - breadth.advancingRatioPct).toFixed(0)}% ({Math.max(0, breadth.totalSymbols - breadth.advancingCount)})
          </span>
        </div>
        <div className="hud-tug-track flex">
          <div
            className="h-full bg-gradient-to-r from-emerald-500/80 via-emerald-400 to-cyan-300 transition-all duration-500 shadow-[0_0_12px_rgba(52,211,153,0.5)]"
            style={{ width: `${advPct}%` }}
          />
          <div
            className="h-full bg-gradient-to-l from-rose-500/80 via-rose-400 to-amber-400/80 transition-all duration-500"
            style={{ width: `${decPct}%` }}
          />
          <div className="absolute inset-y-0 left-1/2 w-[1.5px] -translate-x-1/2 bg-white/70" />
        </div>
      </div>

      {/* Template 3: Frameless 5-Column Market Breadth Metric Strip */}
      <div className="hud-metric-strip">
        <div className="grid grid-cols-2 @lg:grid-cols-5 hud-metric-divider font-mono tabular-nums text-xs">
          <div className="hud-metric-cell !py-2 !px-3 min-w-0">
            <div className="font-sans text-[10px] text-slate-400/80 truncate">
              全市場紅盤比例
            </div>
            <div className="mt-0.5 text-sm font-extrabold text-slate-100 truncate">
              {breadth.advancingRatioPct}%
            </div>
          </div>

          <div className="hud-metric-cell !py-2 !px-3 min-w-0">
            <div className="font-sans text-[10px] text-slate-400/80 truncate">
              24h 中位 / 均漲
            </div>
            <div
              className={`mt-0.5 text-sm font-extrabold truncate ${
                breadth.medianChange24hPct >= 0
                  ? 'text-emerald-400'
                  : 'text-rose-400'
              }`}
            >
              {breadth.medianChange24hPct >= 0 ? '+' : ''}
              {breadth.medianChange24hPct}%{' '}
              <span className="text-[11px] font-semibold opacity-80">
                (均 {breadth.avgChange24hPct >= 0 ? '+' : ''}{breadth.avgChange24hPct}%)
              </span>
            </div>
          </div>

          <div className="hud-metric-cell !py-2 !px-3 min-w-0">
            <div className="font-sans text-[10px] text-slate-400/80 truncate">
              平均 BTC 相關 (15m)
            </div>
            <div className="mt-0.5 text-sm font-extrabold text-amber-300 truncate">
              {breadth.avgBtcPearson15m !== null
                ? `r=${breadth.avgBtcPearson15m.toFixed(2)}`
                : '累積中'}
              {breadth.highBtcCoupledRatioPct !== null && (
                <span className="ml-1 text-[10px] text-slate-400 font-normal">
                  強共振 {breadth.highBtcCoupledRatioPct}%
                </span>
              )}
            </div>
          </div>

          <div className="hud-metric-cell !py-2 !px-3 min-w-0">
            <div className="font-sans text-[10px] text-slate-400/80 truncate">
              獨立低耦合標的
            </div>
            <div className="mt-0.5 text-sm font-extrabold text-emerald-300 truncate">
              {breadth.lowIndependentCount} 檔
            </div>
          </div>

          <div className="hud-metric-cell !py-2 !px-3 min-w-0">
            <div className="font-sans text-[10px] text-slate-400/80 truncate">
              雷達多空 / 正式候選
            </div>
            <div className="mt-0.5 text-sm font-extrabold text-slate-100 truncate">
              <span className="text-emerald-400">多{breadth.bullRadarCount}</span>
              <span className="text-slate-500 mx-0.5">:</span>
              <span className="text-rose-400">空{breadth.bearRadarCount}</span>
              <span className="ml-1 text-[11px] text-cyan-300 font-semibold">
                SMC {breadth.formalCandidateCount}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Template 2: Clickable Glowing Sector Pill Matrix */}
      {expanded && (
        <div className="pt-2 border-t border-cyan-400/15 flex flex-wrap items-center gap-2">
          {sectors.map((sec) => {
            const isActive = activeSector === sec.key;
            const isUp = sec.avgChange24hPct >= 0;
            return (
              <div
                key={sec.key}
                role="button"
                tabIndex={0}
                onClick={() => onSelectSector(isActive ? 'ALL' : sec.key)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectSector(isActive ? 'ALL' : sec.key);
                  }
                }}
                title={`${sec.labelZh} (${sec.symbolCount} 檔)\n24h 均漲：${isUp ? '+' : ''}${sec.avgChange24hPct.toFixed(2)}%\n成交佔比：${sec.volumeSharePct}% ($${formatUsdCompact(sec.totalQuoteVolume24h)})`}
                className={`hud-skill-pill !px-3 !py-1 !text-[11px] cursor-pointer active:scale-95 transition-all ${
                  isActive
                    ? 'hud-skill-pill-on !border-amber-400/75 !shadow-[0_0_14px_rgba(245,158,11,0.3)]'
                    : isUp
                      ? 'hover:!border-emerald-400/45'
                      : 'hover:!border-rose-400/45'
                }`}
              >
                <span className="font-semibold text-slate-100">
                  {sec.labelZh}
                  <span className="ml-1 font-mono text-[10px] text-slate-400">
                    ({sec.symbolCount})
                  </span>
                </span>
                <span
                  className={`font-mono font-bold tabular-nums ${
                    isUp ? 'text-emerald-400' : 'text-rose-400'
                  }`}
                >
                  {isUp ? '+' : ''}
                  {sec.avgChange24hPct.toFixed(1)}%
                </span>
                <span className="font-mono text-[10px] text-slate-400">
                  · {sec.volumeSharePct}%
                </span>
                {sec.topLeaderSymbol && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelectSymbol?.(sec.topLeaderSymbol!);
                    }}
                    className="ml-0.5 rounded-full bg-cyan-500/15 border border-cyan-400/30 px-1.5 py-0 font-mono text-[10px] font-semibold text-cyan-200 hover:bg-cyan-500/30 cursor-pointer"
                    title={`切換檢視板塊領漲 ${sec.topLeaderSymbol}`}
                  >
                    {sec.topLeaderSymbol.replace('USDT', '')}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
