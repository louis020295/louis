import React from 'react';
import { Activity, ShieldCheck, Zap } from 'lucide-react';
import type {
  IctAnalysis,
  OrderFlowAnalysis,
  PlaybookDecision,
  ScannedCandidate,
  SmcAnalysisResult,
} from '../types/market.ts';

export interface ReplayableBacktestBaseline {
  profitFactor: number | null;
  sharpe: number | null;
  source: string | null;
  startTime: string | null;
  endTime: string | null;
  sampleNote: string | null;
}

interface CyberQuantMatrixHeroProps {
  symbol: string;
  candidate?: ScannedCandidate | null;
  smcAnalysis?: SmcAnalysisResult | null;
  ictAnalysis?: IctAnalysis | null;
  orderFlow?: OrderFlowAnalysis | null;
  decision?: PlaybookDecision | null;
  baseline?: ReplayableBacktestBaseline | null;
}

function fmtPrice(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  const abs = Math.abs(val);
  if (abs >= 1000) return val.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (abs >= 1) return val.toFixed(4);
  return val.toPrecision(5);
}

const RadialGauge: React.FC<{
  label: string;
  sublabel: string;
  score: number | null;
  active: boolean;
  strokeHex: string;
}> = ({ label, sublabel, score, active, strokeHex }) => {
  const isAvailable = score !== null && Number.isFinite(score);
  const clamped = isAvailable ? Math.max(0, Math.min(100, Math.round(score))) : 0;
  const r = 27;
  const circ = 2 * Math.PI * r;
  const offset = isAvailable ? circ * (1 - clamped / 100) : circ;

  return (
    <div
      className={`rounded-2xl p-2.5 flex flex-col items-center gap-1.5 transition-all duration-200 hover:-translate-y-0.5 hover:bg-cyan-400/[0.05] ${
        active ? 'opacity-100' : 'opacity-75'
      }`}
    >
      <div className="relative">
        <svg width="74" height="74" viewBox="0 0 74 74">
          <circle
            cx="37"
            cy="37"
            r="34"
            fill="none"
            stroke={active ? strokeHex : 'rgba(148,163,184,0.2)'}
            strokeOpacity={active ? '0.45' : '0.25'}
            strokeWidth="1.2"
            strokeDasharray="3 5"
          />
          <circle
            cx="37"
            cy="37"
            r={r}
            fill="none"
            stroke="rgba(148,163,184,0.14)"
            strokeWidth="6"
          />
          <circle
            cx="37"
            cy="37"
            r={r}
            fill="none"
            stroke={isAvailable ? strokeHex : 'rgba(148,163,184,0.25)'}
            strokeWidth="6"
            strokeLinecap="round"
            strokeDasharray={circ.toFixed(1)}
            strokeDashoffset={offset.toFixed(1)}
            transform="rotate(-90 37 37)"
            style={isAvailable ? { filter: `drop-shadow(0 0 7px ${strokeHex})` } : undefined}
          />
          <text
            x="37"
            y="42"
            textAnchor="middle"
            fill={isAvailable ? '#f8fafc' : '#94a3b8'}
            fontSize="15"
            fontWeight="800"
            className="font-mono tabular-nums"
          >
            {isAvailable ? clamped : '—'}
          </text>
        </svg>
      </div>
      <div className="text-center">
        <div className="text-xs font-extrabold text-slate-100 leading-tight">{label}</div>
        <div className="text-[11px] text-slate-400 mt-0.5 leading-tight">{sublabel}</div>
      </div>
    </div>
  );
};

