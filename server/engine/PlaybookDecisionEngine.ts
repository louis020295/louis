import {
  EarlyIgnitionSignal,
  ExecutionOrderTypeRecommendation,
  ExecutionTimingStatus,
  IctAnalysis,
  IfvgAnalysis,
  OrderFlowAnalysis,
  PlaybookDecision,
  PlaybookEvaluationItem,
  PlaybookExecutionPlan,
  PlaybookGrade,
  PlaybookId,
  SmcAnalysisResult,
  SmcOrderFlowConfluence,
  TradePlan,
  TrafficLightStatus,
} from '../../src/types/market.ts';

function roundPrice(value: number): number {
  if (!Number.isFinite(value) || value === 0) return 0;
  const abs = Math.abs(value);
  if (abs >= 1000) return Number(value.toFixed(2));
  if (abs >= 1) return Number(value.toFixed(4));
  return Number(value.toPrecision(6));
}

export interface EvaluatePlaybookDecisionInput {
  symbol: string;
  lastPrice: number;
  smcAnalysis?: SmcAnalysisResult | null;
  ifvgAnalysis?: IfvgAnalysis | null;
  ictAnalysis?: IctAnalysis | null;
  orderFlow?: OrderFlowAnalysis | null;
  earlyIgnition?: EarlyIgnitionSignal | null;
  isLowLiquidity?: boolean;
  stale?: boolean;
  minNetRR?: number;
  /** Optional BTC 4h macro trend bias so altcoin signals fighting BTC 4h stay YELLOW instead of GREEN. */
  btcHtfBias?: 'BULL' | 'BEAR' | 'NEUTRAL' | null;
  /** Optional 24h relative strength vs BTC in percentage points (alt24h% - btc24h%). */
  relativeBtcStrengthPct?: number | null;
}

function resolveSmcDirection(smc: SmcAnalysisResult | null | undefined): 'LONG' | 'SHORT' | 'NEUTRAL' {
  if (!smc) return 'NEUTRAL';
  if (smc.actionState === 'LONG CANDIDATE') return 'LONG';
  if (smc.actionState === 'SHORT CANDIDATE') return 'SHORT';
  if (smc.intendedDirection === 'LONG' || smc.intendedDirection === 'SHORT') {
    return smc.intendedDirection;
  }
  if (smc.mtfAlignment?.dominantDirection === 'BULL') return 'LONG';
  if (smc.mtfAlignment?.dominantDirection === 'BEAR') return 'SHORT';
  return 'NEUTRAL';
}

function computeConfluence(
  side: 'LONG' | 'SHORT' | 'NEUTRAL',
  smcDir: 'LONG' | 'SHORT' | 'NEUTRAL',
  of: OrderFlowAnalysis | null | undefined
): SmcOrderFlowConfluence {
  if (!of || !of.available || of.bias === 'UNAVAILABLE') {
    return {
      status: 'OF_UNAVAILABLE',
      smcSide: smcDir,
      orderFlowSide: 'UNAVAILABLE',
      summaryZh: '訂單流資料不足，以 SMC 結構為主；建議掛限價單控制滑價風險',
    };
  }
  const ofSide: 'LONG' | 'SHORT' | 'NEUTRAL' =
    of.bias === 'BULLISH' ? 'LONG' : of.bias === 'BEARISH' ? 'SHORT' : 'NEUTRAL';

  if (side === 'NEUTRAL') {
    return {
      status: 'NEUTRAL',
      smcSide: smcDir,
      orderFlowSide: ofSide,
      summaryZh: 'SMC 與 Order Flow 尚未同時形成明確方向優勢，保持觀察',
    };
  }
  if (smcDir === side && ofSide === side) {
    return {
      status: 'ALIGNED',
      smcSide: smcDir,
      orderFlowSide: ofSide,
      summaryZh: `SMC 結構與 Order Flow 訂單流同向共振（均偏${side === 'LONG' ? '多' : '空'}），勝率與執行確定性最高`,
    };
  }
  if ((smcDir === side && ofSide === 'NEUTRAL') || (ofSide === side && smcDir === 'NEUTRAL')) {
    return {
      status: 'NEUTRAL',
      smcSide: smcDir,
      orderFlowSide: ofSide,
      summaryZh:
        smcDir === side
          ? 'SMC 結構達標且 Order Flow 處於中性無逆向壓制（相容不打架），適合掛限價單紀律等待'
          : 'Order Flow 出現明確訊號且 SMC 處於中性過渡期（相容不打架），建議輕倉或等回踩關鍵位',
    };
  }
  return {
    status: 'CONFLICTING',
    smcSide: smcDir,
    orderFlowSide: ofSide,
    summaryZh: `SMC（${smcDir === 'LONG' ? '偏多' : smcDir === 'SHORT' ? '偏空' : '中性'}）與 Order Flow（${ofSide === 'LONG' ? '偏多' : ofSide === 'SHORT' ? '偏空' : '中性'}）出現分歧，切勿直接市價追單，須等吸收或收盤確認`,
  };
}

function selectBestTradePlan(
  smc: SmcAnalysisResult | null | undefined,
  side: 'LONG' | 'SHORT'
): TradePlan | null {
  if (!smc) return null;
  if (smc.tradePlan && smc.tradePlan.side === side) return smc.tradePlan;
  return side === 'LONG' ? smc.tradePlans?.long ?? null : smc.tradePlans?.short ?? null;
}

