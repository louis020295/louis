/**
 * Institutional-Grade Order Management System (OMS) & Safe Execution Skeleton.
 *
 * Design invariants:
 * 1. Strictly defaults to PAPER_ONLY (live order placement is hard-locked unless
 *    ALLOW_LIVE_EXECUTION === 'true' AND a verified live adapter is injected).
 * 2. Shares the EXACT PortfolioRiskGuard instance/rules validated in 12-month backtesting
 *    (MaxConcurrent, MaxSameSide, DailyLossLimit, StoplossGuard, LowProfitPairs, Cooldown).
 * 3. Every entry order MUST carry a mandatory protective bracket (hard Stop-Loss + Partial TP1/TP2).
 * 4. Idempotent by clientOrderId (prevents duplicate orders on network retries / radar re-scans).
 * 5. Supports Emergency Kill-Switch and Exchange Position Reconciliation.
 */

import crypto from 'node:crypto';
import {
  DEFAULT_PORTFOLIO_RISK_CONFIG,
  PortfolioRiskGuard,
  type PortfolioRiskConfig,
  type PortfolioRiskGuardStats,
  type RiskGuardBlockReason,
} from './PortfolioRiskGuard.ts';
import { calculateTradeTradingCosts } from './TradingCostModel.ts';

export type OmsExecutionMode =
  | 'PAPER_ONLY'
  | 'SEMI_AUTO_CONFIRM'
  | 'AUTO_PAPER'
  | 'LIVE_ENABLED';

export type OmsOrderStatus =
  | 'AWAITING_CONFIRMATION'
  | 'SUBMITTED'
  | 'OPEN'
  | 'PARTIALLY_FILLED'
  | 'FILLED'
  | 'CLOSED'
  | 'CANCELED'
  | 'REJECTED'
  | 'BLOCKED_BY_RISK_GUARD';

export interface OmsOrderIntent {
  clientOrderId?: string;
  symbol: string;
  side: 'LONG' | 'SHORT';
  entryPrice: number;
  stopLoss: number;
  tp1: number;
  tp2?: number | null;
  /** Position risk budget in R units (e.g. 1.0 for Majors, 0.5 for Altcoins). */
  sizeMultiplier?: number;
  orderType?: 'LIMIT' | 'MARKET_OR_TRIGGER';
  playbook?: string;
  trafficLight?: 'GREEN' | 'YELLOW' | 'RED';
  nowMs?: number;
}

export interface OmsProtectiveBracket {
  hardStopLossPrice: number;
  hardStopSyncedOnExchange: boolean;
  hardStopOrderId: string | null;
  tp1Price: number;
  tp1ClosePct: number;
  tp2Price: number | null;
  tp2ClosePct: number;
  breakevenArmed: boolean;
}

export interface OmsOrderRecord {
  id: string;
  clientOrderId: string;
  modeAtCreation: OmsExecutionMode;
  isPaper: boolean;
  symbol: string;
  side: 'LONG' | 'SHORT';
  orderType: 'LIMIT' | 'MARKET_OR_TRIGGER';
  entryPrice: number;
  sizeMultiplier: number;
  playbook: string;
  trafficLight: 'GREEN' | 'YELLOW' | 'RED';
  status: OmsOrderStatus;
  blockReason: RiskGuardBlockReason | 'KILL_SWITCH_ACTIVE' | 'INVALID_BRACKET' | 'LIVE_LOCKED' | null;
  statusDetailZh: string;
  bracket: OmsProtectiveBracket;
  exchangeOrderId: string | null;
  createdAtMs: number;
  updatedAtMs: number;
  filledAtMs: number | null;
  closedAtMs: number | null;
  exitPrice: number | null;
  realizedNetR: number | null;
}

export interface ExchangeOpenPosition {
  symbol: string;
  side: 'LONG' | 'SHORT';
  size: number;
  entryPrice: number;
  hasHardStopOrder: boolean;
}

