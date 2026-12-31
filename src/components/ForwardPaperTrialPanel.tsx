import React from 'react';
import {
  Activity,
  CalendarClock,
  CheckCircle2,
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

  // Compute elapsed days from earliest tracked signal or monitor startedAt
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

  // 4 Go-Live Readiness Gates
  const gateSample = elapsedDays >= 30 && paperClosed >= 30;
  const gatePf = pf !== null && pf >= 1.15;
  const gateMdd = paperClosed > 0 && mddR !== null && Math.abs(mddR) <= 8.0;
  const gateWr = winRate !== null && winRate >= 45;
  const allGatesPassed = gateSample && gatePf && gateMdd && gateWr;

  return (
    <div className="cyber-glass rounded-2xl p-4 sm:p-5 space-y-4 relative overflow-hidden">
      <div className="cyber-scanline absolute top-0 left-0 right-0" />

      {/* Header & Controls */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <CalendarClock className="h-4 w-4 text-sky-400" />
            <h3 className="text-sm sm:text-base font-extrabold text-white tracking-tight">
              30 天實時模擬前瞻紀錄艙（Forward Paper Trial）
            </h3>
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-bold ${
                isRunning
                  ? 'border-emerald-400/50 bg-emerald-500/15 text-emerald-300'
                  : isPaused
                    ? 'border-amber-400/50 bg-amber-500/15 text-amber-300'
                    : 'border-slate-700 bg-slate-900 text-slate-400'
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  isRunning
                    ? 'bg-emerald-400 cyber-pulse-dot'
                    : isPaused
                      ? 'bg-amber-400'
                      : 'bg-slate-500'
                }`}
              />
              {isRunning
                ? '自動紀錄運行中'
                : isPaused
                  ? '已暫停紀錄'
                  : '尚未啟動'}
            </span>
            <span className="rounded-full border border-emerald-400/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-bold text-emerald-300">
              PAPER ONLY ·{' '}
              {(status as { cloudSync?: { enabled?: boolean; databaseId?: string | null } } | null)
                ?.cloudSync?.enabled
                ? `☁️ Firestore 雲端持久化 (${(status as { cloudSync?: { databaseId?: string | null } }).cloudSync?.databaseId ?? 'data-hunter-db'})`
                : 'SQLite 持久化'}
            </span>
            {(() => {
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
              if (!ws?.enabled) return null;
              return (
                <span
                  className={`rounded-full border px-2 py-0.5 text-[10px] font-bold ${
                    ws.connected
                      ? 'border-sky-400/40 bg-sky-500/15 text-sky-300'
                      : 'border-slate-700 bg-slate-900 text-slate-400'
                  }`}
                >
                  ⚡ WS 收盤監聽：{ws.connected ? `${ws.watchedSymbols?.length ?? 16}幣已連線` : '重連中'}
                  {(ws.triggerCount ?? 0) > 0 ? ` · 已觸發 ${ws.triggerCount} 次` : ''}
                </span>
              );
            })()}
          </div>
          <p className="text-xs text-slate-400">
            背景自動掃描真實公開行情並將每個符合條件的模擬訊號寫入資料庫，自動追蹤限價成交、止盈、保本與止損結算，驗證滿 30 天實戰期望值。
            {status?.exchange ? ` 目前交易所：${status.exchange}。` : ''}
          </p>
          {status?.lastError ? (
            <p className="text-xs text-rose-300 font-mono">
              即時監控失敗：{status.lastError}（不自動切換 Demo）
            </p>
          ) : null}
        </div>

        {/* Action Buttons */}
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {!isRunning && !isPaused && (
            <button
              type="button"
              disabled={loading}
              onClick={onStart}
              className="cyber-neon-btn inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-extrabold disabled:opacity-50 cursor-pointer"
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
              className="cyber-neon-btn inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-extrabold disabled:opacity-50 cursor-pointer"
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
              className="inline-flex items-center gap-1.5 rounded-xl border border-amber-400/50 bg-amber-500/15 px-3.5 py-2 text-xs font-bold text-amber-200 hover:bg-amber-500/25 disabled:opacity-50 cursor-pointer"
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
            className="inline-flex items-center gap-1.5 rounded-xl border border-sky-400/45 bg-sky-500/15 px-3 py-2 text-xs font-bold text-sky-200 hover:bg-sky-500/25 disabled:opacity-50 cursor-pointer"
            title="立即執行一次收盤訊號掃描並同步寫入 Firestore 雲端"
          >
            <span>⚡ 立即收盤掃描</span>
          </button>
          <button
            type="button"
            disabled={loading}
            onClick={onRefresh}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700/80 bg-slate-900/80 px-3 py-2 text-xs font-medium text-slate-200 hover:border-sky-400/50 hover:text-sky-200 disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>更新數據</span>
          </button>
        </div>
      </div>

      {/* 30-Day Progress Bar */}
      <div className="rounded-xl border border-slate-800/80 bg-slate-950/75 p-3 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="font-semibold text-slate-200">
            30 天前瞻驗證進度：
            <strong className="ml-1 font-mono text-sky-300">
              第 {elapsedDays.toFixed(1)} / 30 天（{progressPct}%）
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
        <div className="h-2 w-full rounded-full bg-slate-900 overflow-hidden border border-slate-800">
          <div
            className="h-full rounded-full bg-gradient-to-r from-emerald-400 via-sky-400 to-violet-400 transition-all duration-500"
            style={{ width: `${Math.max(progressPct, isRunning ? 3 : 0)}%` }}
          />
        </div>
      </div>

      {/* 5 Neon KPI Cards (30d Window) */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-2.5 text-xs">
        <div className="rounded-xl border border-slate-800/80 bg-slate-950/75 p-3">
          <div className="text-slate-400">30d 記錄 / 已結算</div>
          <div className="mt-1 font-mono text-base font-extrabold text-white tabular-nums">
            {paperOpened} <span className="text-xs font-normal text-slate-500">/ {paperClosed} 筆</span>
          </div>
          <div className="mt-0.5 text-[11px] text-slate-400 font-mono">
            勝 {wins} · 負 {losses}
          </div>
        </div>

        <div className="rounded-xl border border-slate-800/80 bg-slate-950/75 p-3">
          <div className="text-slate-400">30d 實戰勝率</div>
          <div
            className={`mt-1 font-mono text-base font-extrabold tabular-nums ${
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
          <div className="mt-0.5 text-[11px] text-slate-400">門檻 ≥ 45%</div>
        </div>

        <div className="rounded-xl border border-slate-800/80 bg-slate-950/75 p-3">
          <div className="text-slate-400">30d 獲利因子 (PF)</div>
          <div
            className={`mt-1 font-mono text-base font-extrabold tabular-nums ${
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
          <div className="mt-0.5 text-[11px] text-slate-400">門檻 ≥ 1.15</div>
        </div>

        <div className="rounded-xl border border-slate-800/80 bg-slate-950/75 p-3">
          <div className="text-slate-400">30d 單筆期望值</div>
          <div
            className={`mt-1 font-mono text-base font-extrabold tabular-nums ${
              expR === null
                ? 'text-slate-300'
                : expR > 0
                  ? 'text-emerald-300'
                  : 'text-rose-400'
            }`}
          >
            {expR !== null ? `${expR >= 0 ? '+' : ''}${expR.toFixed(2)}R` : '待累積'}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-400">含手續費與滑點</div>
        </div>

        <div className="rounded-xl border border-slate-800/80 bg-slate-950/75 p-3 col-span-2 lg:col-span-1">
          <div className="text-slate-400">30d 最大回撤 (MDD)</div>
          <div
            className={`mt-1 font-mono text-base font-extrabold tabular-nums ${
              mddR === null
                ? 'text-slate-300'
                : Math.abs(mddR) <= 6
                  ? 'text-emerald-300'
                  : Math.abs(mddR) <= 8
                    ? 'text-amber-300'
                    : 'text-rose-400'
            }`}
          >
            {mddR !== null && paperClosed > 0 ? `${Math.abs(mddR).toFixed(2)}R` : '數據不可得'}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-400">上限 ≤ 8.0R</div>
        </div>
      </div>

      {/* Go-Live 4-Gate Readiness Checklist */}
      <div className="rounded-xl border border-slate-800/80 bg-slate-950/70 p-3 space-y-2 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-bold text-slate-200 flex items-center gap-1.5">
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
            <span>紙上前瞻 4 大達標檢核（僅供觀察，不代表可實盤）</span>
          </span>
          <span
            className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold border ${
              allGatesPassed
                ? 'border-emerald-400/50 bg-emerald-500/15 text-emerald-300'
                : 'border-amber-400/40 bg-amber-500/10 text-amber-300'
            }`}
          >
            {allGatesPassed ? '紙上樣本已達觀察門檻' : '尚未達標 · 維持 PAPER ONLY'}
          </span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 text-[11px]">
          {[
            { ok: gateSample, label: '樣本充足（滿 30 天且 ≥30 筆）' },
            { ok: gatePf, label: '實戰 Profit Factor ≥ 1.15' },
            { ok: gateMdd, label: '最大回撤 MDD ≤ 8.0R' },
            { ok: gateWr, label: '實戰勝率 ≥ 45%' },
          ].map((item, idx) => (
            <div
              key={idx}
              className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 ${
                item.ok
                  ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-200'
                  : 'border-slate-800 bg-slate-900/60 text-slate-400'
              }`}
            >
              {item.ok ? (
                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
              ) : (
                <CircleDashed className="h-3.5 w-3.5 text-slate-500 shrink-0" />
              )}
              <span>{item.label}</span>
            </div>
          ))}
        </div>
      </div>

      {/* Recent Auto-Recorded Forward Signals */}
      {signals.length > 0 && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-xs">
            <span className="font-bold text-slate-200 flex items-center gap-1.5">
              <Activity className="h-3.5 w-3.5 text-sky-400" />
              <span>最近自動記錄的前瞻模擬訊號（共 {signals.length} 筆）</span>
            </span>
          </div>
          <div className="overflow-x-auto rounded-xl border border-slate-800/80 bg-slate-950/75">
            <table className="w-full text-left text-[11px] font-mono tabular-nums">
              <thead className="border-b border-slate-800 text-slate-400">
                <tr>
                  <th className="px-3 py-2">時間 (台北)</th>
                  <th className="px-3 py-2">標的</th>
                  <th className="px-3 py-2">方向</th>
                  <th className="px-3 py-2">狀態</th>
                  <th className="px-3 py-2 text-right">進場參考</th>
                  <th className="px-3 py-2 text-right">淨 R 損益</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60 text-slate-200">
                {signals.slice(0, 10).map((sig) => {
                  const rVal = sig.netR ?? sig.resultR ?? null;
                  return (
                  <tr key={sig.signalId} className="hover:bg-slate-900/50">
                    <td className="px-3 py-1.5 text-slate-400 whitespace-nowrap">
                      {sig.signalDetectedAt ? formatTaipeiDateTime(sig.signalDetectedAt) : '—'}
                    </td>
                    <td className="px-3 py-1.5 font-bold text-white">{sig.symbol}</td>
                    <td
                      className={`px-3 py-1.5 font-bold ${
                        sig.direction === 'LONG'
                          ? 'text-emerald-400'
                          : sig.direction === 'SHORT'
                            ? 'text-rose-400'
                            : 'text-slate-400'
                      }`}
                    >
                      {sig.direction}
                    </td>
                    <td className="px-3 py-1.5">
                      <span className="rounded bg-slate-900 border border-slate-700 px-1.5 py-0.5 text-[10px]">
                        {sig.status}
                      </span>
                    </td>
                    <td className="px-3 py-1.5 text-right">
                      {sig.entryReferencePrice !== null && sig.entryReferencePrice !== undefined
                        ? sig.entryReferencePrice
                        : '—'}
                    </td>
                    <td
                      className={`px-3 py-1.5 text-right font-bold ${
                        (rVal ?? 0) > 0
                          ? 'text-emerald-400'
                          : (rVal ?? 0) < 0
                            ? 'text-rose-400'
                            : 'text-slate-400'
                      }`}
                    >
                      {rVal !== null
                        ? `${rVal >= 0 ? '+' : ''}${rVal.toFixed(2)}R`
                        : '追蹤中'}
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Cloud Persistence Note */}
      <div className="rounded-xl border border-sky-500/30 bg-sky-950/20 px-3.5 py-2 text-[11px] text-sky-200/90 leading-relaxed">
        {(status as { cloudSync?: { enabled?: boolean; databaseId?: string | null } } | null)
          ?.cloudSync?.enabled ? (
          <>
            ☁️ <strong>Firestore 雲端持久化已連線（{(status as { cloudSync?: { databaseId?: string | null } }).cloudSync?.databaseId ?? 'data-hunter-db'}）：</strong>
            你的 30 天起始時間、自動前瞻訊號與模擬帳本已自動同步至 Google Cloud Firestore，即使容器重啟也不會遺失紀錄。
          </>
        ) : (
          <>
            💡 <strong>雲端持久化提醒：</strong>
            目前為本地 SQLite 儲存；部署到 Cloud Run 並啟用 Firestore（<code>data-hunter-db</code>）後，30 天前瞻紀錄會自動同步至雲端永久保存。
          </>
        )}
      </div>
    </div>
  );
};