/**
 * Evaluates all 4 quantifiable Playbooks (SMC_OB_FVG, SMC_IFVG, ORDER_FLOW_SETUP, EARLY_IGNITION),
 * synthesizes SMC + Order Flow without letting them fight, and produces a Traffic-Light
 * (GREEN / YELLOW / RED) execution verdict answering entry price, LIMIT vs MARKET, and timing.
 */
export function evaluatePlaybookDecision(
  input: EvaluatePlaybookDecisionInput
): PlaybookDecision {
  const { symbol, lastPrice, smcAnalysis, ifvgAnalysis, orderFlow, earlyIgnition } = input;
  const ictAnalysis = input.ictAnalysis ?? smcAnalysis?.ictAnalysis ?? null;
  const minNetRR = input.minNetRR ?? 1.5;
  const atr = smcAnalysis?.atr14 && smcAnalysis.atr14 > 0 ? smcAnalysis.atr14 : lastPrice * 0.006;
  const smcDir = resolveSmcDirection(smcAnalysis);

  const playbooks: PlaybookEvaluationItem[] = [];

  // 1. Playbook: SMC_OB_FVG
  const smcSide: 'LONG' | 'SHORT' | 'NEUTRAL' =
    smcAnalysis?.actionState === 'LONG CANDIDATE'
      ? 'LONG'
      : smcAnalysis?.actionState === 'SHORT CANDIDATE'
        ? 'SHORT'
        : smcDir;
  const smcPlan = smcSide !== 'NEUTRAL' ? selectBestTradePlan(smcAnalysis, smcSide) : null;
  const smcIsFormal =
    smcAnalysis?.actionState === 'LONG CANDIDATE' || smcAnalysis?.actionState === 'SHORT CANDIDATE';
  const smcHasZone = Boolean(
    smcAnalysis?.orderBlock?.detected || smcAnalysis?.fvg?.detected
  );
  const smcConfidence = smcAnalysis?.signalDecision?.confidence ?? 0;
  const smcActive =
    Boolean(smcSide !== 'NEUTRAL') &&
    (smcIsFormal || (smcHasZone && smcPlan?.status === 'VALID' && smcConfidence >= 55));
  playbooks.push({
    id: 'SMC_OB_FVG',
    labelZh: 'SMC 結構回踩 (OB / FVG)',
    active: smcActive,
    side: smcSide,
    strength: smcIsFormal ? Math.max(72, Math.round(smcConfidence)) : smcActive ? Math.round(smcConfidence) : Math.min(45, Math.round(smcConfidence)),
    triggerPrice: smcPlan?.entry.price ?? null,
    stopPrice: smcPlan?.stop.price ?? null,
    targetPrice: smcPlan?.targets.find((t) => !t.displayOnly)?.price ?? null,
    netRR: smcPlan?.rr.netTp1 ?? null,
    summaryZh: smcIsFormal
      ? `正式 SMC ${smcSide === 'LONG' ? '多頭' : '空頭'}候選（信心 ${Math.round(smcConfidence)} 分，淨盈虧比 1:${smcPlan?.rr.netTp1 ?? 'N/A'}）`
      : smcActive
        ? `有效 OB/FVG 結構區已成型且交易計畫通過，等待回踩觸發`
        : '尚未形成完整的 SMC OB/FVG 結構計畫',
  });

  // 2. Playbook: SMC_IFVG
  const primaryIfvg = ifvgAnalysis?.primaryZone ?? null;
  const ifvgSide: 'LONG' | 'SHORT' | 'NEUTRAL' = primaryIfvg
    ? primaryIfvg.direction === 'BULL_IFVG'
      ? 'LONG'
      : 'SHORT'
    : 'NEUTRAL';
  const ifvgFresh = primaryIfvg !== null && primaryIfvg.ageBars <= 16;
  const ifvgActive = Boolean(primaryIfvg && ifvgFresh);
  let ifvgStop: number | null = null;
  let ifvgTarget: number | null = null;
  let ifvgNetRR: number | null = null;
  if (primaryIfvg && ifvgSide !== 'NEUTRAL') {
    const entry = primaryIfvg.midpoint;
    const stopBuffer = Math.max(atr * 0.45, entry * 0.0025);
    const minStopDist = Math.max(atr * 1.25, entry * 0.01);
    const maxStopDist = Math.max(atr * 2.5, entry * 0.024);
    const rawStop =
      ifvgSide === 'LONG' ? primaryIfvg.low - stopBuffer : primaryIfvg.high + stopBuffer;
    const boundedStop =
      ifvgSide === 'LONG'
        ? Math.max(entry - maxStopDist, Math.min(rawStop, entry - minStopDist))
        : Math.min(entry + maxStopDist, Math.max(rawStop, entry + minStopDist));
    ifvgStop = roundPrice(boundedStop);
    const risk = Math.max(Math.abs(entry - ifvgStop), 1e-9);
    // Prefer SMC plan target in the same direction if realistic (1.65R..3.0R); otherwise 2.05R structural projection
    const sameSidePlan = selectBestTradePlan(smcAnalysis, ifvgSide);
    const planTp = sameSidePlan?.targets.find((t) => !t.displayOnly)?.price ?? null;
    const planTpR = planTp ? Math.abs(planTp - entry) / risk : 0;
    const candidateTp =
      planTp &&
      planTpR >= 1.65 &&
      planTpR <= 3.0 &&
      ((ifvgSide === 'LONG' && planTp > entry) || (ifvgSide === 'SHORT' && planTp < entry))
        ? planTp
        : roundPrice(ifvgSide === 'LONG' ? entry + risk * 2.05 : entry - risk * 2.05);
    ifvgTarget = candidateTp;
    const grossR = Math.abs(candidateTp - entry) / risk;
    ifvgNetRR = Number(Math.max(0, grossR - 0.1).toFixed(2));
  }
  const ifvgStrength = !ifvgActive || !primaryIfvg
    ? 0
    : Math.min(
        95,
        62 +
          (primaryIfvg.retested ? 14 : 6) +
          (primaryIfvg.ageBars <= 6 ? 10 : 0) +
          (ifvgSide === smcDir ? 10 : 0)
      );
  playbooks.push({
    id: 'SMC_IFVG',
    labelZh: 'IFVG 反轉確認',
    active: ifvgActive,
    side: ifvgSide,
    strength: ifvgStrength,
    triggerPrice: primaryIfvg ? primaryIfvg.midpoint : null,
    stopPrice: ifvgStop,
    targetPrice: ifvgTarget,
    netRR: ifvgNetRR,
    summaryZh: ifvgActive && primaryIfvg
      ? ifvgAnalysis!.summaryZh
      : '近期未出現新鮮有效的 IFVG 反轉失衡區',
  });

  // 3. Playbook: ICT_PO3_KILLZONE (Power of 3 / Judas Swing / Silver Bullet / Breaker Block / OTE)
  const ictSide: 'LONG' | 'SHORT' | 'NEUTRAL' =
    ictAnalysis?.bias === 'BULLISH'
      ? 'LONG'
      : ictAnalysis?.bias === 'BEARISH'
        ? 'SHORT'
        : 'NEUTRAL';
  const ictActive = Boolean(
    ictAnalysis?.available &&
      ictSide !== 'NEUTRAL' &&
      ictAnalysis.setupType !== 'NONE' &&
      ictAnalysis.score >= 52
  );
  let ictEntry: number | null = null;
  let ictZoneLow: number | null = null;
  let ictZoneHigh: number | null = null;
  let ictStop: number | null = null;
  let ictTarget: number | null = null;
  let ictNetRR: number | null = null;
  let ictHasStructuralZone = false;
  if (ictActive && ictAnalysis && ictSide !== 'NEUTRAL' && lastPrice > 0) {
    const breaker =
      ictAnalysis.primaryBreaker &&
      ((ictSide === 'LONG' && ictAnalysis.primaryBreaker.direction === 'BULL_BREAKER') ||
        (ictSide === 'SHORT' && ictAnalysis.primaryBreaker.direction === 'BEAR_BREAKER'))
        ? ictAnalysis.primaryBreaker
        : null;
    const oteSweet =
      smcAnalysis?.premiumDiscount?.inOte &&
      ((ictSide === 'LONG' && smcAnalysis.premiumDiscount.oteDirection === 'BULL') ||
        (ictSide === 'SHORT' && smcAnalysis.premiumDiscount.oteDirection === 'BEAR'))
        ? smcAnalysis.premiumDiscount.oteSweetSpot
        : null;
    if (breaker) {
      ictHasStructuralZone = true;
      ictEntry = breaker.midpoint;
      ictZoneLow = breaker.low;
      ictZoneHigh = breaker.high;
    } else if (primaryIfvg && ifvgSide === ictSide) {
      ictHasStructuralZone = true;
      ictEntry = primaryIfvg.midpoint;
      ictZoneLow = primaryIfvg.low;
      ictZoneHigh = primaryIfvg.high;
    } else if (oteSweet && oteSweet > 0) {
      ictHasStructuralZone = true;
      ictEntry = roundPrice(oteSweet);
      ictZoneLow = roundPrice(oteSweet - atr * 0.25);
      ictZoneHigh = roundPrice(oteSweet + atr * 0.25);
    } else {
      // Never chase at raw lastPrice when no PD array (Breaker/IFVG/OTE) is present:
      // place a disciplined 0.45 ATR pullback limit instead.
      const pullbackEntry =
        ictSide === 'LONG' ? lastPrice - atr * 0.45 : lastPrice + atr * 0.45;
      ictEntry = roundPrice(pullbackEntry);
      ictZoneLow = roundPrice(pullbackEntry - atr * 0.2);
      ictZoneHigh = roundPrice(pullbackEntry + atr * 0.2);
    }

    const sweepExtreme = ictAnalysis.judasSwing.detected ? ictAnalysis.judasSwing.sweepExtremePrice : null;
    const stopBuffer = Math.max(atr * 0.35, ictEntry * 0.0025);
    if (ictSide === 'LONG') {
      const structuralStop =
        sweepExtreme !== null && sweepExtreme < ictEntry
          ? sweepExtreme - stopBuffer
          : breaker
            ? breaker.low - stopBuffer
            : ictEntry - Math.max(atr * 1.3, ictEntry * 0.01);
      // Enforce fee-resilient stop bounds (min 1.0% / 1.25 ATR, max 2.4% / 2.5 ATR)
      const minStop = ictEntry - Math.max(atr * 1.25, ictEntry * 0.01);
      const maxStop = ictEntry - Math.max(atr * 2.5, ictEntry * 0.024);
      ictStop = roundPrice(Math.max(maxStop, Math.min(minStop, structuralStop)));
    } else {
      const structuralStop =
        sweepExtreme !== null && sweepExtreme > ictEntry
          ? sweepExtreme + stopBuffer
          : breaker
            ? breaker.high + stopBuffer
            : ictEntry + Math.max(atr * 1.3, ictEntry * 0.01);
      const minStop = ictEntry + Math.max(atr * 1.25, ictEntry * 0.01);
      const maxStop = ictEntry + Math.max(atr * 2.5, ictEntry * 0.024);
      ictStop = roundPrice(Math.min(maxStop, Math.max(minStop, structuralStop)));
    }

    const risk = Math.max(Math.abs(ictEntry - ictStop), 1e-9);
    const drawR =
      ictAnalysis.primaryDraw ? Math.abs(ictAnalysis.primaryDraw.price - ictEntry) / risk : 0;
    const drawTarget =
      ictAnalysis.primaryDraw &&
      drawR >= 1.65 &&
      drawR <= 3.0 &&
      ((ictSide === 'LONG' && ictAnalysis.primaryDraw.side === 'BUY_SIDE' && ictAnalysis.primaryDraw.price > ictEntry) ||
        (ictSide === 'SHORT' && ictAnalysis.primaryDraw.side === 'SELL_SIDE' && ictAnalysis.primaryDraw.price < ictEntry))
        ? ictAnalysis.primaryDraw.price
        : roundPrice(ictSide === 'LONG' ? ictEntry + risk * 2.05 : ictEntry - risk * 2.05);
    ictTarget = roundPrice(drawTarget);
    const grossR = Math.abs(ictTarget - ictEntry) / risk;
    ictNetRR = Number(Math.max(0, grossR - 0.08).toFixed(2));
  }
  playbooks.push({
    id: 'ICT_PO3_KILLZONE',
    labelZh: 'ICT 機構模型 (PO3 / Killzone / Breaker)',
    active: ictActive,
    side: ictSide,
    // Without a structural PD array (Breaker / IFVG / OTE), cap strength so ICT acts as confluence rather than overriding IFVG/OrderFlow
    strength:
      ictActive && ictAnalysis
        ? ictHasStructuralZone
          ? ictAnalysis.score
          : Math.min(64, ictAnalysis.score)
        : ictAnalysis?.score ?? 0,
    triggerPrice: ictEntry,
    stopPrice: ictStop,
    targetPrice: ictTarget,
    netRR: ictNetRR,
    summaryZh: ictAnalysis?.headlineZh ?? '尚未偵測到明確 ICT Power of 3／Killzone 形態',
  });

  // 3. Playbook: ORDER_FLOW_SETUP
  const ofSide: 'LONG' | 'SHORT' | 'NEUTRAL' =
    orderFlow?.bias === 'BULLISH'
      ? 'LONG'
      : orderFlow?.bias === 'BEARISH'
        ? 'SHORT'
        : 'NEUTRAL';
  const ofActive = Boolean(
    orderFlow?.available &&
      ofSide !== 'NEUTRAL' &&
      orderFlow.score >= 38 &&
      orderFlow.setupType !== 'NONE'
  );
  let ofEntry: number | null = null;
  let ofStop: number | null = null;
  let ofTarget: number | null = null;
  let ofNetRR: number | null = null;
  if (ofActive && orderFlow && ofSide !== 'NEUTRAL' && lastPrice > 0) {
    const wallPrice =
      ofSide === 'LONG'
        ? orderFlow.book.nearestBidWall?.price ?? null
        : orderFlow.book.nearestAskWall?.price ?? null;
    const poc = orderFlow.volumeProfile?.poc ?? null;
    ofEntry = roundPrice(
      wallPrice && Math.abs((wallPrice - lastPrice) / lastPrice) <= 0.015
        ? ofSide === 'LONG'
          ? wallPrice * 1.0005
          : wallPrice * 0.9995
        : poc && Math.abs((poc - lastPrice) / lastPrice) <= 0.015
          ? poc
          : lastPrice
    );
    const minStop = Math.max(atr * 1.25, ofEntry * 0.01);
    const maxStop = Math.max(atr * 2.5, ofEntry * 0.024);
    const stopDist = Math.min(maxStop, Math.max(minStop, atr * 1.5));
    ofStop = roundPrice(ofSide === 'LONG' ? ofEntry - stopDist : ofEntry + stopDist);
    const oppTarget =
      ofSide === 'LONG'
        ? orderFlow.book.nearestAskWall?.price ?? orderFlow.volumeProfile?.vah ?? null
        : orderFlow.book.nearestBidWall?.price ?? orderFlow.volumeProfile?.val ?? null;
    const minTargetDist = stopDist * 2.0;
    const isDirectionalTarget =
      oppTarget !== null &&
      Number.isFinite(oppTarget) &&
      (ofSide === 'LONG' ? oppTarget > ofEntry : oppTarget < ofEntry);
    const oppDist = isDirectionalTarget ? Math.abs(oppTarget! - ofEntry) : 0;
    const rawTarget =
      isDirectionalTarget && oppDist >= stopDist * 1.65 && oppDist <= stopDist * 3.0
        ? oppTarget!
        : ofSide === 'LONG'
          ? ofEntry + minTargetDist
          : ofEntry - minTargetDist;
    ofTarget = roundPrice(rawTarget);
    const grossR = Math.abs(ofTarget - ofEntry) / Math.max(stopDist, 1e-9);
    ofNetRR = Number(Math.max(0, grossR - 0.1).toFixed(2));
  }
  playbooks.push({
    id: 'ORDER_FLOW_SETUP',
    labelZh: 'Order Flow 訂單流機會',
    active: ofActive,
    side: ofSide,
    strength: ofActive && orderFlow ? orderFlow.score : orderFlow?.score ?? 0,
    triggerPrice: ofEntry,
    stopPrice: ofStop,
    targetPrice: ofTarget,
    netRR: ofNetRR,
    summaryZh: orderFlow?.keySignalZh ?? '尚未載入獨立 Order Flow 分析',
  });

  // 4. Playbook: EARLY_IGNITION
  const eiDetected = Boolean(earlyIgnition && earlyIgnition.status !== 'NONE');
  const eiSide: 'LONG' | 'SHORT' | 'NEUTRAL' =
    eiDetected && (earlyIgnition!.direction === 'LONG' || earlyIgnition!.direction === 'SHORT')
      ? earlyIgnition!.direction
      : 'NEUTRAL';
  const eiActive = Boolean(eiDetected && eiSide !== 'NEUTRAL');
  let eiStop: number | null = null;
  let eiTarget: number | null = null;
  let eiNetRR: number | null = null;
  if (eiActive && eiSide !== 'NEUTRAL' && lastPrice > 0) {
    const riskDist = Math.max(atr * 1.25, lastPrice * 0.007);
    eiStop = roundPrice(eiSide === 'LONG' ? lastPrice - riskDist : lastPrice + riskDist);
    eiTarget = roundPrice(eiSide === 'LONG' ? lastPrice + riskDist * 2.1 : lastPrice - riskDist * 2.1);
    eiNetRR = 1.98;
  }
  playbooks.push({
    id: 'EARLY_IGNITION',
    labelZh: '早鳥放量啟動 (量能 / 位移 / OI)',
    active: eiActive,
    side: eiSide,
    strength: eiActive && earlyIgnition ? Math.min(90, Math.max(55, Math.round(earlyIgnition.ignitionScore))) : 0,
    triggerPrice: eiActive ? roundPrice(lastPrice) : null,
    stopPrice: eiStop,
    targetPrice: eiTarget,
    netRR: eiNetRR,
    summaryZh: eiActive && earlyIgnition
      ? earlyIgnition.headlineZh
      : '尚未偵測到放量位移或 OI 異常起爆訊號',
  });

  // Pick the highest-conviction active playbook.
  // Concrete execution-zone playbooks (SMC_OB_FVG, SMC_IFVG, ORDER_FLOW_SETUP) take execution
  // precedence over ICT when both are active, allowing ICT to act as a confluence amplifier
  // rather than overriding a cleaner IFVG/OrderFlow limit entry.
  const executionPriority = (p: PlaybookEvaluationItem): number => {
    const base = p.strength;
    if (p.id === 'SMC_OB_FVG') return base + 12;
    if (p.id === 'SMC_IFVG') return base + 10;
    if (p.id === 'ORDER_FLOW_SETUP') return base + 8;
    return base;
  };
  const activePlaybooks = playbooks
    .filter((p) => p.active && p.side !== 'NEUTRAL')
    .sort((a, b) => executionPriority(b) - executionPriority(a));
  const primary = activePlaybooks[0] ?? null;
  const resolvedSide: 'LONG' | 'SHORT' | 'NEUTRAL' = primary?.side ?? 'NEUTRAL';
  const confluence = computeConfluence(resolvedSide, smcDir, orderFlow);

  // Hard blockers: low liquidity, stale data, or SMC HIGH RISK (extreme funding / volatility risk)
  const isOverextended =
    smcAnalysis?.entryZoneAnalysis?.status === 'OVEREXTENDED';
  const smcHighRisk = smcAnalysis?.actionState === 'HIGH RISK';
  const smcWaitOrPending =
    smcAnalysis?.actionState === 'WAIT' || smcAnalysis?.actionState === 'PENDING';
  const hasHardBlocker = Boolean(input.isLowLiquidity || input.stale || smcHighRisk);

  // Build unified ExecutionPlan (ready for Paper tracking now & future OrderExecutionAdapter)
  let executionPlan: PlaybookExecutionPlan | null = null;
  if (primary && resolvedSide !== 'NEUTRAL') {
    const baseSmcPlan = selectBestTradePlan(smcAnalysis, resolvedSide);
    const useSmcNumbers = primary.id === 'SMC_OB_FVG' && baseSmcPlan && baseSmcPlan.status === 'VALID';
    const entryPrice = useSmcNumbers
      ? baseSmcPlan.entry.price
      : primary.triggerPrice ?? roundPrice(lastPrice);
    const stopLoss = useSmcNumbers
      ? baseSmcPlan.stop.price
      : primary.stopPrice ?? roundPrice(resolvedSide === 'LONG' ? entryPrice - atr * 1.2 : entryPrice + atr * 1.2);
    const tp1 = useSmcNumbers
      ? baseSmcPlan.targets.find((t) => !t.displayOnly)?.price ?? primary.targetPrice ?? entryPrice
      : primary.targetPrice ?? roundPrice(resolvedSide === 'LONG' ? entryPrice + atr * 2.4 : entryPrice - atr * 2.4);
    const risk = Math.max(Math.abs(entryPrice - stopLoss), 1e-9);
    const tp2 = useSmcNumbers
      ? baseSmcPlan.targets[1]?.price ?? roundPrice(resolvedSide === 'LONG' ? entryPrice + risk * 2.5 : entryPrice - risk * 2.5)
      : roundPrice(resolvedSide === 'LONG' ? entryPrice + risk * 2.8 : entryPrice - risk * 2.8);
    const tp3 = useSmcNumbers
      ? baseSmcPlan.targets[2]?.price ?? null
      : roundPrice(resolvedSide === 'LONG' ? entryPrice + risk * 3.8 : entryPrice - risk * 3.8);
    const riskPct = entryPrice > 0 ? Number(((risk / entryPrice) * 100).toFixed(2)) : 0;
    const netRR = useSmcNumbers
      ? baseSmcPlan.rr.netTp1
      : primary.netRR ?? Number(Math.max(0, Math.abs(tp1 - entryPrice) / risk - 0.08).toFixed(2));
    const entryZoneLow = useSmcNumbers
      ? baseSmcPlan.entry.zoneLow
      : primary.id === 'SMC_IFVG' && primaryIfvg
        ? primaryIfvg.low
        : primary.id === 'ICT_PO3_KILLZONE' && ictZoneLow !== null
          ? ictZoneLow
          : roundPrice(entryPrice - atr * 0.25);
    const entryZoneHigh = useSmcNumbers
      ? baseSmcPlan.entry.zoneHigh
      : primary.id === 'SMC_IFVG' && primaryIfvg
        ? primaryIfvg.high
        : primary.id === 'ICT_PO3_KILLZONE' && ictZoneHigh !== null
          ? ictZoneHigh
          : roundPrice(entryPrice + atr * 0.25);

    executionPlan = {
      side: resolvedSide,
      entryPrice: roundPrice(entryPrice),
      entryZoneLow: roundPrice(entryZoneLow),
      entryZoneHigh: roundPrice(entryZoneHigh),
      stopLoss: roundPrice(stopLoss),
      tp1: roundPrice(tp1),
      tp2: roundPrice(tp2),
      tp3: tp3 !== null ? roundPrice(tp3) : null,
      riskPct,
      netRR: Number(netRR.toFixed(2)),
      suggestedSizeMultiplier: 0,
      expiresAfterBars: useSmcNumbers ? baseSmcPlan.entry.expiresAfterBars : 12,
    };
  }

  // Distance of current price from planned entry in ATR multiples
  const distToEntryAtr =
    executionPlan && atr > 0
      ? Math.abs(lastPrice - executionPlan.entryPrice) / atr
      : Infinity;
  const distAtrLabel = Number.isFinite(distToEntryAtr)
    ? `${distToEntryAtr.toFixed(2)} ATR`
    : '過遠';
  const priceInsideZone =
    executionPlan !== null &&
    lastPrice >= executionPlan.entryZoneLow &&
    lastPrice <= executionPlan.entryZoneHigh;

  // Resolve Traffic Light (GREEN / YELLOW / RED), Grade (A+ / A / B / NONE), Order Type, Timing
  let trafficLight: TrafficLightStatus = 'RED';
  let grade: PlaybookGrade = 'NONE';
  let timingStatus: ExecutionTimingStatus = 'NO_EDGE';
  let orderType: ExecutionOrderTypeRecommendation = 'WAIT';
  let timingAdviceZh = '目前未達任何可量化交易模型門檻，維持空手觀察。';
  let orderTypeReasonZh = '尚未形成具正期望值結構，不建議掛單或市價進場。';
  let conflictWarningZh: string | null = null;

  if (hasHardBlocker) {
    trafficLight = 'RED';
    grade = 'NONE';
    timingStatus = 'NO_EDGE';
    orderType = 'WAIT';
    timingAdviceZh = input.stale
      ? '資料已過期，暫停交易決策直到最新收盤資料恢復。'
      : smcHighRisk
        ? 'SMC 判定為 HIGH RISK（極端資金費率或流動性波動異常），強制封鎖為紅燈禁單。'
        : '流動性不足或價差過寬，不符合紀律交易底線，放棄此標的。';
    orderTypeReasonZh = '硬性風控底線未通過，禁止委託。';
  } else if (!primary || !executionPlan) {
    trafficLight = 'RED';
    grade = 'NONE';
    timingStatus = 'NO_EDGE';
    orderType = 'WAIT';
  } else if (executionPlan.netRR < minNetRR) {
    trafficLight = 'RED';
    grade = 'NONE';
    timingStatus = 'NO_EDGE';
    orderType = 'WAIT';
    timingAdviceZh = `雖有 ${primary.labelZh} 訊號，但扣費後淨盈虧比僅 1:${executionPlan.netRR}（低於 1:${minNetRR} 底線），盈虧比不划算。`;
    orderTypeReasonZh = '等待更佳回踩價位以拉開盈虧比，目前不進場。';
  } else if (isOverextended && primary.id === 'SMC_OB_FVG') {
    trafficLight = 'YELLOW';
    grade = 'B';
    timingStatus = 'OVEREXTENDED_NO_CHASE';
    orderType = 'STAGGERED_LIMIT';
    timingAdviceZh = '行情已明顯遠離結構起漲區，禁止市價追高／追空；若仍想參與，僅可於 POI 區間輕倉分批掛回踩限價單等待。';
    orderTypeReasonZh = '禁止市價追價；僅允許於 POI 區間掛回踩限價單等待回測。';
  } else if (confluence.status === 'CONFLICTING') {
    trafficLight = 'YELLOW';
    grade = 'B';
    timingStatus = 'WAIT_CONFIRMATION';
    orderType = 'LIMIT';
    conflictWarningZh = confluence.summaryZh;
    timingAdviceZh = 'SMC 與 Order Flow 暫時分歧，現在不是直接市價進場的好時機，等待吸收確認或更深回踩。';
    orderTypeReasonZh = '改掛保守限價單並減半倉位，或等訂單流轉向同向再執行。';
  } else {
    // Higher-timeframe (4h) trend discipline: read 4h bias directly first so 1h/4h conflict
    // does NOT collapse htfDir to NEUTRAL and silently allow counter-4h GREEN trades.
    const htf4hBias = smcAnalysis?.mtfAlignment?.byTimeframe?.['4h'];
    const htfDir: 'LONG' | 'SHORT' | 'NEUTRAL' =
      htf4hBias === 'BULL'
        ? 'LONG'
        : htf4hBias === 'BEAR'
          ? 'SHORT'
          : smcAnalysis?.mtfAlignment?.dominantDirection === 'BULL'
            ? 'LONG'
            : smcAnalysis?.mtfAlignment?.dominantDirection === 'BEAR'
              ? 'SHORT'
              : 'NEUTRAL';
    const isCounterHtf = htfDir !== 'NEUTRAL' && resolvedSide !== htfDir;
    const isNonBtc = !symbol.toUpperCase().startsWith('BTC');
    const isMajorLiquidCoin = /^(BTC|ETH|SOL|BNB|XRP|DOGE)USDT$/i.test(symbol);
    const btcDir: 'LONG' | 'SHORT' | 'NEUTRAL' =
      input.btcHtfBias === 'BULL'
        ? 'LONG'
        : input.btcHtfBias === 'BEAR'
          ? 'SHORT'
          : 'NEUTRAL';
    const isCounterBtcHtf = isNonBtc && btcDir !== 'NEUTRAL' && resolvedSide !== btcDir;
    const rsVal =
      typeof input.relativeBtcStrengthPct === 'number' && Number.isFinite(input.relativeBtcStrengthPct)
        ? input.relativeBtcStrengthPct
        : null;
    const isCounterAltRs =
      !isMajorLiquidCoin &&
      rsVal !== null &&
      ((resolvedSide === 'LONG' && rsVal < 0) || (resolvedSide === 'SHORT' && rsVal > 0));
    const isAltOfWithoutL2 =
      !isMajorLiquidCoin &&
      primary.id === 'ORDER_FLOW_SETUP' &&
      !orderFlow?.book?.available;
    const isAligned = confluence.status === 'ALIGNED';
    const multiPlaybookAligned =
      activePlaybooks.filter((p) => p.side === resolvedSide).length >= 2;
    const standaloneIctWatch =
      primary.id === 'ICT_PO3_KILLZONE' && !multiPlaybookAligned;
    const isAPlus =
      !isCounterHtf &&
      !isCounterBtcHtf &&
      !isCounterAltRs &&
      !isAltOfWithoutL2 &&
      !standaloneIctWatch &&
      !smcWaitOrPending &&
      isAligned &&
      (multiPlaybookAligned || primary.strength >= 75);

    if (isCounterHtf || isCounterBtcHtf) {
      trafficLight = 'YELLOW';
      grade = 'B';
      timingStatus = 'WAIT_CONFIRMATION';
      orderType = 'LIMIT';
      conflictWarningZh = isCounterHtf
        ? `逆高週期趨勢警告：4h 大週期主結構偏${htfDir === 'LONG' ? '多' : '空'}，此筆屬逆勢反彈／回調，僅列黃燈輕倉觀察。`
        : `逆 BTC 大盤趨勢警告：BTC 主結構偏${btcDir === 'LONG' ? '多' : '空'}，山寨幣逆大盤方向僅列黃燈輕倉觀察。`;
      timingAdviceZh = `逆高週期主趨勢訊號僅列為黃燈觀察：若要參與，僅能於 ${executionPlan.entryPrice} 輕倉掛限價單並嚴守止損 ${executionPlan.stopLoss}。`;
      orderTypeReasonZh = '逆勢操作僅允許保守限價單（減半倉位），切勿市價追單。';
    } else if (smcWaitOrPending && primary.id !== 'EARLY_IGNITION') {
      trafficLight = 'YELLOW';
      grade = 'B';
      timingStatus = 'WAIT_CONFIRMATION';
      orderType = 'LIMIT';
      conflictWarningZh = `SMC 主結構仍處於 ${smcAnalysis?.actionState}（尚未通過完整結構閘門），不可發放綠燈，僅列黃燈輕倉觀察。`;
      timingAdviceZh = `雖有 ${primary.labelZh} 觸發，但 SMC 狀態為 ${smcAnalysis?.actionState}：等待結構收盤確認，或僅於 ${executionPlan.entryPrice} 輕倉掛限價埋伏。`;
      orderTypeReasonZh = '主結構未完全確認前不發綠燈與滿倉市價單，僅允許輕倉限價單觀察。';
    } else if (isCounterAltRs || isAltOfWithoutL2) {
      trafficLight = 'YELLOW';
      grade = isAligned ? 'A' : 'B';
      timingStatus = 'PLACE_LIMIT_WAIT';
      orderType = 'LIMIT';
      conflictWarningZh = isCounterAltRs
        ? `山寨幣對 BTC 相對強弱不符（RS ${rsVal! >= 0 ? '+' : ''}${rsVal!.toFixed(2)}%）：做多應選跑贏 BTC 的領漲幣，做空應選跑輸 BTC 的領跌幣。`
        : '中盤山寨幣盤口較薄，單獨 K 線訂單流缺乏即時 L2 掛單深度佐證，僅列黃燈輕倉觀察（等 IFVG 位移或即時盤口牆確認）。';
      timingAdviceZh = `山寨幣風控保護：列為黃燈觀察，若要參與僅建議輕倉掛回踩限價 ${executionPlan.entryPrice}。`;
      orderTypeReasonZh = '山寨幣未達相對強弱／結構位移共振前不發綠燈，僅可輕倉掛限價等待。';
    } else if (standaloneIctWatch) {
      trafficLight = 'YELLOW';
      grade = isAligned && ictHasStructuralZone ? 'A' : 'B';
      timingStatus = 'PLACE_LIMIT_WAIT';
      orderType = 'LIMIT';
      timingAdviceZh = `ICT 時段／流動性模型已就位，但尚缺 IFVG 位移或 Order Flow 主動結構共振：列為黃燈觀察，可於 ${executionPlan.entryPrice} 掛保守限價單等待。`;
      orderTypeReasonZh = `單獨 ICT 訊號作為大局觀察與流動性目標參考，建議等 IFVG／訂單流同向觸發升為綠燈，或掛輕倉限價單（LIMIT @ ${executionPlan.entryPrice}）。`;
    } else {
      if (priceInsideZone || distToEntryAtr <= 0.45) {
        trafficLight = isAligned ? 'GREEN' : 'YELLOW';
        grade = trafficLight === 'GREEN' ? (isAPlus ? 'A+' : 'A') : 'B';
        timingStatus = 'OPTIMAL_NOW';
        if (primary.id === 'EARLY_IGNITION' || (primary.id === 'SMC_IFVG' && isAligned && !isCounterHtf)) {
          orderType = 'MARKET_OR_TRIGGER';
          orderTypeReasonZh = `現價已落於確認區（距進場點 ${distAtrLabel}）且${isAligned ? '訂單流同向推升' : '量能與 OI 啟動'}，可用市價／觸發單進場（或分批 50% 市價 + 50% 回踩限價）。`;
        } else {
          orderType = 'LIMIT';
          orderTypeReasonZh = `現價正處於理想進場區間 [${executionPlan.entryZoneLow}–${executionPlan.entryZoneHigh}]，掛限價單（Maker）可節省手續費與滑價，並保持 1:${executionPlan.netRR} 淨盈虧比。`;
        }
        timingAdviceZh =
          trafficLight === 'GREEN'
            ? `綠燈優質機會（${grade} 級）：順大週期結構且 ${primary.labelZh} 與 Order Flow 同向共振，現在正是理想執行窗口。`
            : `黃燈觀察可小倉：結構已近關鍵位，但 Order Flow 尚未同向確認，建議僅掛保守限價或等主動流表態。`;
      } else if (distToEntryAtr <= 2.2) {
        trafficLight = isAligned ? 'GREEN' : 'YELLOW';
        grade = trafficLight === 'GREEN' ? (isAPlus ? 'A+' : 'A') : 'B';
        timingStatus = 'PLACE_LIMIT_WAIT';
        orderType = 'LIMIT';
        timingAdviceZh = isAligned
          ? `綠燈回踩埋伏（${grade} 級）：SMC/ICT 與 Order Flow 同向共振，請於 ${executionPlan.entryPrice} 掛限價單等回踩（${executionPlan.expiresAfterBars} 根未成交自動撤單）。`
          : `結構已成但 Order Flow 尚未共振（偏離 ${distAtrLabel}）：列為黃燈觀察，若參與請掛保守限價 ${executionPlan.entryPrice}。`;
        orderTypeReasonZh = `掛限價單（LIMIT @ ${executionPlan.entryPrice}）可避免追價回撤，將淨盈虧比鎖定在 1:${executionPlan.netRR}。`;
      } else {
        trafficLight = 'YELLOW';
        grade = 'B';
        timingStatus = 'OVEREXTENDED_NO_CHASE';
        orderType = 'STAGGERED_LIMIT';
        timingAdviceZh = `現價距理想進場區已達 ${distAtrLabel}，絕不市價追單；若要參與，請在回踩區間分批掛限價單。`;
        orderTypeReasonZh = '偏離過大，僅可分批掛回踩限價單並等待成交。';
      }
    }
  }

  if (executionPlan) {
    executionPlan.suggestedSizeMultiplier =
      trafficLight === 'GREEN' && grade === 'A+'
        ? 1.0
        : trafficLight === 'GREEN' && grade === 'A'
          ? 0.75
          : trafficLight === 'YELLOW'
            ? 0.45
            : 0;
  }

  const lightEmoji = trafficLight === 'GREEN' ? '綠燈' : trafficLight === 'YELLOW' ? '黃燈' : '紅燈';
  const sideLabel =
    resolvedSide === 'LONG' ? '做多' : resolvedSide === 'SHORT' ? '做空' : '觀望';
  const verdictHeadlineZh =
    primary && resolvedSide !== 'NEUTRAL'
      ? `${lightEmoji} [${grade}] ${sideLabel} — 主模型：${primary.labelZh}（淨 R:R 1:${executionPlan?.netRR ?? 'N/A'}）`
      : '紅燈 [觀望] — 尚未出現達標交易機會';

  return {
    symbol,
    trafficLight,
    grade,
    side: resolvedSide,
    primaryPlaybook: primary?.id ?? null,
    activePlaybooks: activePlaybooks.map((p) => p.id),
    playbooks,
    confluence,
    timingStatus,
    orderType,
    executionPlan,
    verdictHeadlineZh,
    timingAdviceZh,
    orderTypeReasonZh,
    conflictWarningZh,
    evaluatedAt: new Date().toISOString(),
  };
}
