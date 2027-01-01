import React, { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Crown,
  Dna,
  RefreshCw,
  TrendingDown,
  TrendingUp,
  Waves,
} from 'lucide-react';
import {
  ExchangeId,
  MarketRegimeType,
  ModelFitnessModelResult,
  SymbolModelFitnessReport,
  Timeframe,
} from '../types/market.ts';
import { formatTaipeiTime } from '../utils/taipeiTime.ts';

interface ModelFitnessStripProps {
  symbol: string;
  timeframe: Timeframe;
  mode: 'live' | 'demo';
  exchange: ExchangeId;
  lookbackBars?: 100 | 300 | 500;
  onLookbackBarsChange?: (bars: 100 | 300 | 500) => void;
  onReportChange?: (report: SymbolModelFitnessReport | null) => void;
}

const LOOKBACK_OPTIONS: Array<100 | 300 | 500> = [100, 300, 500];

function approxDaysLabel(bars: number, tf: Timeframe): string {
  const mins =
    tf === '5m' ? 5 : tf === '15m' ? 15 : tf === '1h' ? 60 : 240;
  const days = (bars * mins) / 1440;
  if (days < 1) {
    return `${Math.round(days * 24)}h`;
  }
  return `${days >= 10 ? Math.round(days) : Number(days.toFixed(1))}天`;
}

function regimeStyle(regime: MarketRegimeType): {
  pillClass: string;
  icon: React.ReactNode;
} {
  if (regime === 'BULLISH') {
    return {
      pillClass:
        'border-emerald-400/45 bg-emerald-500/15 text-emerald-200 shadow-[0_0_12px_rgba(16,185,129,0.28)]',
      icon: <TrendingUp className="h-3 w-3 text-emerald-300" />,
    };
  }
  if (regime === 'BEARISH') {
    return {
      pillClass:
        'border-rose-400/45 bg-rose-500/15 text-rose-200 shadow-[0_0_12px_rgba(244,63,94,0.28)]',
      icon: <TrendingDown className="h-3 w-3 text-rose-300" />,
    };
  }
  return {
    pillClass:
      'border-amber-400/40 bg-amber-500/12 text-amber-200 shadow-[0_0_10px_rgba(245,158,11,0.22)]',
    icon: <Waves className="h-3 w-3 text-amber-300" />,
  };
}

