import React, { useMemo, useState } from 'react';
import { formatTaipeiDateTime, formatTaipeiTime } from '../utils/taipeiTime.ts';
import {
  Activity,
  AlertTriangle,
  Bell,
  ChevronDown,
  Pause,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react';
import {
  ExchangeId,
  PositionHealthState,
  PositionSentinelAlertSeverity,
  PositionSentinelConfig,
  PositionSentinelSnapshot,
  PositionSentinelStatusResponse,
  Timeframe,
  TRADING_SAFETY_FLAGS,
} from '../types/market.ts';

export interface AddPositionSentinelInput {
  symbol: string;
  exchange: ExchangeId;
  side: 'LONG' | 'SHORT';
  timeframe: Timeframe;
  entryPrice: number;
  invalidationPrice: number;
  targetPrice: number | null;
  leverage: number;
  notes: string;
}

export interface UpdatePositionSentinelPatch {
  invalidationPrice?: number;
  targetPrice?: number | null;
  leverage?: number;
  paused?: boolean;
  active?: boolean;
  notes?: string;
  syncPaperLedger?: boolean;
}

interface PositionSentinelPanelProps {
  status: PositionSentinelStatusResponse | null;
  loading: boolean;
  selectedExchange: ExchangeId;
  availableSymbols: string[];
  defaultSymbol?: string;
  defaultPrice?: number | null;
  onRefreshCheck: () => Promise<void>;
  onImportPaper: () => Promise<void>;
  onAddPosition: (input: AddPositionSentinelInput) => Promise<void>;
  onUpdatePosition: (
    id: string,
    patch: UpdatePositionSentinelPatch
  ) => Promise<void>;
  onDeletePosition: (id: string) => Promise<void>;
  onUpdateConfig: (patch: Partial<PositionSentinelConfig>) => Promise<void>;
  onSelectSymbol?: (symbol: string) => void;
}

const EXCHANGE_LABEL: Record<ExchangeId, string> = {
  binance_usdm: 'Binance USDⓈ-M',
  bybit_linear: 'Bybit Linear',
  bingx_swap: 'BingX Swap',
  demo_synthetic: 'Demo Synthetic',
};

const HEALTH_STYLE: Record<
  PositionHealthState,
  { label: string; pillClass: string; barClass: string; glowClass: string }
> = {
  TREND_INTACT: {
    label: '趨勢延續',
    pillClass: 'hud-skill-pill-green',
    barClass: 'from-emerald-500 via-emerald-400 to-cyan-300 shadow-[0_0_12px_rgba(52,211,153,0.65)]',
    glowClass: 'border-emerald-400/35',
  },
  MOMENTUM_FADING: {
    label: '動能轉弱',
    pillClass: 'hud-skill-pill-amber',
    barClass: 'from-amber-500 via-amber-400 to-yellow-300 shadow-[0_0_12px_rgba(251,191,36,0.55)]',
    glowClass: 'border-amber-400/40',
  },
  EARLY_REVERSAL: {
    label: '早期反轉',
    pillClass: 'hud-skill-pill-amber',
    barClass: 'from-orange-500 via-amber-400 to-rose-400 shadow-[0_0_14px_rgba(251,146,60,0.6)] animate-pulse',
    glowClass: 'border-orange-400/45',
  },
  THESIS_BROKEN: {
    label: '結構失效',
    pillClass: 'hud-skill-pill-rose',
    barClass: 'from-rose-600 via-rose-500 to-orange-400 shadow-[0_0_16px_rgba(244,63,94,0.75)] animate-pulse',
    glowClass: 'border-rose-500/50 shadow-[0_0_24px_-12px_rgba(244,63,94,0.55)]',
  },
};

function fmtPrice(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  if (Math.abs(val) >= 1000) {
    return val.toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  }
  if (Math.abs(val) >= 1) return val.toFixed(4);
  if (Math.abs(val) >= 0.01) return val.toFixed(5);
  return val.toPrecision(4);
}

function fmtPct(val: number | null | undefined, signed = true): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  const sign = signed && val > 0 ? '+' : '';
  return `${sign}${val.toFixed(2)}%`;
}

function microStateLabel(state: PositionSentinelSnapshot['micro5mState']): string {
  if (state === 'ALIGNED') return '5m 順向維持';
  if (state === 'TESTING_SWING') return '5m 試探極值';
  if (state === 'ADVERSE_CHOCH') return '5m 反向反轉';
  return '5m 待補';
}

function structure15mLabel(
  state: PositionSentinelSnapshot['structure15mState']
): string {
  if (state === 'ALIGNED') return '15m 延續';
  if (state === 'WEAKENING') return '15m 趨緩';
  if (state === 'REVERSED') return '15m 反轉';
  return '15m 待補';
}

