import React, { useState } from 'react';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  ChevronDown,
  Clock,
  Crosshair,
  ShieldCheck,
  Sparkles,
  XCircle,
} from 'lucide-react';
import {
  GeminiExplainResponse,
  PlaybookDecision,
} from '../types/market';

interface ExecutionVerdictCardProps {
  decision: PlaybookDecision | null | undefined;
  aiResult?: GeminiExplainResponse | null;
  aiLoading?: boolean;
  onGenerateAi?: () => void;
  onOpenCopilotBriefing?: () => void;
  onCreatePaperLimit?: () => void;
  onAddSentinel?: () => void;
}

function fmtPrice(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  const abs = Math.abs(val);
  if (abs >= 1000) return val.toFixed(2);
  if (abs >= 1) return val.toFixed(4);
  return val.toPrecision(5);
}

const ORDER_TYPE_BADGES: Record<
  PlaybookDecision['orderType'],
  { label: string; cls: string }
> = {
  LIMIT: {
    label: '掛限價單 LIMIT',
    cls: 'hud-skill-pill-green',
  },
  MARKET_OR_TRIGGER: {
    label: '市價／觸發 MARKET',
    cls: 'hud-skill-pill-on',
  },
  STAGGERED_LIMIT: {
    label: '分批回踩限價',
    cls: 'hud-skill-pill-amber',
  },
  WAIT: {
    label: '空手等待 WAIT',
    cls: 'hud-skill-pill',
  },
};

const TIMING_LABELS: Record<PlaybookDecision['timingStatus'], string> = {
  OPTIMAL_NOW: '理想執行窗口',
  PLACE_LIMIT_WAIT: '掛限價等回踩',
  WAIT_CONFIRMATION: '等收盤／吸收確認',
  OVEREXTENDED_NO_CHASE: '已遠離起漲區・禁追',
  NO_EDGE: '目前無正期望優勢',
};

const STANCE_LABELS: Record<
  NonNullable<GeminiExplainResponse['stance']>,
  { text: string; cls: string }
> = {
  EXECUTE_LONG: { text: 'AI 立場：可執行偏多', cls: 'hud-skill-pill-green' },
  EXECUTE_SHORT: { text: 'AI 立場：可執行偏空', cls: 'hud-skill-pill-rose' },
  LIMIT_LONG_WAIT: { text: 'AI 立場：偏多限價埋伏', cls: 'hud-skill-pill-green' },
  LIMIT_SHORT_WAIT: { text: 'AI 立場：偏空限價埋伏', cls: 'hud-skill-pill-rose' },
  WAIT_CONFIRMATION: { text: 'AI 立場：等吸收確認', cls: 'hud-skill-pill-amber' },
  AVOID_NO_EDGE: { text: 'AI 立場：無優勢放棄', cls: 'hud-skill-pill' },
};