function buildModelTooltip(
  m: ModelFitnessModelResult,
  currentRegime: MarketRegimeType
): string {
  const rBull = m.byRegime.BULLISH;
  const rBear = m.byRegime.BEARISH;
  const rRang = m.byRegime.RANGING;
  const fmtR = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}R`;
  const lines = [
    `${m.labelZh}（全區間：${m.trades} 次｜勝率 ${m.winRatePct ?? '—'}%｜淨 ${fmtR(m.totalNetR)}）`,
    `• 做多 ${m.longTrades} 次 (${m.longWinRatePct ?? '—'}% · ${fmtR(m.longNetR)}) ｜ 做空 ${m.shortTrades} 次 (${m.shortWinRatePct ?? '—'}% · ${fmtR(m.shortNetR)})`,
    `• 偏多趨勢${currentRegime === 'BULLISH' ? ' [當前]' : ''}：${rBull.trades} 次｜勝率 ${rBull.winRatePct ?? '—'}%｜${fmtR(rBull.totalNetR)}`,
    `• 偏空趨勢${currentRegime === 'BEARISH' ? ' [當前]' : ''}：${rBear.trades} 次｜勝率 ${rBear.winRatePct ?? '—'}%｜${fmtR(rBear.totalNetR)}`,
    `• 區間震盪${currentRegime === 'RANGING' ? ' [當前]' : ''}：${rRang.trades} 次｜勝率 ${rRang.winRatePct ?? '—'}%｜${fmtR(rRang.totalNetR)}`,
  ];
  if (m.proxyNoteZh) {
    lines.push(`※ ${m.proxyNoteZh}`);
  }
  return lines.join('\n');
}

export const ModelFitnessStrip: React.FC<ModelFitnessStripProps> = React.memo(
  ({
    symbol,
    timeframe,
    mode,
    exchange,
    lookbackBars: lookbackBarsProp,
    onLookbackBarsChange,
    onReportChange,
  }) => {
    const [internalLookbackBars, setInternalLookbackBars] = useState<
      100 | 300 | 500
    >(300);
    const lookbackBars = lookbackBarsProp ?? internalLookbackBars;
    const setLookbackBars = (bars: 100 | 300 | 500) => {
      if (onLookbackBarsChange) onLookbackBarsChange(bars);
      else setInternalLookbackBars(bars);
    };
    const [report, setReport] = useState<SymbolModelFitnessReport | null>(null);
    const [loading, setLoading] = useState<boolean>(false);
    const [error, setError] = useState<string | null>(null);
    const [drawerOpen, setDrawerOpen] = useState<boolean>(false);
    const [refreshNonce, setRefreshNonce] = useState<number>(0);

    const abortRef = useRef<AbortController | null>(null);

    useEffect(() => {
      if (!symbol) return;
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;

      setLoading(true);
      setError(null);
      setReport(null);
      onReportChange?.(null);

      const forceRefresh = refreshNonce > 0;
      const url = `/api/symbol/${encodeURIComponent(symbol)}/model-fitness?timeframe=${encodeURIComponent(
        timeframe
      )}&bars=${lookbackBars}&mode=${encodeURIComponent(mode)}&exchange=${encodeURIComponent(
        exchange
      )}${forceRefresh ? '&refresh=true' : ''}`;

      fetch(url, { signal: ctrl.signal })
        .then(async (res) => {
          const data = await res.json();
          if (!res.ok) {
            throw new Error(data?.error || `HTTP ${res.status}`);
          }
          if (!ctrl.signal.aborted) {
            const nextReport = data as SymbolModelFitnessReport;
            setReport(nextReport);
            onReportChange?.(nextReport);
            setLoading(false);
          }
        })
        .catch((err) => {
          if (ctrl.signal.aborted) return;
          setError(err instanceof Error ? err.message : String(err));
          setReport(null);
          onReportChange?.(null);
          setLoading(false);
        });

      return () => {
        ctrl.abort();
      };
    }, [
      symbol,
      timeframe,
      mode,
      exchange,
      lookbackBars,
      refreshNonce,
      onReportChange,
    ]);

    const curRegime = report?.currentRegime;
    const rStyle = curRegime ? regimeStyle(curRegime.regime) : null;

    return (
      <div className="hud-glass px-3.5 py-2.5 space-y-2 min-w-0">
        {/* Ultra-Compact Header Bar: Title + Current Regime Pill + Top Pick + Lookback Switcher */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <span className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-100 tracking-wide">
              <Dna className="h-3.5 w-3.5 text-cyan-400" />
              <span>幣性診斷</span>
            </span>

            {curRegime && rStyle && (
              <span
                className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${rStyle.pillClass}`}
                title={`EMA(20/50) × ADX(14) 判定｜ADX: ${curRegime.adx14 ?? '—'}｜均線發散: ${curRegime.emaSpreadAtr ?? '—'} ATR`}
              >
                {rStyle.icon}
                <span>當前：{curRegime.labelZh}</span>
              </span>
            )}

            {report && (
              <span
                className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${
                  report.topPickModelId
                    ? 'border-cyan-400/50 bg-cyan-500/15 text-cyan-200 shadow-[0_0_14px_rgba(0,240,255,0.22)]'
                    : 'border-slate-700 bg-slate-900/70 text-slate-400'
                }`}
                title={report.topPickNoteZh}
              >
                <Crown className="h-3 w-3 text-amber-300 shrink-0" />
                {report.topPickModelId ? (
                  <>
                    <span>最契合：{report.topPickLabelZh}</span>
                    {report.topPickBasis === 'OVERALL_FALLBACK' && (
                      <span className="text-[10px] text-amber-300/90 font-normal ml-0.5">
                        (市況樣本不足·全區間)
                      </span>
                    )}
                  </>
                ) : (
                  <span>無顯著優勢模型</span>
                )}
              </span>
            )}

            {loading && (
              <span className="text-[11px] text-cyan-300/80 font-mono animate-pulse">
                計算中...
              </span>
            )}
            {error && !loading && (
              <span className="text-[11px] text-rose-300 truncate max-w-[260px]" title={error}>
                {error}
              </span>
            )}
          </div>

          {/* Right Controls: Lookback Pills + Refresh + Drawer Toggle */}
          <div className="flex items-center gap-1.5 shrink-0">
            <div className="inline-flex items-center rounded-full border border-cyan-400/20 bg-slate-950/70 p-0.5">
              {LOOKBACK_OPTIONS.map((bars) => {
                const active = lookbackBars === bars;
                return (
                  <button
                    key={bars}
                    type="button"
                    onClick={() => setLookbackBars(bars)}
                    className={`rounded-full px-2 py-0.5 text-[11px] font-mono transition-all cursor-pointer active:scale-95 ${
                      active
                        ? 'bg-cyan-500/25 text-cyan-200 border border-cyan-400/50 font-semibold shadow-[0_0_10px_rgba(0,240,255,0.2)]'
                        : 'text-slate-400 hover:text-slate-200 border border-transparent'
                    }`}
                    title={`考察過去 ${bars} 根已收盤 ${timeframe} K 線（約 ${approxDaysLabel(bars, timeframe)}）`}
                  >
                    {bars}根
                    <span className="ml-0.5 text-[10px] opacity-75">
                      ({approxDaysLabel(bars, timeframe)})
                    </span>
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              onClick={() => setRefreshNonce((n) => n + 1)}
              disabled={loading}
              className="inline-flex items-center justify-center rounded-full border border-cyan-400/20 bg-slate-950/70 p-1 text-slate-300 hover:text-cyan-200 hover:border-cyan-400/45 transition-colors cursor-pointer disabled:opacity-40"
              title="強制重新抓取 K 線並重算適配度"
            >
              <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin text-cyan-300' : ''}`} />
            </button>

            {report && (
              <button
                type="button"
                onClick={() => setDrawerOpen((v) => !v)}
                className="inline-flex items-center gap-0.5 rounded-full border border-cyan-400/20 bg-slate-950/70 px-2 py-0.5 text-[11px] text-slate-300 hover:text-cyan-200 hover:border-cyan-400/45 transition-colors cursor-pointer"
                title="展開三種市況細項、多空分計與近期觸發紀錄"
              >
                <span>細項</span>
                {drawerOpen ? (
                  <ChevronUp className="h-3 w-3" />
                ) : (
                  <ChevronDown className="h-3 w-3" />
                )}
              </button>
            )}
          </div>
        </div>

        {/* Single-Row 4-Column Frameless Metric Strip with Horizontal Energy Bars */}
        {report ? (
          <div className="hud-metric-strip !rounded-xl">
            <div className="grid grid-cols-2 @3xl:grid-cols-4 hud-metric-divider">
              {report.models.map((m) => {
                const isTop = report.topPickModelId === m.modelId;
                const isLowSample = m.insufficientSample;
                const winPct = m.winRatePct ?? 0;
                const netRPositive = m.totalNetR > 0;
                const barWidth = isLowSample
                  ? Math.min(100, Math.max(8, winPct))
                  : Math.min(100, Math.max(6, winPct));

                return (
                  <div
                    key={m.modelId}
                    title={buildModelTooltip(m, report.currentRegime.regime)}
                    className={`hud-metric-cell !py-2 !px-3 transition-all ${
                      isTop
                        ? 'bg-cyan-500/[0.08] shadow-[inset_0_0_0_1px_rgba(0,240,255,0.45),0_0_18px_-6px_rgba(0,240,255,0.35)]'
                        : ''
                    }`}
                  >
                    {/* Model Title + Top Crown + Best-Regime Specialty Pill */}
                    <div className="flex items-center justify-between gap-1.5">
                      <div className="flex items-center gap-1 min-w-0">
                        {isTop && (
                          <Crown className="h-3 w-3 text-amber-300 shrink-0" />
                        )}
                        <span
                          className={`text-xs font-bold truncate ${
                            isTop
                              ? 'text-cyan-200'
                              : isLowSample
                                ? 'text-slate-400'
                                : 'text-slate-200'
                          }`}
                        >
                          {m.labelZh}
                        </span>
                        {m.isProxy && (
                          <span className="rounded-full border border-slate-600/60 bg-slate-800/70 px-1.5 py-0 text-[9px] text-slate-400 shrink-0">
                            代理
                          </span>
                        )}
                      </div>

                      {m.bestRegimeTagZh && !isLowSample && (
                        <span
                          className={`rounded-full px-1.5 py-0 text-[10px] font-semibold shrink-0 border ${
                            m.bestRegimeTagZh === '偏多強'
                              ? 'border-emerald-400/40 bg-emerald-500/12 text-emerald-300'
                              : m.bestRegimeTagZh === '偏空優'
                                ? 'border-rose-400/40 bg-rose-500/12 text-rose-300'
                                : 'border-amber-400/40 bg-amber-500/12 text-amber-300'
                          }`}
                        >
                          {m.bestRegimeTagZh}
                        </span>
                      )}
                    </div>

                    {/* Core KPI Row: Win Rate % | Net R | Setups Count */}
                    <div className="mt-1 flex items-baseline justify-between gap-2 font-mono tabular-nums">
                      <div className="flex items-baseline gap-1.5">
                        <span
                          className={`text-sm font-extrabold ${
                            isLowSample
                              ? 'text-slate-500'
                              : isTop
                                ? 'text-emerald-300'
                                : winPct >= 50
                                  ? 'text-slate-100'
                                  : 'text-slate-300'
                          }`}
                        >
                          {m.winRatePct !== null ? `${m.winRatePct.toFixed(0)}%` : '—'}
                        </span>
                        <span
                          className={`text-xs font-bold ${
                            isLowSample
                              ? 'text-slate-500'
                              : netRPositive
                                ? 'text-emerald-400'
                                : m.totalNetR < 0
                                  ? 'text-rose-400'
                                  : 'text-slate-400'
                          }`}
                        >
                          {m.totalNetR >= 0 ? '+' : ''}
                          {m.totalNetR.toFixed(1)}R
                        </span>
                      </div>

                      <span
                        className={`text-[10px] ${
                          isLowSample ? 'text-slate-500' : 'text-slate-400'
                        }`}
                      >
                        {isLowSample ? `樣本不足 (${m.trades})` : `${m.trades} 次`}
                      </span>
                    </div>

                    {/* Horizontal Energy Progress Bar */}
                    <div className="mt-1.5 h-1.5 w-full rounded-full bg-slate-900/90 overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all duration-500 ${
                          isLowSample
                            ? 'bg-slate-600/55'
                            : isTop
                              ? 'bg-gradient-to-r from-cyan-400 to-emerald-400 shadow-[0_0_10px_rgba(0,240,255,0.65)]'
                              : netRPositive
                                ? 'bg-gradient-to-r from-emerald-500/80 to-cyan-400/80'
                                : 'bg-gradient-to-r from-rose-500/75 to-amber-500/70'
                        }`}
                        style={{ width: `${barWidth}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-2 @3xl:grid-cols-4 gap-2">
            {[0, 1, 2, 3].map((idx) => (
              <div
                key={idx}
                className="h-14 rounded-xl bg-slate-900/60 border border-cyan-400/10 animate-pulse"
              />
            ))}
          </div>
        )}

        {/* Collapsible Slim Intel Drawer: 3-Regime Breakdown + Long/Short + Recent 5 Trades */}
        {report && drawerOpen && (
          <div className="pt-2 border-t border-cyan-400/15 space-y-2.5 text-xs">
            <div className="grid grid-cols-1 @3xl:grid-cols-2 gap-3">
              {report.models.map((m) => (
                <div
                  key={`detail-${m.modelId}`}
                  className="rounded-xl border border-cyan-400/15 bg-slate-950/65 p-3 space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-bold text-slate-100">
                      {m.labelZh}
                      {report.topPickModelId === m.modelId && (
                        <span className="ml-1.5 text-[10px] text-cyan-300 font-mono">
                          [TOP PICK]
                        </span>
                      )}
                    </span>
                    <span className="font-mono text-[11px] text-slate-400">
                      多 {m.longTrades} ({m.longWinRatePct ?? '—'}% / {m.longNetR >= 0 ? '+' : ''}{m.longNetR}R) · 空 {m.shortTrades} ({m.shortWinRatePct ?? '—'}% / {m.shortNetR >= 0 ? '+' : ''}{m.shortNetR}R)
                    </span>
                  </div>

                  {/* 3-Regime Mini Strip */}
                  <div className="grid grid-cols-3 divide-x divide-cyan-400/15 rounded-lg bg-slate-900/70 py-1.5 text-center font-mono text-[11px]">
                    {(['BULLISH', 'BEARISH', 'RANGING'] as MarketRegimeType[]).map((rKey) => {
                      const rs = m.byRegime[rKey];
                      const isCurrent = report.currentRegime.regime === rKey;
                      return (
                        <div
                          key={rKey}
                          className={`px-1.5 ${isCurrent ? 'bg-cyan-500/10' : ''}`}
                        >
                          <div className="text-[10px] font-sans text-slate-400">
                            {rs.labelZh}
                            {isCurrent ? ' ★' : ''}
                          </div>
                          <div
                            className={`font-bold ${
                              !rs.sufficientSample
                                ? 'text-slate-500'
                                : rs.totalNetR > 0
                                  ? 'text-emerald-300'
                                  : rs.totalNetR < 0
                                    ? 'text-rose-300'
                                    : 'text-slate-300'
                            }`}
                          >
                            {rs.winRatePct !== null ? `${rs.winRatePct}%` : '—'} ·{' '}
                            {rs.totalNetR >= 0 ? '+' : ''}
                            {rs.totalNetR}R
                          </div>
                          <div className="text-[10px] text-slate-500">
                            {rs.trades} 次{!rs.sufficientSample && rs.trades > 0 ? ' (<3)' : ''}
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* Recent 5 Settled Trades */}
                  {m.recentTrades.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 pt-0.5">
                      {m.recentTrades.map((tr, idx) => (
                        <span
                          key={`${tr.signalTimeMs}-${idx}`}
                          className={`rounded-full border px-2 py-0.5 text-[10px] font-mono ${
                            tr.netR > 0
                              ? 'border-emerald-400/35 bg-emerald-500/10 text-emerald-200'
                              : 'border-rose-400/35 bg-rose-500/10 text-rose-200'
                          }`}
                          title={`進場 ${tr.entryPrice} → 出場 ${tr.exitPrice} (${tr.outcome}, 持倉 ${tr.holdingBars} 根)`}
                        >
                          {formatTaipeiTime(tr.signalTimeMs).slice(5, 16)}{' '}
                          {tr.side === 'LONG' ? '多' : '空'}{' '}
                          {tr.netR >= 0 ? '+' : ''}
                          {tr.netR}R
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>

            {/* Methodology & Order Flow Proxy Disclosure */}
            <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-400 border-t border-cyan-400/10 pt-2">
              <span>
                統一防前視口徑：已收盤 K 線次根開盤進場 · {report.settlementConfig.stopAtrMultiple} ATR 止損 · 1:{report.settlementConfig.rewardRiskRatio} 盈虧比 · 最多持倉 {report.settlementConfig.maxHoldingBars} 根（超時收盤結算）· 同根衝突先判損 · 扣 {report.settlementConfig.roundTripCostPct}% 來回成本
              </span>
              <span className="font-mono text-slate-500">
                {report.cached ? 'CACHE HIT (0ms)' : `計算 ${report.computeMs}ms`} · 評估 {report.actualBarsEvaluated} 根
              </span>
            </div>
            <div className="text-[10px] text-amber-300/80">
              ※ {report.orderFlowProxyDisclosureZh}
            </div>
          </div>
        )}
      </div>
    );
  }
);
