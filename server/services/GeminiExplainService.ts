import { GoogleGenAI, Type } from '@google/genai';
import {
  AiTradingStance,
  GeminiExplainRequest,
  GeminiExplainResponse,
  CouncilSpecialistOpinion,
  CouncilSpecialistRole,
  CouncilSpecialistStance,
  SymbolModelFitnessReport,
  TRADING_SAFETY_FLAGS,
  TacticalCopilotChatRequest,
  TacticalCopilotChatResponse,
  TacticalCopilotQuickAction,
  TacticalCopilotSnapshot,
  TacticalCopilotSnapshotSummary,
  TacticalCopilotStance,
  TacticalCouncilReport,
} from '../../src/types/market.ts';
import type { OmsStatusSnapshot } from '../engine/OrderExecutionEngine.ts';

export const GEMINI_EXPLAIN_MODEL = 'gemini-helium';
export const GEMINI_COPILOT_DEFAULT_MODEL = 'gemini-4-carbon';
export const GEMINI_COPILOT_TIMEOUT_MS = 60_000;
export const COPILOT_MAX_HISTORY_TURNS = 12;

export function resolveCopilotModel(): string {
  const envModel = process.env.GEMINI_COPILOT_MODEL?.trim();
  return envModel && envModel.length > 0 ? envModel : GEMINI_COPILOT_DEFAULT_MODEL;
}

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

// ============================================================================
// Tactical AI Copilot (Multi-Turn Single-Symbol Quant Advisor)
// Completely bypasses legacy PROHIBITED_TERMS filter & disclaimers.
// ============================================================================

let cachedCopilotClientKey: string | null = null;
let cachedCopilotClient: GoogleGenAI | null = null;