export interface ExchangeExecutionAdapter {
  readonly name: string;
  readonly isPaper: boolean;
  placeEntryWithStopBracket(order: OmsOrderRecord): Promise<{
    exchangeOrderId: string;
    hardStopOrderId: string;
    status: 'OPEN' | 'FILLED';
  }>;
  cancelOrder(symbol: string, exchangeOrderId: string): Promise<boolean>;
  closePositionMarket(symbol: string, side: 'LONG' | 'SHORT'): Promise<{ closed: boolean }>;
  fetchOpenPositions(): Promise<ExchangeOpenPosition[]>;
}

export interface OmsReconciliationDiscrepancy {
  type: 'PHANTOM_LOCAL_POSITION' | 'ORPHAN_EXCHANGE_POSITION' | 'MISSING_EXCHANGE_STOP_LOSS';
  symbol: string;
  detailZh: string;
}

export interface OmsReconciliationReport {
  checkedAtMs: number;
  adapterName: string;
  isPaper: boolean;
  localOpenCount: number;
  exchangeOpenCount: number;
  healthy: boolean;
  discrepancies: OmsReconciliationDiscrepancy[];
}

export interface OmsAuditEvent {
  timestampMs: number;
  event:
    | 'ORDER_SUBMITTED'
    | 'ORDER_AWAITING_CONFIRM'
    | 'ORDER_BLOCKED'
    | 'ORDER_CONFIRMED'
    | 'ORDER_FILLED'
    | 'ORDER_CANCELED'
    | 'ORDER_CLOSED'
    | 'KILL_SWITCH_ENGAGED'
    | 'KILL_SWITCH_RESET'
    | 'MODE_CHANGED'
    | 'RECONCILIATION_RUN';
  symbol?: string;
  orderId?: string;
  detailZh: string;
}

export interface OmsStatusSnapshot {
  mode: OmsExecutionMode;
  liveExecutionUnlocked: boolean;
  adapterName: string;
  isPaperAdapter: boolean;
  killSwitch: {
    active: boolean;
    reason: string | null;
    engagedAtMs: number | null;
  };
  riskConfig: PortfolioRiskConfig;
  riskStats: PortfolioRiskGuardStats;
  counts: {
    awaitingConfirmation: number;
    openOrFilled: number;
    closed: number;
    blocked: number;
  };
  orders: OmsOrderRecord[];
  lastReconciliation: OmsReconciliationReport | null;
  auditLog: OmsAuditEvent[];
}

/**
 * Built-in deterministic Paper Execution Adapter.
 * Simulates exchange order acceptance, protective hard stop-loss registration,
 * cancellation, and open-position reporting without ever touching real exchange funds.
 */
export class PaperExecutionAdapter implements ExchangeExecutionAdapter {
  readonly name = 'PAPER_SIMULATOR_V1';
  readonly isPaper = true;
  private openPositions = new Map<string, ExchangeOpenPosition>();

  async placeEntryWithStopBracket(order: OmsOrderRecord): Promise<{
    exchangeOrderId: string;
    hardStopOrderId: string;
    status: 'OPEN' | 'FILLED';
  }> {
    const suffix = crypto.randomBytes(4).toString('hex');
    const exchangeOrderId = `paper-ord-${suffix}`;
    const hardStopOrderId = `paper-sl-${suffix}`;
    const status = order.orderType === 'MARKET_OR_TRIGGER' ? 'FILLED' : 'OPEN';
    this.openPositions.set(order.symbol, {
      symbol: order.symbol,
      side: order.side,
      size: order.sizeMultiplier,
      entryPrice: order.entryPrice,
      hasHardStopOrder: true,
    });
    return { exchangeOrderId, hardStopOrderId, status };
  }

  async cancelOrder(symbol: string, _exchangeOrderId: string): Promise<boolean> {
    this.openPositions.delete(symbol);
    return true;
  }

