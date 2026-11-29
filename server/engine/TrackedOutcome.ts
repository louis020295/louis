/**
 * One classification for paper-signal stats.
 * Headline stats count tp-v1 only. legacy-atr and no-plan rows stay in the table
 * but do not enter win rate, closed counts, or expectancy.
 */

export function inDefaultPlanStats(planVersion: string | null | undefined): boolean {
  return planVersion === 'tp-v1';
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
  return netR > 0;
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