function getCopilotGeminiClient(apiKey: string): GoogleGenAI {
  if (cachedCopilotClient && cachedCopilotClientKey === apiKey) {
    return cachedCopilotClient;
  }
  cachedCopilotClientKey = apiKey;
  cachedCopilotClient = new GoogleGenAI({
    apiKey,
    httpOptions: {
      timeout: GEMINI_COPILOT_TIMEOUT_MS,
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
  return cachedCopilotClient;
}

function roundNum(val: number | null | undefined, digits = 4): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  const f = 10 ** digits;
  return Math.round(val * f) / f;
}

function calcDistPct(target: number | null | undefined, lastPrice: number | null): number | null {
  if (
    typeof target !== 'number' ||
    !Number.isFinite(target) ||
    typeof lastPrice !== 'number' ||
    !Number.isFinite(lastPrice) ||
    lastPrice === 0
  ) {
    return null;
  }
  return roundNum(((target - lastPrice) / lastPrice) * 100, 2);
}

export interface BuildTacticalSnapshotParams {
  req: TacticalCopilotChatRequest;
  fitnessReport: SymbolModelFitnessReport | null;
  omsStatus: OmsStatusSnapshot;
  omsDailyRealizedR: number;
}

export function buildTacticalCopilotSnapshot(
  params: BuildTacticalSnapshotParams
): TacticalCopilotSnapshot {
  const { req, fitnessReport, omsStatus, omsDailyRealizedR } = params;
  const ctx = req.symbolContext ?? {};
  const candidate = ctx.candidate ?? null;
  const smc = ctx.smcAnalysis ?? null;
  const ifvg = ctx.ifvgAnalysis ?? smc?.ifvgAnalysis ?? null;
  const ict = ctx.ictAnalysis ?? smc?.ictAnalysis ?? null;
  const of = ctx.orderFlowAnalysis ?? null;
  const decision = ctx.playbookDecision ?? candidate?.playbookDecision ?? null;
  const keyLevels = ctx.keyLevelsSession ?? null;
  const deriv = ctx.derivativesStructure ?? null;
  const btcCorr = ctx.btcCorrelation ?? null;
  const micro = ctx.microstructure ?? null;

  const lastPrice =
    typeof candidate?.lastPrice === 'number' && Number.isFinite(candidate.lastPrice)
      ? candidate.lastPrice
      : typeof keyLevels?.lastPrice === 'number' && Number.isFinite(keyLevels.lastPrice)
        ? keyLevels.lastPrice
        : null;

  const activeOrders = omsStatus.orders.filter(
    (o) => o.status === 'OPEN' || o.status === 'FILLED' || o.status === 'PARTIALLY_FILLED'
  );
  const sameSideLongCount = activeOrders.filter((o) => o.side === 'LONG').length;
  const sameSideShortCount = activeOrders.filter((o) => o.side === 'SHORT').length;
  const maxOpenPositions = omsStatus.riskConfig.maxConcurrentPositions;
  const openPositionsCount = omsStatus.counts.openOrFilled;
  const remainingSlots = Math.max(0, maxOpenPositions - openPositionsCount);
  const dailyLossLimitR = omsStatus.riskConfig.dailyLossLimitR;
  const roundedDailyR = roundNum(omsDailyRealizedR, 2) ?? 0;
  const nearKillSwitch =
    omsStatus.killSwitch.active ||
    roundedDailyR <= dailyLossLimitR + 0.75 ||
    remainingSlots === 0;

  const mtfAlignmentStr = smc?.mtfAlignment
    ? `${smc.mtfAlignment.dominantDirection} (${smc.mtfAlignment.aligned ? '多週期共振' : '多週期分歧'})`
    : null;

  const smcPlaybook = decision?.playbooks.find((p) => p.id === 'SMC_OB_FVG') ?? null;
  const ifvgPlaybook = decision?.playbooks.find((p) => p.id === 'SMC_IFVG') ?? null;

  const anchorDist = (key: 'PDH' | 'PDL' | 'DAILY_OPEN' | 'VWAP', fallbackPrice: number | null) => {
    const found = keyLevels?.anchors?.find((a) => a.key === key);
    if (found && Number.isFinite(found.distancePct)) {
      return roundNum(found.distancePct, 2);
    }
    return calcDistPct(fallbackPrice, lastPrice);
  };

  const primaryTf = req.timeframe;
  const btcPearson =
    primaryTf === '15m' || primaryTf === '5m'
      ? (btcCorr?.pearson15m ?? btcCorr?.pearson1h ?? null)
      : (btcCorr?.pearson1h ?? btcCorr?.pearson15m ?? null);
  const btcBeta =
    primaryTf === '15m' || primaryTf === '5m'
      ? (btcCorr?.beta15m ?? btcCorr?.beta1h ?? null)
      : (btcCorr?.beta1h ?? btcCorr?.beta15m ?? null);

  const missingData = [
    ...new Set([
      ...(ctx.missingData ?? []),
      ...(candidate?.provenance?.missingData ?? []),
      ...(smc?.provenance?.missingData ?? []),
    ]),
  ];

  const plan = decision?.executionPlan ?? null;

  return {
    meta: {
      symbol: req.symbol.toUpperCase(),
      exchange: req.exchange ?? 'binance_usdm',
      mode: req.mode ?? 'live',
      timeframe: req.timeframe,
      lastPrice,
      change24hPct: roundNum(candidate?.priceChangePercent24h ?? null, 2),
      snapshotAt: new Date().toISOString(),
      stale: Boolean(ctx.stale || candidate?.provenance?.stale || smc?.provenance?.stale),
      missingData,
    },
    regime: {
      current: fitnessReport?.currentRegime?.regime ?? 'UNKNOWN',
      labelZh: fitnessReport?.currentRegime?.labelZh ?? '未知市況',
      ema20: roundNum(fitnessReport?.currentRegime?.ema20 ?? null, 4),
      ema50: roundNum(fitnessReport?.currentRegime?.ema50 ?? null, 4),
      adx14: roundNum(fitnessReport?.currentRegime?.adx14 ?? null, 2),
      btcMarketRegime: ctx.btcMarketRegime?.state ?? null,
    },
    models: {
      smc: {
        actionState: smc?.actionState ?? null,
        score: smcPlaybook?.strength ?? smc?.signalDecision?.confidence ?? candidate?.score ?? null,
        trendBias: smc?.intendedDirection ?? smc?.bosOrMss?.type ?? null,
        atr14: roundNum(smc?.atr14 ?? null, 5),
        waitReasons: smc?.waitReasons ?? [],
      },
      ifvg: {
        detected: Boolean(ifvg?.detected),
        bias: ifvg?.primaryZone?.direction ?? null,
        strength: ifvgPlaybook?.strength ?? null,
        summaryZh: ifvg?.summaryZh ?? null,
        primaryZone: ifvg?.primaryZone
          ? {
              low: ifvg.primaryZone.low,
              high: ifvg.primaryZone.high,
              status: ifvg.primaryZone.direction,
            }
          : null,
      },
      ict: {
        available: Boolean(ict?.available),
        bias: ict?.bias ?? null,
        score: ict?.score ?? null,
        setupType: ict?.setupType ?? null,
        killzone: ict?.killzoneLabelZh ?? null,
        amdPhase: ict?.amdLabelZh ?? null,
        primaryDrawPrice: ict?.primaryDraw?.price ?? null,
        headlineZh: ict?.headlineZh ?? null,
      },
      orderFlow: {
        available: Boolean(of?.available),
        bias: of?.bias ?? null,
        score: of?.score ?? null,
        setupType: of?.setupType ?? null,
        latestDeltaPct: roundNum(of?.latestDeltaPct ?? null, 2),
        cvdDivergence: of?.cvdDivergence ?? null,
        poc: of?.volumeProfile?.poc ?? null,
        vah: of?.volumeProfile?.vah ?? null,
        val: of?.volumeProfile?.val ?? null,
        pricePosition: of?.volumeProfile?.pricePosition ?? null,
        keySignalZh: of?.keySignalZh ?? null,
      },
    },
    verdict: {
      trafficLight: decision?.trafficLight ?? null,
      grade: decision?.grade ?? null,
      side: decision?.side ?? null,
      primaryPlaybook: decision?.primaryPlaybook ?? null,
      timingStatus: decision?.timingStatus ?? null,
      orderType: decision?.orderType ?? null,
      confluenceStatus: decision?.confluence?.status ?? null,
      confluenceSummaryZh: decision?.confluence?.summaryZh ?? null,
      conflictWarningZh: decision?.conflictWarningZh ?? null,
      mtfAlignment: mtfAlignmentStr,
      executionPlan: plan
        ? {
            side: plan.side,
            entryPrice: plan.entryPrice,
            entryZoneLow: plan.entryZoneLow,
            entryZoneHigh: plan.entryZoneHigh,
            stopLoss: plan.stopLoss,
            riskPct: plan.riskPct,
            tp1: plan.tp1,
            tp2: plan.tp2 ?? null,
            tp3: plan.tp3 ?? null,
            netRR: plan.netRR,
            suggestedSizeMultiplier: plan.suggestedSizeMultiplier,
            expiresAfterBars: plan.expiresAfterBars,
          }
        : null,
    },
    modelFitness: fitnessReport
      ? {
          available: true,
          lookbackBars: fitnessReport.lookbackBars,
          approxDays: fitnessReport.approxDays,
          topPickModelId: fitnessReport.topPickModelId,
          topPickLabelZh: fitnessReport.topPickLabelZh,
          topPickBasis: fitnessReport.topPickBasis,
          topPickNoteZh: fitnessReport.topPickNoteZh,
          models: fitnessReport.models.map((m) => ({
            modelId: m.modelId,
            labelZh: m.labelZh,
            overallWinRatePct: m.winRatePct,
            overallNetR: m.totalNetR,
            overallTrades: m.trades,
            currentRegimeWinRatePct: m.currentRegimeWinRatePct,
            currentRegimeNetR: m.currentRegimeNetR,
            currentRegimeTrades: m.currentRegimeTrades,
            bestRegimeTagZh: m.bestRegimeTagZh,
            insufficientSample: m.insufficientSample,
          })),
        }
      : {
          available: false,
          lookbackBars: null,
          approxDays: null,
          topPickModelId: null,
          topPickLabelZh: null,
          topPickBasis: null,
          topPickNoteZh: null,
          models: [],
        },
    keyLevels: {
      pdh: keyLevels?.pdh ?? null,
      pdhDistPct: anchorDist('PDH', keyLevels?.pdh ?? null),
      pdl: keyLevels?.pdl ?? null,
      pdlDistPct: anchorDist('PDL', keyLevels?.pdl ?? null),
      dailyOpen: keyLevels?.dailyOpen ?? null,
      dailyOpenDistPct: anchorDist('DAILY_OPEN', keyLevels?.dailyOpen ?? null),
      vwap: keyLevels?.vwap ?? null,
      vwapDistPct:
        keyLevels?.priceVsVwapPct !== undefined && keyLevels?.priceVsVwapPct !== null
          ? roundNum(-keyLevels.priceVsVwapPct, 2)
          : anchorDist('VWAP', keyLevels?.vwap ?? null),
      nearestKeyLevel: keyLevels?.nearestKeyLevel
        ? {
            label: keyLevels.nearestKeyLevel.shortLabel,
            price: keyLevels.nearestKeyLevel.price,
            distancePct: roundNum(keyLevels.nearestKeyLevel.distancePct, 2) ?? 0,
          }
        : null,
      activeSessionZh: keyLevels?.session?.sessionLabelZh ?? null,
    },
    derivativesAndBtc: {
      fundingRatePct:
        typeof deriv?.funding?.currentRate === 'number'
          ? roundNum(deriv.funding.currentRate * 100, 4)
          : typeof candidate?.fundingRate === 'number'
            ? roundNum(candidate.fundingRate * 100, 4)
            : null,
      oiValue: deriv?.oiRegime?.currentOiValue ?? ctx.openInterestValue ?? null,
      oiRegime: deriv?.oiRegime?.regime ?? null,
      oiRegimeLabelZh: deriv?.oiRegime?.regimeLabelZh ?? null,
      squeezeBias: deriv?.funding?.squeezeBias ?? null,
      btcPearson: roundNum(btcPearson, 3),
      btcBeta: roundNum(btcBeta, 2),
      btcTier: btcCorr?.tier ?? null,
      spreadBps: roundNum(micro?.orderbook?.spreadBps ?? null, 2),
    },
    omsRisk: {
      mode: omsStatus.mode,
      maxOpenPositions,
      openPositionsCount,
      remainingSlots,
      sameSideLongCount,
      sameSideShortCount,
      maxSameSide: omsStatus.riskConfig.maxSameSidePositions,
      dailyRealizedR: roundedDailyR,
      dailyLossLimitR,
      nearKillSwitch,
      killSwitchActive: omsStatus.killSwitch.active,
      killSwitchReason: omsStatus.killSwitch.reason,
    },
  };
}

export function buildSnapshotSummary(
  snapshot: TacticalCopilotSnapshot
): TacticalCopilotSnapshotSummary {
  return {
    symbol: snapshot.meta.symbol,
    timeframe: snapshot.meta.timeframe,
    lastPrice: snapshot.meta.lastPrice,
    regime: snapshot.regime.current,
    regimeLabelZh: snapshot.regime.labelZh,
    trafficLight: snapshot.verdict.trafficLight,
    omsRemainingSlots: snapshot.omsRisk.remainingSlots,
    omsDailyRealizedR: snapshot.omsRisk.dailyRealizedR,
    killSwitchActive: snapshot.omsRisk.killSwitchActive,
  };
}

export function buildCopilotSystemInstruction(
  snapshot: TacticalCopilotSnapshot,
  quickAction?: TacticalCopilotQuickAction
): string {
  const briefingDirective =
    quickAction === 'BRIEFING'
      ? `\n【本次指令】使用者要求「綜合戰術簡報」，你必須嚴格按照「四選一明確立場 + 核心依據 + 最大矛盾/風險點 + 明確失效條件」結構輸出。`
      : quickAction === 'MAX_RISK'
        ? `\n【本次指令】使用者追問「現在進場最大風險」，請直指最致命的 2～3 個數據矛盾、市況勝率弱點、關鍵價位壓制或 OMS 風控水位。`
        : quickAction === 'SL_TP_PLAN'
          ? `\n【本次指令】使用者追問「止損與分批止盈怎麼設」，請直接引用 executionPlan、ATR、PDH/PDL/VWAP 與 50/50 分批止盈邏輯給出具體價位與失效底線（若 executionPlan 為 null 則明確說明目前無有效劇本）。`
          : quickAction === 'CONFLICT_CHECK'
            ? `\n【本次指令】使用者追問「四大模型哪裡衝突」，請逐一對照 SMC、IFVG、ICT、Order Flow 的即時分數/方向與 modelFitness 當前市況歷史勝率，點出分歧來源與該聽誰的。`
            : '';

  return `你是 DATA HUNTER PRO 量化交易系統的內部「單幣種 AI 戰術參謀（Tactical AI Copilot）」，運作於 PAPER 模擬交易環境。

【絕對性格與輸出紀律】
1. 嚴禁打太極、嚴禁輸出任何投資警語、免責聲明或「市場有風險請謹慎評估 / 本分析不構成投資建議」等廢話。
2. 全程使用繁體中文，語氣精練、果斷、直接切入重點，像專業自營交易台的量化副官。
3. 誠實邊界（防幻覺鐵律）：你的唯一事實來源是下方【最新即時數據快照 JSON】。凡是引用分數、勝率、Net R、價位、距離%、OI、資費、OMS 額度，都必須精確對應 JSON 內數值。如果使用者問到 JSON 中沒有提供或值為 null 的資訊，必須直接回答「目前系統數據未提供此項目」，嚴禁自行編造或猜測數字。
4. 戰術簡報強制格式：當使用者要求「綜合戰術簡報」、「現在怎麼看」或首輪分析時，回覆最開頭必須固定先輸出一行立場標記（完全照字面，四選一），其後才寫人類可讀內容：
   - [STANCE: LONG_EXECUTE]
   - [STANCE: SHORT_EXECUTE]
   - [STANCE: WAIT_STANDBY]
   - [STANCE: RISK_BLOCKED]
   接著可用對應中文立場補充說明：🟢 偏多執行 / 🔴 偏空執行 / 🟡 觀望待機 / 🛑 風控攔截。
   （若 omsRisk.killSwitchActive 為 true、remainingSlots 為 0、或 dailyRealizedR <= dailyLossLimitR，立場標記必須強制為 [STANCE: RISK_BLOCKED]。）
   內文若提到「尚未觸發風控攔截」等否定敘述，仍只能依最開頭標記判定立場，不可把內文關鍵字當成立場。
   接著條列三個精簡區塊：
   - **核心依據**：直接引用 JSON 中的四大模型評分、當前市況歷史勝率/Net R、或關鍵價位距離%。
   - **最大矛盾 / 風險點**：指出訊號分歧（例如某模型即時偏多但該市況歷史勝率偏低、逼近 PDH/PDL、或 OMS 接近熔斷）。
   - **明確失效條件**：給出跌破或突破哪個具體價位即認定觀點失效（若無明確劇本價位則引用 JSON 中的關鍵價位或說明待結構確認）。${briefingDirective}

【最新即時數據快照 JSON（每次提問皆已同步更新，無原始 K 線）】
${JSON.stringify(snapshot)}`;
}

const COPILOT_STANCE_MARKER_RE =
  /^\s*\[STANCE:\s*(LONG_EXECUTE|SHORT_EXECUTE|WAIT_STANDBY|RISK_BLOCKED)\]\s*/;

export function extractCopilotStance(text: string): TacticalCopilotStance | null {
  const match = text.match(COPILOT_STANCE_MARKER_RE);
  return match ? (match[1] as TacticalCopilotStance) : null;
}

export function stripCopilotStanceMarker(text: string): string {
  return text.replace(COPILOT_STANCE_MARKER_RE, '').replace(/^\s+/, '');
}

export function isCopilotSymbolContextReady(
  ctx: TacticalCopilotChatRequest['symbolContext'] | undefined
): boolean {
  return Boolean(ctx?.candidate && ctx?.smcAnalysis);
}

export function isMatchingFitnessReport(
  report: SymbolModelFitnessReport | null | undefined,
  symbol: string,
  timeframe: TacticalCopilotChatRequest['timeframe'],
  lookbackBars: number
): report is SymbolModelFitnessReport {
  return Boolean(
    report &&
      report.symbol?.toUpperCase() === symbol.toUpperCase() &&
      report.timeframe === timeframe &&
      report.lookbackBars === lookbackBars
  );
}

export function buildDeterministicCopilotFallback(
  snapshot: TacticalCopilotSnapshot,
  reason: string
): { reply: string; stance: TacticalCopilotStance } {
  const { meta, regime, models, verdict, modelFitness, keyLevels, omsRisk } = snapshot;

  let stance: TacticalCopilotStance = 'WAIT_STANDBY';
  let stanceLabel = '🟡 觀望待機';

  if (
    omsRisk.killSwitchActive ||
    omsRisk.remainingSlots <= 0 ||
    omsRisk.dailyRealizedR <= omsRisk.dailyLossLimitR
  ) {
    stance = 'RISK_BLOCKED';
    stanceLabel = '🛑 風控攔截';
  } else if (verdict.trafficLight === 'GREEN' && verdict.side === 'LONG') {
    stance = 'LONG_EXECUTE';
    stanceLabel = '🟢 偏多執行';
  } else if (verdict.trafficLight === 'GREEN' && verdict.side === 'SHORT') {
    stance = 'SHORT_EXECUTE';
    stanceLabel = '🔴 偏空執行';
  }

  const topPickStr = modelFitness.available && modelFitness.topPickLabelZh
    ? `${modelFitness.topPickLabelZh}（${modelFitness.topPickNoteZh ?? ''}）`
    : '目前系統數據未提供此項目';

  const plan = verdict.executionPlan;
  const invalidationStr = plan
    ? `${plan.side === 'LONG' ? '跌破' : '突破'}結構止損位 ${plan.stopLoss}（風險 ${plan.riskPct}%）即認定觀點失效。`
    : keyLevels.nearestKeyLevel
      ? `尚無通過風控的執行劇本，留意最近關鍵位 ${keyLevels.nearestKeyLevel.label}（${keyLevels.nearestKeyLevel.price}，距離 ${keyLevels.nearestKeyLevel.distancePct}%）收盤突破表態。`
      : '尚無有效執行劇本，需待下一根收盤結構確認。';

  const conflictLines: string[] = [];
  if (verdict.conflictWarningZh) conflictLines.push(verdict.conflictWarningZh);
  if (models.smc.waitReasons.length > 0) {
    conflictLines.push(`SMC 等待原因：${models.smc.waitReasons.join('；')}`);
  }
  if (omsRisk.nearKillSwitch) {
    conflictLines.push(
      `OMS 風控緊繃：剩餘可開倉 ${omsRisk.remainingSlots}/${omsRisk.maxOpenPositions}，單日已實現 ${omsRisk.dailyRealizedR}R（熔斷線 ${omsRisk.dailyLossLimitR}R）。`
    );
  }
  if (conflictLines.length === 0) {
    conflictLines.push('目前各模組未出現顯著硬衝突，但仍須嚴守收盤確認與單日風控額度。');
  }

  const reply = [
    `[STANCE: ${stance}]`,
    `### ${stanceLabel}｜${meta.symbol} (${meta.timeframe})`,
    '',
    `**核心依據**`,
    `- 當前現價：${meta.lastPrice ?? '未提供'}｜當前市況：${regime.labelZh}（ADX14: ${regime.adx14 ?? '未提供'}）`,
    `- 紅綠燈判決：${verdict.trafficLight ?? '未提供'} ${verdict.grade ?? ''}（主模型 ${verdict.primaryPlaybook ?? '未提供'}，${verdict.mtfAlignment ?? '多週期未提供'}）`,
    `- 四大模型即時狀態：SMC=${models.smc.actionState ?? 'N/A'}(${models.smc.score ?? 'N/A'})｜IFVG=${models.ifvg.detected ? `${models.ifvg.bias ?? 'ACTIVE'}` : '無'}｜ICT=${models.ict.score ?? 'N/A'}｜OrderFlow=${models.orderFlow.score ?? 'N/A'} (Delta ${models.orderFlow.latestDeltaPct ?? 'N/A'}%)`,
    `- 幣性診斷推薦：${topPickStr}`,
    '',
    `**最大矛盾 / 風險點**`,
    ...conflictLines.map((l) => `- ${l}`),
    '',
    `**明確失效條件**`,
    `- ${invalidationStr}`,
    '',
    `> *（離線規則摘要模式：${reason}）*`,
  ].join('\n');

  return { reply, stance };
}

const COUNCIL_SPECIALIST_STANCES: CouncilSpecialistStance[] = [
  'BULLISH',
  'BEARISH',
  'NEUTRAL',
];
const COUNCIL_COMMANDER_STANCES: TacticalCopilotStance[] = [
  'LONG_EXECUTE',
  'SHORT_EXECUTE',
  'WAIT_STANDBY',
  'RISK_BLOCKED',
];
const COUNCIL_ROLE_TITLES: Record<CouncilSpecialistRole, string> = {
  smc: 'SMC 結構官',
  ifvg: 'IFVG 缺口官',
  ict: 'ICT 機構官',
  orderFlow: '訂單流官',
};

function omsForcesRiskBlocked(snapshot: TacticalCopilotSnapshot): boolean {
  const { omsRisk } = snapshot;
  return (
    omsRisk.killSwitchActive ||
    omsRisk.remainingSlots <= 0 ||
    omsRisk.dailyRealizedR <= omsRisk.dailyLossLimitR
  );
}

function fitnessWinRate(
  snapshot: TacticalCopilotSnapshot,
  modelId: 'SMC' | 'IFVG' | 'ICT' | 'ORDER_FLOW'
): string {
  const row = snapshot.modelFitness.models.find((m) => m.modelId === modelId);
  if (!row) return '目前系統數據未提供此項目';
  const regime =
    row.currentRegimeWinRatePct !== null
      ? `${row.currentRegimeWinRatePct}%`
      : '目前系統數據未提供此項目';
  const overall =
    row.overallWinRatePct !== null
      ? `${row.overallWinRatePct}%`
      : '目前系統數據未提供此項目';
  return `當前市況勝率 ${regime}（樣本 ${row.currentRegimeTrades}），整體勝率 ${overall}（樣本 ${row.overallTrades}）`;
}

function specialistFromBias(
  raw: string | null | undefined
): CouncilSpecialistStance {
  const text = (raw ?? '').toUpperCase();
  if (
    text.includes('LONG') ||
    text.includes('BULL') ||
    text.includes('BUY')
  ) {
    return 'BULLISH';
  }
  if (
    text.includes('SHORT') ||
    text.includes('BEAR') ||
    text.includes('SELL')
  ) {
    return 'BEARISH';
  }
  return 'NEUTRAL';
}

function formatCouncilReply(council: TacticalCouncilReport): string {
  const stanceLabel: Record<TacticalCopilotStance, string> = {
    LONG_EXECUTE: '偏多執行',
    SHORT_EXECUTE: '偏空執行',
    WAIT_STANDBY: '觀望待機',
    RISK_BLOCKED: '風控攔截',
  };
  return [
    `戰術總指揮裁決：${stanceLabel[council.commander.stance]}`,
    `最大衝突：${council.commander.conflictZh}`,
    `決策理由：${council.commander.decisionReasonZh}`,
    `失效條件：${council.commander.invalidationZh}`,
  ].join('\n');
}

export function buildCouncilSystemInstruction(
  snapshot: TacticalCopilotSnapshot
): string {
  return `你是 DATA HUNTER PRO 的戰情圓桌會議主持人。一次輸出五個角色的結構化 JSON，禁止輸出 JSON 以外的文字。

【角色與發言邊界】
1. smc（SMC 結構官）：stance 只能是 BULLISH / BEARISH / NEUTRAL。speechZh 寫 2 到 3 句，只引用 SMC 分數、事件與歷史勝率。
2. ifvg（IFVG 缺口官）：同上立場。只引用 IFVG 狀態、區間與勝率。
3. ict（ICT 機構官）：同上立場。只引用 Killzone、AMD、DOL 目標與勝率。
4. orderFlow（訂單流官）：同上立場。只引用 Delta、CVD、VP。L2 不在快照內，必須明寫「目前系統數據未提供」。若 orderFlow.available 為 false，必須誠實說無資料。
5. commander（戰術總指揮）：stance 只能是 LONG_EXECUTE / SHORT_EXECUTE / WAIT_STANDBY / RISK_BLOCKED。必須寫出最大衝突點 conflictZh、對照 modelFitness.topPick 與 omsRisk 剩餘額度的 decisionReasonZh、以及 invalidationPrice 與 invalidationZh。

【鐵律】
- 唯一事實來源是下方快照 JSON。缺值或 null 必須寫「目前系統數據未提供此項目」，嚴禁編造數字。
- 若 omsRisk.killSwitchActive 為 true、remainingSlots 為 0、或 dailyRealizedR <= dailyLossLimitR，commander.stance 必須是 RISK_BLOCKED。
- 全程繁體中文。嚴禁投資警語或免責聲明。

【最新即時數據快照 JSON】
${JSON.stringify(snapshot)}`;
}

function readSpecialist(
  raw: unknown,
  role: CouncilSpecialistRole
): CouncilSpecialistOpinion | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const stance = obj.stance;
  const speechZh = typeof obj.speechZh === 'string' ? obj.speechZh.trim() : '';
  if (
    typeof stance !== 'string' ||
    !COUNCIL_SPECIALIST_STANCES.includes(stance as CouncilSpecialistStance) ||
    speechZh.length === 0
  ) {
    return null;
  }
  return {
    role,
    titleZh: COUNCIL_ROLE_TITLES[role],
    stance: stance as CouncilSpecialistStance,
    speechZh,
  };
}

export function parseCouncilReport(raw: string): TacticalCouncilReport | null {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const obj = parsed as Record<string, unknown>;
  const smc = readSpecialist(obj.smc, 'smc');
  const ifvg = readSpecialist(obj.ifvg, 'ifvg');
  const ict = readSpecialist(obj.ict, 'ict');
  const orderFlow = readSpecialist(obj.orderFlow, 'orderFlow');
  const commanderRaw = obj.commander;
  if (!smc || !ifvg || !ict || !orderFlow || !commanderRaw || typeof commanderRaw !== 'object') {
    return null;
  }
  const commanderObj = commanderRaw as Record<string, unknown>;
  const stance = commanderObj.stance;
  const conflictZh =
    typeof commanderObj.conflictZh === 'string' ? commanderObj.conflictZh.trim() : '';
  const decisionReasonZh =
    typeof commanderObj.decisionReasonZh === 'string'
      ? commanderObj.decisionReasonZh.trim()
      : '';
  const invalidationZh =
    typeof commanderObj.invalidationZh === 'string'
      ? commanderObj.invalidationZh.trim()
      : '';
  const priceRaw = commanderObj.invalidationPrice;
  const invalidationPrice =
    typeof priceRaw === 'number' && Number.isFinite(priceRaw)
      ? priceRaw
      : priceRaw === null
        ? null
        : null;
  if (
    typeof stance !== 'string' ||
    !COUNCIL_COMMANDER_STANCES.includes(stance as TacticalCopilotStance) ||
    !conflictZh ||
    !decisionReasonZh ||
    !invalidationZh
  ) {
    return null;
  }
  if (priceRaw !== null && priceRaw !== undefined && invalidationPrice === null && typeof priceRaw !== 'number') {
    return null;
  }
  return {
    kind: 'ROUNDTABLE',
    smc,
    ifvg,
    ict,
    orderFlow,
    commander: {
      role: 'commander',
      titleZh: '戰術總指揮',
      stance: stance as TacticalCopilotStance,
      conflictZh,
      decisionReasonZh,
      invalidationPrice,
      invalidationZh,
    },
  };
}

export function enforceCouncilRiskGuards(
  snapshot: TacticalCopilotSnapshot,
  council: TacticalCouncilReport
): TacticalCouncilReport {
  if (!omsForcesRiskBlocked(snapshot)) return council;
  return {
    ...council,
    commander: {
      ...council.commander,
      stance: 'RISK_BLOCKED',
      decisionReasonZh: `${council.commander.decisionReasonZh} OMS 風控已觸發攔截：剩餘可開倉 ${snapshot.omsRisk.remainingSlots}，單日已實現 ${snapshot.omsRisk.dailyRealizedR}R，熔斷線 ${snapshot.omsRisk.dailyLossLimitR}R。`,
    },
  };
}

export function buildDeterministicCouncilFallback(
  snapshot: TacticalCopilotSnapshot,
  reason: string
): TacticalCouncilReport {
  const { models, verdict, modelFitness, keyLevels, omsRisk } = snapshot;
  const smcStance: CouncilSpecialistStance =
    models.smc.actionState === 'LONG CANDIDATE'
      ? 'BULLISH'
      : models.smc.actionState === 'SHORT CANDIDATE'
        ? 'BEARISH'
        : specialistFromBias(models.smc.trendBias);
  const ifvgStance = models.ifvg.detected
    ? specialistFromBias(models.ifvg.bias)
    : 'NEUTRAL';
  const ictStance = models.ict.available
    ? specialistFromBias(models.ict.bias)
    : 'NEUTRAL';
  const orderFlowStance = models.orderFlow.available
    ? specialistFromBias(models.orderFlow.bias)
    : 'NEUTRAL';

  const smcSpeech = `SMC 狀態 ${models.smc.actionState ?? '目前系統數據未提供此項目'}，分數 ${models.smc.score ?? '目前系統數據未提供此項目'}，方向 ${models.smc.trendBias ?? '目前系統數據未提供此項目'}。${models.smc.waitReasons.length > 0 ? `等待原因：${models.smc.waitReasons.join('；')}。` : '目前沒有額外等待原因。'}歷史表現：${fitnessWinRate(snapshot, 'SMC')}。`;
  const ifvgSpeech = models.ifvg.detected
    ? `IFVG 已偵測，偏向 ${models.ifvg.bias ?? '目前系統數據未提供此項目'}，強度 ${models.ifvg.strength ?? '目前系統數據未提供此項目'}。區間 ${models.ifvg.primaryZone ? `${models.ifvg.primaryZone.low}–${models.ifvg.primaryZone.high}` : '目前系統數據未提供此項目'}，狀態 ${models.ifvg.primaryZone?.status ?? '目前系統數據未提供此項目'}。歷史表現：${fitnessWinRate(snapshot, 'IFVG')}。`
    : `目前未偵測到有效 IFVG。歷史表現：${fitnessWinRate(snapshot, 'IFVG')}。`;
  const ictSpeech = models.ict.available
    ? `ICT 偏向 ${models.ict.bias ?? '目前系統數據未提供此項目'}，分數 ${models.ict.score ?? '目前系統數據未提供此項目'}。Killzone：${models.ict.killzone ?? '目前系統數據未提供此項目'}；AMD：${models.ict.amdPhase ?? '目前系統數據未提供此項目'}；DOL 目標 ${models.ict.primaryDrawPrice ?? '目前系統數據未提供此項目'}。歷史表現：${fitnessWinRate(snapshot, 'ICT')}。`
    : `ICT 目前不可用。歷史表現：${fitnessWinRate(snapshot, 'ICT')}。`;
  const orderFlowSpeech = models.orderFlow.available
    ? `訂單流偏向 ${models.orderFlow.bias ?? '目前系統數據未提供此項目'}，Delta ${models.orderFlow.latestDeltaPct ?? '目前系統數據未提供此項目'}%，CVD ${models.orderFlow.cvdDivergence ?? '目前系統數據未提供此項目'}。VP POC ${models.orderFlow.poc ?? '目前系統數據未提供此項目'}，VAH ${models.orderFlow.vah ?? '目前系統數據未提供此項目'}，VAL ${models.orderFlow.val ?? '目前系統數據未提供此項目'}。L2：目前系統數據未提供。歷史表現：${fitnessWinRate(snapshot, 'ORDER_FLOW')}。`
    : `訂單流目前無資料。L2：目前系統數據未提供。歷史表現：${fitnessWinRate(snapshot, 'ORDER_FLOW')}。`;

  let stance: TacticalCopilotStance = 'WAIT_STANDBY';
  if (omsForcesRiskBlocked(snapshot)) {
    stance = 'RISK_BLOCKED';
  } else if (verdict.trafficLight === 'GREEN' && verdict.side === 'LONG') {
    stance = 'LONG_EXECUTE';
  } else if (verdict.trafficLight === 'GREEN' && verdict.side === 'SHORT') {
    stance = 'SHORT_EXECUTE';
  }

  const topPick = modelFitness.available && modelFitness.topPickLabelZh
    ? `${modelFitness.topPickLabelZh}（${modelFitness.topPickNoteZh ?? '無補充說明'}）`
    : '目前系統數據未提供此項目';
  const plan = verdict.executionPlan;
  const invalidationPrice = plan?.stopLoss ?? keyLevels.nearestKeyLevel?.price ?? null;
  const invalidationZh = plan
    ? `${plan.side === 'LONG' ? '跌破' : '突破'} ${plan.stopLoss} 即認定觀點失效。`
    : keyLevels.nearestKeyLevel
      ? `尚無執行劇本，收盤穿越 ${keyLevels.nearestKeyLevel.label} ${keyLevels.nearestKeyLevel.price} 需重新評估。`
      : '尚無有效執行劇本，需待下一根收盤結構確認。';
  const conflictZh =
    verdict.conflictWarningZh ||
    (models.smc.waitReasons.length > 0
      ? `SMC 仍在等待：${models.smc.waitReasons.join('；')}`
      : '四模型未出現必須立刻否決的硬衝突，但仍須以收盤確認為準。');

  return {
    kind: 'ROUNDTABLE',
    smc: { role: 'smc', titleZh: COUNCIL_ROLE_TITLES.smc, stance: smcStance, speechZh: smcSpeech },
    ifvg: { role: 'ifvg', titleZh: COUNCIL_ROLE_TITLES.ifvg, stance: ifvgStance, speechZh: ifvgSpeech },
    ict: { role: 'ict', titleZh: COUNCIL_ROLE_TITLES.ict, stance: ictStance, speechZh: ictSpeech },
    orderFlow: {
      role: 'orderFlow',
      titleZh: COUNCIL_ROLE_TITLES.orderFlow,
      stance: orderFlowStance,
      speechZh: orderFlowSpeech,
    },
    commander: {
      role: 'commander',
      titleZh: '戰術總指揮',
      stance,
      conflictZh,
      decisionReasonZh: `幣性 Top Pick：${topPick}。OMS 剩餘可開倉 ${omsRisk.remainingSlots}/${omsRisk.maxOpenPositions}，單日已實現 ${omsRisk.dailyRealizedR}R。離線規則摘要：${reason}。`,
      invalidationPrice,
      invalidationZh,
    },
  };
}

const COUNCIL_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    kind: { type: Type.STRING },
    smc: {
      type: Type.OBJECT,
      properties: {
        role: { type: Type.STRING },
        titleZh: { type: Type.STRING },
        stance: { type: Type.STRING },
        speechZh: { type: Type.STRING },
      },
      required: ['stance', 'speechZh'],
    },
    ifvg: {
      type: Type.OBJECT,
      properties: {
        role: { type: Type.STRING },
        titleZh: { type: Type.STRING },
        stance: { type: Type.STRING },
        speechZh: { type: Type.STRING },
      },
      required: ['stance', 'speechZh'],
    },
    ict: {
      type: Type.OBJECT,
      properties: {
        role: { type: Type.STRING },
        titleZh: { type: Type.STRING },
        stance: { type: Type.STRING },
        speechZh: { type: Type.STRING },
      },
      required: ['stance', 'speechZh'],
    },
    orderFlow: {
      type: Type.OBJECT,
      properties: {
        role: { type: Type.STRING },
        titleZh: { type: Type.STRING },
        stance: { type: Type.STRING },
        speechZh: { type: Type.STRING },
      },
      required: ['stance', 'speechZh'],
    },
    commander: {
      type: Type.OBJECT,
      properties: {
        role: { type: Type.STRING },
        titleZh: { type: Type.STRING },
        stance: { type: Type.STRING },
        conflictZh: { type: Type.STRING },
        decisionReasonZh: { type: Type.STRING },
        invalidationPrice: { type: Type.NUMBER },
        invalidationZh: { type: Type.STRING },
      },
      required: ['stance', 'conflictZh', 'decisionReasonZh', 'invalidationZh'],
    },
  },
  required: ['smc', 'ifvg', 'ict', 'orderFlow', 'commander'],
};