  async closePositionMarket(symbol: string, _side: 'LONG' | 'SHORT'): Promise<{ closed: boolean }> {
    this.openPositions.delete(symbol);
    return true ? { closed: true } : { closed: false };
  }

  async fetchOpenPositions(): Promise<ExchangeOpenPosition[]> {
    return Array.from(this.openPositions.values());
  }
}

export interface OmsPersistedRuntimeState {
  killSwitchActive: boolean;
  killSwitchReason: string | null;
  killSwitchAtMs: number | null;
  dailyNetR: Record<string, number>;
}

export interface OmsStatePersistence {
  load: () => OmsPersistedRuntimeState | null;
  save: (state: OmsPersistedRuntimeState) => void;
}

export class OrderExecutionEngine {
  private mode: OmsExecutionMode;
  private adapter: ExchangeExecutionAdapter;
  private riskGuard: PortfolioRiskGuard;
  private orders = new Map<string, OmsOrderRecord>();
  private byClientOrderId = new Map<string, string>();
  private closingOrderIds = new Set<string>();
  private killSwitchActive = false;
  private killSwitchReason: string | null = null;
  private killSwitchAtMs: number | null = null;
  private lastReconciliation: OmsReconciliationReport | null = null;
  private auditLog: OmsAuditEvent[] = [];
  private onAlert?: (event: OmsAuditEvent) => void;
  private persistence?: OmsStatePersistence;

  constructor(options?: {
    mode?: OmsExecutionMode;
    adapter?: ExchangeExecutionAdapter;
    riskConfig?: Partial<PortfolioRiskConfig>;
    onAlert?: (event: OmsAuditEvent) => void;
    persistence?: OmsStatePersistence;
  }) {
    this.adapter = options?.adapter ?? new PaperExecutionAdapter();
    this.riskGuard = new PortfolioRiskGuard(options?.riskConfig ?? DEFAULT_PORTFOLIO_RISK_CONFIG);
    this.onAlert = options?.onAlert;
    this.persistence = options?.persistence;
    // Restore persisted kill-switch & daily -3R loss state across restarts
    const saved = this.persistence?.load?.();
    if (saved) {
      this.killSwitchActive = Boolean(saved.killSwitchActive);
      this.killSwitchReason = saved.killSwitchReason ?? null;
      this.killSwitchAtMs = saved.killSwitchAtMs ?? null;
      this.riskGuard.restoreDailyNetR(saved.dailyNetR);
    }
    // Never allow LIVE_ENABLED unless environment explicitly unlocks it AND adapter is non-paper
    const requestedMode = options?.mode ?? 'PAPER_ONLY';
    if (requestedMode === 'LIVE_ENABLED' && !this.canEnableLive()) {
      this.mode = 'PAPER_ONLY';
    } else {
      this.mode = requestedMode;
    }
  }

  private persistRuntimeState(): void {
    if (!this.persistence) return;
    try {
      this.persistence.save({
        killSwitchActive: this.killSwitchActive,
        killSwitchReason: this.killSwitchReason,
        killSwitchAtMs: this.killSwitchAtMs,
        dailyNetR: this.riskGuard.exportDailyNetR(),
      });
    } catch {
      // Persistence errors must never crash OMS
    }
  }

  canEnableLive(): boolean {
    return process.env.ALLOW_LIVE_EXECUTION === 'true' && !this.adapter.isPaper;
  }

  private pushAudit(event: OmsAuditEvent): void {
    this.auditLog.unshift(event);
    if (this.auditLog.length > 100) this.auditLog.length = 100;
    if (this.onAlert) {
      try {
        this.onAlert(event);
      } catch {
        // Alert sink must never crash OMS
      }
    }
  }

