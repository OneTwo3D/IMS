// Pure and dependency-free on purpose: the sync dialog (a client component) imports it.

/**
 * The most ledger FETCHES (GETs) one bulk retry click may spend. Xero allows 60 calls a minute per tenant (IMS's own budget stops at 55 and
 * other traffic shares it). A probe usually costs one fetch but a credit-note allocation probe can cost many, so fetches are counted, not
 * documents; the check happens before each probe, so the last probe may overshoot.
 */
export const MAX_LEDGER_FETCHES_PER_RETRY = 40

export function notAttemptedMessage(count: number): string {
  return `${count} failed row${count === 1 ? ' was' : 's were'} not attempted: to check ${count === 1 ? 'it' : 'them'} against the ledger and re-queue what is safe, run Retry All again.`
}

/** Rows that are failed now but were not, at that attempt, part of what the operator confirmed for a bulk retry. */
export function changedSinceConfirmedMessage(changed: number): string {
  return `${changed} row(s) failed after you confirmed and were left failed. Reload the sync log to review them.`
}
