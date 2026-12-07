/**
 * One classification for paper-signal stats.
 * Headline stats count tp-v1 only. legacy-atr and no-plan rows stay in the table
 * but do not enter win rate, closed counts, or expectancy.
 */

import type { PaperLedgerEntry } from '../../src/types/market.ts';

export function inDefaultPlanStats(planVersion: string | null | undefined): boolean {
  return planVersion === 'tp-v1';
}

/** |net R| inside the band is FLAT. The default band matches the trade-plan preset. */
export function classifyNetR(
  netR: number,
  flatBandR = 0.05
): 'WIN' | 'LOSS' | 'FLAT' {
  if (!Number.isFinite(netR)) return 'FLAT';
  if (netR > flatBandR) return 'WIN';
  if (netR < -flatBandR) return 'LOSS';
  return 'FLAT';
}

/**
 * Ledger headline outcome. Uses net R (falling back to gross) and the fill.
 * An unfilled close is not a win, loss, or flat.
 */
export function ledgerOutcome(
  entry: Pick<PaperLedgerEntry, 'status' | 'fillStatus' | 'netPnlR' | 'pnlR'>,
  flatBandR = 0.05
): 'WIN' | 'LOSS' | 'FLAT' | 'UNFILLED' | 'OPEN' {
  if (entry.status === 'OPEN') return 'OPEN';
  if (entry.status === 'CLOSED_EXPIRED' || entry.fillStatus === 'WAITING_LIMIT') {
    return 'UNFILLED';
  }
  const net =
    entry.netPnlR != null && Number.isFinite(entry.netPnlR)
      ? entry.netPnlR
      : entry.pnlR;
  return classifyNetR(net, flatBandR);
}

export function isPendingTrackedStatus(status: string | null | undefined): boolean {
  return (
    status === 'CREATED' ||
    status === 'PLANNED' ||
    status === 'PENDING_NEXT_ENTRY' ||
    status === 'PENDING_FILL'
  );
}

export function isOpenTrackedPosition(status: string | null | undefined): boolean {
  return status === 'PAPER_OPENED' || status === 'OPEN';
}

export function isWinningTrackedOutcome(
  status: string | null | undefined,
  netR?: number | null
): boolean {
  if (status !== 'PAPER_CLOSED_WIN' && status !== 'CLOSED_WIN') return false;
  if (netR == null || !Number.isFinite(netR)) return true;
  return classifyNetR(netR) === 'WIN';
}

export function isLosingTrackedOutcome(status: string | null | undefined): boolean {
  return status === 'PAPER_CLOSED_LOSS' || status === 'CLOSED_LOSS';
}

export function isFlatTrackedOutcome(status: string | null | undefined): boolean {
  return status === 'BREAKEVEN' || status === 'FLAT' || status === 'PAPER_EXPIRED';
}

export function isClosedTrackedOutcome(status: string | null | undefined): boolean {
  return (
    isWinningTrackedOutcome(status) ||
    isLosingTrackedOutcome(status) ||
    isFlatTrackedOutcome(status)
  );
}

export function isOpenedTrackedOutcome(status: string | null | undefined): boolean {
  return isOpenTrackedPosition(status) || isClosedTrackedOutcome(status);
}

/** Statuses the monitor must keep settling. Terminal closes are excluded. */
export const SETTLEMENT_TRACKED_STATUSES = [
  'CREATED',
  'PENDING_NEXT_ENTRY',
  'PAPER_OPENED',
  'PLANNED',
  'PENDING_FILL',
  'OPEN',
] as const;