export const ExecutionVerdictCard: React.FC<ExecutionVerdictCardProps> = ({
  decision,
  aiResult,
  aiLoading,
  onGenerateAi,
  onOpenCopilotBriefing,
  onCreatePaperLimit,
  onAddSentinel,
}) => {
  const [selectedPlaybookId, setSelectedPlaybookId] = useState<string | null>(null);

  if (!decision) return null;

  const lightStyles =
    decision.trafficLight === 'GREEN'
      ? {
          glow: 'border-emerald-400/45 shadow-[0_0_28px_-12px_rgba(52,211,153,0.45)]',
          pill: 'bg-gradient-to-r from-emerald-400 to-cyan-300 text-slate-950 shadow-[0_0_16px_rgba(52,211,153,0.5)]',
          dot: 'bg-emerald-950 animate-ping',
          icon: <CheckCircle2 className="w-3.5 h-3.5 text-emerald-300" />,
          label: '綠燈 · 優質機會',
        }
      : decision.trafficLight === 'YELLOW'
        ? {
            glow: 'border-amber-400/40 shadow-[0_0_24px_-12px_rgba(251,191,36,0.35)]',
            pill: 'bg-amber-400 text-slate-950 shadow-[0_0_14px_rgba(251,191,36,0.45)]',
            dot: 'bg-amber-950 animate-pulse',
            icon: <Clock className="w-3.5 h-3.5 text-amber-300" />,
            label: '黃燈 · 埋伏觀察',
          }
        : {
            glow: 'border-rose-500/35',
            pill: 'bg-rose-500/90 text-white shadow-[0_0_14px_rgba(244,63,94,0.4)]',
            dot: '',
            icon: <XCircle className="w-3.5 h-3.5 text-rose-400" />,
            label: '紅燈 · 禁追／無優勢',
          };

  const orderBadge = ORDER_TYPE_BADGES[decision.orderType];
  const plan = decision.executionPlan;
  const activeDetailPb = decision.playbooks.find((pb) => pb.id === selectedPlaybookId) ?? null;

  return (
    <div className={`hud-glass relative overflow-hidden p-4 space-y-3.5 ${lightStyles.glow}`}>
      <div className="cyber-scanline absolute top-0 left-0 right-0" />

      {/* Top Row: Traffic Light Pill + Order Type Pill + Action Pills */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1 text-xs font-extrabold tracking-wide ${lightStyles.pill}`}
          >
            {lightStyles.dot && (
              <span className="relative flex h-2 w-2">
                <span className={`absolute inline-flex h-full w-full rounded-full opacity-75 ${lightStyles.dot}`} />
                <span className="relative inline-flex rounded-full h-2 w-2 bg-slate-950" />
              </span>
            )}
            {lightStyles.label}
            {decision.grade !== 'NONE' && <span className="font-mono">({decision.grade})</span>}
          </span>
          <span className={`hud-skill-pill !py-1 !text-[11px] ${orderBadge.cls}`}>
            {orderBadge.label}
          </span>
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-200">
            {lightStyles.icon}
            {TIMING_LABELS[decision.timingStatus]}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {onOpenCopilotBriefing ? (
            <button
              type="button"
              onClick={onOpenCopilotBriefing}
              className="hud-btn-primary inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs cursor-pointer active:scale-95"
              title="展開右下角 AI 戰術參謀抽屜並自動生成首輪綜合戰術簡報"
            >
              <Sparkles className="w-3.5 h-3.5" />
              ⚡ AI 戰術簡報
            </button>
          ) : (
            onGenerateAi && (
              <button
                type="button"
                onClick={onGenerateAi}
                disabled={aiLoading}
                className="hud-btn-primary inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs disabled:opacity-50 cursor-pointer"
              >
                <Sparkles className="w-3.5 h-3.5" />
                {aiLoading ? 'AI 研判中…' : 'AI 交易台意見'}
              </button>
            )
          )}
          {onCreatePaperLimit && plan && decision.trafficLight !== 'RED' && (
            <button
              type="button"
              onClick={onCreatePaperLimit}
              className="hud-skill-pill hud-skill-pill-green !px-3.5 !py-1.5 !text-xs active:scale-95 cursor-pointer"
            >
              <Crosshair className="w-3.5 h-3.5" />
              登記模擬計畫單
            </button>
          )}
          {onAddSentinel && plan && decision.trafficLight !== 'RED' && (
            <button
              type="button"
              onClick={onAddSentinel}
              className="hud-skill-pill !px-3.5 !py-1.5 !text-xs active:scale-95 cursor-pointer"
            >
              <ShieldCheck className="w-3.5 h-3.5 text-amber-400" />
              加入持倉哨兵
            </button>
          )}
        </div>
      </div>

      {/* Template 2: 4 Quantifiable Playbooks Skill Pill Matrix */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          {decision.playbooks.map((pb) => {
            const isPrimary = pb.id === decision.primaryPlaybook;
            const isSelected = pb.id === selectedPlaybookId;
            const pillTone = isPrimary
              ? 'hud-skill-pill-on'
              : pb.active
                ? pb.side === 'LONG'
                  ? 'hud-skill-pill-green'
                  : 'hud-skill-pill-rose'
                : 'opacity-65';
            return (
              <button
                key={pb.id}
                type="button"
                title={pb.summaryZh}
                onClick={() =>
                  setSelectedPlaybookId((prev) => (prev === pb.id ? null : pb.id))
                }
                className={`hud-skill-pill cursor-pointer active:scale-95 ${pillTone} ${
                  isSelected ? 'ring-1 ring-cyan-300/80' : ''
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    pb.active
                      ? pb.side === 'LONG'
                        ? 'bg-emerald-400 shadow-[0_0_8px_#34d399]'
                        : 'bg-rose-400 shadow-[0_0_8px_#fb7185]'
                      : 'bg-slate-600'
                  }`}
                />
                <span>{pb.labelZh}</span>
                <span className="font-mono text-[10px] opacity-85">
                  {pb.active ? `${pb.side} ${pb.strength}` : '待命'}
                </span>
              </button>
            );
          })}
        </div>

        {activeDetailPb && (
          <div className="text-[11px] text-cyan-100/90 pl-2 border-l-2 border-cyan-400/50 py-0.5 leading-relaxed">
            <span className="font-semibold text-cyan-300 mr-1.5">
              {activeDetailPb.labelZh}：
            </span>
            {activeDetailPb.summaryZh}
          </div>
        )}
      </div>

      {/* Template 3: Frameless Execution Plan Metric Strip */}
      {plan && (
        <div className="hud-metric-strip">
          <div className="grid grid-cols-2 @md:grid-cols-6 hud-metric-divider">
            <div
              className="hud-metric-cell !py-2.5 !px-3"
              title={`區間 [${fmtPrice(plan.entryZoneLow)} – ${fmtPrice(plan.entryZoneHigh)}]`}
            >
              <div className="text-[10px] uppercase tracking-wider text-slate-400/80">
                進場參考價
              </div>
              <div className="mt-0.5 font-mono text-sm font-bold text-slate-100 tabular-nums">
                {fmtPrice(plan.entryPrice)}
              </div>
              <div className="text-[10px] font-mono text-slate-500 truncate">
                {fmtPrice(plan.entryZoneLow)}–{fmtPrice(plan.entryZoneHigh)}
              </div>
            </div>

            <div className="hud-metric-cell !py-2.5 !px-3">
              <div className="text-[10px] uppercase tracking-wider text-slate-400/80">
                結構止損 SL
              </div>
              <div className="mt-0.5 font-mono text-sm font-bold text-rose-400 tabular-nums">
                {fmtPrice(plan.stopLoss)}
              </div>
              <div className="text-[10px] font-mono text-rose-300/70">
                風險 {plan.riskPct}%
              </div>
            </div>

            <div className="hud-metric-cell !py-2.5 !px-3">
              <div className="text-[10px] uppercase tracking-wider text-slate-400/80">
                TP1 目標
              </div>
              <div className="mt-0.5 font-mono text-sm font-bold text-emerald-400 tabular-nums">
                {fmtPrice(plan.tp1)}
              </div>
              <div className="text-[10px] font-mono text-emerald-400/80">
                淨 R:R 1:{plan.netRR}
              </div>
            </div>

            <div className="hud-metric-cell !py-2.5 !px-3">
              <div className="text-[10px] uppercase tracking-wider text-slate-400/80">
                TP2 / TP3
              </div>
              <div className="mt-0.5 font-mono text-sm font-bold text-emerald-300 tabular-nums">
                {fmtPrice(plan.tp2)}
              </div>
              <div className="text-[10px] font-mono text-slate-500">
                {plan.tp3 ? `TP3 ${fmtPrice(plan.tp3)}` : '—'}
              </div>
            </div>

            <div className="hud-metric-cell !py-2.5 !px-3">
              <div className="text-[10px] uppercase tracking-wider text-slate-400/80">
                倉位係數
              </div>
              <div className="mt-0.5 font-mono text-sm font-bold text-cyan-300 tabular-nums">
                {Math.round(plan.suggestedSizeMultiplier * 100)}%
              </div>
              <div className="text-[10px] text-slate-500">動態分級</div>
            </div>

            <div className="hud-metric-cell !py-2.5 !px-3">
              <div className="text-[10px] uppercase tracking-wider text-slate-400/80">
                限價效期
              </div>
              <div className="mt-0.5 font-mono text-sm font-bold text-amber-300 tabular-nums">
                {plan.expiresAfterBars} 根 K
              </div>
              <div className="text-[10px] text-slate-500">逾時自動撤單</div>
            </div>
          </div>
        </div>
      )}

      {decision.conflictWarningZh && (
        <div className="flex items-center gap-2 rounded-full border border-amber-400/40 bg-amber-500/10 px-3.5 py-1.5 text-[11px] text-amber-200">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-amber-400" />
          <span className="truncate" title={decision.conflictWarningZh}>
            {decision.conflictWarningZh}
          </span>
        </div>
      )}

      {/* Template 5: Slim Collapsible Intel Drawer for Timing & Order-Type Rationale */}
      <details className="hud-intel-drawer px-3.5 py-2 text-xs">
        <summary className="cursor-pointer select-none flex items-center justify-between gap-2 text-cyan-200/90 font-medium">
          <span className="inline-flex items-center gap-2 truncate">
            <span className="h-1.5 w-1.5 rounded-full bg-cyan-400 shadow-[0_0_8px_#00f0ff]" />
            <span>時機與委託方式研判理由（點擊展開）</span>
          </span>
          <ChevronDown className="w-3.5 h-3.5 shrink-0 text-cyan-300/70" />
        </summary>
        <div className="mt-2.5 pt-2.5 border-t border-cyan-400/15 grid grid-cols-1 @xl:grid-cols-2 gap-3 text-[11px] leading-relaxed">
          <div>
            <div className="text-[10px] uppercase tracking-wider text-cyan-300/70 mb-0.5">
              現在是不是最佳機會？
            </div>
            <p className="text-slate-200">{decision.timingAdviceZh}</p>
          </div>
          <div>
            <div className="text-[10px] uppercase tracking-wider text-cyan-300/70 mb-0.5">
              限價單 vs 市價單理由
            </div>
            <p className="text-slate-200">{decision.orderTypeReasonZh}</p>
          </div>
        </div>
      </details>

      {/* Decisive AI Trading Desk Co-Pilot Output (Frameless Hairline Section) */}
      {aiResult && (
        <div className="pt-3 border-t border-cyan-400/20 space-y-2 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Bot className="w-4 h-4 text-cyan-400" />
              <span className="font-semibold text-cyan-200">
                AI 交易台實質研判
              </span>
              {aiResult.modelUsed && (
                <span className="rounded-full bg-cyan-500/10 border border-cyan-400/25 px-2 py-0.5 font-mono text-[10px] text-cyan-300">
                  {aiResult.modelUsed}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              {aiResult.stance && (
                <span className={`hud-skill-pill !py-0.5 !text-[11px] ${STANCE_LABELS[aiResult.stance].cls}`}>
                  {STANCE_LABELS[aiResult.stance].text}
                </span>
              )}
              {typeof aiResult.convictionScore === 'number' && (
                <span className="font-mono text-xs font-bold text-cyan-200">
                  信心 {aiResult.convictionScore}/100
                </span>
              )}
            </div>
          </div>
          {aiResult.timingVerdictZh && (
            <div className="text-slate-100 font-medium">{aiResult.timingVerdictZh}</div>
          )}
          {aiResult.actionablePlanZh && (
            <div className="pl-2.5 border-l-2 border-cyan-400/60 text-slate-200 leading-relaxed">
              <span className="text-cyan-300 font-semibold mr-1">執行劇本：</span>
              {aiResult.actionablePlanZh}
            </div>
          )}
          {aiResult.smcOrderFlowSynthesisZh && (
            <div className="text-slate-300 leading-relaxed">
              <span className="text-emerald-300 font-semibold mr-1">SMC × 訂單流：</span>
              {aiResult.smcOrderFlowSynthesisZh}
            </div>
          )}
          {aiResult.invalidationAndExitPlanZh && (
            <div className="text-slate-300 leading-relaxed">
              <span className="text-rose-300 font-semibold mr-1">撤單底線：</span>
              {aiResult.invalidationAndExitPlanZh}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

