import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Bot,
  Crown,
  GitBranch,
  Landmark,
  Layers,
  Maximize2,
  Minimize2,
  RotateCcw,
  Send,
  ShieldAlert,
  Sparkles,
  X,
} from 'lucide-react';
import {
  CouncilSpecialistOpinion,
  CouncilSpecialistStance,
  ExchangeId,
  SymbolDetailResponse,
  SymbolModelFitnessReport,
  TacticalCopilotChatMessage,
  TacticalCopilotChatRequest,
  TacticalCopilotChatResponse,
  TacticalCopilotQuickAction,
  TacticalCopilotSnapshotSummary,
  TacticalCopilotStance,
  TacticalCouncilReport,
  Timeframe,
} from '../types/market';

interface TacticalCopilotDrawerProps {
  symbol: string;
  timeframe: Timeframe;
  mode: 'live' | 'demo';
  exchange: ExchangeId;
  symbolDetail: SymbolDetailResponse | null;
  fitnessBars: 100 | 300 | 500;
  fitnessReport: SymbolModelFitnessReport | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Incrementing this nonce opens the drawer and auto-triggers a fresh roundtable */
  briefingTriggerNonce?: number;
}

const ROUNDTABLE_PROMPT =
  '請召開戰情圓桌會議，由 SMC、IFVG、ICT、訂單流四位專員各自發言，再由戰術總指揮統整最終裁決。';

const QUICK_PROMPTS: Array<{
  action: TacticalCopilotQuickAction;
  label: string;
  prompt: string;
}> = [
  {
    action: 'MAX_RISK',
    label: '⚠️ 現在進場最大風險？',
    prompt: '如果現在進場，最大的風險與數據矛盾點是什麼？請直接引用快照數值說明。',
  },
  {
    action: 'SL_TP_PLAN',
    label: '🎯 止損與分批止盈怎麼設？',
    prompt: '針對目前結構與關鍵價位，止損與 50/50 分批止盈應該怎麼設？請給出具體價位與失效條件。',
  },
  {
    action: 'CONFLICT_CHECK',
    label: '🔍 四大模型哪裡衝突？',
    prompt: '請對照 SMC、IFVG、ICT、Order Flow 的即時評分與幣性診斷的當前市況歷史勝率，指出哪裡有衝突、現在該聽誰的？',
  },
];

const STANCE_BADGES: Record<
  TacticalCopilotStance,
  { label: string; cls: string }
> = {
  LONG_EXECUTE: {
    label: '🟢 偏多執行',
    cls: 'hud-skill-pill-green',
  },
  SHORT_EXECUTE: {
    label: '🔴 偏空執行',
    cls: 'hud-skill-pill-rose',
  },
  WAIT_STANDBY: {
    label: '🟡 觀望待機',
    cls: 'hud-skill-pill-amber',
  },
  RISK_BLOCKED: {
    label: '🛑 風控攔截',
    cls: 'border-rose-500/70 bg-rose-500/20 text-rose-200 shadow-[0_0_12px_rgba(244,63,94,0.4)]',
  },
};

const SPECIALIST_BADGES: Record<
  CouncilSpecialistStance,
  { label: string; cls: string }
> = {
  BULLISH: {
    label: '偏多',
    cls: 'hud-skill-pill-green',
  },
  BEARISH: {
    label: '偏空',
    cls: 'hud-skill-pill-rose',
  },
  NEUTRAL: {
    label: '觀望',
    cls: 'hud-skill-pill-amber',
  },
};

const SPECIALIST_ICONS: Record<
  CouncilSpecialistOpinion['role'],
  React.ReactNode
> = {
  smc: <Layers className="h-3.5 w-3.5" />,
  ifvg: <GitBranch className="h-3.5 w-3.5" />,
  ict: <Landmark className="h-3.5 w-3.5" />,
  orderFlow: <Activity className="h-3.5 w-3.5" />,
};

