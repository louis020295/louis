/**
 * Pure client-side trading fee helper decoupled from server engine modules.
 * Matches server/engine/TradingCostModel.ts default fees (maker 2 bps, taker 5 bps).
 */
export const DEFAULT_MAKER_FEE_BPS = 2;
export const DEFAULT_TAKER_FEE_BPS = 5;

export function formalRoundTripFeePct(
  entryOrderType: 'LIMIT' | 'MARKET' = 'LIMIT',
  exitIsLimitFill = true,
  makerFeeBps = DEFAULT_MAKER_FEE_BPS,
  takerFeeBps = DEFAULT_TAKER_FEE_BPS
): number {
  const entryBps = entryOrderType === 'LIMIT' ? makerFeeBps : takerFeeBps;
  const exitBps = exitIsLimitFill ? makerFeeBps : takerFeeBps;
  return Number((((entryBps + exitBps) / 10_000) * 100).toFixed(4));
}