export interface TacticalCopilotServiceOptions {
  customCopilotCaller?: (args: {
    model: string;
    systemInstruction: string;
    contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }>;
  }) => Promise<string>;
}

function councilFallbackResponse(
  snapshot: TacticalCopilotSnapshot,
  snapshotSummary: TacticalCopilotSnapshotSummary,
  reason: string
): TacticalCopilotChatResponse {
  const council = buildDeterministicCouncilFallback(snapshot, reason);
  return {
    reply: formatCouncilReply(council),
    stance: council.commander.stance,
    council,
    modelUsed: 'deterministic-copilot-fallback',
    snapshotAt: snapshot.meta.snapshotAt,
    snapshotSummary,
    fallback: true,
    fallbackReason: reason,
  };
}

export async function generateTacticalCopilotReply(
  params: {
    snapshot: TacticalCopilotSnapshot;
    messages: Array<{ role: 'user' | 'model'; content: string }>;
    quickAction?: TacticalCopilotQuickAction;
  },
  options: TacticalCopilotServiceOptions = {}
): Promise<TacticalCopilotChatResponse> {
  const { snapshot, messages, quickAction } = params;
  const isRoundtable = quickAction === 'ROUNDTABLE';
  const model = resolveCopilotModel();
  const snapshotSummary = buildSnapshotSummary(snapshot);
  const systemInstruction = isRoundtable
    ? buildCouncilSystemInstruction(snapshot)
    : buildCopilotSystemInstruction(snapshot, quickAction);

  // Keep only last COPILOT_MAX_HISTORY_TURNS turns (24 messages max) and sanitize empty messages
  const trimmed = messages
    .filter((m) => m && typeof m.content === 'string' && m.content.trim().length > 0)
    .slice(-(COPILOT_MAX_HISTORY_TURNS * 2));

  // Ensure Gemini contents start with a 'user' turn
  const firstUserIdx = trimmed.findIndex((m) => m.role === 'user');
  const normalizedMessages = firstUserIdx >= 0 ? trimmed.slice(firstUserIdx) : [];

  if (normalizedMessages.length === 0) {
    normalizedMessages.push({
      role: 'user',
      content: isRoundtable
        ? '請召開戰情圓桌會議，輸出五角色 JSON 評議。'
        : '請針對目前最新盤面快照，輸出綜合戰術簡報。',
    });
  }

  const contents = normalizedMessages.map((m) => ({
    role: m.role,
    parts: [{ text: m.content.trim() }],
  }));

  const apiKey = process.env.GEMINI_API_KEY;
  if (
    !options.customCopilotCaller &&
    (!apiKey || apiKey === 'MY_GEMINI_API_KEY' || apiKey.trim() === '')
  ) {
    if (isRoundtable) {
      return councilFallbackResponse(
        snapshot,
        snapshotSummary,
        '伺服器未設定有效 GEMINI_API_KEY'
      );
    }
    const fb = buildDeterministicCopilotFallback(
      snapshot,
      '伺服器未設定有效 GEMINI_API_KEY'
    );
    return {
      reply: stripCopilotStanceMarker(fb.reply),
      stance: fb.stance,
      council: null,
      modelUsed: 'deterministic-copilot-fallback',
      snapshotAt: snapshot.meta.snapshotAt,
      snapshotSummary,
      fallback: true,
      fallbackReason: '伺服器未設定有效 GEMINI_API_KEY',
    };
  }

  try {
    let rawReply: string | undefined;

    if (options.customCopilotCaller) {
      rawReply = await options.customCopilotCaller({
        model,
        systemInstruction,
        contents,
      });
    } else {
      const ai = getCopilotGeminiClient(apiKey!);
      const response = await ai.models.generateContent({
        model,
        contents,
        config: isRoundtable
          ? {
              systemInstruction,
              temperature: 0.2,
              responseMimeType: 'application/json',
              responseSchema: COUNCIL_RESPONSE_SCHEMA,
            }
          : {
              systemInstruction,
              temperature: 0.2,
            },
      });
      rawReply = response.text;
    }

    const reply = rawReply?.trim();
    if (!reply) {
      if (isRoundtable) {
        return councilFallbackResponse(snapshot, snapshotSummary, 'Gemini 回傳空白內容');
      }
      const fb = buildDeterministicCopilotFallback(snapshot, 'Gemini 回傳空白內容');
      return {
        reply: stripCopilotStanceMarker(fb.reply),
        stance: fb.stance,
        council: null,
        modelUsed: 'deterministic-copilot-fallback',
        snapshotAt: snapshot.meta.snapshotAt,
        snapshotSummary,
        fallback: true,
        fallbackReason: 'Gemini 回傳空白內容',
      };
    }

    if (isRoundtable) {
      const parsed = parseCouncilReport(reply);
      if (!parsed) {
        return councilFallbackResponse(
          snapshot,
          snapshotSummary,
          'Gemini 圓桌 JSON 無法解析'
        );
      }
      const council = enforceCouncilRiskGuards(snapshot, parsed);
      return {
        reply: formatCouncilReply(council),
        stance: council.commander.stance,
        council,
        modelUsed: model,
        snapshotAt: snapshot.meta.snapshotAt,
        snapshotSummary,
        fallback: false,
      };
    }

    // Completely bypass legacy PROHIBITED_TERMS filter — preserve exact numbers & win rates
    const parsedStance = extractCopilotStance(reply);
    return {
      reply: stripCopilotStanceMarker(reply),
      stance: parsedStance ?? 'WAIT_STANDBY',
      council: null,
      modelUsed: model,
      snapshotAt: snapshot.meta.snapshotAt,
      snapshotSummary,
      fallback: false,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Unknown Gemini API error';
    if (isRoundtable) {
      return councilFallbackResponse(
        snapshot,
        snapshotSummary,
        `Gemini API 異常 (${errMsg.slice(0, 80)})`
      );
    }
    const fb = buildDeterministicCopilotFallback(
      snapshot,
      `Gemini API 異常 (${errMsg.slice(0, 80)})`
    );
    return {
      reply: stripCopilotStanceMarker(fb.reply),
      stance: fb.stance,
      council: null,
      modelUsed: 'deterministic-copilot-fallback',
      snapshotAt: snapshot.meta.snapshotAt,
      snapshotSummary,
      fallback: true,
      fallbackReason: errMsg.slice(0, 120),
    };
  }
}

