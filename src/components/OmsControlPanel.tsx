import React, { useCallback, useEffect, useState } from 'react';
import { ShieldAlert, ShieldCheck, RefreshCw, Power, CheckCircle2, XCircle, Send } from 'lucide-react';
import type { PlaybookDecision } from '../types/market.ts';

interface OmsOrderItem {
  id: string;
  symbol: string;
  side: 'LONG' | 'SHORT';
  orderType: string;
  entryPrice: number;
  sizeMultiplier: number;
  playbook: string;
  status: string;
  statusDetailZh: string;
  bracket: {
    hardStopLossPrice: number;
    hardStopSyncedOnExchange: boolean;
    tp1Price: number;
    tp1ClosePct: number;
    tp2Price: number | null;
    tp2ClosePct: number;
  };
  realizedNetR: number | null;
  createdAtMs: number;
}

interface OmsStatusResponse {
  mode: 'PAPER_ONLY' | 'SEMI_AUTO_CONFIRM' | 'AUTO_PAPER' | 'LIVE_ENABLED';
  liveExecutionUnlocked: boolean;
  adapterName: string;
  isPaperAdapter: boolean;
  killSwitch: {
    active: boolean;
    reason: string | null;
    engagedAtMs: number | null;
  };
  riskConfig: {
    maxConcurrentPositions: number;
    maxSameSidePositions: number;
    dailyLossLimitR: number;
    lowProfitPairWindowTrades: number;
    lowProfitPairMinNetR: number;
  };
  riskStats: {
    totalChecked: number;
    totalAllowed: number;
    totalBlocked: number;
    lockedPairsCount: number;
  };
  counts: {
    awaitingConfirmation: number;
    openOrFilled: number;
    closed: number;
    blocked: number;
  };
  orders: OmsOrderItem[];
  lastReconciliation: {
    checkedAtMs: number;
    healthy: boolean;
    localOpenCount: number;
    exchangeOpenCount: number;
    discrepancies: Array<{ type: string; symbol: string; detailZh: string }>;
  } | null;
}

interface OmsControlPanelProps {
  decision?: PlaybookDecision | null;
  currentPrice?: number | null;
}