export const PositionSentinelPanel: React.FC<PositionSentinelPanelProps> = ({
  status,
  loading,
  selectedExchange,
  availableSymbols,
  defaultSymbol,
  defaultPrice,
  onRefreshCheck,
  onImportPaper,
  onAddPosition,
  onUpdatePosition,
  onDeletePosition,
  onUpdateConfig,
  onSelectSymbol,
}) => {
  const [showAddForm, setShowAddForm] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [severityFilter, setSeverityFilter] = useState<
    'ALL' | PositionSentinelAlertSeverity
  >('ALL');
  const [editingSlId, setEditingSlId] = useState<string | null>(null);
  const [editingSlValue, setEditingSlValue] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  const fallbackExchange: ExchangeId =
    selectedExchange === 'demo_synthetic' ? 'binance_usdm' : selectedExchange;

  const [formSymbol, setFormSymbol] = useState(defaultSymbol || 'BTCUSDT');
  const [formExchange, setFormExchange] =
    useState<ExchangeId>(fallbackExchange);
  const [formSide, setFormSide] = useState<'LONG' | 'SHORT'>('LONG');
  const [formTimeframe, setFormTimeframe] = useState<Timeframe>('15m');
  const [formEntryPrice, setFormEntryPrice] = useState(
    defaultPrice ? String(defaultPrice) : ''
  );
  const [formInvalidationPrice, setFormInvalidationPrice] = useState('');
  const [formTargetPrice, setFormTargetPrice] = useState('');
  const [formLeverage, setFormLeverage] = useState('1');
  const [formNotes, setFormNotes] = useState('');

  const positions = status?.positions ?? [];
  const alerts = status?.recentAlerts ?? [];
  const cfg = status?.config;
  const summary = status?.summary ?? {
    totalTracked: 0,
    intactCount: 0,
    fadingCount: 0,
    earlyReversalCount: 0,
    thesisBrokenCount: 0,
  };

  // Template 4: Aggregate Shield Integrity (0–100)
  const shieldIntegrity = useMemo(() => {
    if (positions.length === 0) return 100;
    const sum = positions.reduce((acc, p) => acc + (p.healthScore ?? 100), 0);
    return Math.max(0, Math.min(100, Math.round(sum / positions.length)));
  }, [positions]);

  const shieldStroke =
    shieldIntegrity >= 75
      ? '#34d399'
      : shieldIntegrity >= 50
        ? '#fbbf24'
        : '#fb7185';
  const shieldCircumference = 2 * Math.PI * 30;
  const shieldOffset =
    shieldCircumference * (1 - Math.max(0, Math.min(100, shieldIntegrity)) / 100);

  const filteredAlerts = useMemo(() => {
    if (severityFilter === 'ALL') return alerts;
    return alerts.filter((a) => a.severity === severityFilter);
  }, [alerts, severityFilter]);

  const openAddFormWithDefaults = () => {
    const sym = (defaultSymbol || 'BTCUSDT').toUpperCase();
    setFormSymbol(sym);
    setFormExchange(
      selectedExchange === 'demo_synthetic' ? 'binance_usdm' : selectedExchange
    );
    if (defaultPrice && Number.isFinite(defaultPrice) && defaultPrice > 0) {
      setFormEntryPrice(String(defaultPrice));
      const sl =
        formSide === 'LONG'
          ? Number((defaultPrice * 0.985).toPrecision(6))
          : Number((defaultPrice * 1.015).toPrecision(6));
      const tp =
        formSide === 'LONG'
          ? Number((defaultPrice * 1.03).toPrecision(6))
          : Number((defaultPrice * 0.97).toPrecision(6));
      setFormInvalidationPrice(String(sl));
      setFormTargetPrice(String(tp));
    }
    setFormError(null);
    setShowAddForm((prev) => !prev);
  };

  const handleSubmitAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const symbol = formSymbol.trim().toUpperCase();
    const entry = Number(formEntryPrice);
    const inv = Number(formInvalidationPrice);
    const tp = formTargetPrice.trim() ? Number(formTargetPrice) : null;
    const lev = Number(formLeverage) || 1;

    if (!/^[A-Z0-9]{2,24}$/.test(symbol)) {
      setFormError('標的代號格式無效，例：BTCUSDT');
      return;
    }
    if (!Number.isFinite(entry) || entry <= 0) {
      setFormError('進場價格必須大於 0');
      return;
    }
    if (!Number.isFinite(inv) || inv <= 0) {
      setFormError('防守止損位 (SL) 必須大於 0');
      return;
    }
    if (formSide === 'LONG' && inv >= entry) {
      setFormError('做多持倉的防守止損位 (SL) 必須低於進場價');
      return;
    }
    if (formSide === 'SHORT' && inv <= entry) {
      setFormError('做空持倉的防守止損位 (SL) 必須高於進場價');
      return;
    }
    if (tp !== null && (!Number.isFinite(tp) || tp <= 0)) {
      setFormError('目標價若填寫必須為大於 0 的數字');
      return;
    }

    await onAddPosition({
      symbol,
      exchange: formExchange,
      side: formSide,
      timeframe: formTimeframe,
      entryPrice: entry,
      invalidationPrice: inv,
      targetPrice: tp,
      leverage: Math.max(1, Math.min(125, lev)),
      notes: formNotes.trim(),
    });
    setShowAddForm(false);
    setFormNotes('');
  };

  return (
    <section
      id="position-sentinel-panel"
      className="order-3 hud-glass relative overflow-hidden p-5 sm:p-6 space-y-5"
    >
      <div className="cyber-scanline absolute top-0 left-0 right-0" />

      {/* Header & 9999px Tactile Pill Controls */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-cyan-400/15 pb-4">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-emerald-400 shrink-0" />
            <h2 className="text-base sm:text-lg font-extrabold tracking-wide bg-gradient-to-r from-cyan-300 via-emerald-300 to-sky-300 bg-clip-text text-transparent">
              持倉趨勢戰術護盾哨兵
            </h2>
            <span
              className={`hud-skill-pill !py-0.5 !text-[10px] ${
                cfg?.enabled !== false ? 'hud-skill-pill-green' : ''
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  cfg?.enabled !== false
                    ? 'bg-emerald-400 shadow-[0_0_8px_#34d399] animate-pulse'
                    : 'bg-slate-500'
                }`}
              />
              {cfg?.enabled !== false ? 'P0 護盾運作中' : '已暫停'}
            </span>
            <span className="hud-skill-pill hud-skill-pill-on !py-0.5 !text-[10px]">
              {TRADING_SAFETY_FLAGS.mode} · 僅預警不自動平倉
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2.5 text-[11px] font-mono text-slate-400">
            <span>
              WS：
              <strong className="text-cyan-300">
                {(status?.wsConnectedExchanges ?? []).length > 0
                  ? status?.wsConnectedExchanges
                      .map((ex) => EXCHANGE_LABEL[ex] ?? ex)
                      .join(' / ')
                  : cfg?.wsStreamEnabled
                    ? '待機 / REST 備援'
                    : '僅 REST'}
              </strong>
            </span>
            <span>·</span>
            <span>週期 {Math.round((cfg?.pollIntervalMs ?? 15000) / 1000)}s</span>
            <span>·</span>
            <span>
              檢查 {status?.lastCycleAt ? formatTaipeiTime(status.lastCycleAt) : '尚未執行'}
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={loading}
            onClick={() => void onRefreshCheck()}
            className="hud-skill-pill hud-skill-pill-on !px-3.5 !py-1.5 !text-xs active:scale-95 disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>立即掃描</span>
          </button>
          <button
            type="button"
            disabled={loading}
            onClick={() => void onImportPaper()}
            className="hud-skill-pill hud-skill-pill-green !px-3.5 !py-1.5 !text-xs active:scale-95 disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            <Activity className="h-3.5 w-3.5" />
            <span>同步紙上持倉</span>
          </button>
          <button
            type="button"
            onClick={openAddFormWithDefaults}
            className="hud-btn-primary inline-flex items-center gap-1.5 px-4 py-1.5 text-xs cursor-pointer whitespace-nowrap"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>新增守護持倉</span>
          </button>
          <button
            type="button"
            onClick={() => setShowSettings((prev) => !prev)}
            className={`hud-skill-pill !px-3.5 !py-1.5 !text-xs active:scale-95 cursor-pointer whitespace-nowrap ${
              showSettings ? 'hud-skill-pill-on' : ''
            }`}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            <span>參數</span>
          </button>
        </div>
      </div>

      {/* Template 4 (Shield Integrity Radial Gauge) + Template 3 (Frameless 5-KPI Metric Strip) */}
      <div className="hud-metric-strip">
        <div className="grid grid-cols-2 md:grid-cols-6 hud-metric-divider items-center">
          <div className="hud-metric-cell col-span-2 md:col-span-1 flex items-center gap-3">
            <svg width="68" height="68" viewBox="0 0 72 72" className="shrink-0">
              <circle
                cx="36"
                cy="36"
                r="30"
                fill="none"
                stroke="rgba(148,163,184,0.16)"
                strokeWidth="5.5"
              />
              <circle
                cx="36"
                cy="36"
                r="30"
                fill="none"
                stroke={shieldStroke}
                strokeWidth="5.5"
                strokeLinecap="round"
                strokeDasharray={shieldCircumference}
                strokeDashoffset={shieldOffset}
                transform="rotate(-90 36 36)"
                style={{
                  filter: `drop-shadow(0 0 6px ${shieldStroke})`,
                  transition: 'stroke-dashoffset 500ms ease',
                }}
              />
              <text
                x="36"
                y="40"
                textAnchor="middle"
                fill="#f8fafc"
                fontSize="15"
                fontWeight="800"
                fontFamily="var(--font-mono)"
              >
                {shieldIntegrity}%
              </text>
            </svg>
            <div>
              <div className="text-[10px] uppercase tracking-wider text-cyan-300/80">
                護盾完整度
              </div>
              <div className="text-xs font-bold text-slate-200 mt-0.5">
                {positions.length === 0 ? '全綠待機' : `${positions.length} 倉守護`}
              </div>
            </div>
          </div>

          <div className="hud-metric-cell">
            <div className="text-[11px] text-slate-400/80">守護中持倉</div>
            <div className="mt-1 font-mono text-2xl font-extrabold tabular-nums text-white">
              {summary.totalTracked}
            </div>
          </div>
          <div className="hud-metric-cell">
            <div className="text-[11px] text-emerald-300/80">趨勢延續</div>
            <div className="mt-1 font-mono text-2xl font-extrabold tabular-nums text-emerald-300">
              {summary.intactCount}
            </div>
          </div>
          <div className="hud-metric-cell">
            <div className="text-[11px] text-amber-300/80">動能轉弱</div>
            <div className="mt-1 font-mono text-2xl font-extrabold tabular-nums text-amber-300">
              {summary.fadingCount}
            </div>
          </div>
          <div className="hud-metric-cell">
            <div className="text-[11px] text-orange-300/80">早期反轉</div>
            <div className="mt-1 font-mono text-2xl font-extrabold tabular-nums text-orange-300">
              {summary.earlyReversalCount}
            </div>
          </div>
          <div className="hud-metric-cell">
            <div className="text-[11px] text-rose-300/80">結構失效</div>
            <div className="mt-1 font-mono text-2xl font-extrabold tabular-nums text-rose-300">
              {summary.thesisBrokenCount}
            </div>
          </div>
        </div>
      </div>

      {/* Add Tracked Position Drawer */}
      {showAddForm && (
        <form
          onSubmit={(e) => void handleSubmitAdd(e)}
          className="hud-status-bar p-4 space-y-3"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-bold text-cyan-200">
              新增手動守護持倉（填入進場價與止損防守線即時守護）
            </h3>
            <button
              type="button"
              onClick={() => setShowAddForm(false)}
              className="hud-skill-pill !py-0.5 !px-2.5 !text-[11px] cursor-pointer"
            >
              關閉
            </button>
          </div>
          {formError && (
            <div className="rounded-full border border-rose-500/40 bg-rose-950/35 px-3.5 py-1.5 text-xs text-rose-200">
              {formError}
            </div>
          )}
          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2.5 text-xs">
            <div>
              <label className="block text-[10px] text-slate-400 mb-1">交易對</label>
              <input
                type="text"
                list="sentinel-symbol-list"
                value={formSymbol}
                onChange={(e) => setFormSymbol(e.target.value.toUpperCase())}
                placeholder="BTCUSDT"
                className="w-full rounded-full border border-cyan-400/20 bg-slate-950/80 px-3 py-1.5 font-mono text-slate-100 focus:border-cyan-400 focus:outline-none"
              />
              <datalist id="sentinel-symbol-list">
                {availableSymbols.slice(0, 120).map((s) => (
                  <option key={s} value={s} />
                ))}
              </datalist>
            </div>
            <div>
              <label className="block text-[10px] text-slate-400 mb-1">交易所</label>
              <select
                value={formExchange}
                onChange={(e) => setFormExchange(e.target.value as ExchangeId)}
                className="w-full rounded-full border border-cyan-400/20 bg-slate-950/80 px-3 py-1.5 text-slate-100 focus:border-cyan-400 focus:outline-none"
              >
                <option value="binance_usdm">Binance USDⓈ-M</option>
                <option value="bybit_linear">Bybit Linear</option>
                <option value="bingx_swap">BingX Swap</option>
              </select>
            </div>
            <div>
              <label className="block text-[10px] text-slate-400 mb-1">持倉方向</label>
              <select
                value={formSide}
                onChange={(e) =>
                  setFormSide(e.target.value === 'SHORT' ? 'SHORT' : 'LONG')
                }
                className="w-full rounded-full border border-cyan-400/20 bg-slate-950/80 px-3 py-1.5 font-mono text-slate-100 focus:border-cyan-400 focus:outline-none"
              >
                <option value="LONG">做多 LONG</option>
                <option value="SHORT">做空 SHORT</option>
              </select>
            </div>
            <div>
              <label className="block text-[10px] text-slate-400 mb-1">基準週期</label>
              <select
                value={formTimeframe}
                onChange={(e) => setFormTimeframe(e.target.value as Timeframe)}
                className="w-full rounded-full border border-cyan-400/20 bg-slate-950/80 px-3 py-1.5 font-mono text-slate-100 focus:border-cyan-400 focus:outline-none"
              >
                <option value="5m">5m</option>
                <option value="15m">15m</option>
                <option value="1h">1h</option>
                <option value="4h">4h</option>
              </select>
            </div>
            <div>
              <label className="block text-[10px] text-slate-400 mb-1">進場價</label>
              <input
                type="number"
                step="any"
                required
                value={formEntryPrice}
                onChange={(e) => setFormEntryPrice(e.target.value)}
                placeholder="65000"
                className="w-full rounded-full border border-cyan-400/20 bg-slate-950/80 px-3 py-1.5 font-mono text-slate-100 focus:border-cyan-400 focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-[10px] text-slate-400 mb-1">防守止損 SL</label>
              <input
                type="number"
                step="any"
                required
                value={formInvalidationPrice}
                onChange={(e) => setFormInvalidationPrice(e.target.value)}
                placeholder="64000"
                className="w-full rounded-full border border-cyan-400/20 bg-slate-950/80 px-3 py-1.5 font-mono text-slate-100 focus:border-cyan-400 focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-[10px] text-slate-400 mb-1">目標位 (選填)</label>
              <input
                type="number"
                step="any"
                value={formTargetPrice}
                onChange={(e) => setFormTargetPrice(e.target.value)}
                placeholder="67500"
                className="w-full rounded-full border border-cyan-400/20 bg-slate-950/80 px-3 py-1.5 font-mono text-slate-100 focus:border-cyan-400 focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-[10px] text-slate-400 mb-1">槓桿</label>
              <input
                type="number"
                min={1}
                max={125}
                value={formLeverage}
                onChange={(e) => setFormLeverage(e.target.value)}
                className="w-full rounded-full border border-cyan-400/20 bg-slate-950/80 px-3 py-1.5 font-mono text-slate-100 focus:border-cyan-400 focus:outline-none"
              />
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={formNotes}
              onChange={(e) => setFormNotes(e.target.value)}
              placeholder="備註進場依據 (例：15m OB 回踩確認多單)"
              className="flex-1 min-w-[220px] rounded-full border border-cyan-400/20 bg-slate-950/80 px-3.5 py-1.5 text-xs text-slate-100 focus:border-cyan-400 focus:outline-none"
            />
            <button
              type="submit"
              disabled={loading}
              className="hud-btn-primary px-4 py-1.5 text-xs disabled:opacity-50 cursor-pointer"
            >
              啟動哨兵守護
            </button>
          </div>
        </form>
      )}

      {/* Sentinel Parameters Drawer */}
      {showSettings && cfg && (
        <div className="hud-status-bar p-4 space-y-3 text-xs">
          <div className="flex items-center justify-between border-b border-cyan-400/15 pb-2">
            <span className="font-bold text-cyan-200">
              哨兵監控門檻與外部推播開關
            </span>
            <button
              type="button"
              onClick={() => setShowSettings(false)}
              className="hud-skill-pill !py-0.5 !px-2.5 !text-[11px] cursor-pointer"
            >
              收起
            </button>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
            <label className="flex items-center gap-2 cursor-pointer text-slate-200">
              <input
                type="checkbox"
                checked={cfg.enabled}
                onChange={(e) => void onUpdateConfig({ enabled: e.target.checked })}
              />
              <span>背景排程</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer text-slate-200">
              <input
                type="checkbox"
                checked={cfg.autoSyncPaperLedger}
                onChange={(e) =>
                  void onUpdateConfig({ autoSyncPaperLedger: e.target.checked })
                }
              />
              <span>自動同步紙上單</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer text-slate-200">
              <input
                type="checkbox"
                checked={cfg.wsStreamEnabled}
                onChange={(e) =>
                  void onUpdateConfig({ wsStreamEnabled: e.target.checked })
                }
              />
              <span>即時 WebSocket</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer text-slate-200">
              <input
                type="checkbox"
                checked={cfg.notifyDiscord}
                onChange={(e) =>
                  void onUpdateConfig({ notifyDiscord: e.target.checked })
                }
              />
              <span>Discord 警報</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer text-slate-200">
              <input
                type="checkbox"
                checked={cfg.notifyTelegram}
                onChange={(e) =>
                  void onUpdateConfig({ notifyTelegram: e.target.checked })
                }
              />
              <span>Telegram 警報</span>
            </label>
            <div>
              <select
                value={cfg.notifyMinSeverity}
                onChange={(e) =>
                  void onUpdateConfig({
                    notifyMinSeverity:
                      e.target.value === 'CRITICAL' ? 'CRITICAL' : 'WARNING',
                  })
                }
                className="w-full rounded-full border border-cyan-400/20 bg-slate-950/80 px-2.5 py-1 text-slate-100"
              >
                <option value="WARNING">WARNING + CRITICAL</option>
                <option value="CRITICAL">僅 CRITICAL 緊急</option>
              </select>
            </div>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 pt-1">
            <div>
              <span className="block text-[10px] text-slate-400 mb-1">檢查週期</span>
              <select
                value={cfg.pollIntervalMs}
                onChange={(e) =>
                  void onUpdateConfig({ pollIntervalMs: Number(e.target.value) })
                }
                className="w-full rounded-full border border-cyan-400/20 bg-slate-950/80 px-2.5 py-1 font-mono text-slate-100"
              >
                <option value={5000}>5 秒 (極速)</option>
                <option value={15000}>15 秒 (預設)</option>
                <option value={30000}>30 秒</option>
                <option value={60000}>60 秒</option>
              </select>
            </div>
            <div>
              <span className="block text-[10px] text-slate-400 mb-1">1m ATR 倍數</span>
              <select
                value={cfg.atrShockMultiplier}
                onChange={(e) =>
                  void onUpdateConfig({ atrShockMultiplier: Number(e.target.value) })
                }
                className="w-full rounded-full border border-cyan-400/20 bg-slate-950/80 px-2.5 py-1 font-mono text-slate-100"
              >
                <option value={1.0}>1.0x ATR</option>
                <option value={1.5}>1.5x ATR (預設)</option>
                <option value={2.0}>2.0x ATR</option>
              </select>
            </div>
            <div>
              <span className="block text-[10px] text-slate-400 mb-1">5m 反向爆量</span>
              <select
                value={cfg.rvolSpikeThreshold}
                onChange={(e) =>
                  void onUpdateConfig({ rvolSpikeThreshold: Number(e.target.value) })
                }
                className="w-full rounded-full border border-cyan-400/20 bg-slate-950/80 px-2.5 py-1 font-mono text-slate-100"
              >
                <option value={2.0}>2.0x RVOL</option>
                <option value={2.5}>2.5x RVOL (預設)</option>
                <option value={3.5}>3.5x RVOL</option>
              </select>
            </div>
            <div>
              <span className="block text-[10px] text-slate-400 mb-1">防線逼近距離</span>
              <select
                value={cfg.stopProximityPct}
                onChange={(e) =>
                  void onUpdateConfig({ stopProximityPct: Number(e.target.value) })
                }
                className="w-full rounded-full border border-cyan-400/20 bg-slate-950/80 px-2.5 py-1 font-mono text-slate-100"
              >
                <option value={0.5}>0.5%</option>
                <option value={0.8}>0.8% (預設)</option>
                <option value={1.5}>1.5%</option>
              </select>
            </div>
            <div>
              <span className="block text-[10px] text-slate-400 mb-1">推播冷卻</span>
              <select
                value={cfg.alertCooldownMs}
                onChange={(e) =>
                  void onUpdateConfig({ alertCooldownMs: Number(e.target.value) })
                }
                className="w-full rounded-full border border-cyan-400/20 bg-slate-950/80 px-2.5 py-1 font-mono text-slate-100"
              >
                <option value={180000}>3 分鐘</option>
                <option value={300000}>5 分鐘 (預設)</option>
                <option value={600000}>10 分鐘</option>
              </select>
            </div>
          </div>
        </div>
      )}

      {/* Active Tracked Positions (Borderless HUD Cards + Shield HP Bar + Skill Pills) */}
      {positions.length === 0 ? (
        <div className="rounded-[20px] border border-dashed border-cyan-400/20 bg-slate-950/30 p-8 text-center space-y-2">
          <div className="text-sm font-semibold text-slate-200">
            目前尚無守護中的進場持倉
          </div>
          <p className="text-xs text-slate-400 max-w-lg mx-auto">
            紙上交易帳本有已成交 (FILLED) 持倉時系統會自動同步守護，或點擊上方「新增守護持倉」手動填入防守防線。
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
          {positions.map((pos) => {
            const health = HEALTH_STYLE[pos.healthState];
            const isEditingSl = editingSlId === pos.id;
            const hpPct = Math.max(4, Math.min(100, pos.healthScore ?? 0));
            const allWarnings = [
              ...pos.activeWarnings,
              ...(pos.oiWarningZh && !pos.activeWarnings.includes(pos.oiWarningZh)
                ? [pos.oiWarningZh]
                : []),
            ];

            return (
              <div
                key={pos.id}
                className={`hud-glass p-4 space-y-3.5 ${health.glowClass}`}
              >
                {/* Row 1: Symbol + Direction Pill + Health Pill */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => onSelectSymbol?.(pos.symbol)}
                      className="font-mono text-base font-extrabold text-white hover:text-cyan-300 transition-colors cursor-pointer"
                      title="切換至看盤與結構圖表"
                    >
                      {pos.symbol}
                    </button>
                    <span
                      className={`hud-skill-pill !py-0.5 !text-[10px] font-mono ${
                        pos.side === 'LONG' ? 'hud-skill-pill-green' : 'hud-skill-pill-rose'
                      }`}
                    >
                      {pos.side === 'LONG' ? 'LONG' : 'SHORT'}
                      {pos.leverage > 1 ? ` ${pos.leverage}x` : ''}
                    </span>
                    <span className="text-[11px] font-mono text-slate-400">
                      {pos.timeframe} · {pos.sourceType === 'PAPER_LEDGER' ? `#${pos.paperLedgerId}` : '手動'}
                    </span>
                    {pos.paused && (
                      <span className="hud-skill-pill hud-skill-pill-amber !py-0.5 !text-[10px]">
                        已暫停
                      </span>
                    )}
                  </div>

                  <span className={`hud-skill-pill !py-0.5 !text-[11px] font-mono ${health.pillClass}`}>
                    {health.label} · {pos.healthScore}/100
                  </span>
                </div>

                {/* Template 1: Position Shield HP Bar */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[10px] font-mono text-slate-400">
                    <span>護盾血條 SHIELD HP</span>
                    <span className="text-slate-200 font-semibold">{pos.healthScore}%</span>
                  </div>
                  <div className="hud-tug-track !h-2">
                    <div
                      className={`h-full rounded-full bg-gradient-to-r transition-all duration-500 ${health.barClass}`}
                      style={{ width: `${hpPct}%` }}
                    />
                  </div>
                </div>

                {/* Template 3: Frameless 4-Column Price & PnL Strip */}
                <div className="hud-metric-strip">
                  <div className="grid grid-cols-2 sm:grid-cols-4 hud-metric-divider font-mono tabular-nums">
                    <div className="hud-metric-cell !py-2 !px-2.5">
                      <div className="text-[10px] font-sans text-slate-400/80">進場 → 現價</div>
                      <div className="mt-0.5 text-xs font-bold text-slate-100 truncate">
                        ${fmtPrice(pos.currentPrice)}
                      </div>
                      <div className="text-[10px] text-slate-500 truncate">
                        進 ${fmtPrice(pos.entryPrice)}
                      </div>
                    </div>

                    <div className="hud-metric-cell !py-2 !px-2.5">
                      <div className="text-[10px] font-sans text-slate-400/80">未實現盈虧</div>
                      <div
                        className={`mt-0.5 text-xs font-extrabold ${
                          pos.unrealizedPnlR >= 0 ? 'text-emerald-300' : 'text-rose-300'
                        }`}
                      >
                        {pos.unrealizedPnlR >= 0 ? '+' : ''}
                        {pos.unrealizedPnlR.toFixed(2)}R
                      </div>
                      <div className="text-[10px] text-slate-400">
                        {fmtPct(pos.unrealizedPnlPercent)}
                      </div>
                    </div>

                    <div className="hud-metric-cell !py-2 !px-2.5">
                      <div className="text-[10px] font-sans text-slate-400/80">防守止損 SL</div>
                      <div className="mt-0.5 text-xs font-bold text-slate-200 truncate">
                        ${fmtPrice(pos.invalidationPrice)}
                      </div>
                      <div
                        className={`text-[10px] ${
                          pos.distanceToInvalidationPercent <= (cfg?.stopProximityPct ?? 0.8)
                            ? 'text-rose-300 font-semibold'
                            : 'text-slate-500'
                        }`}
                      >
                        距 {pos.distanceToInvalidationPercent.toFixed(2)}%
                      </div>
                    </div>

                    <div className="hud-metric-cell !py-2 !px-2.5">
                      <div className="text-[10px] font-sans text-slate-400/80">目標止盈 TP</div>
                      <div className="mt-0.5 text-xs font-bold text-emerald-300 truncate">
                        {pos.targetPrice !== null ? `$${fmtPrice(pos.targetPrice)}` : '未設'}
                      </div>
                      <div className="text-[10px] text-slate-500">
                        {pos.targetPrice !== null
                          ? `距 ${pos.distanceToTargetPercent?.toFixed(2) ?? '—'}%`
                          : '—'}
                      </div>
                    </div>
                  </div>
                </div>

                {/* Template 2: 3-Layer Reversal Telemetry Skill Pills */}
                <div className="flex flex-wrap items-center gap-1.5">
                  <span
                    title={`1m ${fmtPct(pos.move1mPct)} · 3m ${fmtPct(pos.move3mPct)} · ATR ${pos.move1mAtrMultiple !== null ? `${pos.move1mAtrMultiple.toFixed(2)}x` : '—'} · 5m RVOL ${pos.liveBarRvol5m !== null ? `${pos.liveBarRvol5m.toFixed(2)}x` : '—'}`}
                    className={`hud-skill-pill !py-1 !text-[11px] font-mono cursor-help ${
                      (pos.move1mAtrMultiple ?? 0) >= (cfg?.atrShockMultiplier ?? 1.5)
                        ? 'hud-skill-pill-amber'
                        : 'hud-skill-pill-on'
                    }`}
                  >
                    L1 急變 {pos.move1mAtrMultiple !== null ? `${pos.move1mAtrMultiple.toFixed(1)}x` : '—'}
                  </span>

                  <span
                    title={`5m 微結構：${microStateLabel(pos.micro5mState)} · OI ${pos.oiDeltaPct !== null ? fmtPct(pos.oiDeltaPct) : '—'}`}
                    className={`hud-skill-pill !py-1 !text-[11px] cursor-help ${
                      pos.micro5mState === 'ADVERSE_CHOCH'
                        ? 'hud-skill-pill-rose'
                        : pos.micro5mState === 'TESTING_SWING'
                          ? 'hud-skill-pill-amber'
                          : 'hud-skill-pill-green'
                    }`}
                  >
                    L2 {microStateLabel(pos.micro5mState)}
                  </span>

                  <span
                    title={`15m 結構：${structure15mLabel(pos.structure15mState)} · 1h 方向：${pos.htf1hBias}`}
                    className={`hud-skill-pill !py-1 !text-[11px] cursor-help ${
                      pos.structure15mState === 'REVERSED'
                        ? 'hud-skill-pill-rose'
                        : pos.structure15mState === 'WEAKENING'
                          ? 'hud-skill-pill-amber'
                          : 'hud-skill-pill-green'
                    }`}
                  >
                    L3 {structure15mLabel(pos.structure15mState)} · 1h {pos.htf1hBias}
                  </span>

                  {pos.adverseFvgDetected && pos.adverseFvgRange && (
                    <span
                      title={`反向缺口 $${fmtPrice(pos.adverseFvgRange.low)}–$${fmtPrice(pos.adverseFvgRange.high)}`}
                      className="hud-skill-pill hud-skill-pill-rose !py-1 !text-[11px] cursor-help"
                    >
                      反向 FVG
                    </span>
                  )}
                </div>

                {/* Template 5: Slim Intel Drawer for Active Warnings */}
                {allWarnings.length > 0 && (
                  <details className="hud-intel-drawer border-amber-400/35 bg-amber-950/20 px-3 py-1.5 text-[11px] text-amber-200">
                    <summary className="cursor-pointer select-none flex items-center justify-between font-semibold">
                      <span className="inline-flex items-center gap-1.5">
                        <AlertTriangle className="h-3.5 w-3.5 text-amber-400 shrink-0" />
                        <span>異動警訊：{allWarnings.length} 項點擊檢視</span>
                      </span>
                      <ChevronDown className="h-3.5 w-3.5 text-amber-300/75" />
                    </summary>
                    <ul className="mt-2 pt-2 border-t border-amber-400/20 list-disc pl-4 space-y-1 text-amber-100/90">
                      {allWarnings.map((w, idx) => (
                        <li key={idx}>{w}</li>
                      ))}
                    </ul>
                  </details>
                )}

                {/* Row 5: 9999px Pill Actions */}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-cyan-400/10 text-xs">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {pos.suggestedDefensePrice !== null && (
                      <button
                        type="button"
                        disabled={loading}
                        onClick={() =>
                          void onUpdatePosition(pos.id, {
                            invalidationPrice: pos.suggestedDefensePrice!,
                            syncPaperLedger: pos.sourceType === 'PAPER_LEDGER',
                          })
                        }
                        className="hud-skill-pill hud-skill-pill-green !py-1 !text-[11px] active:scale-95 disabled:opacity-50 cursor-pointer"
                        title={pos.suggestedDefenseLabel ?? '更新建議防守止損位'}
                      >
                        套用防守 ${fmtPrice(pos.suggestedDefensePrice)}
                        {pos.breakEvenReady ? ' · 保本' : ''}
                      </button>
                    )}

                    {isEditingSl ? (
                      <div className="inline-flex items-center gap-1.5">
                        <input
                          type="number"
                          step="any"
                          value={editingSlValue}
                          onChange={(e) => setEditingSlValue(e.target.value)}
                          className="w-24 rounded-full border border-cyan-400/30 bg-slate-950/90 px-2.5 py-1 font-mono text-[11px] text-slate-100"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            const nextSl = Number(editingSlValue);
                            const validDir =
                              pos.side === 'LONG'
                                ? nextSl < pos.entryPrice
                                : nextSl > pos.entryPrice;
                            if (Number.isFinite(nextSl) && nextSl > 0 && validDir) {
                              void onUpdatePosition(pos.id, {
                                invalidationPrice: nextSl,
                                syncPaperLedger: pos.sourceType === 'PAPER_LEDGER',
                              });
                              setEditingSlId(null);
                            } else {
                              window.alert(
                                pos.side === 'LONG'
                                  ? `多單止損必須低於進場價 (${pos.entryPrice})`
                                  : `空單止損必須高於進場價 (${pos.entryPrice})`
                              );
                            }
                          }}
                          className="hud-btn-primary px-3 py-1 text-[11px] cursor-pointer"
                        >
                          儲存
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingSlId(null)}
                          className="text-[11px] text-slate-400 hover:text-slate-200 cursor-pointer"
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setEditingSlId(pos.id);
                          setEditingSlValue(String(pos.invalidationPrice));
                        }}
                        className="hud-skill-pill !py-1 !text-[11px] active:scale-95 cursor-pointer"
                      >
                        調整 SL
                      </button>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={loading}
                      onClick={() =>
                        void onUpdatePosition(pos.id, { paused: !pos.paused })
                      }
                      className="hud-skill-pill !py-1 !text-[11px] active:scale-95 cursor-pointer"
                    >
                      {pos.paused ? (
                        <>
                          <Play className="h-3 w-3 text-emerald-400" />
                          <span>恢復</span>
                        </>
                      ) : (
                        <>
                          <Pause className="h-3 w-3 text-amber-400" />
                          <span>暫停</span>
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      disabled={loading}
                      onClick={() => void onDeletePosition(pos.id)}
                      className="hud-skill-pill hud-skill-pill-rose !py-1 !text-[11px] active:scale-95 cursor-pointer"
                    >
                      <Trash2 className="h-3 w-3" />
                      <span>移出</span>
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Recent Sentinel Alerts Timeline (Frameless Hairline List) */}
      <div className="pt-3 border-t border-cyan-400/15 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Bell className="h-4 w-4 text-amber-400" />
            <h3 className="text-xs font-bold text-slate-100">
              近期持倉異動與反轉預警時間軸 ({filteredAlerts.length})
            </h3>
          </div>
          <div className="flex items-center gap-1.5 text-[11px] font-mono">
            {(['ALL', 'CRITICAL', 'WARNING', 'INFO'] as const).map((sev) => (
              <button
                key={sev}
                type="button"
                onClick={() => setSeverityFilter(sev)}
                className={`hud-skill-pill !py-0.5 !px-2.5 !text-[10px] active:scale-95 cursor-pointer ${
                  severityFilter === sev ? 'hud-skill-pill-on' : ''
                }`}
              >
                {sev === 'ALL' ? '全部' : sev}
              </button>
            ))}
          </div>
        </div>

        {filteredAlerts.length === 0 ? (
          <div className="py-4 text-center text-xs text-slate-500">
            尚無符合條件的趨勢預警事件。
          </div>
        ) : (
          <div className="max-h-[300px] overflow-y-auto divide-y divide-cyan-400/10">
            {filteredAlerts.map((alert) => {
              const accent =
                alert.severity === 'CRITICAL'
                  ? 'border-l-rose-400 text-rose-300'
                  : alert.severity === 'WARNING'
                    ? 'border-l-amber-400 text-amber-300'
                    : 'border-l-cyan-400 text-cyan-300';
              return (
                <div
                  key={alert.id}
                  className={`border-l-2 ${accent} pl-3 pr-2 py-2.5 text-xs space-y-1 hover:bg-cyan-400/[0.03] transition-colors`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 font-mono">
                    <div className="flex flex-wrap items-center gap-2">
                      <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                      <strong className="text-slate-100">{alert.symbol}</strong>
                      <span>{alert.side}</span>
                      <span>·</span>
                      <span>{alert.severity}</span>
                      <span>·</span>
                      <span
                        className={
                          alert.confirmedClose ? 'text-emerald-300' : 'text-amber-200'
                        }
                      >
                        {alert.confirmedClose ? '已收盤確認' : '盤中即時'}
                      </span>
                    </div>
                    <span className="text-[11px] text-slate-400">
                      {formatTaipeiDateTime(alert.createdAt)}
                    </span>
                  </div>
                  <div className="text-slate-100 font-medium">{alert.titleZh}</div>
                  <div className="text-[11px] text-slate-400 leading-relaxed">
                    {alert.detailZh}
                  </div>
                  <div className="font-mono text-[10px] text-slate-500 tabular-nums">
                    事件價 ${fmtPrice(alert.priceAtEvent)}
                    {alert.suggestedDefensePrice !== null
                      ? ` · 建議防守 $${fmtPrice(alert.suggestedDefensePrice)}`
                      : ''}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
};