function CouncilReportPanel({ council }: { council: TacticalCouncilReport }) {
  const specialists = [council.smc, council.ifvg, council.ict, council.orderFlow];
  const commanderBadge = STANCE_BADGES[council.commander.stance];
  return (
    <div className="space-y-2.5">
      <div className="grid grid-cols-2 gap-2">
        {specialists.map((officer) => {
          const badge = SPECIALIST_BADGES[officer.stance];
          return (
            <div
              key={officer.role}
              className="rounded-xl border border-cyan-400/20 bg-slate-950/70 px-2.5 py-2"
            >
              <div className="mb-1.5 flex items-center justify-between gap-1.5">
                <div className="flex min-w-0 items-center gap-1.5 text-cyan-200">
                  {SPECIALIST_ICONS[officer.role]}
                  <span className="truncate text-[11px] font-semibold">
                    {officer.titleZh}
                  </span>
                </div>
                <span className={`hud-skill-pill !px-1.5 !py-0 !text-[10px] ${badge.cls}`}>
                  {badge.label}
                </span>
              </div>
              <p className="line-clamp-2 text-[11px] leading-relaxed text-slate-300">
                {officer.speechZh}
              </p>
            </div>
          );
        })}
      </div>

      <div className="rounded-xl border border-cyan-300/40 bg-cyan-500/10 px-3 py-2.5 shadow-[0_0_24px_rgba(0,240,255,0.16)]">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-cyan-100">
            <Crown className="h-4 w-4" />
            <span className="text-xs font-bold tracking-wide">
              {council.commander.titleZh}最終裁決
            </span>
          </div>
          <span className={`hud-skill-pill !py-0.5 !text-[11px] ${commanderBadge.cls}`}>
            {commanderBadge.label}
          </span>
        </div>
        <div className="space-y-1.5 text-[12px] leading-relaxed text-slate-100">
          <p>
            <span className="font-semibold text-cyan-200">最大衝突：</span>
            {council.commander.conflictZh}
          </p>
          <p>
            <span className="font-semibold text-cyan-200">決策理由：</span>
            {council.commander.decisionReasonZh}
          </p>
          <p>
            <span className="font-semibold text-cyan-200">失效價位：</span>
            {council.commander.invalidationPrice !== null
              ? `${council.commander.invalidationPrice} · `
              : ''}
            {council.commander.invalidationZh}
          </p>
        </div>
      </div>
    </div>
  );
}

