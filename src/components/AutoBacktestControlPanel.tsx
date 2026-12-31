import React from 'react';
import { formatTaipeiTime } from '../utils/taipeiTime.ts';
import { Clock, Play, RefreshCw, Search, Square } from 'lucide-react';
import {
  AutoBacktestStatusResponse,
  BacktestTriggerSource,
  ExchangeId,
  Timeframe,
} from '../types/market.ts';

interface AutoBacktestControlPanelProps {
  status: AutoBacktestStatusResponse | null;
  loading: boolean;
  watchlistCount: number;
  dataMode: 'live' | 'demo';
  selectedExchange: ExchangeId;
  sourceFilter: 'ALL' | BacktestTriggerSource;
  searchQuery: string;
  onChangeSourceFilter: (filter: 'ALL' | BacktestTriggerSource) => void;
  onChangeSearchQuery: (query: string) => void;
  onUpdateConfig: (patch: {
    enabled?: boolean;
    intervalMs?: number;
    timeframe?: Timeframe;
    maxSymbolsPerRun?: number;
    includeWatchlist?: boolean;
    exchange?: ExchangeId;
  }) => void;
  onRunNow: () => void;
}

const INTERVAL_OPTIONS: Array<{ label: string; ms: number }> = [
  { label: '15 分鐘', ms: 15 * 60_000 },
  { label: '1 小時', ms: 60 * 60_000 },
  { label: '4 小時', ms: 4 * 60 * 60_000 },
  { label: '12 小時', ms: 12 * 60 * 60_000 },
];

export const AutoBacktestControlPanel: React.FC<
  AutoBacktestControlPanelProps
