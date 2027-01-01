/**
 * Pure, deterministic Portfolio Risk & Freqtrade-style Protections Engine.
 * Designed to be shared verbatim between multi-symbol chronological backtesting
 * and future live/paper OMS order execution (100% backtest-to-live parity).
 */

export interface PortfolioRiskConfig {
  /** Maximum simultaneous open positions across the entire portfolio. Default: 4 */
  maxConcurrentPositions: number;
  /** Maximum simultaneous open positions on the same side (LONG or SHORT). Default: 3 */
  maxSameSidePositions: number;
  /** Stop opening new trades for the rest of the UTC day if realized daily net R <= this negative threshold. Default: -3.0 */
  dailyLossLimitR: number;
  /** Freqtrade StoplossGuard: number of losing trades within lookback window that triggers global cooldown. Default: 4 */
  stoplossGuardCount: number;
  /** Lookback window (hours) for global StoplossGuard. Default: 24 */
  stoplossGuardLookbackHours: number;
  /** Global cooldown duration (hours) when StoplossGuard trips. Default: 4 */
  stoplossGuardCooldownHours: number;
  /** Freqtrade LowProfitPairs: rolling window of recent closed trades per symbol. Default: 6 */
  lowProfitPairWindowTrades: number;
  /** Lock a symbol if its rolling window net R <= this threshold. Default: -3.0 */
  lowProfitPairMinNetR: number;
  /** Lock duration (hours) for a tripped LowProfitPair before automatic re-entry eligibility. Default: 72 */
  lowProfitPairLockHours: number;
  /** Per-symbol cooldown (hours) immediately after a losing stop-out on that symbol. Default: 2 */
  pairLossCooldownHours: number;
}

export const DEFAULT_PORTFOLIO_RISK_CONFIG: PortfolioRiskConfig = {
  maxConcurrentPositions: 4,
  maxSameSidePositions: 3,
  dailyLossLimitR: -3.0,
  stoplossGuardCount: 4,
  stoplossGuardLookbackHours: 24,
  stoplossGuardCooldownHours: 4,
  lowProfitPairWindowTrades: 6,
  lowProfitPairMinNetR: -3.0,
  lowProfitPairLockHours: 72,
  pairLossCooldownHours: 2,
};

export type RiskGuardBlockReason =
  | 'MAX_CONCURRENT_POSITIONS'
  | 'MAX_SAME_SIDE_POSITIONS'
  | 'SYMBOL_ALREADY_OPEN'
  | 'DAILY_LOSS_LIMIT'
  | 'STOPLOSS_GUARD_COOLDOWN'
  | 'LOW_PROFIT_PAIR_LOCKED'
  | 'PAIR_LOSS_COOLDOWN';

export interface RiskGuardDecision {
  allowed: boolean;
  reason: RiskGuardBlockReason | null;
  detailZh: string | null;
}

export interface ActivePositionRecord {
  id: string;
  symbol: string;
  side: 'LONG' | 'SHORT';
  entryTimeMs: number;
  exitTimeMs: number;
}

export interface ClosedTradeRecord {
  symbol: string;
  side: 'LONG' | 'SHORT';
  exitTimeMs: number;
  netR: number;
  isLoss: boolean;
}

export interface PortfolioRiskGuardStats {
  totalChecked: number;
  totalAllowed: number;
  totalBlocked: number;
  blockedByReason: Record<RiskGuardBlockReason, number>;
  lockedPairsCount: number;
}

function utcDayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

const HOUR_MS = 3_600_000;

/**
 * Stateful, clock-driven portfolio risk guard.
 * Never reads Date.now() internally — all checks use explicit event timestamps
 * so historical chronological simulation and live execution behave identically.
 */