function renderInlineBold(text: string): React.ReactNode {
  const parts = text.split(/(\*\*[^*]+\*\*)/g);
  return parts.map((part, idx) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return (
        <strong key={idx} className="font-semibold text-cyan-100">
          {part.slice(2, -2)}
        </strong>
      );
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

function renderCopilotMarkdown(content: string): React.ReactNode {
  const lines = content.split('\n');
  return (
    <div className="space-y-1.5 text-[12px] leading-relaxed text-slate-200">
      {lines.map((rawLine, idx) => {
        const line = rawLine.trim();
        if (!line) return <div key={idx} className="h-1" />;

        if (line.startsWith('### ')) {
          return (
            <div
              key={idx}
              className="text-[13px] font-bold text-cyan-200 tracking-wide pt-0.5"
            >
              {renderInlineBold(line.slice(4))}
            </div>
          );
        }
        if (line.startsWith('## ')) {
          return (
            <div
              key={idx}
              className="text-[13px] font-bold text-cyan-300 tracking-wide pt-1"
            >
              {renderInlineBold(line.slice(3))}
            </div>
          );
        }
        if (line.startsWith('> ')) {
          return (
            <div
              key={idx}
              className="border-l-2 border-cyan-400/50 pl-2.5 text-[11px] text-slate-400 italic"
            >
              {renderInlineBold(line.slice(2))}
            </div>
          );
        }
        if (line.startsWith('- ') || line.startsWith('* ')) {
          return (
            <div key={idx} className="flex items-start gap-1.5 pl-1">
              <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-cyan-400/80" />
              <span className="flex-1">{renderInlineBold(line.slice(2))}</span>
            </div>
          );
        }
        return <p key={idx}>{renderInlineBold(line)}</p>;
      })}
    </div>
  );
}

function formatSnapTime(iso: string | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString('zh-TW', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export const TacticalCopilotDrawer: React.FC<TacticalCopilotDrawerProps> = ({
  symbol,
  timeframe,
  mode,
  exchange,
  symbolDetail,
  fitnessBars,
  fitnessReport,
  open,
  onOpenChange,
  briefingTriggerNonce = 0,
}) => {
  const [messages, setMessages] = useState<TacticalCopilotChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [latestSummary, setLatestSummary] =
    useState<TacticalCopilotSnapshotSummary | null>(null);
  const [latestModelUsed, setLatestModelUsed] = useState<string | null>(null);
  const [councilReport, setCouncilReport] = useState<TacticalCouncilReport | null>(null);
  const [councilMeta, setCouncilMeta] = useState<{
    modelUsed: string;
    snapshotAt: string;
    fallback: boolean;
  } | null>(null);
  const [loadingRoundtable, setLoadingRoundtable] = useState(false);

  const abortControllerRef = useRef<AbortController | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const lastHandledTriggerRef = useRef<number>(0);
  const contextKey = `${symbol}:${timeframe}:${exchange}:${mode}:${fitnessBars}`;
  const dataReady = Boolean(
    symbolDetail &&
      symbolDetail.symbol === symbol &&
      symbolDetail.candidate &&
      symbolDetail.smcAnalysis
  );
  const matchedFitnessReport =
    fitnessReport &&
    fitnessReport.symbol.toUpperCase() === symbol.toUpperCase() &&
    fitnessReport.timeframe === timeframe &&
    fitnessReport.lookbackBars === fitnessBars
      ? fitnessReport
      : null;

  // Strict context isolation: reset chat & abort in-flight request whenever symbol/timeframe/exchange/mode changes
  useEffect(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    setMessages([]);
    setInput('');
    setLoading(false);
    setError(null);
    setLatestSummary(null);
    setLatestModelUsed(null);
    setCouncilReport(null);
    setCouncilMeta(null);
    setLoadingRoundtable(false);
  }, [contextKey]);

  // Abort on unmount
  useEffect(() => {
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
      }
    };
  }, []);

  // Auto-scroll to bottom on new message
  useEffect(() => {
    if (open) {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [messages, loading, open, councilReport]);

  // Build compact symbolContext strictly stripped of raw OHLCV klines
  const compactSymbolContext = useMemo<
    TacticalCopilotChatRequest['symbolContext'] | undefined
  >(() => {
    if (!symbolDetail || symbolDetail.symbol !== symbol) return undefined;
    return {
      candidate: symbolDetail.candidate ?? null,
      smcAnalysis: symbolDetail.smcAnalysis ?? null,
      ifvgAnalysis: symbolDetail.ifvgAnalysis ?? null,
      ictAnalysis: symbolDetail.ictAnalysis ?? null,
      orderFlowAnalysis: symbolDetail.orderFlowAnalysis ?? null,
      playbookDecision: symbolDetail.playbookDecision ?? null,
      keyLevelsSession: symbolDetail.keyLevelsSession ?? null,
      derivativesStructure: symbolDetail.derivativesStructure ?? null,
      btcCorrelation: symbolDetail.btcCorrelation ?? null,
      btcMarketRegime: symbolDetail.btcMarketRegime ?? null,
      microstructure: symbolDetail.microstructure ?? null,
      openInterestValue: symbolDetail.openInterest?.openInterestValue ?? null,
      fetchedAt: symbolDetail.fetchedAt,
      stale: symbolDetail.stale,
      missingData: symbolDetail.missingData,
    };
  }, [symbolDetail, symbol]);

  const sendMessage = useCallback(
    async (
      userText: string,
      quickAction?: TacticalCopilotQuickAction,
      existingHistory?: TacticalCopilotChatMessage[]
    ) => {
      const trimmed = userText.trim();
      if (!trimmed || !dataReady) return;

      // Cancel any previous in-flight request
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      const controller = new AbortController();
      abortControllerRef.current = controller;

      const isRoundtable = quickAction === 'ROUNDTABLE';
      const baseHistory = existingHistory ?? messages;
      const userMsg: TacticalCopilotChatMessage = {
        role: 'user',
        content: trimmed,
        timestamp: new Date().toISOString(),
      };
      const nextHistory = isRoundtable ? baseHistory : [...baseHistory, userMsg];
      if (!isRoundtable) {
        setMessages(nextHistory);
        setInput('');
      }
      setError(null);
      setLoading(true);
      setLoadingRoundtable(isRoundtable);

      const councilContext =
        !isRoundtable && councilReport
          ? [
              {
                role: 'model' as const,
                content: [
                  `戰術總指揮裁決：${councilReport.commander.stance}`,
                  `最大衝突：${councilReport.commander.conflictZh}`,
                  `決策理由：${councilReport.commander.decisionReasonZh}`,
                  `失效條件：${councilReport.commander.invalidationZh}`,
                ].join('\n'),
              },
            ]
          : [];

      const payload: TacticalCopilotChatRequest = {
        symbol,
        timeframe,
        mode,
        exchange,
        bars: fitnessBars,
        messages: (
          isRoundtable
            ? [{ role: 'user' as const, content: trimmed }]
            : [...councilContext, ...nextHistory]
        )
          .slice(-24)
          .map((m) => ({
            role: m.role,
            content: m.content,
          })),
        quickAction,
        symbolContext: compactSymbolContext,
        fitnessReport: matchedFitnessReport,
      };

      try {
        const res = await fetch('/api/copilot/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });

        if (!res.ok) {
          const errBody = await res.json().catch(() => ({}));
          throw new Error(
            (errBody as { error?: string }).error || `HTTP ${res.status}`
          );
        }

        const data = (await res.json()) as TacticalCopilotChatResponse;
        if (controller.signal.aborted) return;

        if (isRoundtable) {
          if (!data.council) {
            throw new Error('戰情會議未回傳五角色評議');
          }
          setCouncilReport(data.council);
          setCouncilMeta({
            modelUsed: data.modelUsed,
            snapshotAt: data.snapshotAt,
            fallback: data.fallback,
          });
        } else {
          const assistantMsg: TacticalCopilotChatMessage = {
            role: 'model',
            content: data.reply,
            stance: data.stance,
            timestamp: data.snapshotAt,
            modelUsed: data.modelUsed,
            snapshotAt: data.snapshotAt,
            fallback: data.fallback,
          };
          setMessages((prev) => [...prev, assistantMsg]);
        }
        setLatestSummary(data.snapshotSummary);
        setLatestModelUsed(data.modelUsed);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
        setError(
          err instanceof Error ? err.message : '呼叫 AI 戰術參謀失敗，請重試'
        );
      } finally {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
          setLoading(false);
          setLoadingRoundtable(false);
        }
      }
    },
    [
      compactSymbolContext,
      councilReport,
      dataReady,
      exchange,
      fitnessBars,
      matchedFitnessReport,
      messages,
      mode,
      symbol,
      timeframe,
    ]
  );

  // External trigger from ExecutionVerdictCard ("⚡ AI 戰術簡報")
  useEffect(() => {
    if (!dataReady) return;
    if (
      briefingTriggerNonce > 0 &&
      briefingTriggerNonce !== lastHandledTriggerRef.current
    ) {
      lastHandledTriggerRef.current = briefingTriggerNonce;
      void sendMessage(ROUNDTABLE_PROMPT, 'ROUNDTABLE');
    }
  }, [briefingTriggerNonce, dataReady, sendMessage]);

  const handleReset = () => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    setMessages([]);
    setError(null);
    setLoading(false);
    setLoadingRoundtable(false);
    setCouncilReport(null);
    setCouncilMeta(null);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (loading || !dataReady || !input.trim()) return;
    void sendMessage(input);
  };

  // Collapsed trigger lives in the top nav so the chart and lower controls stay fully clear.
  if (!open) {
    return null;
  }

  // Expanded state: Floating HUD Glass Drawer
  return (
    <div
      className={`fixed right-5 bottom-5 z-50 flex flex-col hud-glass border border-cyan-400/40 shadow-[0_16px_60px_rgba(0,0,0,0.72),0_0_32px_-8px_rgba(0,240,255,0.35)] overflow-hidden transition-all duration-200 ${
        expanded
          ? 'w-[min(600px,calc(100vw-2rem))] h-[min(700px,calc(100vh-3.5rem))]'
          : 'w-[min(430px,calc(100vw-2rem))] h-[min(570px,calc(100vh-3.5rem))]'
      }`}
    >
      <div className="cyber-scanline absolute top-0 left-0 right-0 pointer-events-none" />

      {/* Header: Symbol Lock + Snapshot Status + Controls */}
      <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 border-b border-cyan-400/20 bg-slate-950/75">
        <div className="flex items-center gap-2 min-w-0">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-cyan-500/15 border border-cyan-400/40 text-cyan-300">
            <Bot className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="text-xs font-bold text-slate-100 truncate">
                AI 戰術參謀
              </span>
              <span className="rounded-full bg-cyan-500/15 border border-cyan-400/35 px-2 py-0.5 font-mono text-[10px] font-semibold text-cyan-200">
                {symbol} · {timeframe}
              </span>
            </div>
            <div className="flex items-center gap-1.5 text-[10px] text-slate-400 truncate">
              <span className="font-mono text-cyan-300/80">
                {latestModelUsed ?? 'gemini-4-carbon'}
              </span>
              <span>·</span>
              <span>
                {latestSummary
                  ? `${latestSummary.regimeLabelZh} · 餘倉 ${latestSummary.omsRemainingSlots} · 日 ${latestSummary.omsDailyRealizedR}R`
                  : '手動觸發 · 零背景消耗'}
              </span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={handleReset}
            title="清空目前對話紀錄"
            className="rounded-lg p-1.5 text-slate-400 hover:text-cyan-200 hover:bg-cyan-500/10 cursor-pointer transition-colors"
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            title={expanded ? '縮小視窗' : '放大視窗'}
            className="rounded-lg p-1.5 text-slate-400 hover:text-cyan-200 hover:bg-cyan-500/10 cursor-pointer transition-colors"
          >
            {expanded ? (
              <Minimize2 className="w-3.5 h-3.5" />
            ) : (
              <Maximize2 className="w-3.5 h-3.5" />
            )}
          </button>
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            title="收合戰術參謀"
            className="rounded-lg p-1.5 text-slate-400 hover:text-rose-300 hover:bg-rose-500/10 cursor-pointer transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Council trigger + secondary follow-up chips */}
      <div className="space-y-1.5 px-3 py-2 border-b border-cyan-400/15 bg-slate-950/45">
        {!dataReady && (
          <span className="text-[11px] text-cyan-300/90">數據同步中...</span>
        )}
        <button
          type="button"
          disabled={loading || !dataReady}
          onClick={() => void sendMessage(ROUNDTABLE_PROMPT, 'ROUNDTABLE')}
          className="hud-btn-primary flex w-full items-center justify-center gap-1.5 rounded-xl px-3 py-2 text-xs font-semibold disabled:opacity-45 cursor-pointer active:scale-[0.99]"
        >
          <Sparkles className="h-3.5 w-3.5" />
          <span>召開戰情會議（5 角色評議）</span>
        </button>
        <div className="flex flex-wrap items-center gap-1.5">
          {QUICK_PROMPTS.map((qp) => (
            <button
              key={qp.action}
              type="button"
              disabled={loading || !dataReady}
              onClick={() => void sendMessage(qp.prompt, qp.action)}
              className="hud-skill-pill !py-0.5 !px-2 !text-[10px] hover:border-cyan-300/60 hover:text-cyan-100 disabled:opacity-45 cursor-pointer active:scale-95 transition-all"
            >
              {qp.label}
            </button>
          ))}
        </div>
      </div>

      {/* Chat Messages Area */}
      <div className="flex-1 overflow-y-auto px-3.5 py-3 space-y-3 bg-slate-950/35">
        {councilReport && (
          <div className="space-y-1.5">
            <CouncilReportPanel council={councilReport} />
            {councilMeta && (
              <div className="flex items-center justify-between px-0.5 text-[10px] font-mono text-slate-500">
                <span>{councilMeta.modelUsed}</span>
                <span>
                  {councilMeta.fallback ? '規則摘要備援' : `快照 ${formatSnapTime(councilMeta.snapshotAt)}`}
                </span>
              </div>
            )}
          </div>
        )}

        {messages.length === 0 && !councilReport && !loading && (
          <div className="h-full flex flex-col items-center justify-center text-center px-4 py-6 space-y-2.5">
            <div className="flex h-11 w-11 items-center justify-center rounded-full bg-cyan-500/10 border border-cyan-400/30 text-cyan-300 shadow-[0_0_24px_rgba(0,240,255,0.2)]">
              <Sparkles className="w-5 h-5" />
            </div>
            <div className="text-xs font-semibold text-slate-100">
              已鎖定 {symbol}（{timeframe}）即時數據快照
            </div>
            <p className="text-[11px] text-slate-400 leading-relaxed max-w-[300px]">
              {dataReady
                ? '點擊「召開戰情會議」即可看到四位模型專員與總指揮裁決。會後仍可在下方直接追問。'
                : '數據同步中...'}
            </p>
          </div>
        )}

        {messages.map((msg, idx) => {
          const isUser = msg.role === 'user';
          const stanceBadge = msg.stance ? STANCE_BADGES[msg.stance] : null;
          return (
            <div
              key={idx}
              className={`flex flex-col ${isUser ? 'items-end' : 'items-start'}`}
            >
              <div
                className={`max-w-[92%] rounded-2xl px-3.5 py-2.5 ${
                  isUser
                    ? 'bg-cyan-500/15 border border-cyan-400/35 text-cyan-50 text-xs leading-relaxed'
                    : 'bg-slate-900/80 border border-slate-700/70 text-slate-100'
                }`}
              >
                {!isUser && stanceBadge && (
                  <div className="mb-2 flex items-center justify-between gap-2 pb-1.5 border-b border-slate-700/60">
                    <span className={`hud-skill-pill !py-0.5 !text-[11px] ${stanceBadge.cls}`}>
                      {stanceBadge.label}
                    </span>
                    <span className="font-mono text-[10px] text-slate-500">
                      快照 {formatSnapTime(msg.snapshotAt)}
                    </span>
                  </div>
                )}

                {isUser ? (
                  <div className="whitespace-pre-wrap">{msg.content}</div>
                ) : (
                  renderCopilotMarkdown(msg.content)
                )}

                {!isUser && (
                  <div className="mt-2 pt-1.5 border-t border-slate-800/80 flex items-center justify-between gap-2 text-[10px] text-slate-500 font-mono">
                    <span>{msg.modelUsed ?? 'gemini-4-carbon'}</span>
                    {msg.fallback ? (
                      <span className="text-amber-400">規則摘要備援</span>
                    ) : (
                      <span>快照 {formatSnapTime(msg.snapshotAt)}</span>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })}

        {loading && (
          <div className="flex items-start">
            <div className="rounded-2xl bg-slate-900/80 border border-cyan-400/30 px-3.5 py-2.5 text-xs text-cyan-200 flex items-center gap-2">
              <span className="h-2 w-2 rounded-full bg-cyan-400 animate-ping" />
              <span>
                {loadingRoundtable
                  ? '戰情會議同步快照並彙整五角色評議…'
                  : '戰術參謀正在同步最新快照並深度推理…'}
              </span>
            </div>
          </div>
        )}

        {error && (
          <div className="flex items-center gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-200">
            <ShieldAlert className="w-4 h-4 shrink-0 text-rose-400" />
            <span className="flex-1">{error}</span>
          </div>
        )}

        <div ref={messagesEndRef} />
      </div>

      {/* Input Bar */}
      <form
        onSubmit={handleSubmit}
        className="flex items-center gap-2 px-3 py-2.5 border-t border-cyan-400/20 bg-slate-950/80"
      >
        <input
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder={
            dataReady
              ? `追問 ${symbol} 盤勢、價位或風控細節…`
              : '數據同步中...'
          }
          disabled={loading || !dataReady}
          className="flex-1 rounded-full bg-slate-900/90 border border-slate-700/80 px-3.5 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/60 disabled:opacity-50"
        />
        <button
          type="submit"
          disabled={loading || !dataReady || !input.trim()}
          className="hud-btn-primary inline-flex items-center justify-center gap-1 rounded-full px-2.5 py-2 disabled:opacity-40 cursor-pointer active:scale-95"
          title={dataReady ? '送出追問' : '數據同步中...'}
        >
          <Send className="w-3.5 h-3.5" />
          {!dataReady && (
            <span className="text-[10px] font-semibold">數據同步中...</span>
          )}
        </button>
      </form>
    </div>
  );
};
