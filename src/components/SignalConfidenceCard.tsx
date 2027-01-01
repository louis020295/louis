import React from 'react';
import { CheckCircle2, ChevronDown, Gauge, XCircle } from 'lucide-react';
import { SignalDecision } from '../types/market.ts';

interface SignalConfidenceCardProps {
  decision: SignalDecision | null | undefined;
}

export const SignalConfidenceCard: React.FC<SignalConfidenceCardProps> = ({
  decision,
}) => {
  if (!decision) return null;

  const pct = Math.max(0, Math.min(100, decision.confidence));
  const statePillClass =
    decision.actionState === 'LONG CANDIDATE'
      ? 'hud-skill-pill-green'
      : decision.actionState === 'SHORT CANDIDATE'
        ? 'hud-skill-pill-rose'
        : decision.actionState === 'HIGH RISK'
          ? 'hud-skill-pill-amber'
          : '';

  const barGradient =
    decision.actionState === 'LONG CANDIDATE'
      ? 'from-emerald-500 to-cyan-400 shadow-[0_0_12px_rgba(52,211,153,0.55)]'
      : decision.actionState === 'SHORT CANDIDATE'
        ? 'from-rose-500 to-amber-400 shadow-[0_0_12px_rgba(244,63,94,0.5)]'
        : decision.actionState === 'HIGH RISK'
          ? 'from-amber-500 to-rose-400'
          : 'from-cyan-500/80 to-sky-400/80';

  const passedGates = decision.requiredGates.filter((g) => g.passed).length;

  return (
    <section className="@container hud-glass p-4 space-y-3.5 text-xs overflow-hidden">
      <div className="cyber-scanline absolute top-0 left-0 right-0" />

      {/* Header + Template 4 Confidence Energy Bar */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Gauge className="h-3.5 w-3.5 text-cyan-400 shrink-0" />
            <span className="font-bold text-slate-100 tracking-wide">
              SMC 信心評分診斷
            </span>
            <span className={`hud-skill-pill !py-0.5 !text-[10px] ${statePillClass}`}>
              {decision.actionState}
            </span>
            {decision.conflictBlocked && (
              <span className="hud-skill-pill hud-skill-pill-amber !py-0.5 !text-[10px]">
                多空衝突
              </span>
            )}
          </div>

          <div className="flex items-baseline gap-2 font-mono tabular-nums">
            <span className="text-xl font-extrabold text-slate-100">
              {decision.confidence}
              <span className="ml-0.5 text-xs font-medium text-slate-400">/100</span>
            </span>
            <span className="text-[11px] text-slate-400">
              多 {decision.longScore} · 空 {decision.shortScore} · 差 {decision.margin}
            </span>
          </div>
        </div>

        {/* Energy Progress Bar */}
        <div className="h-2 w-full rounded-full bg-slate-900/90 overflow-hidden">
          <div
            className={`h-full rounded-full bg-gradient-to-r transition-all duration-500 ${barGradient}`}
            style={{ width: `${pct}%` }}
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-300">
          <span className="truncate" title={decision.stateReasonZh}>
            {decision.stateReasonZh}
          </span>
          <span className="font-mono text-[10px] text-slate-400 shrink-0">
            預設 {decision.preset} · 邊距 {decision.conflictMargin}
            {decision.lighterPath.used ? ' · 輕量路徑' : ''}
          </span>
        </div>
      </div>

      {/* Template 2: Required Gates Skill Pill Matrix (Hover for detailed reason) */}
      <div className="pt-2.5 border-t border-cyan-400/15 space-y-2">
        <div className="flex items-center justify-between text-[11px]">
          <span className="font-semibold text-slate-200">
            必備結構閘門矩陣 ({passedGates}/{decision.requiredGates.length})
          </span>
          <span className="text-[10px] text-slate-400">懸停膠囊檢視細部原因</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {decision.requiredGates.map((gate) => (
            <span
              key={gate.key}
              className={`hud-skill-pill !px-3 !py-1 !text-[11px] ${
                gate.passed ? 'hud-skill-pill-green' : ''
              }`}
              title={`${gate.labelZh}（${gate.passed ? '通過' : '未過'}）\n${gate.reasonZh}`}
            >
              {gate.passed ? (
                <CheckCircle2 className="h-3 w-3 text-emerald-300 shrink-0" />
              ) : (
                <XCircle className="h-3 w-3 text-amber-300/80 shrink-0" />
              )}
              <span className={gate.passed ? 'text-emerald-100 font-semibold' : 'text-slate-300'}>
                {gate.labelZh}
              </span>
            </span>
          ))}
        </div>
      </div>

      {/* Template 5: Collapsible Intel Drawer for Plus/Minus Points & Formulas */}
      <details className="hud-intel-drawer px-3 py-1.5 text-[11px]">
        <summary className="cursor-pointer select-none flex items-center justify-between gap-2 text-cyan-200/90 font-medium">
          <span>
            加減分細項（+{decision.plusPoints.length} 加分 · -{decision.minusPoints.length} 減分）與公式說明
          </span>
          <ChevronDown className="w-3.5 h-3.5 text-cyan-300/70 shrink-0" />
        </summary>
        <div className="mt-2.5 pt-2.5 border-t border-cyan-400/15 space-y-3">
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <div>
              <div className="mb-1 font-semibold text-emerald-300">加分項</div>
              <ul className="space-y-1 text-[11px] leading-snug text-slate-300">
                {decision.plusPoints.length === 0 ? (
                  <li className="text-slate-500">這側目前沒有加分項</li>
                ) : (
                  decision.plusPoints.map((row) => <li key={row}>• {row}</li>)
                )}
              </ul>
            </div>
            <div>
              <div className="mb-1 font-semibold text-rose-300">減分項</div>
              <ul className="space-y-1 text-[11px] leading-snug text-slate-300">
                {decision.minusPoints.length === 0 ? (
                  <li className="text-slate-500">這側目前沒有減分項</li>
                ) : (
                  decision.minusPoints.map((row) => <li key={row}>• {row}</li>)
                )}
              </ul>
            </div>
          </div>

          <div className="pt-2 border-t border-cyan-400/10 text-[10px] text-slate-400 space-y-1 font-mono">
            {decision.formulasZh.map((row) => (
              <div key={row}>{row}</div>
            ))}
            <div className="text-slate-500">{decision.lighterPath.documentedZh}</div>
          </div>
        </div>
      </details>
    </section>
  );
};