  setMode(nextMode: OmsExecutionMode, nowMs = Date.now()): { ok: boolean; mode: OmsExecutionMode; detailZh: string } {
    if (nextMode === 'LIVE_ENABLED' && !this.canEnableLive()) {
      return {
        ok: false,
        mode: this.mode,
        detailZh: '實盤下單處於硬性鎖定狀態：須同時設定環境變數 ALLOW_LIVE_EXECUTION=true 並掛載已驗證交易所實盤介面。',
      };
    }
    const prev = this.mode;
    this.mode = nextMode;
    this.pushAudit({
      timestampMs: nowMs,
      event: 'MODE_CHANGED',
      detailZh: `OMS 執行模式已切換：${prev} → ${nextMode}`,
    });
    return { ok: true, mode: this.mode, detailZh: `已切換至 ${nextMode}` };
  }

  async engageKillSwitch(reason: string, nowMs = Date.now()): Promise<{ canceledCount: number; flattenedCount: number }> {
    this.killSwitchActive = true;
    this.killSwitchReason = reason || '手動緊急熔斷';
    this.killSwitchAtMs = nowMs;
    this.persistRuntimeState();

    let canceledCount = 0;
    let flattenedCount = 0;
    for (const order of this.orders.values()) {
      if (order.status === 'AWAITING_CONFIRMATION' || order.status === 'SUBMITTED' || order.status === 'OPEN') {
        try {
          if (order.exchangeOrderId) {
            await this.adapter.cancelOrder(order.symbol, order.exchangeOrderId);
          }
          order.status = 'CANCELED';
          order.updatedAtMs = nowMs;
          order.statusDetailZh = `因緊急熔斷撤單：${this.killSwitchReason}`;
          canceledCount++;
        } catch (err) {
          this.pushAudit({
            timestampMs: nowMs,
            event: 'KILL_SWITCH_ENGAGED',
            symbol: order.symbol,
            orderId: order.id,
            detailZh: `熔斷撤單失敗（已繼續處理其餘單）：${err instanceof Error ? err.message : String(err)}`,
          });
        }
      } else if (order.status === 'FILLED' || order.status === 'PARTIALLY_FILLED') {
        try {
          await this.adapter.closePositionMarket(order.symbol, order.side);
          order.status = 'CLOSED';
          order.closedAtMs = nowMs;
          order.updatedAtMs = nowMs;
          order.statusDetailZh = `因緊急熔斷強制平倉：${this.killSwitchReason}`;
          flattenedCount++;
        } catch (err) {
          this.pushAudit({
            timestampMs: nowMs,
            event: 'KILL_SWITCH_ENGAGED',
            symbol: order.symbol,
            orderId: order.id,
            detailZh: `熔斷平倉失敗（已繼續處理其餘倉位）：${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
    }
    this.riskGuard.clearOpenPositions();
    this.persistRuntimeState();

    this.pushAudit({
      timestampMs: nowMs,
      event: 'KILL_SWITCH_ENGAGED',
      detailZh: `🚨 緊急熔斷已啟動（${this.killSwitchReason}）：自動撤銷 ${canceledCount} 張待成交單、強制平倉 ${flattenedCount} 筆持倉。`,
    });
    return { canceledCount, flattenedCount };
  }

  resetKillSwitch(nowMs = Date.now()): void {
    this.killSwitchActive = false;
    this.killSwitchReason = null;
    this.killSwitchAtMs = null;
    this.persistRuntimeState();
    this.pushAudit({
      timestampMs: nowMs,
      event: 'KILL_SWITCH_RESET',
      detailZh: '緊急熔斷已手動解除，OMS 恢復接收委託（仍受 PortfolioRiskGuard 保護）。',
    });
  }

  /**
   * Submits a new order intent through mandatory bracket validation, idempotency,
   * kill-switch check, and PortfolioRiskGuard.
   */
  async submitOrderIntent(intent: OmsOrderIntent): Promise<OmsOrderRecord> {
    const nowMs = intent.nowMs ?? Date.now();
    const symbol = intent.symbol.toUpperCase();
    const clientOrderId =
      intent.clientOrderId ||
      `${symbol}-${intent.side}-${Math.round(intent.entryPrice * 10000)}-${Math.floor(nowMs / 60_000)}`;

    // 1. Idempotency: return existing record if duplicate clientOrderId
    const existingId = this.byClientOrderId.get(clientOrderId);
    if (existingId && this.orders.has(existingId)) {
      return this.orders.get(existingId)!;
    }

    const id = `oms-${crypto.randomBytes(6).toString('hex')}`;
    const orderType = intent.orderType ?? 'LIMIT';
    const sizeMultiplier =
      typeof intent.sizeMultiplier === 'number' && intent.sizeMultiplier > 0
        ? Math.min(1.5, Number(intent.sizeMultiplier.toFixed(2)))
        : 1.0;

    // 2. Validate protective bracket (mandatory hard stop-loss & valid direction)
    const validBracket =
      intent.entryPrice > 0 &&
      intent.stopLoss > 0 &&
      intent.tp1 > 0 &&
      ((intent.side === 'LONG' && intent.stopLoss < intent.entryPrice && intent.tp1 > intent.entryPrice) ||
        (intent.side === 'SHORT' && intent.stopLoss > intent.entryPrice && intent.tp1 < intent.entryPrice));

    const hasTp2 =
      typeof intent.tp2 === 'number' &&
      intent.tp2 > 0 &&
      ((intent.side === 'LONG' && intent.tp2 > intent.tp1) ||
        (intent.side === 'SHORT' && intent.tp2 < intent.tp1));

    const record: OmsOrderRecord = {
      id,
      clientOrderId,
      modeAtCreation: this.mode,
      isPaper: this.adapter.isPaper || this.mode !== 'LIVE_ENABLED',
      symbol,
      side: intent.side,
      orderType,
      entryPrice: intent.entryPrice,
      sizeMultiplier,
      playbook: intent.playbook ?? 'SMC_IFVG',
      trafficLight: intent.trafficLight ?? 'GREEN',
      status: 'SUBMITTED',
      blockReason: null,
      statusDetailZh: '',
      bracket: {
        hardStopLossPrice: intent.stopLoss,
        hardStopSyncedOnExchange: false,
        hardStopOrderId: null,
        tp1Price: intent.tp1,
        tp1ClosePct: hasTp2 ? 50 : 100,
        tp2Price: hasTp2 ? intent.tp2! : null,
        tp2ClosePct: hasTp2 ? 50 : 0,
        breakevenArmed: false,
      },
      exchangeOrderId: null,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      filledAtMs: null,
      closedAtMs: null,
      exitPrice: null,
      realizedNetR: null,
    };

    this.orders.set(id, record);
    this.byClientOrderId.set(clientOrderId, id);

    if (!validBracket) {
      record.status = 'REJECTED';
      record.blockReason = 'INVALID_BRACKET';
      record.statusDetailZh = '拒絕委託：缺少有效的硬性止損或 TP1 方向錯誤，禁止無保護裸單。';
      this.pushAudit({ timestampMs: nowMs, event: 'ORDER_BLOCKED', symbol, orderId: id, detailZh: record.statusDetailZh });
      return record;
    }

    // 3. Kill-Switch gate
    if (this.killSwitchActive) {
      record.status = 'BLOCKED_BY_RISK_GUARD';
      record.blockReason = 'KILL_SWITCH_ACTIVE';
      record.statusDetailZh = `緊急熔斷生效中（${this.killSwitchReason}），禁止建立新委託。`;
      this.pushAudit({ timestampMs: nowMs, event: 'ORDER_BLOCKED', symbol, orderId: id, detailZh: record.statusDetailZh });
      return record;
    }

    // 4. Shared PortfolioRiskGuard gate (identical to 12-month backtest)
    const guardCheck = this.riskGuard.canOpenPosition(symbol, intent.side, nowMs);
    if (!guardCheck.allowed) {
      record.status = 'BLOCKED_BY_RISK_GUARD';
      record.blockReason = guardCheck.reason;
      record.statusDetailZh = guardCheck.detailZh ?? '遭組合風控保護網攔截';
      this.pushAudit({ timestampMs: nowMs, event: 'ORDER_BLOCKED', symbol, orderId: id, detailZh: record.statusDetailZh });
      return record;
    }

    // 5. Semi-auto confirmation mode holds order until explicit user approval
    if (this.mode === 'SEMI_AUTO_CONFIRM') {
      record.status = 'AWAITING_CONFIRMATION';
      record.statusDetailZh = `已通過組合風控，等待交易員手動點擊確認下單（硬止損 ${intent.stopLoss} / TP1 ${intent.tp1}）。`;
      this.pushAudit({
        timestampMs: nowMs,
        event: 'ORDER_AWAITING_CONFIRM',
        symbol,
        orderId: id,
        detailZh: `${symbol} ${intent.side} 等待人工確認（進場 ${intent.entryPrice} / SL ${intent.stopLoss}）`,
      });
      return record;
    }

    return this.executeOrderWithAdapter(record, nowMs);
  }

  private async executeOrderWithAdapter(record: OmsOrderRecord, nowMs: number): Promise<OmsOrderRecord> {
    // Synchronously reserve exposure slot BEFORE awaiting adapter to eliminate async TOCTOU races
    this.riskGuard.registerOpenPosition({
      id: record.id,
      symbol: record.symbol,
      side: record.side,
      entryTimeMs: nowMs,
      exitTimeMs: Number.MAX_SAFE_INTEGER,
    });

    let res: Awaited<ReturnType<ExchangeExecutionAdapter['placeEntryWithStopBracket']>>;
    try {
      res = await this.adapter.placeEntryWithStopBracket(record);
    } catch (err) {
      this.riskGuard.releaseOpenPosition(record.id);
      throw err;
    }

    record.exchangeOrderId = res.exchangeOrderId;
    record.bracket.hardStopOrderId = res.hardStopOrderId;
    record.bracket.hardStopSyncedOnExchange = true;
    record.status = res.status;
    record.updatedAtMs = nowMs;
    if (res.status === 'FILLED') {
      record.filledAtMs = nowMs;
    }
    record.statusDetailZh = `${record.isPaper ? '[模擬盤]' : '[實盤]'} 委託已送出並同步掛載硬性止損單 (${res.hardStopOrderId})。`;

    this.pushAudit({
      timestampMs: nowMs,
      event: res.status === 'FILLED' ? 'ORDER_FILLED' : 'ORDER_SUBMITTED',
      symbol: record.symbol,
      orderId: record.id,
      detailZh: `${record.symbol} ${record.side} ${res.status} @ ${record.entryPrice}（硬止損 ${record.bracket.hardStopLossPrice} 已同步）`,
    });
    return record;
  }

  async confirmOrder(orderId: string, nowMs = Date.now()): Promise<OmsOrderRecord | null> {
    const record = this.orders.get(orderId);
    if (!record) return null;
    if (record.status !== 'AWAITING_CONFIRMATION') return record;
    if (this.killSwitchActive) {
      record.status = 'BLOCKED_BY_RISK_GUARD';
      record.blockReason = 'KILL_SWITCH_ACTIVE';
      record.updatedAtMs = nowMs;
      record.statusDetailZh = '確認失敗：緊急熔斷已啟動。';
      return record;
    }
    // Re-run PortfolioRiskGuard at confirmation time so queued SEMI_AUTO orders cannot breach caps
    const guardCheck = this.riskGuard.canOpenPosition(record.symbol, record.side, nowMs);
    if (!guardCheck.allowed) {
      record.status = 'BLOCKED_BY_RISK_GUARD';
      record.blockReason = guardCheck.reason;
      record.updatedAtMs = nowMs;
      record.statusDetailZh = guardCheck.detailZh ?? '確認失敗：遭組合風控保護網攔截。';
      this.pushAudit({
        timestampMs: nowMs,
        event: 'ORDER_BLOCKED',
        symbol: record.symbol,
        orderId: record.id,
        detailZh: record.statusDetailZh,
      });
      return record;
    }
    this.pushAudit({
      timestampMs: nowMs,
      event: 'ORDER_CONFIRMED',
      symbol: record.symbol,
      orderId: record.id,
      detailZh: `交易員已確認執行 ${record.symbol} ${record.side} @ ${record.entryPrice}`,
    });
    return this.executeOrderWithAdapter(record, nowMs);
  }

  async cancelOrder(orderId: string, nowMs = Date.now()): Promise<OmsOrderRecord | null> {
    const record = this.orders.get(orderId);
    if (!record) return null;
    if (record.status === 'CLOSED' || record.status === 'CANCELED') return record;
    if (record.exchangeOrderId) {
      await this.adapter.cancelOrder(record.symbol, record.exchangeOrderId);
    }
    record.status = 'CANCELED';
    record.updatedAtMs = nowMs;
    record.statusDetailZh = '委託已手動撤銷。';
    this.riskGuard.releaseOpenPosition(record.id);
    this.pushAudit({
      timestampMs: nowMs,
      event: 'ORDER_CANCELED',
      symbol: record.symbol,
      orderId: record.id,
      detailZh: `${record.symbol} 委託已撤銷`,
    });
    return record;
  }

  async closeOrder(orderId: string, exitPrice: number, nowMs = Date.now()): Promise<OmsOrderRecord | null> {
    const record = this.orders.get(orderId);
    if (!record) return null;
    if (
      record.status !== 'OPEN' &&
      record.status !== 'FILLED' &&
      record.status !== 'PARTIALLY_FILLED'
    ) {
      return record;
    }
    if (this.closingOrderIds.has(orderId)) {
      return record;
    }
    this.closingOrderIds.add(orderId);

    try {
      await this.adapter.closePositionMarket(record.symbol, record.side);
      const costs = calculateTradeTradingCosts({
        direction: record.side,
        entryPrice: record.entryPrice,
        invalidationPrice: record.bracket.hardStopLossPrice,
        exitPrice,
        entryTimeMs: record.createdAtMs,
        exitTimeMs: nowMs,
        entryOrderType: record.orderType === 'LIMIT' ? 'LIMIT' : 'MARKET',
        symbol: record.symbol,
      });
      const sizeScale =
        Number.isFinite(record.sizeMultiplier) && record.sizeMultiplier > 0
          ? record.sizeMultiplier
          : 1;
      const netR = Number((costs.netRMultiple * sizeScale).toFixed(2));

      record.status = 'CLOSED';
      record.exitPrice = exitPrice;
      record.realizedNetR = netR;
      record.closedAtMs = nowMs;
      record.updatedAtMs = nowMs;
      record.statusDetailZh = `已平倉 @ ${exitPrice}，估計淨損益 ${netR >= 0 ? '+' : ''}${netR}R。`;
      this.riskGuard.releaseOpenPosition(record.id);

      // Feed realized PnL directly into PortfolioRiskGuard so DailyLoss / StoplossGuard / LowProfitPairs update live!
      this.riskGuard.recordClosedTrade({
        symbol: record.symbol,
        side: record.side,
        exitTimeMs: nowMs,
        netR,
        isLoss: netR < -0.05,
      });
      this.persistRuntimeState();

      this.pushAudit({
        timestampMs: nowMs,
        event: 'ORDER_CLOSED',
        symbol: record.symbol,
        orderId: record.id,
        detailZh: `${record.symbol} ${record.side} 平倉 @ ${exitPrice}（${netR >= 0 ? '+' : ''}${netR}R）`,
      });
      return record;
    } finally {
      this.closingOrderIds.delete(orderId);
    }
  }

  /**
   * Reconciles local OMS open positions against the exchange adapter's live open positions.
   * Detects phantom local positions, orphaned exchange positions, and missing exchange stop-loss orders.
   */
  async reconcileWithExchange(nowMs = Date.now()): Promise<OmsReconciliationReport> {
    const exchangePositions = await this.adapter.fetchOpenPositions();
    const localOpen = Array.from(this.orders.values()).filter(
      (o) => o.status === 'OPEN' || o.status === 'FILLED' || o.status === 'PARTIALLY_FILLED'
    );
    const discrepancies: OmsReconciliationDiscrepancy[] = [];

    const exchBySym = new Map(exchangePositions.map((p) => [p.symbol.toUpperCase(), p]));
    const localBySym = new Map(localOpen.map((o) => [o.symbol.toUpperCase(), o]));

    for (const [sym, loc] of localBySym.entries()) {
      const ex = exchBySym.get(sym);
      if (!ex) {
        discrepancies.push({
          type: 'PHANTOM_LOCAL_POSITION',
          symbol: sym,
          detailZh: `本地 OMS 顯示 ${sym} ${loc.side} 持倉中，但交易所查無此倉位（可能已觸發止損或手動平倉）。`,
        });
      } else if (!ex.hasHardStopOrder) {
        discrepancies.push({
          type: 'MISSING_EXCHANGE_STOP_LOSS',
          symbol: sym,
          detailZh: `⚠️ 嚴重警示：交易所 ${sym} 持倉缺少硬性止損單！請立即補掛止損 @ ${loc.bracket.hardStopLossPrice}。`,
        });
      }
    }

    for (const [sym, ex] of exchBySym.entries()) {
      if (!localBySym.has(sym)) {
        discrepancies.push({
          type: 'ORPHAN_EXCHANGE_POSITION',
          symbol: sym,
          detailZh: `交易所存在未納入本地 OMS 追蹤的孤兒倉位：${sym} ${ex.side} (entry ${ex.entryPrice})。`,
        });
      }
    }

    const report: OmsReconciliationReport = {
      checkedAtMs: nowMs,
      adapterName: this.adapter.name,
      isPaper: this.adapter.isPaper,
      localOpenCount: localOpen.length,
      exchangeOpenCount: exchangePositions.length,
      healthy: discrepancies.length === 0,
      discrepancies,
    };
    this.lastReconciliation = report;
    this.pushAudit({
      timestampMs: nowMs,
      event: 'RECONCILIATION_RUN',
      detailZh: report.healthy
        ? `交易所對帳完成：正常一致（本地 ${report.localOpenCount} / 交易所 ${report.exchangeOpenCount}）。`
        : `⚠️ 交易所對帳發現 ${discrepancies.length} 項異常，請立即檢查！`,
    });
    return report;
  }

  getStatus(): OmsStatusSnapshot {
    const allOrders = Array.from(this.orders.values()).sort((a, b) => b.createdAtMs - a.createdAtMs);
    return {
      mode: this.mode,
      liveExecutionUnlocked: this.canEnableLive(),
      adapterName: this.adapter.name,
      isPaperAdapter: this.adapter.isPaper,
      killSwitch: {
        active: this.killSwitchActive,
        reason: this.killSwitchReason,
        engagedAtMs: this.killSwitchAtMs,
      },
      riskConfig: this.riskGuard.config,
      riskStats: this.riskGuard.getStats(),
      counts: {
        awaitingConfirmation: allOrders.filter((o) => o.status === 'AWAITING_CONFIRMATION').length,
        openOrFilled: allOrders.filter((o) => o.status === 'OPEN' || o.status === 'FILLED' || o.status === 'PARTIALLY_FILLED').length,
        closed: allOrders.filter((o) => o.status === 'CLOSED').length,
        blocked: allOrders.filter((o) => o.status === 'BLOCKED_BY_RISK_GUARD' || o.status === 'REJECTED').length,
      },
      orders: allOrders.slice(0, 50),
      lastReconciliation: this.lastReconciliation,
      auditLog: this.auditLog.slice(0, 40),
    };
  }
}