export class PortfolioRiskGuard {
  readonly config: PortfolioRiskConfig;
  private activePositions: ActivePositionRecord[] = [];
  private closedHistory: ClosedTradeRecord[] = [];
  private symbolHistory = new Map<string, ClosedTradeRecord[]>();
  private dailyNetR = new Map<string, number>();
  private globalCooldownUntilMs = 0;
  private pairLockUntilMs = new Map<string, number>();
  private pairLossCooldownUntilMs = new Map<string, number>();
  private stats: PortfolioRiskGuardStats = {
    totalChecked: 0,
    totalAllowed: 0,
    totalBlocked: 0,
    blockedByReason: {
      MAX_CONCURRENT_POSITIONS: 0,
      MAX_SAME_SIDE_POSITIONS: 0,
      SYMBOL_ALREADY_OPEN: 0,
      DAILY_LOSS_LIMIT: 0,
      STOPLOSS_GUARD_COOLDOWN: 0,
      LOW_PROFIT_PAIR_LOCKED: 0,
      PAIR_LOSS_COOLDOWN: 0,
    },
    lockedPairsCount: 0,
  };

  constructor(config?: Partial<PortfolioRiskConfig>) {
    this.config = { ...DEFAULT_PORTFOLIO_RISK_CONFIG, ...(config ?? {}) };
  }

  /** Removes any positions whose exitTimeMs <= nowMs (for chronological replay). */
  pruneClosedPositions(nowMs: number): void {
    this.activePositions = this.activePositions.filter((p) => p.exitTimeMs > nowMs);
  }

  /** Records a newly opened/filled position. */
  registerOpenPosition(pos: ActivePositionRecord): void {
    this.activePositions.push(pos);
  }

  /** Immediately releases an open position slot on close/cancel (used by live/paper OMS). */
  releaseOpenPosition(id: string): void {
    this.activePositions = this.activePositions.filter((p) => p.id !== id);
  }

  /** Releases all open position slots (used by emergency kill-switch flatten). */
  clearOpenPositions(): void {
    this.activePositions = [];
  }

  /** Records a realized trade close and updates daily PnL, StoplossGuard, and LowProfitPairs locks. */
  recordClosedTrade(trade: ClosedTradeRecord): void {
    this.closedHistory.push(trade);

    // 1. Update UTC daily PnL
    const day = utcDayKey(trade.exitTimeMs);
    this.dailyNetR.set(day, (this.dailyNetR.get(day) ?? 0) + trade.netR);

    // 2. Per-symbol history & Pair Loss Cooldown + LowProfitPairs lock
    const list = this.symbolHistory.get(trade.symbol) ?? [];
    list.push(trade);
    this.symbolHistory.set(trade.symbol, list);

    if (trade.isLoss && this.config.pairLossCooldownHours > 0) {
      const until = trade.exitTimeMs + this.config.pairLossCooldownHours * HOUR_MS;
      const prev = this.pairLossCooldownUntilMs.get(trade.symbol) ?? 0;
      if (until > prev) this.pairLossCooldownUntilMs.set(trade.symbol, until);
    }

    const winN = this.config.lowProfitPairWindowTrades;
    if (winN > 0 && list.length >= winN) {
      const recent = list.slice(-winN);
      const sumR = recent.reduce((acc, r) => acc + r.netR, 0);
      if (sumR <= this.config.lowProfitPairMinNetR) {
        const lockUntil = trade.exitTimeMs + this.config.lowProfitPairLockHours * HOUR_MS;
        const prev = this.pairLockUntilMs.get(trade.symbol) ?? 0;
        if (lockUntil > prev) {
          this.pairLockUntilMs.set(trade.symbol, lockUntil);
          this.stats.lockedPairsCount++;
        }
      }
    }

    // 3. Global StoplossGuard
    if (trade.isLoss && this.config.stoplossGuardCount > 0) {
      const cutoff = trade.exitTimeMs - this.config.stoplossGuardLookbackHours * HOUR_MS;
      const recentLosses = this.closedHistory.filter(
        (c) => c.isLoss && c.exitTimeMs >= cutoff && c.exitTimeMs <= trade.exitTimeMs
      );
      if (recentLosses.length >= this.config.stoplossGuardCount) {
        const cooldownUntil = trade.exitTimeMs + this.config.stoplossGuardCooldownHours * HOUR_MS;
        if (cooldownUntil > this.globalCooldownUntilMs) {
          this.globalCooldownUntilMs = cooldownUntil;
        }
      }
    }
  }