> = ({
  status,
  loading,
  watchlistCount,
  dataMode,
  selectedExchange,
  sourceFilter,
  searchQuery,
  onChangeSourceFilter,
  onChangeSearchQuery,
  onUpdateConfig,
  onRunNow,
}) => {
  const cfg = status?.config;
  const enabled = cfg?.enabled ?? false;
  const running = status?.running ?? false;
  const executing = status?.executingBatch ?? false;
  const latestBatch = status?.recentBatches?.[0] ?? null;

  return (
    <div id="auto-backtest-panel" className="space-y-3">
      <div className="hud-status-bar p-4 space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Clock className="h-4 w-4 text-cyan-400 shrink-0" />
            <h3 className="text-sm font-bold text-slate-100">
              自動排程回測紀錄
            </h3>
            <span
              className={`hud-skill-pill !py-0.5 !text-[10px] ${
                running ? 'hud-skill-pill-green' : ''
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  running
                    ? 'bg-emerald-400 shadow-[0_0_8px_#34d399] animate-pulse'
                    : 'bg-slate-500'
                }`}
              />
              {running ? '排程運作中' : '已暫停'}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() =>
                onUpdateConfig({
                  enabled: !enabled,
                  exchange:
                    selectedExchange === 'demo_synthetic'
                      ? 'binance_usdm'
                      : selectedExchange,
                })
              }
              disabled={loading}
              className={`hud-skill-pill !px-3.5 !py-1.5 !text-xs active:scale-95 cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50 ${
                enabled ? 'hud-skill-pill-rose' : 'hud-skill-pill-green'
              }`}
            >
              {enabled ? (
                <>
                  <Square className="h-3 w-3 shrink-0" />
                  <span>暫停排程</span>
                </>
              ) : (
                <>
                  <Play className="h-3 w-3 shrink-0" />
                  <span>啟用自動排程</span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={onRunNow}
              disabled={loading || executing}
              className="hud-btn-primary inline-flex items-center gap-1.5 px-4 py-1.5 text-xs cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 shrink-0 ${
                  loading || executing ? 'animate-spin' : ''
                }`}
              />
              <span>
                {loading || executing
                  ? '批次執行中...'
                  : `立即執行自動回測 (${dataMode === 'demo' ? 'DEMO' : 'LIVE'})`}
              </span>
            </button>
          </div>
        </div>

        {/* Template 3: Frameless 4-Column Scheduler Config Strip */}
        <div className="hud-metric-strip">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 hud-metric-divider text-xs">
            <label className="hud-metric-cell !py-2.5 flex items-center justify-between gap-2">
              <span className="text-slate-400 whitespace-nowrap">排程間隔</span>
              <select
                value={cfg?.intervalMs ?? 3_600_000}
                disabled={loading}
                onChange={(e) =>
                  onUpdateConfig({ intervalMs: Number(e.target.value) })
                }
                className="rounded-full bg-slate-950/90 border border-cyan-400/20 px-2.5 py-1 text-xs font-mono tabular-nums text-slate-100 focus:border-cyan-400 focus:outline-none"
              >
                {INTERVAL_OPTIONS.map((opt) => (
                  <option key={opt.ms} value={opt.ms}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="hud-metric-cell !py-2.5 flex items-center justify-between gap-2">
              <span className="text-slate-400 whitespace-nowrap">回測週期</span>
              <select
                value={cfg?.timeframe ?? '15m'}
                disabled={loading}
                onChange={(e) =>
                  onUpdateConfig({ timeframe: e.target.value as Timeframe })
                }
                className="rounded-full bg-slate-950/90 border border-cyan-400/20 px-2.5 py-1 text-xs font-mono text-slate-100 focus:border-cyan-400 focus:outline-none"
              >
                {(['5m', '15m', '1h', '4h'] as Timeframe[]).map((tf) => (
                  <option key={tf} value={tf}>
                    {tf}
                  </option>
                ))}
              </select>
            </label>

            <label className="hud-metric-cell !py-2.5 flex items-center justify-between gap-2">
              <span className="text-slate-400 whitespace-nowrap">每輪上限</span>
              <select
                value={cfg?.maxSymbolsPerRun ?? 15}
                disabled={loading}
                onChange={(e) =>
                  onUpdateConfig({ maxSymbolsPerRun: Number(e.target.value) })
                }
                className="rounded-full bg-slate-950/90 border border-cyan-400/20 px-2.5 py-1 text-xs font-mono tabular-nums text-slate-100 focus:border-cyan-400 focus:outline-none"
              >
                {[5, 10, 15, 20, 30].map((n) => (
                  <option key={n} value={n}>
                    {n} 檔
                  </option>
                ))}
              </select>
            </label>

            <button
              type="button"
              disabled={loading}
              onClick={() =>
                onUpdateConfig({
                  includeWatchlist: !(cfg?.includeWatchlist ?? true),
                })
              }
              className="hud-metric-cell !py-2.5 flex items-center justify-between gap-2 text-left cursor-pointer"
            >
              <span className="text-slate-400 whitespace-nowrap">
                自選連動 ({watchlistCount})
              </span>
              <span
                className={`hud-skill-pill !py-0.5 !px-2 !text-[10px] font-mono ${
                  cfg?.includeWatchlist ?? true ? 'hud-skill-pill-green' : ''
                }`}
              >
                {cfg?.includeWatchlist ?? true ? '已納入' : '未納入'}
              </span>
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-slate-400">
          {latestBatch ? (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-cyan-300 font-semibold">
                最新批次 [{latestBatch.status}]
              </span>
              <span>·</span>
              <span>{formatTaipeiTime(latestBatch.startedAt)} 台北</span>
              <span>·</span>
              <span className="truncate max-w-[360px]">{latestBatch.note}</span>
              <span>·</span>
              <span>{(latestBatch.durationMs / 1000).toFixed(1)}s</span>
            </div>
          ) : (
            <span>
              尚無自動回測批次；開啟排程或點擊「立即執行自動回測」即可自動存檔。
            </span>
          )}
          {status?.nextRunAt && (
            <span className="text-cyan-300">
              下次排程：{formatTaipeiTime(status.nextRunAt)} 台北
            </span>
          )}
        </div>
      </div>

      {/* Persisted Backtest Filter Bar (9999px Pills + Rounded Search) */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          {(
            [
              { key: 'ALL', label: '全部來源' },
              { key: 'AUTO_SCHEDULED', label: '自動排程' },
              { key: 'MANUAL', label: '手動執行' },
            ] as const
          ).map((item) => (
            <button
              key={item.key}
              type="button"
              onClick={() => onChangeSourceFilter(item.key)}
              className={`hud-skill-pill !py-1 !text-xs active:scale-95 cursor-pointer whitespace-nowrap shrink-0 ${
                sourceFilter === item.key ? 'hud-skill-pill-on' : ''
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="relative flex items-center">
          <Search className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-cyan-400/70" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => onChangeSearchQuery(e.target.value)}
            placeholder="篩選回測幣種 (如 BTC)"
            className="rounded-full border border-cyan-400/20 bg-slate-950/80 pl-8 pr-3.5 py-1.5 text-xs font-mono text-slate-100 placeholder:text-slate-500 focus:border-cyan-400 focus:outline-none"
          />
        </div>
      </div>
    </div>
  );
};