export const CyberQuantMatrixHero: React.FC<CyberQuantMatrixHeroProps> = React.memo(({
  symbol,
  candidate,
  smcAnalysis,
  ictAnalysis,
  orderFlow,
  decision,
  baseline,
}) => {
  const pfText =
    baseline?.profitFactor !== null && baseline?.profitFactor !== undefined
      ? `PF ${baseline.profitFactor.toFixed(2)}`
      : 'PF 數據不可得';
  const sharpeText =
    baseline?.sharpe !== null && baseline?.sharpe !== undefined
      ? `Sharpe ${baseline.sharpe.toFixed(2)}`
      : 'Sharpe 數據不可得';
  const baselineRange =
    baseline?.startTime && baseline?.endTime
      ? `${baseline.startTime} → ${baseline.endTime}`
      : '尚無已保存回測區間';
  const baselineSource = baseline?.source ?? '尚無已保存回測來源';
  const pbMap = new Map((decision?.playbooks ?? []).map((p) => [p.id, p]));
  const smcPb = pbMap.get('SMC_OB_FVG');
  const ifvgPb = pbMap.get('SMC_IFVG');
  const ictPb = pbMap.get('ICT_PO3_KILLZONE');
  const ofPb = pbMap.get('ORDER_FLOW_SETUP');

  const smcReady = Boolean(smcPb || smcAnalysis?.signalDecision);
  const smcScore = smcReady
    ? (smcPb?.strength ?? Math.round(smcAnalysis?.signalDecision?.confidence ?? 0))
    : null;
  const ifvgScore = decision ? (ifvgPb?.strength ?? 0) : null;
  const ictScore = ictAnalysis?.available
    ? (ictPb?.strength ?? Math.round(ictAnalysis.score ?? 0))
    : null;
  const ofScore = orderFlow?.available
    ? (ofPb?.strength ?? Math.round(orderFlow.score ?? 0))
    : null;

  const chg24h = candidate?.priceChangePercent24h ?? null;
  const rsPct = candidate?.relativeBtcStrength ?? null;
  const light = decision?.trafficLight ?? null;
  const grade = decision?.grade ?? 'NONE';
  const side = decision?.side ?? 'NEUTRAL';

  const lightText =
    light === null
      ? '載入研判中…'
      : light === 'GREEN'
        ? `🟢 綠燈 [${grade}] ${side === 'LONG' ? '做多' : side === 'SHORT' ? '做空' : ''}`
        : light === 'YELLOW'
          ? `🟡 黃燈 [${grade}] 觀察`
          : '🔴 紅燈 · 空手觀望';

  const lightColorCls =
    light === null
      ? 'text-slate-400'
      : light === 'GREEN'
        ? 'text-emerald-300'
        : light === 'YELLOW'
          ? 'text-amber-300'
          : 'text-rose-400';

  const mtfMap: Partial<Record<'5m' | '15m' | '1h' | '4h', string>> =
    smcAnalysis?.mtfAlignment?.byTimeframe ?? {};

  return (
    <div className="space-y-3">
      {/* Template 3: Frameless Metric Strip (5 KPIs separated by 1px cyan hairlines — ZERO nested boxes) */}
      <div className="hud-metric-strip">
        <div className="cyber-scanline w-full" />
        <div className="grid grid-cols-2 md:grid-cols-5 hud-metric-divider text-xs">
          <div className="hud-metric-cell" title={`24h 漲跌：${chg24h !== null ? `${chg24h >= 0 ? '+' : ''}${chg24h.toFixed(2)}%` : '—'}`}>
            <div className="text-[11px] text-slate-400/80 flex items-center justify-between">
              <span>焦點標的</span>
              <span className="w-2 h-2 rounded-full bg-cyan-400 cyber-pulse-dot" />
            </div>
            <div className="mt-1 flex items-baseline gap-2 flex-wrap">
              <span className="text-lg font-black text-white tracking-tight font-mono">{symbol.replace(/USDT$/, '')}</span>
              <span className="font-mono tabular-nums text-base font-extrabold text-cyan-200">
                {fmtPrice(candidate?.lastPrice)}
              </span>
            </div>
            {chg24h !== null && (
              <div className={`font-mono tabular-nums text-[11px] font-bold mt-0.5 ${chg24h >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                {chg24h >= 0 ? '+' : ''}{chg24h.toFixed(2)}%
              </div>
            )}
          </div>

          <div className="hud-metric-cell" title={`主劇本：${decision?.primaryPlaybook ?? '等待觸發'}`}>
            <div className="text-[11px] text-slate-400/80">紅綠燈評級</div>
            <div className={`text-base font-black mt-1 ${lightColorCls}`}>{lightText}</div>
            <div className="text-[11px] text-slate-400/75 mt-0.5 truncate">
              {decision?.primaryPlaybook ?? '等待觸發'}
            </div>
          </div>

          <div className="hud-metric-cell" title={`4h 主趨勢：${mtfMap['4h'] ?? '—'}`}>
            <div className="text-[11px] text-slate-400/80">相對 BTC 強弱</div>
            <div
              className={`text-lg font-black font-mono tabular-nums mt-1 ${
                rsPct === null
                  ? 'text-slate-300'
                  : rsPct >= 0
                    ? 'text-emerald-300'
                    : 'text-rose-400'
              }`}
            >
              {rsPct === null ? '基準' : `${rsPct >= 0 ? '+' : ''}${rsPct.toFixed(2)}%`}
            </div>
            <div className="text-[11px] text-slate-400/75 mt-0.5">
              4h {mtfMap['4h'] ?? '—'}
            </div>
          </div>

          <div
            className="hud-metric-cell"
            title={`${baselineSource} · ${baselineRange}${baseline?.sampleNote ? ` · ${baseline.sampleNote}` : ''}`}
          >
            <div className="text-[11px] text-slate-400/80 flex items-center gap-1">
              <Activity className="w-3 h-3 text-cyan-400" />
              <span>已保存回測</span>
            </div>
            <div className="text-base font-black font-mono tabular-nums text-cyan-300 mt-1">
              {pfText} · {sharpeText}
            </div>
            <div className="text-[11px] text-slate-400/75 mt-0.5 truncate">
              {baselineSource}
            </div>
          </div>

          <div className="hud-metric-cell col-span-2 md:col-span-1" title="實盤下單硬鎖定，預設僅紙上模擬並附 50/50 分批止盈">
            <div className="text-[11px] text-slate-400/80 flex items-center gap-1">
              <ShieldCheck className="w-3 h-3 text-emerald-400" />
              <span>OMS 防護</span>
            </div>
            <div className="text-base font-black text-emerald-300 mt-1">
              PAPER ONLY
            </div>
            <div className="text-[11px] text-slate-400/75 mt-0.5">50/50 分批鎖定</div>
          </div>
        </div>
      </div>

      {/* Template 4: 4 Glowing Radial Playbook Gauges + MTF Pill Alignment (Seamless Glass Stage) */}
      <div className="hud-glass p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Zap className="w-4 h-4 text-sky-400" />
            <span className="text-sm font-extrabold text-white tracking-tight">
              Cyber Quant 四大模型共振矩陣
            </span>
            <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-sky-500/15 text-sky-300 border border-sky-400/30">
              SMC / IFVG / ICT / Order Flow 獨立評分 · 互補不打架
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="text-slate-400">多週期對齊：</span>
            {(['5m', '15m', '1h', '4h'] as const).map((tf) => {
              const dir = mtfMap[tf] ?? 'MISSING';
              const badgeCls =
                dir === 'BULL'
                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                  : dir === 'BEAR'
                    ? 'border-rose-500/40 bg-rose-500/15 text-rose-300'
                    : 'border-slate-700 bg-slate-900 text-slate-400';
              return (
                <span key={tf} className={`px-2 py-0.5 rounded-full border font-bold ${badgeCls}`}>
                  {tf.toUpperCase()} {dir === 'MISSING' ? '—' : dir}
                </span>
              );
            })}
          </div>
        </div>

        <div className="grid grid-cols-2 md:grid-cols-4 gap-2.5">
          <RadialGauge
            label="SMC 結構 (OB/FVG)"
            sublabel={smcScore === null ? '載入中' : smcPb?.active ? `啟動 · ${smcPb.side}` : '觀察中'}
            score={smcScore}
            active={Boolean(smcPb?.active)}
            strokeHex="#38bdf8"
          />
          <RadialGauge
            label="IFVG 機構反轉"
            sublabel={ifvgScore === null ? '載入中' : ifvgPb?.active ? `啟動 · ${ifvgPb.side}` : '無新鮮缺口'}
            score={ifvgScore}
            active={Boolean(ifvgPb?.active)}
            strokeHex="#34d399"
          />
          <RadialGauge
            label="ICT PO3 / Killzone"
            sublabel={ictScore === null ? '待載入' : ictPb?.active ? ictAnalysis?.killzoneLabelZh ?? '共振中' : '非主動窗口'}
            score={ictScore}
            active={Boolean(ictPb?.active)}
            strokeHex="#a78bfa"
          />
          <RadialGauge
            label="獨立 Order Flow"
            sublabel={orderFlow?.available ? `${orderFlow.bias} · L2${orderFlow.book?.available ? '✓' : '—'}` : '待載入'}
            score={ofScore}
            active={Boolean(ofPb?.active)}
            strokeHex="#22d3ee"
          />
        </div>
      </div>
    </div>
  );
});