  /** Evaluates whether a new position on `symbol` in `side` is permitted at `nowMs`. */
  canOpenPosition(symbol: string, side: 'LONG' | 'SHORT', nowMs: number): RiskGuardDecision {
    this.stats.totalChecked++;
    this.pruneClosedPositions(nowMs);

    const block = (reason: RiskGuardBlockReason, detailZh: string): RiskGuardDecision => {
      this.stats.totalBlocked++;
      this.stats.blockedByReason[reason]++;
      return { allowed: false, reason, detailZh };
    };

    if (this.activePositions.some((p) => p.symbol === symbol)) {
      return block('SYMBOL_ALREADY_OPEN', `${symbol} 已有進行中持倉，禁止同幣重複開倉`);
    }

    if (this.activePositions.length >= this.config.maxConcurrentPositions) {
      return block(
        'MAX_CONCURRENT_POSITIONS',
        `同時持倉已達上限 (${this.config.maxConcurrentPositions} 筆)，暫停新開倉以控管組合風險`
      );
    }

    const sameSideCount = this.activePositions.filter((p) => p.side === side).length;
    if (sameSideCount >= this.config.maxSameSidePositions) {
      return block(
        'MAX_SAME_SIDE_POSITIONS',
        `同方向 (${side}) 持倉已達上限 (${this.config.maxSameSidePositions} 筆)，避免相關性暴跌連環掃損`
      );
    }

    const dayR = this.dailyNetR.get(utcDayKey(nowMs)) ?? 0;
    if (dayR <= this.config.dailyLossLimitR) {
      return block(
        'DAILY_LOSS_LIMIT',
        `當日已實現淨損益 ${dayR.toFixed(2)}R 觸及單日熔斷線 (${this.config.dailyLossLimitR}R)，當日停機`
      );
    }

    if (nowMs < this.globalCooldownUntilMs) {
      return block(
        'STOPLOSS_GUARD_COOLDOWN',
        `觸發全帳戶連續止損冷卻保護 (StoplossGuard)，暫停開倉至冷卻結束`
      );
    }

    const lockUntil = this.pairLockUntilMs.get(symbol) ?? 0;
    if (nowMs < lockUntil) {
      return block(
        'LOW_PROFIT_PAIR_LOCKED',
        `${symbol} 近期滾動表現低於保護門檻 (LowProfitPairs)，自動鎖倉避開高雜訊期`
      );
    }

    const lossCdUntil = this.pairLossCooldownUntilMs.get(symbol) ?? 0;
    if (nowMs < lossCdUntil) {
      return block(
        'PAIR_LOSS_COOLDOWN',
        `${symbol} 剛觸發止損，處於單幣冷卻期防止報復性重複進場`
      );
    }

    this.stats.totalAllowed++;
    return { allowed: true, reason: null, detailZh: null };
  }

  getStats(): PortfolioRiskGuardStats {
    return {
      ...this.stats,
      blockedByReason: { ...this.stats.blockedByReason },
    };
  }

  exportDailyNetR(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [day, val] of this.dailyNetR.entries()) {
      if (Number.isFinite(val)) {
        out[day] = Number(val.toFixed(4));
      }
    }
    return out;
  }

  restoreDailyNetR(map: Record<string, number> | null | undefined): void {
    if (!map || typeof map !== 'object') return;
    for (const [day, val] of Object.entries(map)) {
      if (typeof val === 'number' && Number.isFinite(val)) {
        this.dailyNetR.set(day, val);
      }
    }
  }
}
