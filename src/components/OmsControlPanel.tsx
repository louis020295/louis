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

  const fetchStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/oms/status');
      if (res.ok) {
        setStatus((await res.json()) as OmsStatusResponse);
      }
    } catch {
      // ignore transient network errors
    }
  }, []);

  useEffect(() => {
    void fetchStatus();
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
      setFeedback('OMS 請求失敗，請稍後重試');
    } finally {
      setLoading(false);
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
              className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition cursor-pointer ${
                status.mode === m
                  ? 'bg-sky-500/20 border-sky-400/55 text-sky-200 shadow-[0_0_12px_-4px_rgba(56,189,248,0.5)]'
                  : 'bg-slate-950/70 border-slate-800 text-slate-400 hover:text-slate-200'
              }`}
            >
              {m === 'PAPER_ONLY' ? '紙上模擬' : m === 'SEMI_AUTO_CONFIRM' ? '半自動確認' : '自動模擬'}
            </button>
          ))}

          <button
            disabled={loading}
            onClick={() => void callOms('/api/oms/reconcile')}
            className="px-2.5 py-1 rounded-lg text-[11px] font-bold border border-slate-700 bg-slate-900/90 text-slate-200 hover:border-sky-400/50 flex items-center gap-1 cursor-pointer"
          >
            <RefreshCw className="w-3 h-3" /> 倉位對帳
          </button>

          <button
            disabled={loading}
            onClick={() =>
              void callOms('/api/oms/kill-switch', {
                action: status.killSwitch.active ? 'reset' : 'engage',
                reason: '前端一鍵緊急熔斷',
              })
            }
            className={`px-2.5 py-1 rounded-lg text-[11px] font-extrabold border flex items-center gap-1 cursor-pointer ${
              status.killSwitch.active
                ? 'bg-emerald-500/20 border-emerald-400/45 text-emerald-300'
                : 'bg-rose-500/20 border-rose-500/50 text-rose-300 hover:bg-rose-500/30'
            }`}
          >
            <Power className="w-3 h-3" />
            {status.killSwitch.active ? '解除熔斷' : '一鍵熔斷'}
          </button>
        </div>
      </div>

      {/* Risk Guard Summary Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
        <div className="rounded-xl bg-slate-950/80 border border-slate-800/90 px-3 py-2">
          <div className="text-slate-400">持倉／同向限制</div>
          <div className="font-bold font-mono tabular-nums text-slate-100 mt-0.5">
            {status.counts.openOrFilled} / {status.riskConfig.maxConcurrentPositions} 倉（同向 ≤ {status.riskConfig.maxSameSidePositions}）
          </div>
        </div>
        <div className="rounded-xl bg-slate-950/80 border border-slate-800/90 px-3 py-2">
          <div className="text-slate-400">單日虧損熔斷線</div>
          <div className="font-bold font-mono tabular-nums text-rose-300 mt-0.5">{status.riskConfig.dailyLossLimitR} R／日</div>
        </div>
        <div className="rounded-xl bg-slate-950/80 border border-slate-800/90 px-3 py-2">
          <div className="text-slate-400">待確認／已攔截</div>
          <div className="font-bold font-mono tabular-nums text-sky-300 mt-0.5">
            待確認 {status.counts.awaitingConfirmation} · 攔截 {status.riskStats.totalBlocked}
          </div>
        </div>
        <div className="rounded-xl bg-slate-950/80 border border-slate-800/90 px-3 py-2 flex items-center justify-between gap-2">
          <div>
            <div className="text-slate-400">快速送單 (Paper)</div>
            <div className="text-[10px] text-slate-500">含硬止損＋50/50 分批</div>
          </div>
          <button
            disabled={loading || !canSubmitCurrent || status.killSwitch.active}
            onClick={handleSubmitCurrent}
            className="px-3 py-1.5 rounded-lg cyber-neon-btn font-extrabold disabled:opacity-40 flex items-center gap-1 cursor-pointer"
          >
            <Send className="w-3 h-3" /> 送單
          </button>
        </div>
      </div>

      {feedback && (
        <div className="rounded-lg bg-zinc-900 border border-zinc-700 px-3 py-1.5 text-[11px] text-amber-200">
          {feedback}
        </div>
      )}

      {/* Recent OMS Orders */}
      {status.orders.length > 0 && (
        <div className="space-y-1.5 max-h-40 overflow-y-auto pr-1">
          {status.orders.slice(0, 6).map((ord) => (
            <div
              key={ord.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-zinc-900/70 border border-zinc-800 px-2.5 py-1.5 text-[11px]"
            >
              <div className="flex items-center gap-2">
                <span className={ord.side === 'LONG' ? 'text-emerald-400 font-bold' : 'text-rose-400 font-bold'}>
                  {ord.symbol} {ord.side}
                </span>
                <span className="text-zinc-400">
                  @{ord.entryPrice} · SL {ord.bracket.hardStopLossPrice} · TP1 {ord.bracket.tp1Price}
                </span>
                <span className="px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-300 text-[10px]">{ord.status}</span>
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
                    className="px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 flex items-center gap-1 cursor-pointer"
                  >
                    <CheckCircle2 className="w-3 h-3" /> 確認
                  </button>
                )}
                {(ord.status === 'AWAITING_CONFIRMATION' || ord.status === 'OPEN') && (
                  <button
                    disabled={loading}
                    onClick={() => void callOms(`/api/oms/orders/${ord.id}/cancel`)}
                    className="px-2 py-0.5 rounded bg-zinc-800 text-zinc-300 border border-zinc-700 flex items-center gap-1 cursor-pointer"
                  >
                    <XCircle className="w-3 h-3" /> 撤單
                  </button>
                )}
                {(ord.status === 'OPEN' || ord.status === 'FILLED') && currentPrice && currentPrice > 0 && (
                  <button
                    disabled={loading}
                    onClick={() => void callOms(`/api/oms/orders/${ord.id}/close`, { exitPrice: currentPrice })}
                    className="px-2 py-0.5 rounded bg-amber-500/20 text-amber-200 border border-amber-500/40 cursor-pointer"
                  >
                    現價平倉
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
