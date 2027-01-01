import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RotateCcw, Send, ShieldAlert, Sparkles } from 'lucide-react';
import {
  CouncilSpecialistOpinion,
  CouncilSpecialistRole,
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

export const TACTICAL_WAR_ROOM_ID = 'tactical-war-room';

interface TacticalWarRoomSectionProps {
  symbol: string;
  timeframe: Timeframe;
  mode: 'live' | 'demo';
  exchange: ExchangeId;
  symbolDetail: SymbolDetailResponse | null;
  fitnessBars: 100 | 300 | 500;
  fitnessReport: SymbolModelFitnessReport | null;
  /** Incrementing this nonce auto-convenes a fresh roundtable */
  briefingTriggerNonce?: number;
}

type CouncilRoleId = CouncilSpecialistRole | 'commander';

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

const STANCE_BADGES: Record<TacticalCopilotStance, { label: string; cls: string }> = {
  LONG_EXECUTE: { label: '🟢 偏多執行', cls: 'hud-skill-pill-green' },
  SHORT_EXECUTE: { label: '🔴 偏空執行', cls: 'hud-skill-pill-rose' },
  WAIT_STANDBY: { label: '🟡 觀望待機', cls: 'hud-skill-pill-amber' },
  RISK_BLOCKED: {
    label: '🛑 風控攔截',
    cls: 'border-rose-500/70 bg-rose-500/20 text-rose-200 shadow-[0_0_12px_rgba(244,63,94,0.4)]',
  },
};

const SPECIALIST_BADGES: Record<CouncilSpecialistStance, { label: string; cls: string }> = {
  BULLISH: { label: '偏多', cls: 'hud-skill-pill-green' },
  BEARISH: { label: '偏空', cls: 'hud-skill-pill-rose' },
  NEUTRAL: { label: '觀望', cls: 'hud-skill-pill-amber' },
};

const ROLE_META: Record<
  CouncilRoleId,
  { titleZh: string; idleZh: string; identity: string }
> = {
  smc: {
    titleZh: 'SMC 結構官',
    idleZh: '待命中：會議開始後引用結構分數、事件與勝率發言。',
    identity: '#22d3ee',
  },
  ifvg: {
    titleZh: 'IFVG 缺口官',
    idleZh: '待命中：會議開始後引用缺口狀態、區間與勝率發言。',
    identity: '#c084fc',
  },
  ict: {
    titleZh: 'ICT 機構官',
    idleZh: '待命中：會議開始後引用 Killzone、AMD、DOL 與勝率發言。',
    identity: '#fbbf24',
  },
  orderFlow: {
    titleZh: '訂單流官',
    idleZh: '待命中：會議開始後引用 Delta、CVD、VP；L2 未提供時會明說。',
    identity: '#2dd4bf',
  },
  commander: {
    titleZh: '戰術總指揮',
    idleZh: '待命中：四位專員發言後，總指揮會對照幣性 Top Pick 與 OMS 剩餘額度下達裁決。',
    identity: '#67e8f9',
  },
};

type AvatarStance = CouncilSpecialistStance | TacticalCopilotStance | null;

function stanceGlow(stance: AvatarStance): { stroke: string; glow: string } {
  if (stance === 'BULLISH' || stance === 'LONG_EXECUTE') {
    return { stroke: '#34d399', glow: 'rgba(52,211,153,0.85)' };
  }
  if (stance === 'BEARISH' || stance === 'SHORT_EXECUTE' || stance === 'RISK_BLOCKED') {
    return { stroke: '#fb7185', glow: 'rgba(251,113,133,0.9)' };
  }
  if (stance === 'NEUTRAL' || stance === 'WAIT_STANDBY') {
    return { stroke: '#fbbf24', glow: 'rgba(251,191,36,0.85)' };
  }
  return { stroke: '#22d3ee', glow: 'rgba(34,211,238,0.45)' };
}

function HexHoloFrame({
  size,
  glow,
  commander,
  children,
  uid,
}: {
  size: number;
  glow: { stroke: string; glow: string };
  commander?: boolean;
  children: React.ReactNode;
  uid: string;
}) {
  return (
    <div
      className="relative shrink-0"
      style={{
        width: size,
        height: size,
        filter: `drop-shadow(0 0 ${commander ? 14 : 10}px ${glow.glow})`,
      }}
    >
      <svg viewBox="0 0 80 80" width={size} height={size} aria-hidden="true">
        <defs>
          <clipPath id={`${uid}-hex`}>
            <polygon points="40,4 74,22.5 74,57.5 40,76 6,57.5 6,22.5" />
          </clipPath>
          <linearGradient id={`${uid}-plate`} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="rgba(8,16,32,0.95)" />
            <stop offset="100%" stopColor="rgba(2,8,18,0.98)" />
          </linearGradient>
        </defs>
        {commander && (
          <>
            <circle
              cx="40"
              cy="40"
              r="37.5"
              fill="none"
              stroke={glow.stroke}
              strokeOpacity="0.35"
              strokeWidth="1.2"
              strokeDasharray="3 4"
            />
            <circle
              cx="40"
              cy="40"
              r="34"
              fill="none"
              stroke={glow.stroke}
              strokeOpacity="0.55"
              strokeWidth="1"
            />
          </>
        )}
        <polygon
          points="40,4 74,22.5 74,57.5 40,76 6,57.5 6,22.5"
          fill={`url(#${uid}-plate)`}
          stroke={glow.stroke}
          strokeWidth={commander ? 2.4 : 2}
        />
        <g clipPath={`url(#${uid}-hex)`}>{children}</g>
        <polygon
          points="40,8 70,24.5 70,55.5 40,72 10,55.5 10,24.5"
          fill="none"
          stroke={glow.stroke}
          strokeOpacity="0.35"
          strokeWidth="0.8"
        />
      </svg>
    </div>
  );
}

function CouncilAvatar({
  role,
  stance,
  size,
}: {
  role: CouncilRoleId;
  stance: AvatarStance;
  size: number;
}) {
  const glow = stanceGlow(stance);
  const uid = `warroom-${role}`;
  const identity = ROLE_META[role].identity;

  return (
    <HexHoloFrame size={size} glow={glow} commander={role === 'commander'} uid={uid}>
      {role === 'smc' && <SmcPortrait identity={identity} />}
      {role === 'ifvg' && <IfvgPortrait identity={identity} />}
      {role === 'ict' && <IctPortrait identity={identity} />}
      {role === 'orderFlow' && <OrderFlowPortrait identity={identity} />}
      {role === 'commander' && <CommanderPortrait identity={identity} />}
    </HexHoloFrame>
  );
}

function SmcPortrait({ identity }: { identity: string }) {
  return (
    <g>
      <rect x="0" y="0" width="80" height="80" fill="#061018" />
      <ellipse cx="40" cy="78" rx="24" ry="16" fill="#0b1c2c" />
      <path d="M22 78 C24 58 30 52 40 52 C50 52 56 58 58 78 Z" fill="#123044" />
      <path d="M28 56 L40 62 L52 56 L50 70 L40 74 L30 70 Z" fill="#164056" />
      <circle cx="40" cy="36" r="15.5" fill="#d7b49a" />
      <path d="M24.5 34 C26 22 33 18 40 18 C48 18 54 23 55.5 34 C50 28 30 28 24.5 34 Z" fill="#1a3348" />
      <path d="M25 33 H55 V39.5 C55 42 50 43.5 40 43.5 C30 43.5 25 42 25 39.5 Z" fill={identity} opacity="0.92" />
      <path d="M28 34.2 H37.2 V41 H28 Z M42.8 34.2 H52 V41 H42.8 Z" fill="#082033" opacity="0.55" />
      <path d="M29.2 36.4 H36 M29.2 38.6 H36 M43.8 36.4 H50.8 M43.8 38.6 H50.8" stroke="#e0faff" strokeWidth="0.7" />
      <path d="M37.2 37.4 H42.8" stroke="#67e8f9" strokeWidth="1.2" />
      <rect x="23" y="32.5" width="4" height="8" rx="1" fill="#67e8f9" />
      <rect x="53" y="32.5" width="4" height="8" rx="1" fill="#67e8f9" />
      <path d="M34 47 Q40 50 46 47" fill="none" stroke="#8d6a55" strokeWidth="1.1" />
      <circle cx="33.5" cy="36.8" r="1.1" fill="#082033" />
      <circle cx="46.5" cy="36.8" r="1.1" fill="#082033" />
    </g>
  );
}

function IfvgPortrait({ identity }: { identity: string }) {
  return (
    <g>
      <rect x="0" y="0" width="80" height="80" fill="#12081c" />
      <path d="M18 22 C22 10 58 10 62 22 L66 40 C62 30 18 30 14 40 Z" fill="#2a1544" />
      <ellipse cx="40" cy="78" rx="24" ry="16" fill="#1a0d2c" />
      <path d="M22 78 C24 58 30 52 40 52 C50 52 56 58 58 78 Z" fill="#2b1848" />
      <circle cx="40" cy="37" r="15" fill="#c9a48d" />
      <path d="M25 36 C27 24 34 20 40 20 C47 20 53 25 55 36 C50 30 31 30 25 36 Z" fill="#241038" />
      <circle cx="47.5" cy="36.5" r="7.2" fill="none" stroke={identity} strokeWidth="1.6" />
      <circle cx="47.5" cy="36.5" r="4.6" fill="#1b0b2e" stroke="#e9d5ff" strokeWidth="0.8" />
      <path d="M47.5 32.4 V40.6 M43.4 36.5 H51.6" stroke="#f5d0fe" strokeWidth="0.7" />
      <circle cx="47.5" cy="36.5" r="1.4" fill="#f0abfc" />
      <path d="M22 48 Q28 30 40 28" fill="none" stroke={identity} strokeOpacity="0.7" strokeWidth="1" />
      <path d="M58 50 Q54 34 42 30" fill="none" stroke={identity} strokeOpacity="0.45" strokeWidth="1" />
      <circle cx="33.2" cy="37.2" r="1.3" fill="#1b1020" />
      <path d="M34 47.5 Q40 50.2 46 47.2" fill="none" stroke="#8a6554" strokeWidth="1.1" />
      <path d="M18 28 Q28 20 40 19 Q52 20 62 28" fill="none" stroke={identity} strokeWidth="1.1" opacity="0.8" />
    </g>
  );
}

function IctPortrait({ identity }: { identity: string }) {
  return (
    <g>
      <rect x="0" y="0" width="80" height="80" fill="#161008" />
      <ellipse cx="40" cy="78" rx="24" ry="16" fill="#24180a" />
      <path d="M21 78 C23 57 29 51 40 51 C51 51 57 57 59 78 Z" fill="#3a2a12" />
      <path d="M30 55 L40 64 L50 55 L48 72 L40 76 L32 72 Z" fill="#5a4318" />
      <circle cx="40" cy="36.5" r="15.2" fill="#d8b394" />
      <path d="M25 34 C27 21 34 18 40 18 C47 18 53 22 55 34 C49 27 31 27 25 34 Z" fill="#3b2a14" />
      <circle cx="47.8" cy="36.2" r="6.4" fill="rgba(251,191,36,0.18)" stroke={identity} strokeWidth="1.5" />
      <path d="M54 38.5 Q60 40 61 46" fill="none" stroke={identity} strokeWidth="1.1" />
      <circle cx="33.4" cy="36.8" r="1.2" fill="#2a1c10" />
      <path d="M34 47.4 Q40 50 46 47.2" fill="none" stroke="#8a6550" strokeWidth="1.1" />
      <rect x="34.5" y="58" width="11" height="9" rx="1.4" fill={identity} />
      <path d="M37 60.4 H43 V64.8 H37 Z" fill="#3b2a12" />
      <path d="M38.2 62.6 H41.8" stroke={identity} strokeWidth="0.9" />
      <path d="M22 28 L26 24 L30 28" fill="none" stroke={identity} strokeWidth="1" />
    </g>
  );
}

function OrderFlowPortrait({ identity }: { identity: string }) {
  return (
    <g>
      <rect x="0" y="0" width="80" height="80" fill="#061416" />
      <ellipse cx="40" cy="78" rx="24" ry="16" fill="#0b2428" />
      <path d="M21 78 C23 58 29 52 40 52 C51 52 57 58 59 78 Z" fill="#12383c" />
      <path d="M24 24 C28 14 52 14 56 24 L58 40 C52 28 28 28 22 40 Z" fill="#0f2c30" />
      <circle cx="40" cy="36.5" r="15" fill="#cba58c" />
      <path d="M24.5 33 H55.5 V50.5 C55.5 54 49 56.5 40 56.5 C31 56.5 24.5 54 24.5 50.5 Z" fill="#0a2226" stroke={identity} strokeWidth="1.2" />
      <path d="M28 46 C31 40 34 49 37 43 C40 37 43 50 46 42 C49 36 52 47 54 44" fill="none" stroke={identity} strokeWidth="1.4" />
      <path d="M28 50 H31 V47 H28 Z M33 50 H36 V44 H33 Z M38 50 H41 V41 H38 Z M43 50 H46 V45 H43 Z M48 50 H51 V42 H48 Z" fill="#5eead4" opacity="0.85" />
      <circle cx="33.4" cy="35.6" r="1.2" fill="#102022" />
      <circle cx="46.6" cy="35.6" r="1.2" fill="#102022" />
      <path d="M18 30 Q22 18 40 16 Q58 18 62 30" fill="none" stroke={identity} strokeWidth="1.1" opacity="0.7" />
    </g>
  );
}

function CommanderPortrait({ identity }: { identity: string }) {
  return (
    <g>
      <rect x="0" y="0" width="80" height="80" fill="#071018" />
      <ellipse cx="40" cy="79" rx="26" ry="16" fill="#102033" />
      <path d="M18 79 C21 56 28 50 40 50 C52 50 59 56 62 79 Z" fill="#16324a" />
      <path d="M27 54 L40 66 L53 54 L50 74 L40 78 L30 74 Z" fill="#1d4464" />
      <circle cx="40" cy="38" r="14.5" fill="#d4af96" />
      <path d="M22 36 C24 20 32 14 40 14 C49 14 56 21 58 36 C52 24 28 24 22 36 Z" fill="#1a3348" />
      <path d="M21 34 C26 18 54 18 59 34 L57 40 C50 30 30 30 23 40 Z" fill="#244868" stroke={identity} strokeWidth="1.3" />
      <path d="M26 34.5 H54 V39.5 C54 41.5 48 43 40 43 C32 43 26 41.5 26 39.5 Z" fill="#67e8f9" opacity="0.8" />
      <path d="M29 36.8 H51" stroke="#ecfeff" strokeWidth="0.8" />
      <path d="M36 22 L40 16 L44 22" fill="#fbbf24" />
      <circle cx="40" cy="24.5" r="1.6" fill="#fde68a" />
      <path d="M34 48 Q40 51 46 48" fill="none" stroke="#8d6a55" strokeWidth="1.1" />
      <rect x="18" y="33" width="5" height="9" rx="1.2" fill="#22d3ee" />
      <rect x="57" y="33" width="5" height="9" rx="1.2" fill="#22d3ee" />
    </g>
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
    <div className="space-y-1.5 text-[13px] leading-relaxed text-slate-200">
      {lines.map((rawLine, idx) => {
        const line = rawLine.trim();
        if (!line) return <div key={idx} className="h-1" />;
        if (line.startsWith('### ')) {
          return (
            <div key={idx} className="pt-0.5 text-[13px] font-bold tracking-wide text-cyan-200">
              {renderInlineBold(line.slice(4))}
            </div>
          );
        }
        if (line.startsWith('## ')) {
          return (
            <div key={idx} className="pt-1 text-[13px] font-bold tracking-wide text-cyan-300">
              {renderInlineBold(line.slice(3))}
            </div>
          );
        }
        if (line.startsWith('> ')) {
          return (
            <div
              key={idx}
              className="border-l-2 border-cyan-400/50 pl-2.5 text-[12px] italic text-slate-400"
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

function SpecialistCard({
  role,
  opinion,
}: {
  role: CouncilSpecialistRole;
  opinion: CouncilSpecialistOpinion | null;
}) {
  const meta = ROLE_META[role];
  const badge = opinion ? SPECIALIST_BADGES[opinion.stance] : null;
  return (
    <article className="flex min-h-[220px] flex-col rounded-2xl border border-cyan-400/20 bg-slate-950/70 p-4 shadow-[inset_0_1px_0_rgba(255,255,255,0.04)]">
      <div className="mb-3 flex items-start gap-3">
        <CouncilAvatar role={role} stance={opinion?.stance ?? null} size={60} />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-bold tracking-wide text-cyan-100">
            {opinion?.titleZh ?? meta.titleZh}
          </div>
          <div className="mt-1.5">
            {badge ? (
              <span className={`hud-skill-pill !py-0.5 !text-[11px] ${badge.cls}`}>{badge.label}</span>
            ) : (
              <span className="hud-skill-pill !py-0.5 !text-[11px]">待命</span>
            )}
          </div>
        </div>
      </div>
      <p className="flex-1 text-[13px] leading-relaxed text-slate-200 whitespace-pre-wrap">
        {opinion?.speechZh ?? meta.idleZh}
      </p>
    </article>
  );
}

export const TacticalWarRoomSection: React.FC<TacticalWarRoomSectionProps> = ({
  symbol,
  timeframe,
  mode,
  exchange,
  symbolDetail,
  fitnessBars,
  fitnessReport,
  briefingTriggerNonce = 0,
}) => {
  const [messages, setMessages] = useState<TacticalCopilotChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
  const followupEndRef = useRef<HTMLDivElement | null>(null);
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

  useEffect(() => {
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (messages.length > 0) {
      followupEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [messages, loading]);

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
          throw new Error((errBody as { error?: string }).error || `HTTP ${res.status}`);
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
        setError(err instanceof Error ? err.message : '呼叫 AI 戰術參謀失敗，請重試');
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

  const commanderBadge = councilReport
    ? STANCE_BADGES[councilReport.commander.stance]
    : null;

  return (
    <section
      id={TACTICAL_WAR_ROOM_ID}
      className="hud-glass relative scroll-mt-24 overflow-hidden p-4 sm:p-5"
    >
      <div className="cyber-scanline absolute top-0 left-0 right-0 pointer-events-none" />

      <div className="mb-4 flex flex-wrap items-start justify-between gap-3 border-b border-cyan-400/15 pb-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-extrabold tracking-wide text-cyan-100 sm:text-lg">
              滿版戰情指揮室
            </h3>
            <span className="rounded-full border border-cyan-400/35 bg-cyan-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-cyan-200">
              {symbol} · {timeframe}
            </span>
          </div>
          <p className="text-[11px] text-slate-400">
            四位模型專員橫向評議，總指揮對照幣性 Top Pick 與 OMS 剩餘額度下達最終裁決。會後可直接在底部追問。
          </p>
          <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-slate-500">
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
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleReset}
            title="清空目前會議與追問紀錄"
            className="rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-cyan-500/10 hover:text-cyan-200 cursor-pointer"
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={loading || !dataReady}
            onClick={() => void sendMessage(ROUNDTABLE_PROMPT, 'ROUNDTABLE')}
            className="hud-btn-primary inline-flex items-center justify-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold disabled:opacity-45 cursor-pointer active:scale-[0.99]"
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>召開戰情會議（5 角色評議）</span>
          </button>
        </div>
      </div>

      {!dataReady && (
        <div className="mb-3 text-[12px] text-cyan-300/90">數據同步中...</div>
      )}

      <div className="mb-4 flex flex-wrap items-center gap-1.5">
        {QUICK_PROMPTS.map((qp) => (
          <button
            key={qp.action}
            type="button"
            disabled={loading || !dataReady}
            onClick={() => void sendMessage(qp.prompt, qp.action)}
            className="hud-skill-pill !py-0.5 !px-2 !text-[10px] hover:border-cyan-300/60 hover:text-cyan-100 disabled:opacity-45 cursor-pointer active:scale-95"
          >
            {qp.label}
          </button>
        ))}
      </div>

      {loadingRoundtable && (
        <div className="mb-4 flex items-center gap-2 rounded-xl border border-cyan-400/30 bg-slate-900/80 px-3.5 py-2.5 text-xs text-cyan-200">
          <span className="h-2 w-2 rounded-full bg-cyan-400 animate-ping" />
          <span>戰情會議同步快照並彙整五角色評議…</span>
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <SpecialistCard role="smc" opinion={councilReport?.smc ?? null} />
        <SpecialistCard role="ifvg" opinion={councilReport?.ifvg ?? null} />
        <SpecialistCard role="ict" opinion={councilReport?.ict ?? null} />
        <SpecialistCard role="orderFlow" opinion={councilReport?.orderFlow ?? null} />
      </div>

      <div className="mt-4 rounded-2xl border border-cyan-300/40 bg-cyan-500/10 p-4 shadow-[0_0_28px_rgba(0,240,255,0.16)] sm:p-5">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start">
          <CouncilAvatar
            role="commander"
            stance={councilReport?.commander.stance ?? null}
            size={72}
          />
          <div className="min-w-0 flex-1 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-sm font-extrabold tracking-wide text-cyan-50 sm:text-base">
                {ROLE_META.commander.titleZh}最終裁決
              </div>
              {commanderBadge ? (
                <span className={`hud-skill-pill !py-1 !text-[12px] ${commanderBadge.cls}`}>
                  {commanderBadge.label}
                </span>
              ) : (
                <span className="hud-skill-pill !py-1 !text-[12px]">等待召開會議</span>
              )}
            </div>
            {councilReport ? (
              <div className="space-y-2 text-[13px] leading-relaxed text-slate-100">
                <p>
                  <span className="font-semibold text-cyan-200">最大衝突：</span>
                  {councilReport.commander.conflictZh}
                </p>
                <p>
                  <span className="font-semibold text-cyan-200">決策理由：</span>
                  {councilReport.commander.decisionReasonZh}
                </p>
                <p>
                  <span className="font-semibold text-cyan-200">失效價位：</span>
                  {councilReport.commander.invalidationPrice !== null
                    ? `${councilReport.commander.invalidationPrice} · `
                    : ''}
                  {councilReport.commander.invalidationZh}
                </p>
              </div>
            ) : (
              <p className="text-[13px] leading-relaxed text-slate-300">
                {ROLE_META.commander.idleZh}
              </p>
            )}
            {councilMeta && (
              <div className="flex items-center justify-between text-[10px] font-mono text-slate-500">
                <span>{councilMeta.modelUsed}</span>
                <span>
                  {councilMeta.fallback
                    ? '規則摘要備援'
                    : `快照 ${formatSnapTime(councilMeta.snapshotAt)}`}
                </span>
              </div>
            )}
          </div>
        </div>
      </div>

      {(messages.length > 0 || (loading && !loadingRoundtable) || error) && (
        <div className="mt-4 space-y-3">
          {messages.map((msg, idx) => {
            const isUser = msg.role === 'user';
            const stanceBadge = msg.stance ? STANCE_BADGES[msg.stance] : null;
            return (
              <div
                key={`${msg.timestamp ?? idx}-${idx}`}
                className={`flex flex-col ${isUser ? 'items-end' : 'items-start'}`}
              >
                <div
                  className={`max-w-[92%] rounded-2xl px-3.5 py-2.5 ${
                    isUser
                      ? 'border border-cyan-400/35 bg-cyan-500/15 text-xs leading-relaxed text-cyan-50'
                      : 'border border-slate-700/70 bg-slate-900/80 text-slate-100'
                  }`}
                >
                  {!isUser && stanceBadge && (
                    <div className="mb-2 flex items-center justify-between gap-2 border-b border-slate-700/60 pb-1.5">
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
                    <div className="mt-2 flex items-center justify-between gap-2 border-t border-slate-800/80 pt-1.5 font-mono text-[10px] text-slate-500">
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

          {loading && !loadingRoundtable && (
            <div className="flex items-start">
              <div className="flex items-center gap-2 rounded-2xl border border-cyan-400/30 bg-slate-900/80 px-3.5 py-2.5 text-xs text-cyan-200">
                <span className="h-2 w-2 rounded-full bg-cyan-400 animate-ping" />
                <span>戰術參謀正在同步最新快照並深度推理…</span>
              </div>
            </div>
          )}

          {error && (
            <div className="flex items-center gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-200">
              <ShieldAlert className="h-4 w-4 shrink-0 text-rose-400" />
              <span className="flex-1">{error}</span>
            </div>
          )}
          <div ref={followupEndRef} />
        </div>
      )}

      {error && messages.length === 0 && !loading && (
        <div className="mt-4 flex items-center gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-200">
          <ShieldAlert className="h-4 w-4 shrink-0 text-rose-400" />
          <span className="flex-1">{error}</span>
        </div>
      )}

      <form
        onSubmit={handleSubmit}
        className="mt-4 flex items-center gap-2 border-t border-cyan-400/20 pt-3"
      >
        <input
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder={
            dataReady ? `追問 ${symbol} 盤勢、價位或風控細節…` : '數據同步中...'
          }
          disabled={loading || !dataReady}
          className="flex-1 rounded-full border border-slate-700/80 bg-slate-900/90 px-3.5 py-2.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/60 focus:outline-none disabled:opacity-50"
        />
        <button
          type="submit"
          disabled={loading || !dataReady || !input.trim()}
          className="hud-btn-primary inline-flex items-center justify-center gap-1 rounded-full px-3 py-2.5 disabled:opacity-40 cursor-pointer active:scale-95"
          title={dataReady ? '送出追問' : '數據同步中...'}
        >
          <Send className="h-3.5 w-3.5" />
          <span className="text-[11px] font-semibold">送出追問</span>
        </button>
      </form>
    </section>
  );
};
