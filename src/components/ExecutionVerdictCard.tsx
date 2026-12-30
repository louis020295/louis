import React from 'react';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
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
    label: '建議委託：掛限價單 (LIMIT)',
    cls: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
  },
  MARKET_OR_TRIGGER: {
    label: '建議委託：市價／觸發單 (MARKET)',
    cls: 'border-sky-500/40 bg-sky-500/15 text-sky-300',
  },
  STAGGERED_LIMIT: {
    label: '建議委託：分批回踩限價 (STAGGERED LIMIT)',
    cls: 'border-amber-500/40 bg-amber-500/15 text-amber-300',
  },
  WAIT: {
    label: '建議委託：空手等待 (WAIT)',
    cls: 'border-slate-600 bg-slate-800/80 text-slate-300',
  },
};

const TIMING_LABELS: Record<PlaybookDecision['timingStatus'], string> = {
  OPTIMAL_NOW: '現在正是理想執行窗口',
  PLACE_LIMIT_WAIT: '結構已成，掛限價單等回踩',
  WAIT_CONFIRMATION: '測試關鍵位，等收盤／吸收確認',
  OVEREXTENDED_NO_CHASE: '已遠離起漲區，禁止市價追單',
  NO_EDGE: '目前無明確正期望優勢',
};

const STANCE_LABELS: Record<NonNullable<GeminiExplainResponse['stance']>, { text: string; cls: string }> = {
  EXECUTE_LONG: { text: 'AI 立場：可執行偏多劇本', cls: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40' },
  EXECUTE_SHORT: { text: 'AI 立場：可執行偏空劇本', cls: 'bg-rose-500/20 text-rose-300 border-rose-500/40' },
  LIMIT_LONG_WAIT: { text: 'AI 立場：偏多掛限價埋伏', cls: 'bg-emerald-500/15 text-emerald-200 border-emerald-500/35' },
  LIMIT_SHORT_WAIT: { text: 'AI 立場：偏空掛限價埋伏', cls: 'bg-rose-500/15 text-rose-200 border-rose-500/35' },
  WAIT_CONFIRMATION: { text: 'AI 立場：等吸收／收盤確認', cls: 'bg-amber-500/15 text-amber-200 border-amber-500/35' },
  AVOID_NO_EDGE: { text: 'AI 立場：無優勢，直接放棄', cls: 'bg-slate-800 text-slate-300 border-slate-600' },
};

export const ExecutionVerdictCard: React.FC<ExecutionVerdictCardProps> = ({
  decision,
  aiResult,
  aiLoading,
  onGenerateAi,
  onCreatePaperLimit,
  onAddSentinel,
}) => {
  if (!decision) return null;

  const lightStyles =
    decision.trafficLight === 'GREEN'
      ? {
          border: 'cyber-glass border-emerald-400/50 shadow-[0_0_28px_-10px_rgba(52,211,153,0.45)]',
          pill: 'bg-gradient-to-r from-emerald-400 to-cyan-400 text-slate-950 shadow-[0_0_14px_rgba(52,211,153,0.5)]',
          icon: <CheckCircle2 className="w-4 h-4 text-emerald-400" />,
          label: '綠燈 · 優質機會',
        }
      : decision.trafficLight === 'YELLOW'
        ? {
            border: 'cyber-glass border-amber-400/45 shadow-[0_0_24px_-10px_rgba(251,191,36,0.35)]',
            pill: 'bg-amber-400 text-slate-950 shadow-[0_0_12px_rgba(251,191,36,0.4)]',
            icon: <Clock className="w-4 h-4 text-amber-400" />,
            label: '黃燈 · 埋伏／觀察',
          }
        : {
            border: 'cyber-glass border-rose-500/40',
            pill: 'bg-rose-500/90 text-white',
            icon: <XCircle className="w-4 h-4 text-rose-400" />,
            label: '紅燈 · 禁追／無優勢',
          };

  const orderBadge = ORDER_TYPE_BADGES[decision.orderType];
  const plan = decision.executionPlan;

  return (
    <div className={`relative overflow-hidden rounded-2xl border p-4 space-y-3.5 ${lightStyles.border}`}>
      <div className="cyber-scanline absolute top-0 left-0 right-0" />
      {/* Top Row: Traffic Light + Grade + Order Type + Quick Actions */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-bold tracking-wide ${lightStyles.pill}`}
          >
            {lightStyles.label}
            {decision.grade !== 'NONE' && <span>({decision.grade})</span>}
          </span>
          <span className={`rounded-full border px-2.5 py-1 text-xs font-semibold ${orderBadge.cls}`}>
            {orderBadge.label}
          </span>
          <span className="inline-flex items-center gap-1 text-xs font-medium text-slate-200">
            {lightStyles.icon}
            {TIMING_LABELS[decision.timingStatus]}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {onGenerateAi && (
            <button
              type="button"
              onClick={onGenerateAi}
              disabled={aiLoading}
              className="inline-flex items-center gap-1.5 rounded-xl bg-sky-500/20 border border-sky-400/40 px-3 py-1.5 text-xs font-semibold text-sky-200 hover:bg-sky-500/30 disabled:opacity-50 transition-colors cursor-pointer"
            >
              <Sparkles className="w-3.5 h-3.5" />
              {aiLoading ? 'AI 交易台研判中…' : 'AI 交易台實質意見'}
            </button>
          )}
          {onCreatePaperLimit && plan && decision.trafficLight !== 'RED' && (
            <button
              type="button"
              onClick={onCreatePaperLimit}
              className="inline-flex items-center gap-1 rounded-xl bg-emerald-500/20 border border-emerald-400/40 px-3 py-1.5 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/30 transition-colors cursor-pointer"
            >
              <Crosshair className="w-3.5 h-3.5" />
              登記模擬計畫單
            </button>
          )}
          {onAddSentinel && plan && decision.trafficLight !== 'RED' && (
            <button
              type="button"
              onClick={onAddSentinel}
              className="inline-flex items-center gap-1 rounded-xl bg-slate-800 border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 transition-colors cursor-pointer"
            >
              <ShieldCheck className="w-3.5 h-3.5 text-amber-400" />
              加入持倉哨兵
            </button>
          )}
        </div>
      </div>

      {/* Plain-Language Timing & Order Type Rationale */}
      <div className="grid grid-cols-1 @xl:grid-cols-2 gap-2.5 text-xs">
        <div className="rounded-xl bg-slate-950/60 border border-slate-800/80 p-3">
          <div className="text-[11px] font-semibold text-slate-400 mb-1">
            現在是不是最佳機會？
          </div>
          <p className="text-slate-100 leading-relaxed">{decision.timingAdviceZh}</p>
        </div>
        <div className="rounded-xl bg-slate-950/60 border border-slate-800/80 p-3">
          <div className="text-[11px] font-semibold text-slate-400 mb-1">
            限價單 vs 市價單理由
          </div>
          <p className="text-slate-100 leading-relaxed">{decision.orderTypeReasonZh}</p>
        </div>
      </div>

      {decision.conflictWarningZh && (
        <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-200 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 text-amber-400" />
          <span>{decision.conflictWarningZh}</span>
        </div>
      )}

      {/* 4 Quantifiable Playbooks Row */}
      <div className="grid grid-cols-2 @2xl:grid-cols-4 gap-2">
        {decision.playbooks.map((pb) => {
          const isPrimary = pb.id === decision.primaryPlaybook;
          return (
            <div
              key={pb.id}
              className={`rounded-xl border p-2.5 text-xs ${
                isPrimary
                  ? 'border-sky-400/50 bg-sky-500/10'
                  : pb.active
                    ? 'border-emerald-500/35 bg-emerald-500/5'
                    : 'border-slate-800/80 bg-slate-950/40 opacity-70'
              }`}
            >
              <div className="flex items-center justify-between gap-1">
                <span className="font-semibold text-slate-100 truncate">
                  {pb.labelZh}
                </span>
                <span
                  className={`font-mono text-[10px] px-1.5 py-0.5 rounded ${
                    pb.active
                      ? pb.side === 'LONG'
                        ? 'bg-emerald-500/20 text-emerald-300'
                        : 'bg-rose-500/20 text-rose-300'
                      : 'bg-slate-800 text-slate-500'
                  }`}
                >
                  {pb.active ? `${pb.side} ${pb.strength}` : '未觸發'}
                </span>
              </div>
              <p className="mt-1 text-[11px] text-slate-400 line-clamp-2">
                {pb.summaryZh}
              </p>
            </div>
          );
        })}
      </div>

      {/* Exact Execution Plan Strip */}
      {plan && (
        <div className="grid grid-cols-2 @md:grid-cols-6 gap-2 rounded-xl bg-slate-950/70 border border-slate-800/80 p-3 text-xs font-mono">
          <div>
            <div className="text-[10px] text-slate-400 font-sans">進場參考價</div>
            <div className="text-slate-100 font-semibold">{fmtPrice(plan.entryPrice)}</div>
            <div className="text-[10px] text-slate-500">
              [{fmtPrice(plan.entryZoneLow)}–{fmtPrice(plan.entryZoneHigh)}]
            </div>
          </div>
          <div>
            <div className="text-[10px] text-slate-400 font-sans">結構止損 (SL)</div>
            <div className="text-rose-400 font-semibold">{fmtPrice(plan.stopLoss)}</div>
            <div className="text-[10px] text-slate-500">風險 {plan.riskPct}%</div>
          </div>
          <div>
            <div className="text-[10px] text-slate-400 font-sans">TP1 流動性目標</div>
            <div className="text-emerald-400 font-semibold">{fmtPrice(plan.tp1)}</div>
            <div className="text-[10px] text-emerald-500/80">淨 R:R 1:{plan.netRR}</div>
          </div>
          <div>
            <div className="text-[10px] text-slate-400 font-sans">TP2 / TP3</div>
            <div className="text-emerald-300 font-semibold">
              {fmtPrice(plan.tp2)}
            </div>
            <div className="text-[10px] text-slate-500">
              {plan.tp3 ? `TP3 ${fmtPrice(plan.tp3)}` : '—'}
            </div>
          </div>
          <div>
            <div className="text-[10px] text-slate-400 font-sans">建議倉位係數</div>
            <div className="text-sky-300 font-semibold">
              {Math.round(plan.suggestedSizeMultiplier * 100)}%
            </div>
            <div className="text-[10px] text-slate-500">依分級動態縮放</div>
          </div>
          <div>
            <div className="text-[10px] text-slate-400 font-sans">限價單效期</div>
            <div className="text-amber-300 font-semibold">{plan.expiresAfterBars} 根 K</div>
            <div className="text-[10px] text-slate-500">未成交自動撤單</div>
          </div>
        </div>
      )}

      {/* Decisive AI Trading Desk Co-Pilot Output */}
      {aiResult && (
        <div className="rounded-xl border border-sky-500/35 bg-sky-950/20 p-3.5 space-y-2.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Bot className="w-4 h-4 text-sky-400" />
              <span className="font-semibold text-sky-200">
                AI 交易台副駕駛實質研判
              </span>
              {aiResult.modelUsed && (
                <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300">
                  {aiResult.modelUsed}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              {aiResult.stance && (
                <span
                  className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${STANCE_LABELS[aiResult.stance].cls}`}
                >
                  {STANCE_LABELS[aiResult.stance].text}
                </span>
              )}
              {typeof aiResult.convictionScore === 'number' && (
                <span className="font-mono text-[11px] text-slate-300">
                  AI 信心 {aiResult.convictionScore}/100
                </span>
              )}
            </div>
          </div>
          {aiResult.timingVerdictZh && (
            <div className="text-slate-100 font-medium">{aiResult.timingVerdictZh}</div>
          )}
          {aiResult.actionablePlanZh && (
            <div className="rounded-lg bg-slate-950/60 border border-slate-800/80 p-2.5 text-slate-200 leading-relaxed">
              <span className="text-sky-300 font-semibold mr-1">執行劇本：</span>
              {aiResult.actionablePlanZh}
            </div>
          )}
          {aiResult.smcOrderFlowSynthesisZh && (
            <div className="text-slate-300 leading-relaxed">
              <span className="text-emerald-300 font-semibold mr-1">SMC × 訂單流綜合：</span>
              {aiResult.smcOrderFlowSynthesisZh}
            </div>
          )}
          {aiResult.invalidationAndExitPlanZh && (
            <div className="text-slate-300 leading-relaxed">
              <span className="text-rose-300 font-semibold mr-1">撤單與反手底線：</span>
              {aiResult.invalidationAndExitPlanZh}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
