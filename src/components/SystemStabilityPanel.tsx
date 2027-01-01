import React from 'react';
import { Activity, ChevronDown, Database, ShieldCheck } from 'lucide-react';
import { formatTaipeiDateTime, formatTaipeiTime } from '../utils/taipeiTime.ts';
import {
  PaperMonitorStatusResponse,
  SmcScanStatusResponse,
  SystemDatabaseHealthResponse,
  SystemWatchdogStatusResponse,
  WatchdogConfig,
} from '../types/market.ts';

interface SystemStabilityPanelProps {
  systemDbHealth: SystemDatabaseHealthResponse | null;
  activeSmc: SmcScanStatusResponse | PaperMonitorStatusResponse | null;
  dbCheckLoading: boolean;
  onRunSystemDbCheck: () => void;
  watchdogStatus?: SystemWatchdogStatusResponse | null;
  watchdogLoading?: boolean;
  onRunWatchdogCheck?: () => void;
  onUpdateWatchdogConfig?: (
    patch: Partial<Omit<WatchdogConfig, 'updatedAt'>>
  ) => void;
}

export const SystemStabilityPanel: React.FC<SystemStabilityPanelProps> = ({
  systemDbHealth,
  activeSmc,
  dbCheckLoading,
  onRunSystemDbCheck,
  watchdogStatus,
  watchdogLoading = false,
  onRunWatchdogCheck,
  onUpdateWatchdogConfig,
}) => {
  const smcOnly = activeSmc as SmcScanStatusResponse | null;
  const stalledSuspected = systemDbHealth?.stalledSuspected ?? smcOnly?.stalledSuspected ?? false;
  const dbHealthy = systemDbHealth?.integrityCheckPassed !== false;
  const maxConc =
    systemDbHealth?.maxConcurrency ??
    smcOnly?.maxConcurrency ??
    smcOnly?.config?.maxConcurrency ??
    2;
  const runningJobs = systemDbHealth?.runningJobCount ?? smcOnly?.runningJobCount ?? 0;
  const concValid = systemDbHealth?.concurrencyValid ?? smcOnly?.concurrencyValid ?? true;
  const concPct = Math.min(100, Math.max(0, (runningJobs / Math.max(1, maxConc)) * 100));
  const rateLimit429 = systemDbHealth?.rateLimit429Count ?? smcOnly?.rateLimitCount ?? 0;
  const http503 = systemDbHealth?.http503Count ?? 0;

  return (
    <div className="@container hud-glass p-4 text-xs text-slate-300 space-y-3.5 overflow-hidden">
      <div className="cyber-scanline absolute top-0 left-0 right-0" />

      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <ShieldCheck className="h-4 w-4 text-emerald-400 shrink-0" />
          <span className="font-bold text-slate-100 tracking-wide">
            系統穩定性 &amp; SQLite 監控中心
          </span>
          <span
            className={`hud-skill-pill !py-0.5 !text-[10px] font-mono ${
              dbHealthy ? 'hud-skill-pill-green' : 'hud-skill-pill-rose'
            }`}
          >
            SQLite {dbHealthy ? 'HEALTHY' : 'CORRUPTED'} · WAL={systemDbHealth?.walStatus ?? 'ACTIVE'}
          </span>
          <span className="hud-skill-pill hud-skill-pill-on !py-0.5 !text-[10px] font-mono">
            快取 {systemDbHealth?.cacheHealth ?? 'HEALTHY'} ({smcOnly?.cacheStatusLabel ?? '可用'})
          </span>
        </div>

        <button
          type="button"
          disabled={dbCheckLoading}
          onClick={onRunSystemDbCheck}
          className="hud-skill-pill hud-skill-pill-green !px-3 !py-1 !text-[11px] font-semibold active:scale-95 cursor-pointer disabled:opacity-50"
        >
          <Database className="h-3 w-3 shrink-0" />
          <span>{dbCheckLoading ? 'SQLite 檢查備份中...' : '執行 SQLite 檢查與安全備份'}</span>
        </button>
      </div>

      {/* Template 1: Tactical Status Bar (Concurrency HP Bar + API Error Telemetry + Watchdog) */}
      <div
        id="system-watchdog-panel"
        className="hud-status-bar px-3.5 py-2.5 space-y-2.5"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3 min-w-0">
            {/* Concurrency Energy Gauge */}
            <div className="flex items-center gap-2 font-mono text-[11px]">
              <span className="text-slate-400 font-sans">並行負載</span>
              <div className="w-20 h-2 rounded-full bg-slate-900/90 overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all duration-500 ${
                    !concValid
                      ? 'bg-rose-500'
                      : concPct >= 90
                        ? 'bg-amber-400'
                        : 'bg-gradient-to-r from-cyan-400 to-emerald-400'
                  }`}
                  style={{ width: `${Math.max(8, concPct)}%` }}
                />
              </div>
              <span className={concValid ? 'text-cyan-200 font-bold' : 'text-rose-300 font-bold'}>
                {runningJobs}/{maxConc}
              </span>
            </div>

            <span className="text-slate-700">|</span>

            <div className="flex flex-wrap items-center gap-2.5 font-mono text-[11px]">
              <span>
                429:{' '}
                <strong className={rateLimit429 > 0 ? 'text-amber-300' : 'text-emerald-300'}>
                  {rateLimit429}
                </strong>
              </span>
              <span>
                503:{' '}
                <strong className={http503 > 0 ? 'text-rose-300' : 'text-emerald-300'}>
                  {http503}
                </strong>
              </span>
              <span>
                Stalled:{' '}
                <strong className={stalledSuspected ? 'text-rose-400' : 'text-emerald-300'}>
                  {stalledSuspected ? 'YES' : 'NO'}
                </strong>
              </span>
            </div>

            <span className="text-slate-700">|</span>

            <span
              className={`hud-skill-pill !py-0.5 !text-[10px] font-mono ${
                watchdogStatus?.config?.enabled ? 'hud-skill-pill-green' : ''
              }`}
            >
              <Activity className="h-3 w-3 shrink-0" />
              <span>
                Watchdog:{' '}
                {watchdogStatus?.config?.enabled
                  ? watchdogStatus.running
                    ? 'RUNNING'
                    : 'IDLE'
                  : 'OFF'}
              </span>
            </span>
          </div>

          {onRunWatchdogCheck && (
            <button
              type="button"
              disabled={watchdogLoading}
              onClick={onRunWatchdogCheck}
              className="hud-skill-pill hud-skill-pill-on !px-3 !py-1 !text-[11px] font-semibold active:scale-95 cursor-pointer disabled:opacity-50"
            >
              {watchdogLoading ? 'Watchdog 巡檢中...' : '執行 Watchdog 心跳與備份'}
            </button>
          )}
        </div>

        {/* Watchdog Toggle Pills + Heartbeat Summary */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-cyan-400/15 text-[11px]">
          <div className="flex flex-wrap items-center gap-3 font-mono text-slate-400">
            <span>
              心跳:{' '}
              <strong className="text-slate-200">
                {watchdogStatus?.lastHeartbeatAt
                  ? formatTaipeiDateTime(watchdogStatus.lastHeartbeatAt)
                  : '尚未觸發'}
              </strong>
            </span>
            <span>
              自動備份:{' '}
              <strong className="text-emerald-300">
                {watchdogStatus?.autoBackupsCount ?? 0} 次
              </strong>
              {watchdogStatus?.lastAutoBackupAt
                ? ` (${formatTaipeiTime(watchdogStatus.lastAutoBackupAt)})`
                : ''}
            </span>
            <span>
              外部告警:{' '}
              <strong className="text-amber-300">
                {watchdogStatus?.alertsDispatchedCount ?? 0} 次
              </strong>
            </span>
          </div>

          {onUpdateWatchdogConfig && watchdogStatus?.config && (
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { key: 'enabled', label: '啟用 Watchdog', val: watchdogStatus.config.enabled },
                  { key: 'alertOnStall', label: '卡死告警', val: watchdogStatus.config.alertOnStall },
                  { key: 'alertOnDbRecovery', label: 'DB 恢復', val: watchdogStatus.config.alertOnDbRecovery },
                  { key: 'alertOnApiErrorSpike', label: 'API 激增', val: watchdogStatus.config.alertOnApiErrorSpike },
                ] as const
              ).map((item) => (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => onUpdateWatchdogConfig({ [item.key]: !item.val })}
                  className={`hud-skill-pill !px-2.5 !py-0.5 !text-[10px] cursor-pointer active:scale-95 ${
                    item.val ? 'hud-skill-pill-green' : ''
                  }`}
                >
                  {item.val ? '✓ ' : ''}
                  {item.label}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Template 3: Frameless 4-Column Core Telemetry Strip */}
      <div className="hud-metric-strip">
        <div className="grid grid-cols-2 @3xl:grid-cols-4 hud-metric-divider font-mono tabular-nums text-xs">
          <div className="hud-metric-cell !py-2.5 !px-3 space-y-0.5 min-w-0">
            <div className="font-sans text-[10px] text-slate-400/80 truncate">
              Worker 狀態 / 速率
            </div>
            <div className="text-sm font-extrabold text-emerald-300 truncate">
              {systemDbHealth?.progressRatePerMinute ?? smcOnly?.progressRatePerMinute ?? 0}/min
            </div>
            <div className="text-[10px] text-slate-400 truncate">
              M:{systemDbHealth?.monitorWorkerState ?? smcOnly?.monitorWorkerState ?? 'RUNNING'} · S:
              {systemDbHealth?.scanWorkerState ?? smcOnly?.scanWorkerState ?? 'IDLE'} · Q:
              {systemDbHealth?.queueWorkerState ?? smcOnly?.queueWorkerState ?? 'HEALTHY'}
            </div>
          </div>

          <div className="hud-metric-cell !py-2.5 !px-3 space-y-0.5 min-w-0">
            <div className="font-sans text-[10px] text-slate-400/80 truncate">
              最舊 PENDING 等待
            </div>
            <div className="text-sm font-extrabold text-amber-300 truncate">
              {systemDbHealth?.oldestPendingAgeMs ?? smcOnly?.oldestPendingAgeMs ?? 0}ms
            </div>
            <div className="text-[10px] text-slate-400 truncate">
              最後錯誤: {systemDbHealth?.lastError ?? '無異常'}
            </div>
          </div>

          <div className="hud-metric-cell !py-2.5 !px-3 space-y-0.5 min-w-0">
            <div className="font-sans text-[10px] text-slate-400/80 truncate">
              SQLite 實例 &amp; 備份
            </div>
            <div className="text-sm font-extrabold text-cyan-300 truncate">
              v{systemDbHealth?.statsVersion ?? smcOnly?.statsVersion ?? 1} · {systemDbHealth?.cacheRowCount ?? 0} 列
            </div>
            <div className="text-[10px] text-slate-400 truncate">
              備份: {systemDbHealth?.backupFileVerified ? 'READABLE_OK' : 'PENDING'}
            </div>
          </div>

          <div className="hud-metric-cell !py-2.5 !px-3 space-y-0.5 min-w-0">
            <div className="font-sans text-[10px] text-slate-400/80 truncate">
              24h 監控窗口狀態
            </div>
            <div className="text-sm font-extrabold text-emerald-300 truncate">
              {systemDbHealth?.monitoringWindows?.['24h']?.windowStatus ?? 'RUNNING'}
            </div>
            <div className="text-[10px] text-slate-400 truncate">
              剩餘 {systemDbHealth?.monitoringWindows?.['24h']?.remainingDuration ?? '24h 00m'}
            </div>
          </div>
        </div>
      </div>

      {/* Template 5: Slim Collapsible Diagnostic & Watchdog Events Drawer */}
      <details className="hud-intel-drawer px-3 py-1.5 text-[11px]">
        <summary className="cursor-pointer select-none flex flex-wrap items-center justify-between gap-2 text-cyan-200/90 font-medium">
          <span>
            進階穩定性診斷（窗口收尾 · 重啟計數 · Watchdog 近期紀錄 {watchdogStatus?.recentEvents?.length ?? 0} 筆）
          </span>
          <ChevronDown className="h-3.5 w-3.5 text-cyan-300/70 shrink-0" />
        </summary>
        <div className="mt-2.5 pt-2.5 border-t border-cyan-400/15 space-y-2 font-mono text-[11px] text-slate-300">
          <div className="flex flex-wrap items-center gap-3 text-cyan-200/85 font-sans text-[11px]">
            <span>• PENDING 不等於 WAIT</span>
            <span>• 掃描中不代表候選已確認</span>
            <span>• 候選數為 0 不代表服務故障</span>
          </div>

          <div className="grid grid-cols-1 @2xl:grid-cols-2 gap-2 text-[10px] text-slate-400 pt-1 border-t border-cyan-400/10">
            <div>
              最後進度: {systemDbHealth?.lastProgressAt ?? smcOnly?.lastProgressAt ?? 'N/A'} ｜ 完成:{' '}
              {systemDbHealth?.lastJobCompletedAt ?? smcOnly?.lastJobCompletedAt ?? 'N/A'}
            </div>
            <div>
              DB ID: {systemDbHealth?.databaseInstanceId ?? 'N/A'} ｜ 最後備份:{' '}
              {systemDbHealth?.lastBackupAt ?? '尚未備份'}
            </div>
            <div>
              本窗口重啟: 計畫 {systemDbHealth?.windowPlannedRestartCount ?? smcOnly?.windowPlannedRestartCount ?? 0} / 非預期{' '}
              {systemDbHealth?.windowUnexpectedRestartCount ?? smcOnly?.windowUnexpectedRestartCount ?? 0} · Lease 恢復{' '}
              {systemDbHealth?.windowLeaseRecoveryCount ?? smcOnly?.windowLeaseRecoveryCount ?? 0}
            </div>
            <div>
              72h 窗口: {systemDbHealth?.monitoringWindows?.['72h']?.windowStatus ?? 'RUNNING'} (
              {systemDbHealth?.monitoringWindows?.['72h']?.remainingDuration ?? '72h'}) ｜ 上一窗口:{' '}
              {systemDbHealth?.previousWindows?.['24h']?.windowStatus ?? '無紀錄'}
            </div>
          </div>

          {watchdogStatus?.recentEvents && watchdogStatus.recentEvents.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 pt-1.5 border-t border-cyan-400/10">
              {watchdogStatus.recentEvents.slice(0, 5).map((ev) => (
                <span
                  key={ev.id}
                  className={`hud-skill-pill !px-2.5 !py-0.5 !text-[10px] ${
                    ev.severity === 'CRITICAL'
                      ? 'hud-skill-pill-rose'
                      : ev.severity === 'WARNING'
                        ? 'hud-skill-pill-amber'
                        : ''
                  }`}
                >
                  [{ev.eventType}] {ev.messageZh}
                  {ev.notifiedExternal ? ' · 已推播' : ''}
                </span>
              ))}
            </div>
          )}
        </div>
      </details>
    </div>
  );
};