export const OmsControlPanel: React.FC<OmsControlPanelProps> = ({ decision, currentPrice }) => {
  const [status, setStatus] = useState<OmsStatusResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const mountedRef = React.useRef(true);

  const fetchStatus = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await fetch('/api/oms/status', { signal });
      if (res.ok && mountedRef.current) {
        setStatus((await res.json()) as OmsStatusResponse);
      }
    } catch {
      // ignore transient network errors or abort
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const controller = new AbortController();
    void fetchStatus(controller.signal);
    return () => {
      mountedRef.current = false;
      controller.abort();
    };
  }, [fetchStatus]);

  const callOms = async (url: string, body?: Record<string, unknown>) => {
    setLoading(true);
    setFeedback(null);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : '{}',
      });
      const json = await res.json();
      if (!mountedRef.current) return;
      if (json.status) setStatus(json.status as OmsStatusResponse);
      if (json.order?.statusDetailZh) setFeedback(json.order.statusDetailZh);
      else if (json.detailZh) setFeedback(json.detailZh);
      else if (json.report) {
        setFeedback(
          json.report.healthy
            ? `對帳正常一致（本地 ${json.report.localOpenCount} / 交易所 ${json.report.exchangeOpenCount}）`
            : `⚠️ 對帳發現 ${json.report.discrepancies.length} 項異常`
        );
      }
    } catch {
      if (mountedRef.current) setFeedback('OMS 請求失敗，請稍後重試');
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  };

  const canSubmitCurrent =
    Boolean(decision && decision.executionPlan && decision.trafficLight !== 'RED' && decision.side !== 'NEUTRAL');

  const handleSubmitCurrent = () => {
    if (!decision?.executionPlan || decision.side === 'NEUTRAL') return;
    const ep = decision.executionPlan;
    void callOms('/api/oms/submit', {
      symbol: decision.symbol,
      side: decision.side,
      entryPrice: ep.entryPrice,
      stopLoss: ep.stopLoss,
      tp1: ep.tp1,
      tp2: ep.tp2,
      sizeMultiplier: ep.suggestedSizeMultiplier || 1.0,
      orderType: decision.orderType === 'MARKET_OR_TRIGGER' ? 'MARKET_OR_TRIGGER' : 'LIMIT',
      playbook: decision.primaryPlaybook ?? 'SMC_IFVG',
      trafficLight: decision.trafficLight,
    });
  };

  if (!status) return null;

  return (
    <div className="cyber-glass relative overflow-hidden rounded-2xl p-4 space-y-3 text-xs">
      <div className="cyber-scanline absolute top-0 left-0 right-0" />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {status.killSwitch.active ? (
            <ShieldAlert className="w-4 h-4 text-rose-400" />
          ) : (
            <ShieldCheck className="w-4 h-4 text-emerald-400" />
          )}
          <span className="font-extrabold text-slate-100">OMS 安全下單骨架 &amp; 組合風控保護網</span>
          <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold border border-emerald-400/40 bg-emerald-400/15 text-emerald-300">
            {status.liveExecutionUnlocked ? 'LIVE UNLOCKED' : 'PAPER ONLY · 實盤硬鎖定'}
          </span>
          {status.killSwitch.active && (
            <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-rose-500/20 text-rose-300 border border-rose-500/45">
              🚨 熔斷停機中
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {(['PAPER_ONLY', 'SEMI_AUTO_CONFIRM', 'AUTO_PAPER'] as const).map((m) => (
            <button
              key={m}
              disabled={loading}
              onClick={() => void callOms('/api/oms/mode', { mode: m })}
              className={`rounded-full px-3 py-1 text-[11px] font-bold border transition-all duration-200 active:scale-95 cursor-pointer ${
                status.mode === m
                  ? 'border-cyan-400/65 bg-cyan-400/15 text-cyan-200 shadow-[0_0_12px_-3px_rgba(0,240,255,0.5)]'
                  : 'border-slate-700/60 bg-slate-950/60 text-slate-400 hover:text-slate-200'
              }`}
            >
              {m === 'PAPER_ONLY' ? '紙上模擬' : m === 'SEMI_AUTO_CONFIRM' ? '半自動確認' : '自動模擬'}
            </button>
          ))}

          <button
            disabled={loading}
            onClick={() => void callOms('/api/oms/reconcile')}
            className="hud-btn-secondary px-3 py-1 text-[11px] font-bold flex items-center gap-1 cursor-pointer"
          >
            <RefreshCw className="w-3 h-3 text-cyan-400" /> 對帳
          </button>

          <button
            disabled={loading}
            onClick={() =>
              void callOms('/api/oms/kill-switch', {
                action: status.killSwitch.active ? 'reset' : 'engage',
                reason: '前端一鍵緊急熔斷',
              })
            }
            className={`rounded-full px-3 py-1 text-[11px] font-extrabold border flex items-center gap-1 transition-all duration-200 active:scale-95 cursor-pointer ${
              status.killSwitch.active
                ? 'bg-emerald-500/20 border-emerald-400/55 text-emerald-300'
                : 'bg-rose-500/15 border-rose-500/55 text-rose-300 hover:bg-rose-500/25 shadow-[0_0_14px_-4px_rgba(244,63,94,0.45)]'
            }`}
          >
            <Power className="w-3 h-3" />
            {status.killSwitch.active ? '解除熔斷' : '一鍵熔斷'}
          </button>
        </div>
      </div>

      {/* Template 1: Tactical Status Bar — Position Capacity Energy Bar + Daily Loss Breaker + Quick Send */}
      {(() => {
        const posPct = Math.min(
          100,
          Math.round(
            (status.counts.openOrFilled / Math.max(1, status.riskConfig.maxConcurrentPositions)) * 100
          )
        );
        const nearCap = posPct >= 75;
        return (
          <div className="grid grid-cols-1 sm:grid-cols-12 items-center gap-4 pt-3 border-t border-cyan-400/12 text-xs">
            {/* Position Capacity Energy Track */}
            <div className="sm:col-span-5 space-y-1.5" title={`同向持倉上限：${status.riskConfig.maxSameSidePositions} 倉`}>
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-slate-400">持倉能量上限</span>
                <span className={`font-mono font-extrabold tabular-nums ${nearCap ? 'text-amber-300 animate-pulse' : 'text-cyan-200'}`}>
                  {status.counts.openOrFilled} / {status.riskConfig.maxConcurrentPositions} 倉
                </span>
              </div>
              <div className="hud-tug-track">
                <div
                  className={`h-full rounded-full transition-all duration-300 ${
                    nearCap
                      ? 'bg-gradient-to-r from-amber-400 to-rose-500 animate-pulse'
                      : 'bg-gradient-to-r from-cyan-400 to-emerald-400'
                  }`}
                  style={{ width: `${Math.max(posPct, 6)}%` }}
                />
              </div>
            </div>

            {/* Daily Loss Breaker + Blocked Counters (Frameless) */}
            <div className="sm:col-span-4 flex items-center justify-between sm:justify-around gap-3 font-mono tabular-nums">
              <div title="觸及單日虧損熔斷線將自動停單保護">
                <div className="font-sans text-[10px] text-slate-400/80">日熔斷線</div>
                <div className="text-sm font-black text-rose-400">{status.riskConfig.dailyLossLimitR}R</div>
              </div>
              <div className="h-6 w-px bg-cyan-400/15" />
              <div title="待人工確認／風控已攔截筆數">
                <div className="font-sans text-[10px] text-slate-400/80">待確認 / 攔截</div>
                <div className="text-sm font-black text-cyan-300">
                  {status.counts.awaitingConfirmation} / {status.riskStats.totalBlocked}
                </div>
              </div>
            </div>

            {/* Quick Paper Submit Pill */}
            <div className="sm:col-span-3 flex justify-end">
              <button
                disabled={loading || !canSubmitCurrent || status.killSwitch.active}
                onClick={handleSubmitCurrent}
                className="hud-btn-primary w-full sm:w-auto px-4 py-2 text-xs disabled:opacity-40 flex items-center justify-center gap-1.5 cursor-pointer"
                title="含強制硬止損與 50/50 分批止盈（PAPER ONLY）"
              >
                <Send className="w-3.5 h-3.5" /> 模擬送單
              </button>
            </div>
          </div>
        );
      })()}

      {feedback && (
        <div className="rounded-full border border-amber-400/40 bg-amber-500/10 px-3.5 py-1 text-[11px] text-amber-200">
          {feedback}
        </div>
      )}

      {/* Template 5: Slim Drawer for Recent OMS Orders */}
      {status.orders.length > 0 && (
        <details className="hud-intel-drawer px-3.5 py-2 text-xs">
          <summary className="cursor-pointer select-none flex items-center justify-between text-cyan-200 font-semibold">
            <span>📜 最近 OMS 模擬單紀錄（{status.orders.length} 筆）</span>
            <span className="text-[11px] text-slate-400">展開 ▾</span>
          </summary>
          <div className="mt-2 space-y-1.5 max-h-40 overflow-y-auto divide-y divide-cyan-400/10">
            {status.orders.slice(0, 6).map((ord) => (
              <div
                key={ord.id}
                className="flex flex-wrap items-center justify-between gap-2 pt-1.5 text-[11px]"
              >
                <div className="flex items-center gap-2">
                  <span className={ord.side === 'LONG' ? 'text-emerald-400 font-bold' : 'text-rose-400 font-bold'}>
                    {ord.symbol} {ord.side}
                  </span>
                  <span className="text-slate-400 font-mono">
                    @{ord.entryPrice} · SL {ord.bracket.hardStopLossPrice} · TP1 {ord.bracket.tp1Price}
                  </span>
                  <span className="rounded-full border border-cyan-400/20 bg-slate-900/80 px-2 py-0.5 text-slate-300 text-[10px]">
                    {ord.status}
                  </span>
                  {ord.realizedNetR !== null && (
                  <span className={ord.realizedNetR >= 0 ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                    {ord.realizedNetR >= 0 ? '+' : ''}{ord.realizedNetR}R
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1">
                {ord.status === 'AWAITING_CONFIRMATION' && (
                  <button
                    disabled={loading}
                    onClick={() => void callOms(`/api/oms/orders/${ord.id}/confirm`)}
                    className="rounded-full px-2.5 py-0.5 bg-emerald-500/20 text-emerald-300 border border-emerald-400/45 flex items-center gap-1 cursor-pointer active:scale-95"
                  >
                    <CheckCircle2 className="w-3 h-3" /> 確認
                  </button>
                )}
                {(ord.status === 'AWAITING_CONFIRMATION' || ord.status === 'OPEN') && (
                  <button
                    disabled={loading}
                    onClick={() => void callOms(`/api/oms/orders/${ord.id}/cancel`)}
                    className="rounded-full px-2.5 py-0.5 bg-slate-900 text-slate-300 border border-slate-700 flex items-center gap-1 cursor-pointer active:scale-95"
                  >
                    <XCircle className="w-3 h-3" /> 撤單
                  </button>
                )}
                {(ord.status === 'OPEN' || ord.status === 'FILLED') && currentPrice && currentPrice > 0 && (
                  <button
                    disabled={loading}
                    onClick={() => void callOms(`/api/oms/orders/${ord.id}/close`, { exitPrice: currentPrice })}
                    className="rounded-full px-2.5 py-0.5 bg-amber-500/20 text-amber-200 border border-amber-400/45 cursor-pointer active:scale-95"
                  >
                    現價平倉
                  </button>
                )}
              </div>
            </div>
          ))}
          </div>
        </details>
      )}
    </div>
  );
};
