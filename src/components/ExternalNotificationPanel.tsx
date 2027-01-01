import React from 'react';
import { Bell, CheckCircle2, ChevronDown, Send, ShieldAlert } from 'lucide-react';
import { formatTaipeiTime } from '../utils/taipeiTime.ts';
import {
  ExternalNotificationChannel,
  ExternalNotificationStatusResponse,
} from '../types/market.ts';

interface ExternalNotificationPanelProps {
  status: ExternalNotificationStatusResponse | null;
  loading: boolean;
  testingChannel: ExternalNotificationChannel | null;
  testFeedback: {
    channel: ExternalNotificationChannel;
    ok: boolean;
    message: string;
  } | null;
  selectedSymbol: string;
  onUpdateConfig: (patch: {
    telegramEnabled?: boolean;
    discordEnabled?: boolean;
    notifyFormalSmc?: boolean;
    notifyEarlyIgnition?: boolean;
  }) => void;
  onSendTest: (channel: ExternalNotificationChannel) => void;
}

export const ExternalNotificationPanel: React.FC<
  ExternalNotificationPanelProps
> = ({
  status,
  loading,
  testingChannel,
  testFeedback,
  selectedSymbol,
  onUpdateConfig,
  onSendTest,
}) => {
  const cfg = status?.config ?? {
    telegramEnabled: false,
    discordEnabled: false,
    notifyFormalSmc: true,
    notifyEarlyIgnition: true,
    updatedAt: '',
  };
  const env = status?.envReadiness ?? {
    telegramConfigured: false,
    telegramMissingVars: ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID'],
    discordConfigured: false,
    discordMissingVars: ['DISCORD_WEBHOOK_URL'],
  };
  const logs = status?.recentLogs ?? [];

  return (
    <div
      id="external-notifications-panel"
      className="@container hud-glass p-4 space-y-3.5 overflow-hidden"
    >
      <div className="cyber-scanline absolute top-0 left-0 right-0" />

      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <Bell className="h-4 w-4 text-cyan-400 shrink-0" />
          <h3 className="text-sm font-bold text-slate-100 tracking-wide">
            外部通知控制台 (Telegram · Discord)
          </h3>
          <span className="hud-skill-pill !py-0.5 !text-[10px] font-mono">
            僅限 Live 訊號 · PAPER ONLY
          </span>
        </div>
        <span className="text-[11px] text-slate-400">
          敏感金鑰僅存後端環境變數
        </span>
      </div>

      {/* Template 3: Frameless 2-Column Channel Controls */}
      <div className="hud-metric-strip">
        <div className="grid grid-cols-1 md:grid-cols-2 hud-metric-divider">
          {/* Telegram */}
          <div className="hud-metric-cell !p-3.5 space-y-2.5 min-w-0">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="text-xs font-bold text-slate-100">
                  Telegram Bot 推播
                </div>
                <div className="mt-0.5 text-[11px] font-mono truncate">
                  {env.telegramConfigured ? (
                    <span className="text-emerald-400">
                      環境變數已就緒 (TOKEN / CHAT_ID)
                    </span>
                  ) : (
                    <span
                      className="text-amber-300"
                      title={`尚未設定: ${env.telegramMissingVars.join(', ')}`}
                    >
                      尚未設定: {env.telegramMissingVars.join(', ')}
                    </span>
                  )}
                </div>
              </div>
              <button
                type="button"
                disabled={loading}
                onClick={() =>
                  onUpdateConfig({ telegramEnabled: !cfg.telegramEnabled })
                }
                className={`hud-skill-pill !px-3 !py-1 !text-[11px] font-semibold cursor-pointer active:scale-95 whitespace-nowrap shrink-0 disabled:opacity-50 ${
                  cfg.telegramEnabled ? 'hud-skill-pill-green' : ''
                }`}
              >
                {cfg.telegramEnabled ? '已啟用外發' : '已停用'}
              </button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[10px] text-slate-400">
                官方 API 直連 · 10 分鐘同軌冷卻
              </span>
              <button
                type="button"
                disabled={loading || testingChannel !== null}
                onClick={() => onSendTest('TELEGRAM')}
                className="hud-skill-pill hud-skill-pill-on !px-3 !py-1 !text-[11px] font-semibold cursor-pointer active:scale-95 whitespace-nowrap shrink-0 disabled:opacity-50"
              >
                <Send className="h-3 w-3 shrink-0" />
                <span>
                  {testingChannel === 'TELEGRAM'
                    ? '發送測試中...'
                    : `測試通知 (${selectedSymbol})`}
                </span>
              </button>
            </div>
          </div>

          {/* Discord */}
          <div className="hud-metric-cell !p-3.5 space-y-2.5 min-w-0">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="text-xs font-bold text-slate-100">
                  Discord Webhook 推播
                </div>
                <div className="mt-0.5 text-[11px] font-mono truncate">
                  {env.discordConfigured ? (
                    <span className="text-emerald-400">
                      環境變數已就緒 (DISCORD_WEBHOOK_URL)
                    </span>
                  ) : (
                    <span
                      className="text-amber-300"
                      title={`尚未設定: ${env.discordMissingVars.join(', ')}`}
                    >
                      尚未設定: {env.discordMissingVars.join(', ')}
                    </span>
                  )}
                </div>
              </div>
              <button
                type="button"
                disabled={loading}
                onClick={() =>
                  onUpdateConfig({ discordEnabled: !cfg.discordEnabled })
                }
                className={`hud-skill-pill !px-3 !py-1 !text-[11px] font-semibold cursor-pointer active:scale-95 whitespace-nowrap shrink-0 disabled:opacity-50 ${
                  cfg.discordEnabled ? 'hud-skill-pill-green' : ''
                }`}
              >
                {cfg.discordEnabled ? '已啟用外發' : '已停用'}
              </button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[10px] text-slate-400">
                限官方 discord.com Webhook · 卡片推播
              </span>
              <button
                type="button"
                disabled={loading || testingChannel !== null}
                onClick={() => onSendTest('DISCORD')}
                className="hud-skill-pill hud-skill-pill-on !px-3 !py-1 !text-[11px] font-semibold cursor-pointer active:scale-95 whitespace-nowrap shrink-0 disabled:opacity-50"
              >
                <Send className="h-3 w-3 shrink-0" />
                <span>
                  {testingChannel === 'DISCORD'
                    ? '發送測試中...'
                    : `測試通知 (${selectedSymbol})`}
                </span>
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Template 1 + Template 2: Tactical Event Subscriptions Bar */}
      <div className="hud-status-bar px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2.5 text-xs">
        <span className="text-slate-300 font-medium">
          觸發外推事件訂閱（兩軌獨立冷卻與去重）：
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={loading}
            onClick={() =>
              onUpdateConfig({ notifyFormalSmc: !cfg.notifyFormalSmc })
            }
            className={`hud-skill-pill !px-3 !py-1 !text-[11px] font-semibold cursor-pointer active:scale-95 whitespace-nowrap shrink-0 ${
              cfg.notifyFormalSmc ? 'hud-skill-pill-green' : ''
            }`}
          >
            {cfg.notifyFormalSmc ? '✓ 正式 SMC 候選' : '正式 SMC 候選 (關)'}
          </button>

          <button
            type="button"
            disabled={loading}
            onClick={() =>
              onUpdateConfig({ notifyEarlyIgnition: !cfg.notifyEarlyIgnition })
            }
            className={`hud-skill-pill !px-3 !py-1 !text-[11px] font-semibold cursor-pointer active:scale-95 whitespace-nowrap shrink-0 ${
              cfg.notifyEarlyIgnition ? 'hud-skill-pill-on' : ''
            }`}
          >
            {cfg.notifyEarlyIgnition ? '✓ 早鳥起漲訊號' : '早鳥起漲訊號 (關)'}
          </button>
        </div>
      </div>

      {testFeedback && (
        <div
          className={`flex items-center gap-2 rounded-full border px-3.5 py-1.5 text-xs font-mono ${
            testFeedback.ok
              ? 'border-emerald-400/45 bg-emerald-950/30 text-emerald-200'
              : 'border-amber-400/45 bg-amber-950/30 text-amber-200'
          }`}
        >
          {testFeedback.ok ? (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
          ) : (
            <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-amber-400" />
          )}
          <span className="truncate">
            [{testFeedback.channel}] {testFeedback.message}
          </span>
        </div>
      )}

      {/* Template 5: Collapsible External Dispatch Audit Log Drawer */}
      <details className="hud-intel-drawer px-3 py-1.5 text-xs">
        <summary className="cursor-pointer select-none flex items-center justify-between gap-2 text-cyan-200/90 font-medium">
          <span>外部推播審計紀錄（最近 {logs.length} 筆）</span>
          <ChevronDown className="h-3.5 w-3.5 text-cyan-300/70 shrink-0" />
        </summary>
        <div className="mt-2.5 pt-2.5 border-t border-cyan-400/15 overflow-x-auto max-h-[260px] overflow-y-auto">
          <table className="w-full text-left text-xs font-mono tabular-nums">
            <thead className="border-b border-cyan-400/15 text-slate-400 text-[11px]">
              <tr>
                <th className="py-1.5 px-2">時間</th>
                <th className="py-1.5 px-2">通道</th>
                <th className="py-1.5 px-2">標的</th>
                <th className="py-1.5 px-2">軌道</th>
                <th className="py-1.5 px-2">狀態</th>
                <th className="py-1.5 px-2">說明</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-cyan-400/10">
              {logs.length === 0 ? (
                <tr>
                  <td
                    colSpan={6}
                    className="py-4 text-center font-sans text-slate-500"
                  >
                    尚無外部推播紀錄；可設定後端環境變數並點擊「測試通知」驗證連線。
                  </td>
                </tr>
              ) : (
                logs.map((log) => (
                  <tr key={log.id} className="hover:bg-cyan-500/[0.04]">
                    <td className="py-1.5 px-2 text-slate-400 whitespace-nowrap">
                      {formatTaipeiTime(log.createdAt)}
                    </td>
                    <td className="py-1.5 px-2 text-slate-200 whitespace-nowrap">
                      {log.channel}
                    </td>
                    <td className="py-1.5 px-2 font-semibold text-amber-300 whitespace-nowrap">
                      {log.symbol}
                    </td>
                    <td className="py-1.5 px-2 text-slate-300 whitespace-nowrap">
                      {log.track === 'FORMAL_SMC'
                        ? '正式 SMC'
                        : log.track === 'EARLY_IGNITION'
                          ? '早鳥起漲'
                          : '手動測試'}
                    </td>
                    <td className="py-1.5 px-2 whitespace-nowrap">
                      <span
                        className={
                          log.status === 'DELIVERED'
                            ? 'text-emerald-400 font-semibold'
                            : log.status === 'SEND_FAILED' ||
                                log.status === 'SKIPPED_UNCONFIGURED'
                              ? 'text-rose-400 font-semibold'
                              : 'text-amber-300'
                        }
                      >
                        {log.status}
                      </span>
                    </td>
                    <td className="py-1.5 px-2 font-sans text-slate-300 max-w-[280px] truncate">
                      {log.reason}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
};
