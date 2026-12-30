import { GoogleGenAI, Type } from '@google/genai';
import {
  AiTradingStance,
  GeminiExplainRequest,
  GeminiExplainResponse,
  TRADING_SAFETY_FLAGS,
} from '../../src/types/market.ts';

export const GEMINI_EXPLAIN_MODEL = 'gemini-helium';

const PROHIBITED_TERMS = [
  '這是高勝率機會',
  '高勝率機會',
  '100%勝率',
  '高勝率',
  '勝率',
  '保證獲利',
  '保證賺',
  '收益保證',
  '保證收益',
  '穩賺',
  '必漲',
  '必跌',
  '絕對獲利',
  '建議做多',
  '建議做空',
  '建議買入',
  '建議放空',
  '可以進場',
  '立即進場',
  '立刻進場',
  '立即市價買入',
  '立即市價做空',
  '自動下單',
];

let cachedClientKey: string | null = null;
let cachedClient: GoogleGenAI | null = null;

function getGeminiClient(apiKey: string): GoogleGenAI {
  if (cachedClient && cachedClientKey === apiKey) {
    return cachedClient;
  }
  cachedClientKey = apiKey;
  cachedClient = new GoogleGenAI({
    apiKey,
    httpOptions: {
      timeout: 20_000,
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
  return cachedClient;
}

export function sanitizeTextWithCount(text: string): {
  cleaned: string;
  redactedCount: number;
} {
  let cleaned = text;
  let redactedCount = 0;
  for (const term of PROHIBITED_TERMS) {
    if (cleaned.includes(term)) {
      const parts = cleaned.split(term);
      redactedCount += parts.length - 1;
      cleaned = parts.join('[已過濾違規建議或保證語句]');
    }
  }
  return { cleaned, redactedCount };
}

export function sanitizeTextGuardrail(text: string): string {
  return sanitizeTextWithCount(text).cleaned;
}

export interface GeminiExplainServiceOptions {
  customModelCaller?: (prompt: string) => Promise<string>;
}

function deriveDeterministicStance(req: GeminiExplainRequest): {
  stance: AiTradingStance;
  orderTypeRecommendation: NonNullable<GeminiExplainResponse['orderTypeRecommendation']>;
  convictionScore: number;
  timingVerdictZh: string;
  actionablePlanZh: string;
  smcOrderFlowSynthesisZh: string;
  invalidationAndExitPlanZh: string;
} {
  const { candidate, smcAnalysis, orderFlowAnalysis, playbookDecision, ifvgAnalysis, ictAnalysis } = req;
  const resolvedIct = ictAnalysis ?? smcAnalysis.ictAnalysis ?? null;
  const decision = playbookDecision ?? candidate.playbookDecision ?? null;
  const plan = decision?.executionPlan ?? null;

  let stance: AiTradingStance = 'AVOID_NO_EDGE';
  let orderTypeRecommendation: NonNullable<GeminiExplainResponse['orderTypeRecommendation']> =
    'DO_NOT_ENTER';

  if (decision && decision.side !== 'NEUTRAL' && decision.trafficLight !== 'RED') {
    if (decision.timingStatus === 'OPTIMAL_NOW' && decision.trafficLight === 'GREEN') {
      stance = decision.side === 'LONG' ? 'EXECUTE_LONG' : 'EXECUTE_SHORT';
    } else if (
      decision.timingStatus === 'PLACE_LIMIT_WAIT' ||
      decision.orderType === 'LIMIT' ||
      decision.orderType === 'STAGGERED_LIMIT'
    ) {
      stance = decision.side === 'LONG' ? 'LIMIT_LONG_WAIT' : 'LIMIT_SHORT_WAIT';
    } else {
      stance = 'WAIT_CONFIRMATION';
    }

    if (decision.orderType === 'MARKET_OR_TRIGGER') {
      orderTypeRecommendation = 'MARKET_OR_TRIGGER';
    } else if (decision.orderType === 'STAGGERED_LIMIT') {
      orderTypeRecommendation = 'STAGGERED_LIMIT';
    } else if (decision.orderType === 'LIMIT') {
      orderTypeRecommendation = 'LIMIT_AT_POI';
    }
  } else if (smcAnalysis.actionState === 'WATCH') {
    stance = 'WAIT_CONFIRMATION';
  }

  const baseConviction =
    decision?.playbooks.find((p) => p.id === decision.primaryPlaybook)?.strength ??
    smcAnalysis.signalDecision?.confidence ??
    candidate.score ??
    0;
  const confluenceAdj =
    decision?.confluence.status === 'ALIGNED'
      ? 10
      : decision?.confluence.status === 'CONFLICTING'
        ? -15
        : 0;
  const convictionScore = Math.max(
    0,
    Math.min(100, Math.round(baseConviction + confluenceAdj))
  );

  const timingVerdictZh = decision
    ? decision.timingAdviceZh
    : smcAnalysis.actionState === 'WAIT'
      ? `目前為 WAIT 狀態（${smcAnalysis.waitReasons[0] ?? '結構未完備'}），不是出手時機，耐心等待結構收盤成形。`
      : `目前屬 ${smcAnalysis.actionState} 觀察階段，等待關鍵價位測試與訂單流表態。`;

  const actionablePlanZh =
    plan && decision && decision.side !== 'NEUTRAL'
      ? `主模型「${decision.playbooks.find((p) => p.id === decision.primaryPlaybook)?.labelZh ?? decision.primaryPlaybook}」方向為${plan.side === 'LONG' ? '偏多' : '偏空'}（${decision.trafficLight === 'GREEN' ? '綠燈' : decision.trafficLight === 'YELLOW' ? '黃燈' : '紅燈'} ${decision.grade}）。計畫掛單參考區 [${plan.entryZoneLow}–${plan.entryZoneHigh}]（中心 ${plan.entryPrice}），結構失效止損 ${plan.stopLoss}（風險 ${plan.riskPct}%），目標 TP1 ${plan.tp1}${plan.tp2 ? ` / TP2 ${plan.tp2}` : ''}，扣費淨盈虧比 1:${plan.netRR}；建議倉位係數 ${Math.round(plan.suggestedSizeMultiplier * 100)}%，委託策略：${decision.orderTypeReasonZh}`
      : `目前尚無通過 1:1.5 淨盈虧比與流動性底線的執行劇本，維持空手並追蹤下一次 15m 收盤結構。`;

  const ofSummary = orderFlowAnalysis?.available
    ? `${orderFlowAnalysis.keySignalZh}（Delta ${orderFlowAnalysis.latestDeltaPct >= 0 ? '+' : ''}${orderFlowAnalysis.latestDeltaPct.toFixed(1)}%，CVD：${orderFlowAnalysis.cvdDivergence}${orderFlowAnalysis.volumeProfile ? `，POC ${orderFlowAnalysis.volumeProfile.poc}` : ''}）`
    : '尚未載入完整訂單流資料';
  const ifvgNote = ifvgAnalysis?.detected ? `；${ifvgAnalysis.summaryZh}` : '';
  const ictNote = resolvedIct?.available
    ? `；ICT：${resolvedIct.headlineZh}（${resolvedIct.amdLabelZh}${resolvedIct.primaryDraw ? `，流動性磁鐵 ${resolvedIct.primaryDraw.price}` : ''}）`
    : '';
  const smcOrderFlowSynthesisZh = decision
    ? `${decision.confluence.summaryZh}。訂單流摘要：${ofSummary}${ifvgNote}${ictNote}。`
    : `SMC 狀態 ${smcAnalysis.actionState}；訂單流摘要：${ofSummary}${ifvgNote}${ictNote}。`;

  const invalidationAndExitPlanZh = plan
    ? `若收盤實體貫穿失效位 ${plan.stopLoss}，或連續出現反向主動失衡／吸收反轉，立即撤單或結束該筆模擬觀察；若 ${plan.expiresAfterBars} 根 K 線內未回踩觸發 ${plan.entryPrice}，限價單自動失效不再追價。`
    : `持續觀察 SMC 結構是否完成收盤確認，若反向跌破近期擺動極值或 BTC 進入劇烈波動封鎖期則維持空手。`;

  return {
    stance,
    orderTypeRecommendation,
    convictionScore,
    timingVerdictZh,
    actionablePlanZh,
    smcOrderFlowSynthesisZh,
    invalidationAndExitPlanZh,
  };
}

export function buildDeterministicFallbackExplanation(
  req: GeminiExplainRequest,
  fallbackReason: string
): GeminiExplainResponse {
  const { candidate, smcAnalysis } = req;
  const passedMarket = candidate.evidences
    .filter((e) => e.passed)
    .map((e) => `${e.label}: ${e.value} (${e.detail})`);
  const passedSmc = smcAnalysis.evidences
    .filter((e) => e.passed)
    .map((e) => `${e.label}: ${e.value} (${e.detail})`);

  const mandatoryWaitAndMissing: string[] = [
    ...new Set([
      ...smcAnalysis.waitReasons,
      ...candidate.provenance.missingData.map((m) => `行情缺失欄位: ${m}`),
      ...smcAnalysis.provenance.missingData.map((m) => `結構缺失欄位: ${m}`),
    ]),
  ];

  const desk = deriveDeterministicStance(req);
  const isWait = smcAnalysis.actionState === 'WAIT';
  const explanationZh = isWait
    ? `【WAIT 觀望鎖定】${candidate.symbol} 目前在全市場掃描歸類為「${candidate.category}」(Score: ${candidate.score})，SMC/ICT 規則引擎判定狀態為「WAIT」。原因：${
        smcAnalysis.waitReasons.join('；') || '結構條件尚未完備'
      }。${desk.timingVerdictZh}`
    : `【交易台量化研判】${candidate.symbol} 分類「${candidate.category}」(Score: ${candidate.score})，SMC 狀態「${smcAnalysis.actionState}」。${desk.timingVerdictZh} ${desk.smcOrderFlowSynthesisZh}`;

  const riskNotesZh: string[] = [
    'PAPER ONLY · LIVE ORDERS DISABLED · NEVER AUTO-PLACE ORDERS：本系統本階段僅供量化分析、回測與紙上模擬。',
  ];
  if (candidate.isLowLiquidity) {
    riskNotesZh.push('低流動性：不列入一般候選。');
  }
  if (candidate.extremeFunding) {
    riskNotesZh.push(
      `資金費率極端 (${((candidate.fundingRate ?? 0) * 100).toFixed(4)}%)，需留意反向擠壓風險。`
    );
  }
  if (fallbackReason) {
    riskNotesZh.push(`說明來源註記：${fallbackReason}`);
  }

  const sanitizedExp = sanitizeTextWithCount(explanationZh);

  return {
    safety: TRADING_SAFETY_FLAGS,
    symbol: candidate.symbol,
    category: candidate.category,
    actionState: smcAnalysis.actionState,
    waitReasons: [...smcAnalysis.waitReasons],
    lockedCategory: candidate.category,
    lockedActionState: smcAnalysis.actionState,
    explanationZh: sanitizedExp.cleaned,
    passedConditionsZh: [...passedMarket, ...passedSmc],
    missingDataOrWaitReasonsZh:
      mandatoryWaitAndMissing.length > 0
        ? mandatoryWaitAndMissing
        : ['無缺失基礎欄位（所有必要公開欄位與 OI 已載入）'],
    riskNotesZh,
    stance: desk.stance,
    orderTypeRecommendation: desk.orderTypeRecommendation,
    convictionScore: desk.convictionScore,
    timingVerdictZh: desk.timingVerdictZh,
    actionablePlanZh: desk.actionablePlanZh,
    smcOrderFlowSynthesisZh: desk.smcOrderFlowSynthesisZh,
    invalidationAndExitPlanZh: desk.invalidationAndExitPlanZh,
    modelUsed: 'deterministic-rule-desk',
    guardrails: {
      ruleEngineOverridden: false,
      containsGuaranteeLanguage: sanitizedExp.redactedCount > 0,
      prohibitedTermsRedactedCount: sanitizedExp.redactedCount,
      waitGateEnforced: isWait ? sanitizedExp.cleaned.includes('WAIT') : true,
      sourceEvidenceTimestamp: smcAnalysis.provenance.fetchedAt,
    },
    provenance: {
      source: `Deterministic Trading Desk Analyzer (${fallbackReason})`,
      fetchedAt: new Date().toISOString(),
      stale: candidate.provenance.stale || smcAnalysis.provenance.stale,
      fallback: true,
      missingData: [
        ...new Set([
          ...candidate.provenance.missingData,
          ...smcAnalysis.provenance.missingData,
        ]),
      ],
      isDemo: candidate.provenance.isDemo,
    },
  };
}

export async function generateGeminiExplanation(
  req: GeminiExplainRequest,
  options: GeminiExplainServiceOptions = {}
): Promise<GeminiExplainResponse> {
  const { candidate, smcAnalysis, ifvgAnalysis, orderFlowAnalysis, playbookDecision } = req;
  const apiKey = process.env.GEMINI_API_KEY;

  if (
    !options.customModelCaller &&
    (!apiKey || apiKey === 'MY_GEMINI_API_KEY' || apiKey.trim() === '')
  ) {
    return buildDeterministicFallbackExplanation(
      req,
      '伺服器未設定有效 GEMINI_API_KEY，使用決定性交易台規則研判模式'
    );
  }

  const resolvedDecision = playbookDecision ?? candidate.playbookDecision ?? null;
  const resolvedIfvg = ifvgAnalysis ?? smcAnalysis.ifvgAnalysis ?? null;
  const resolvedIct = req.ictAnalysis ?? smcAnalysis.ictAnalysis ?? null;
  const deterministicDesk = deriveDeterministicStance(req);

  const strictEvidencePayload = {
    symbol: candidate.symbol,
    lastPrice: candidate.lastPrice,
    lockedMarketCategory: candidate.category,
    lockedSmcActionState: smcAnalysis.actionState,
    marketScore: candidate.score,
    marketEvidences: candidate.evidences,
    smcTimeframe: smcAnalysis.primaryTimeframe,
    confirmedKlineCount: smcAnalysis.confirmedKlineCount,
    unclosedKlineIgnoredCount: smcAnalysis.unclosedKlineIgnoredCount,
    atr14: smcAnalysis.atr14,
    smcEvidences: smcAnalysis.evidences,
    ifvgSummary: resolvedIfvg?.summaryZh ?? null,
    ifvgPrimaryZone: resolvedIfvg?.primaryZone ?? null,
    ictSummary: resolvedIct
      ? {
          bias: resolvedIct.bias,
          score: resolvedIct.score,
          setupType: resolvedIct.setupType,
          killzone: resolvedIct.killzoneLabelZh,
          silverBullet: resolvedIct.silverBulletLabelZh,
          amdPhase: resolvedIct.amdLabelZh,
          midnightOpen: resolvedIct.midnightOpen,
          asianRange: resolvedIct.asianRange,
          judasSwing: resolvedIct.judasSwing.detected ? resolvedIct.judasSwing : null,
          primaryBreaker: resolvedIct.primaryBreaker,
          primaryDraw: resolvedIct.primaryDraw,
          headlineZh: resolvedIct.headlineZh,
        }
      : null,
    orderFlowSummary: orderFlowAnalysis
      ? {
          available: orderFlowAnalysis.available,
          bias: orderFlowAnalysis.bias,
          score: orderFlowAnalysis.score,
          setupType: orderFlowAnalysis.setupType,
          cvdDivergence: orderFlowAnalysis.cvdDivergence,
          latestDeltaPct: orderFlowAnalysis.latestDeltaPct,
          volumeProfile: orderFlowAnalysis.volumeProfile
            ? {
                poc: orderFlowAnalysis.volumeProfile.poc,
                vah: orderFlowAnalysis.volumeProfile.vah,
                val: orderFlowAnalysis.volumeProfile.val,
                pricePosition: orderFlowAnalysis.volumeProfile.pricePosition,
              }
            : null,
          book: orderFlowAnalysis.book,
          absorptionEvents: orderFlowAnalysis.absorptionEvents.slice(0, 2),
          imbalanceEvents: orderFlowAnalysis.imbalanceEvents.slice(0, 2),
        }
      : null,
    playbookDecision: resolvedDecision
      ? {
          trafficLight: resolvedDecision.trafficLight,
          grade: resolvedDecision.grade,
          side: resolvedDecision.side,
          primaryPlaybook: resolvedDecision.primaryPlaybook,
          confluence: resolvedDecision.confluence,
          timingStatus: resolvedDecision.timingStatus,
          orderType: resolvedDecision.orderType,
          executionPlan: resolvedDecision.executionPlan,
        }
      : null,
    waitReasons: smcAnalysis.waitReasons,
    missingData: [
      ...candidate.provenance.missingData,
      ...smcAnalysis.provenance.missingData,
    ],
    provenance: smcAnalysis.provenance,
  };

  try {
    let rawText: string | undefined;

    if (options.customModelCaller) {
      rawText = await options.customModelCaller(
        JSON.stringify(strictEvidencePayload)
      );
    } else {
      const ai = getGeminiClient(apiKey!);

      const systemInstruction = `你是一位果斷、專業、不講廢話的「加密貨幣永續合約量化交易台副駕駛（SMC × Order Flow）」。
你的任務是根據引擎已經算好的 JSON 數據（SMC 結構、IFVG、獨立 Order Flow、4 大 Playbook 與紅黃綠燈計畫），用繁體中文給交易員**明確、實質、可執行的交易台研判**，絕不模稜兩可打官腔。

嚴格紀律：
1. 只能引用 JSON 內實際計算出的價位、R:R、POC/VAH/VAL、Delta、OI、資金費率，絕對不可以憑空捏造任何數字。
2. 必須尊重引擎鎖定的 lockedMarketCategory 與 lockedSmcActionState；若 lockedSmcActionState 為 "WAIT"，explanationZh 必須明確包含 "WAIT" 字樣與原因。
3. 絕不可使用「保證獲利、穩賺、必漲、100%勝率」等誇大詐騙話術，但必須正面、清晰地回答以下四個實戰問題：
   - 現在是不是最佳機會？（timingVerdictZh）
   - 應該掛限價單、分批限價、觸發／市價，還是直接放棄？（orderTypeRecommendation + actionablePlanZh，直接引用 JSON 內的進場區間、止損、TP1/TP2 與淨盈虧比）
   - SMC 與 Order Flow 是相輔相成還是互相衝突？哪邊更有說服力？（smcOrderFlowSynthesisZh）
   - 什麼具體價位或訂單流異動發生時必須立刻撤單或平倉？（invalidationAndExitPlanZh）`;

      const response = await ai.models.generateContent({
        model: GEMINI_EXPLAIN_MODEL,
        contents: `請根據以下量化引擎已確認的 JSON 證據，輸出繁體中文結構化交易台研判：\n${JSON.stringify(
          strictEvidencePayload,
          null,
          2
        )}`,
        config: {
          systemInstruction,
          temperature: 0.15,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              stance: {
                type: Type.STRING,
                description:
                  'EXECUTE_LONG | EXECUTE_SHORT | LIMIT_LONG_WAIT | LIMIT_SHORT_WAIT | WAIT_CONFIRMATION | AVOID_NO_EDGE',
              },
              orderTypeRecommendation: {
                type: Type.STRING,
                description:
                  'LIMIT_AT_POI | MARKET_OR_TRIGGER | STAGGERED_LIMIT | DO_NOT_ENTER',
              },
              convictionScore: {
                type: Type.NUMBER,
                description: '0 到 100 的綜合研判信心分數',
              },
              timingVerdictZh: {
                type: Type.STRING,
                description: '直接回答「現在是不是最佳機會」的一句話結論。',
              },
              actionablePlanZh: {
                type: Type.STRING,
                description: '引用 JSON 實際點位的具體執行劇本（限價區間、止損、TP、倉位節奏）。',
              },
              smcOrderFlowSynthesisZh: {
                type: Type.STRING,
                description: 'SMC 與 Order Flow 如何相輔相成或哪裡出現分歧。',
              },
              invalidationAndExitPlanZh: {
                type: Type.STRING,
                description: '明確的失效條件、撤單條件與風控退場規則。',
              },
              explanationZh: {
                type: Type.STRING,
                description:
                  '繁體中文核心研判摘要。若狀態為 WAIT 必須明確寫出 WAIT 與原因。',
              },
              passedConditionsZh: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: '已通過的市場、SMC/IFVG 與 Order Flow 條件列表。',
              },
              missingDataOrWaitReasonsZh: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: '缺失的資料欄位或導致 WAIT／等待確認的原因列表。',
              },
              riskNotesZh: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: '客觀風險與盤口限制提示。',
              },
            },
            required: [
              'stance',
              'orderTypeRecommendation',
              'convictionScore',
              'timingVerdictZh',
              'actionablePlanZh',
              'smcOrderFlowSynthesisZh',
              'invalidationAndExitPlanZh',
              'explanationZh',
              'passedConditionsZh',
              'missingDataOrWaitReasonsZh',
              'riskNotesZh',
            ],
          },
        },
      });
      rawText = response.text;
    }

    if (!rawText) {
      return buildDeterministicFallbackExplanation(
        req,
        'Gemini 回傳空白內容，使用規則引擎標準研判'
      );
    }

    let parsed: {
      stance?: AiTradingStance;
      orderTypeRecommendation?: GeminiExplainResponse['orderTypeRecommendation'];
      convictionScore?: number;
      timingVerdictZh?: string;
      actionablePlanZh?: string;
      smcOrderFlowSynthesisZh?: string;
      invalidationAndExitPlanZh?: string;
      explanationZh?: string;
      passedConditionsZh?: string[];
      missingDataOrWaitReasonsZh?: string[];
      riskNotesZh?: string[];
    };

    try {
      parsed = JSON.parse(rawText.trim());
    } catch {
      return buildDeterministicFallbackExplanation(
        req,
        'Gemini 回傳非合法 JSON 格式，安全切換至決定性交易台研判'
      );
    }

    let totalRedacted = 0;
    const clean = (s: string | undefined, fallback = ''): string => {
      const res = sanitizeTextWithCount(s || fallback);
      totalRedacted += res.redactedCount;
      return res.cleaned;
    };

    let explanationZh = clean(parsed.explanationZh, '');

    // Mandatory preservation of rule engine's waitReasons & missingData
    const mandatoryWaitReasons = [
      ...smcAnalysis.waitReasons,
      ...candidate.provenance.missingData.map((m) => `缺失欄位: ${m}`),
      ...smcAnalysis.provenance.missingData.map((m) => `缺失欄位: ${m}`),
    ];

    if (smcAnalysis.actionState === 'WAIT') {
      const waitReasonText =
        smcAnalysis.waitReasons.join('、') || '結構條件尚未確認';
      if (!explanationZh.toUpperCase().includes('WAIT')) {
        explanationZh = `【WAIT 狀態強制鎖定（原因：${waitReasonText}）】${explanationZh}`;
      } else if (
        smcAnalysis.waitReasons.length > 0 &&
        !smcAnalysis.waitReasons.some((r) => explanationZh.includes(r))
      ) {
        explanationZh = `${explanationZh}（WAIT 觸發原因：${waitReasonText}）`;
      }
    }

    const mergedMissingAndWait = [
      ...new Set([
        ...mandatoryWaitReasons,
        ...(parsed.missingDataOrWaitReasonsZh || []).map((item) => clean(item)),
      ]),
    ];

    const validStances: AiTradingStance[] = [
      'EXECUTE_LONG',
      'EXECUTE_SHORT',
      'LIMIT_LONG_WAIT',
      'LIMIT_SHORT_WAIT',
      'WAIT_CONFIRMATION',
      'AVOID_NO_EDGE',
    ];
    const resolvedStance: AiTradingStance =
      parsed.stance && validStances.includes(parsed.stance)
        ? parsed.stance
        : deterministicDesk.stance;

    const validOrderTypes = [
      'LIMIT_AT_POI',
      'MARKET_OR_TRIGGER',
      'STAGGERED_LIMIT',
      'DO_NOT_ENTER',
    ] as const;
    const resolvedOrderType =
      parsed.orderTypeRecommendation &&
      (validOrderTypes as readonly string[]).includes(parsed.orderTypeRecommendation)
        ? parsed.orderTypeRecommendation
        : deterministicDesk.orderTypeRecommendation;

    const resolvedConviction =
      typeof parsed.convictionScore === 'number' && Number.isFinite(parsed.convictionScore)
        ? Math.max(0, Math.min(100, Math.round(parsed.convictionScore)))
        : deterministicDesk.convictionScore;

    return {
      safety: TRADING_SAFETY_FLAGS,
      symbol: candidate.symbol,
      // Hard-lock category, actionState, and waitReasons from the deterministic rule engine — Gemini can NEVER override them
      category: candidate.category,
      actionState: smcAnalysis.actionState,
      waitReasons: [...smcAnalysis.waitReasons],
      lockedCategory: candidate.category,
      lockedActionState: smcAnalysis.actionState,
      explanationZh,
      passedConditionsZh: (parsed.passedConditionsZh || []).map((item) => clean(item)),
      missingDataOrWaitReasonsZh:
        mergedMissingAndWait.length > 0
          ? mergedMissingAndWait
          : ['無缺失基礎欄位'],
      riskNotesZh: [
        ...(parsed.riskNotesZh || []).map((item) => clean(item)),
        'PAPER ONLY · LIVE ORDERS DISABLED · NEVER AUTO-PLACE ORDERS',
      ],
      stance: resolvedStance,
      orderTypeRecommendation: resolvedOrderType,
      convictionScore: resolvedConviction,
      timingVerdictZh: clean(parsed.timingVerdictZh, deterministicDesk.timingVerdictZh),
      actionablePlanZh: clean(parsed.actionablePlanZh, deterministicDesk.actionablePlanZh),
      smcOrderFlowSynthesisZh: clean(
        parsed.smcOrderFlowSynthesisZh,
        deterministicDesk.smcOrderFlowSynthesisZh
      ),
      invalidationAndExitPlanZh: clean(
        parsed.invalidationAndExitPlanZh,
        deterministicDesk.invalidationAndExitPlanZh
      ),
      modelUsed: GEMINI_EXPLAIN_MODEL,
      guardrails: {
        ruleEngineOverridden: false,
        containsGuaranteeLanguage: totalRedacted > 0,
        prohibitedTermsRedactedCount: totalRedacted,
        waitGateEnforced:
          smcAnalysis.actionState === 'WAIT'
            ? explanationZh.toUpperCase().includes('WAIT')
            : true,
        sourceEvidenceTimestamp: smcAnalysis.provenance.fetchedAt,
      },
      provenance: {
        source: `Gemini AI Trading Desk Co-Pilot (${GEMINI_EXPLAIN_MODEL}, Locked to ${smcAnalysis.ruleVersion})`,
        fetchedAt: new Date().toISOString(),
        stale: candidate.provenance.stale || smcAnalysis.provenance.stale,
        fallback: candidate.provenance.fallback || smcAnalysis.provenance.fallback,
        missingData: [
          ...new Set([
            ...candidate.provenance.missingData,
            ...smcAnalysis.provenance.missingData,
          ]),
        ],
        isDemo: candidate.provenance.isDemo,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unknown Gemini API error';
    return buildDeterministicFallbackExplanation(
      req,
      `Gemini API 呼叫異常 (${msg.slice(0, 80)})，使用規則引擎決定性研判`
    );
  }
}
