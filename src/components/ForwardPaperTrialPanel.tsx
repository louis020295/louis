import React from 'react';
import {
  Activity,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  CircleDashed,
  Pause,
  Play,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import type {
  PaperMonitorReportResponse,
  PaperMonitorStatusResponse,
  PaperTrackedSignalRecord,
} from '../types/market.ts';
import { formatTaipeiDateTime } from '../utils/taipeiTime.ts';

interface ForwardPaperTrialPanelProps {
  status: PaperMonitorStatusResponse | null;
  report: PaperMonitorReportResponse | null;
  signals: PaperTrackedSignalRecord[];
  loading: boolean;
  onStart: () => void;
  onPause: () => void;
  onResume: () => void;
  onRefresh: () => void;
}

export const ForwardPaperTrialPanel: React.FC<ForwardPaperTrialPanelProps> = ({
  status,
  report,
  signals,
  loading,
  onStart,
  onPause,
  onResume,
  onRefresh,
}) => {
  const workerState = status?.workerState ?? 'STOPPED';
  const isRunning = workerState === 'RUNNING';
  const isPaused = workerState === 'PAUSED';

  const earliestIso = (() => {
    const timestamps: number[] = [];
    if (status?.startedAt) {
      const t = Date.parse(status.startedAt);
      if (Number.isFinite(t)) timestamps.push(t);
    }
    for (const s of signals) {
      const t = Date.parse(s.signalDetectedAt ?? '');
      if (Number.isFinite(t)) timestamps.push(t);
    }
    if (timestamps.length === 0) return null;
    return new Date(Math.min(...timestamps)).toISOString();
  })();

  const elapsedDays = earliestIso
    ? Math.max(
        0,
        Math.min(30, (Date.now() - Date.parse(earliestIso)) / (1000 * 60 * 60 * 24))
      )
    : 0;
  const progressPct = Math.min(100, Math.round((elapsedDays / 30) * 100));

  const paperOpened = report?.paperOpened ?? 0;
  const paperClosed = report?.paperClosed ?? 0;
  const wins = report?.wins ?? 0;
  const losses = report?.losses ?? 0;
  const winRate = report?.winRate ?? null;
  const pf = report?.profitFactor ?? null;
  const expR = report?.expectancyR ?? null;
  const mddR = report?.maxDrawdownR ?? null;

  const gateSample = elapsedDays >= 30 && paperClosed >= 30;
  const gatePf = pf !== null && pf >= 1.15;
  const gateMdd = paperClosed > 0 && mddR !== null && Math.abs(mddR) <= 8.0;
  const gateWr = winRate !== null && winRate >= 45;
  const allGatesPassed = gateSample && gatePf && gateMdd && gateWr;

  const cloudSync = (
    status as { cloudSync?: { enabled?: boolean; databaseId?: string | null } } | null
  )?.cloudSync;
  const ws = (
    status as {
      realtimeWs?: {
        enabled?: boolean;
        connected?: boolean;
        watchedSymbols?: string[];
        triggerCount?: number;
      };
    } | null
  )?.realtimeWs;

  return (
    <div className="hud-glass relative overflow-hidden p-4 sm:p-5 space-y-4">
      <div className="cyber-scanline absolute top-0 left-0 right-0" />

      {/* Header & 9999px Pill Controls */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <CalendarClock className="h-4 w-4 text-cyan-400" />
            <h3 className="text-sm sm:text-base font-extrabold text-white tracking-wide">
              30 天實時模擬前瞻任務艙
            </h3>
            <span
              className={`hud-skill-pill !py-0.5 !text-[11px] ${
                isRunning
                  ? 'hud-skill-pill-green'
                  : isPaused
                    ? 'hud-skill-pill-amber'
                    : ''
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  isRunning
                    ? 'bg-emerald-400 shadow-[0_0_8px_#34d399] animate-pulse'
                    : isPaused
                      ? 'bg-amber-400'
                      : 'bg-slate-500'
                }`}
              />
              {isRunning ? '自動紀錄運行中' : isPaused ? '已暫停紀錄' : '尚未啟動'}
            </span>
            <span className="hud-skill-pill hud-skill-pill-on !py-0.5 !text-[10px]">
              PAPER ONLY ·{' '}
              {cloudSync?.enabled
                ? `☁️ Firestore (${cloudSync.databaseId ?? 'data-hunter-db'})`
                : 'SQLite'}
            </span>
            {ws?.enabled && (
              <span
                className={`hud-skill-pill !py-0.5 !text-[10px] ${
                  ws.connected ? 'hud-skill-pill-on' : ''
                }`}
              >
                ⚡ WS：{ws.connected ? `${ws.watchedSymbols?.length ?? 16}幣連線` : '重連中'}
                {(ws.triggerCount ?? 0) > 0 ? ` · ${ws.triggerCount}次` : ''}
              </span>
            )}
          </div>
          {status?.lastError && (
            <p className="text-xs text-rose-300 font-mono">
              即時監控失敗：{status.lastError}（不自動切換 Demo）
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {!isRunning && !isPaused && (
            <button
              type="button"
              disabled={loading}
              onClick={onStart}
              className="hud-btn-primary inline-flex items-center gap-1.5 px-4 py-1.5 text-xs disabled:opacity-50 cursor-pointer"
            >
              <Play className="h-3.5 w-3.5" />
              <span>{loading ? '啟動中...' : '啟動 30 天自動紀錄'}</span>
            </button>
          )}
          {isPaused && (
            <button
              type="button"
              disabled={loading}
              onClick={onResume}
              className="hud-btn-primary inline-flex items-center gap-1.5 px-4 py-1.5 text-xs disabled:opacity-50 cursor-pointer"
            >
              <Play className="h-3.5 w-3.5" />
              <span>{loading ? '恢復中...' : '恢復自動紀錄'}</span>
            </button>
          )}
          {isRunning && (
            <button
              type="button"
              disabled={loading}
              onClick={onPause}
              className="hud-skill-pill hud-skill-pill-amber !px-3.5 !py-1.5 !text-xs active:scale-95 disabled:opacity-50 cursor-pointer"
            >
              <Pause className="h-3.5 w-3.5" />
              <span>暫停紀錄</span>
            </button>
          )}
          <button
            type="button"
            disabled={loading}
            onClick={() => {
              void fetch('/api/paper-monitor/tick', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  maxSymbolsPerCycle: 12,
                  source: 'ui_manual_tick',
                }),
              }).finally(() => onRefresh());
            }}
            className="hud-skill-pill hud-skill-pill-on !px-3.5 !py-1.5 !text-xs active:scale-95 disabled:opacity-50 cursor-pointer"
            title="立即執行一次收盤訊號掃描並同步寫入 Firestore 雲端"
          >
            <span>⚡ 立即收盤掃描</span>
          </button>
          <button
            type="button"
            disabled={loading}
            onClick={onRefresh}
            className="hud-skill-pill !px-3.5 !py-1.5 !text-xs active:scale-95 disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>更新</span>
          </button>
        </div>
      </div>

      {/* Template 1: Tactical 30-Day XP Mission Progress Bar */}
      <div className="hud-status-bar px-4 py-3 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="font-bold text-slate-100">
            30 天前瞻驗證進度：
            <strong className="ml-1.5 font-mono text-cyan-300">
              DAY {elapsedDays.toFixed(1)} / 30 ({progressPct}%)
            </strong>
          </span>
          <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono text-slate-400">
            <span>
              上次掃描：{status?.lastScanAt ? formatTaipeiDateTime(status.lastScanAt) : '尚未執行'}
            </span>
            <span>
              下次排程：{status?.nextScanAt ? formatTaipeiDateTime(status.nextScanAt) : '待啟動'}
            </span>
          </div>
        </div>
        <div className="hud-tug-track !h-2.5 p-[1px]">
          <div
            className="hud-xp-shimmer h-full rounded-full bg-gradient-to-r from-cyan-400 via-emerald-400 to-violet-400 transition-all duration-500 shadow-[0_0_12px_rgba(0,240,255,0.65)]"
            style={{ width: `${Math.max(progressPct, isRunning ? 4 : 0)}%` }}
          />
        </div>
      </div>

      {/* Template 3: Frameless 5-KPI Metric Strip (30d Window) */}
      <div className="hud-metric-strip">
        <div className="grid grid-cols-2 lg:grid-cols-5 hud-metric-divider">
          <div className="hud-metric-cell">
            <div className="text-[11px] text-slate-400/80">30d 記錄 / 已結算</div>
            <div className="mt-1 font-mono text-xl font-extrabold text-white tabular-nums">
              {paperOpened}{' '}
              <span className="text-xs font-normal text-slate-500">/ {paperClosed}</span>
            </div>
            <div className="mt-0.5 text-[11px] text-slate-400 font-mono">
              勝 {wins} · 負 {losses}
            </div>
          </div>

          <div className="hud-metric-cell">
            <div className="text-[11px] text-slate-400/80">30d 實戰勝率</div>
            <div
              className={`mt-1 font-mono text-xl font-extrabold tabular-nums ${
                winRate === null
                  ? 'text-slate-300'
                  : winRate >= 50
                    ? 'text-emerald-300'
                    : winRate >= 45
                      ? 'text-amber-300'
                      : 'text-rose-400'
              }`}
            >
              {winRate !== null ? `${winRate.toFixed(1)}%` : '待累積'}
            </div>
            <div className="mt-0.5 text-[11px] text-slate-500">門檻 ≥ 45%</div>
          </div>

          <div className="hud-metric-cell">
            <div className="text-[11px] text-slate-400/80">30d 獲利因子 PF</div>
            <div
              className={`mt-1 font-mono text-xl font-extrabold tabular-nums ${
                pf === null
                  ? 'text-slate-300'
                  : pf >= 1.2
                    ? 'text-emerald-300'
                    : pf >= 1.0
                      ? 'text-amber-300'
                      : 'text-rose-400'
              }`}
            >
              {pf !== null ? pf.toFixed(2) : '待累積'}
            </div>
            <div className="mt-0.5 text-[11px] text-slate-500">門檻 ≥ 1.15</div>
          </div>

          <div className="hud-metric-cell">
            <div className="text-[11px] text-slate-400/80">30d 單筆期望值</div>
            <div
              className={`mt-1 font-mono text-xl font-extrabold tabular-nums ${
                expR === null
                  ? 'text-slate-300'
                  : expR > 0
                    ? 'text-emerald-300'
                    : 'text-rose-400'
              }`}
            >
              {expR !== null ? `${expR >= 0 ? '+' : ''}${expR.toFixed(2)}R` : '待累積'}
            </div>
            <div className="mt-0.5 text-[11px] text-slate-500">含手續費滑點</div>
          </div>

          <div className="hud-metric-cell col-span-2 lg:col-span-1">
            <div className="text-[11px] text-slate-400/80">30d 最大回撤 MDD</div>
            <div
              className={`mt-1 font-mono text-xl font-extrabold tabular-nums ${
                mddR === null
                  ? 'text-slate-300'
                  : Math.abs(mddR) <= 6
                    ? 'text-emerald-300'
                    : Math.abs(mddR) <= 8
                      ? 'text-amber-300'
                      : 'text-rose-400'
              }`}
            >
              {mddR !== null && paperClosed > 0 ? `${Math.abs(mddR).toFixed(2)}R` : '—'}
            </div>
            <div className="mt-0.5 text-[11px] text-slate-500">上限 ≤ 8.0R</div>
          </div>
        </div>
      </div>

      {/* Template 2: 4-Gate Readiness Skill Pill Matrix */}
      <div className="pt-2 border-t border-cyan-400/15 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="font-bold text-slate-200 flex items-center gap-1.5">
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
            <span>紙上前瞻 4 大達標檢核</span>
          </span>
          <span
            className={`hud-skill-pill !py-0.5 !text-[11px] ${
              allGatesPassed ? 'hud-skill-pill-green' : 'hud-skill-pill-amber'
            }`}
          >
            {allGatesPassed ? '已達觀察門檻' : '尚未達標 · 維持 PAPER ONLY'}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {[
            { ok: gateSample, label: '樣本滿 30 天且 ≥30 筆', tip: `目前 ${elapsedDays.toFixed(1)} 天 / ${paperClosed} 筆已結算` },
            { ok: gatePf, label: 'Profit Factor ≥ 1.15', tip: `目前 PF: ${pf !== null ? pf.toFixed(2) : '待累積'}` },
            { ok: gateMdd, label: '最大回撤 MDD ≤ 8.0R', tip: `目前 MDD: ${mddR !== null && paperClosed > 0 ? `${Math.abs(mddR).toFixed(2)}R` : '待累積'}` },
            { ok: gateWr, label: '實戰勝率 ≥ 45%', tip: `目前勝率: ${winRate !== null ? `${winRate.toFixed(1)}%` : '待累積'}` },
          ].map((item, idx) => (
            <span
              key={idx}
              title={item.tip}
              className={`hud-skill-pill cursor-help ${
                item.ok ? 'hud-skill-pill-green' : 'opacity-65'
              }`}
            >
              {item.ok ? (
                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
              ) : (
                <CircleDashed className="h-3.5 w-3.5 text-slate-500 shrink-0" />
              )}
              <span>{item.label}</span>
            </span>
          ))}
        </div>
      </div>

      {/* Recent Auto-Recorded Forward Signals (Frameless Hairline Table) */}
      {signals.length > 0 && (
        <div className="pt-2 border-t border-cyan-400/15 space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-bold text-slate-200 flex items-center gap-1.5">
              <Activity className="h-3.5 w-3.5 text-cyan-400" />
              <span>最近自動記錄的前瞻模擬訊號（{signals.length} 筆）</span>
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-[11px] font-mono tabular-nums">
              <thead className="border-b border-cyan-400/15 text-slate-400">
                <tr>
                  <th className="px-3 py-2">時間 (台北)</th>
                  <th className="px-3 py-2">標的</th>
                  <th className="px-3 py-2">方向</th>
                  <th className="px-3 py-2">狀態</th>
                  <th className="px-3 py-2 text-right">進場參考</th>
                  <th className="px-3 py-2 text-right">淨 R 損益</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-cyan-400/10 text-slate-200">
                {signals.slice(0, 10).map((sig) => {
                  const rVal = sig.netR ?? sig.resultR ?? null;
                  return (
                    <tr key={sig.signalId} className="hover:bg-cyan-400/[0.04] transition-colors">
                      <td className="px-3 py-2 text-slate-400 whitespace-nowrap">
                        {sig.signalDetectedAt ? formatTaipeiDateTime(sig.signalDetectedAt) : '—'}
                      </td>
                      <td className="px-3 py-2 font-bold text-white">{sig.symbol}</td>
                      <td
                        className={`px-3 py-2 font-bold ${
                          sig.direction === 'LONG'
                            ? 'text-emerald-400'
                            : sig.direction === 'SHORT'
                              ? 'text-rose-400'
                              : 'text-slate-400'
                        }`}
                      >
                        {sig.direction}
                      </td>
                      <td className="px-3 py-2">
                        <span className="rounded-full bg-cyan-500/10 border border-cyan-400/20 px-2 py-0.5 text-[10px] text-cyan-200">
                          {sig.status}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-right">
                        {sig.entryReferencePrice !== null && sig.entryReferencePrice !== undefined
                          ? sig.entryReferencePrice
                          : '—'}
                      </td>
                      <td
                        className={`px-3 py-2 text-right font-bold ${
                          (rVal ?? 0) > 0
                            ? 'text-emerald-400'
                            : (rVal ?? 0) < 0
                              ? 'text-rose-400'
                              : 'text-slate-400'
                        }`}
                      >
                        {rVal !== null ? `${rVal >= 0 ? '+' : ''}${rVal.toFixed(2)}R` : '追蹤中'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Template 5: Slim Intel Drawer for Cloud Persistence & Rules Note */}
      <details className="hud-intel-drawer px-3.5 py-2 text-[11px]">
        <summary className="cursor-pointer select-none flex items-center justify-between text-cyan-200/85 font-medium">
          <span>
            {cloudSync?.enabled
              ? `☁️ Firestore 雲端持久化已連線 (${cloudSync.databaseId ?? 'data-hunter-db'}) · 點擊檢視說明`
              : '💡 本機 SQLite 儲存中 · 點擊檢視雲端同步說明'}
          </span>
          <ChevronDown className="w-3.5 h-3.5 text-cyan-300/70" />
        </summary>
        <p className="mt-2 pt-2 border-t border-cyan-400/15 text-slate-300 leading-relaxed">
          背景自動掃描真實公開行情（{status?.exchange ?? 'BINANCE'}），將符合條件的模擬訊號寫入資料庫並自動追蹤限價成交、止盈、保本與止損結算。
          {cloudSync?.enabled
            ? ' 30 天起始時間、自動前瞻訊號與模擬帳本已自動同步至 Google Cloud Firestore，即使容器重啟也不會遺失紀錄。'
            : ' 部署至 Cloud Run 並啟用 Firestore（data-hunter-db）後將自動雲端持久化。'}
        </p>
      </details>
    </div>
  );
};

