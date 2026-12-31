/**
 * WHEN A STOCK VALUE, COST OF GOODS OR STOCK IN TRANSIT COMPARISON COULD NOT RUN, SAY SO (silence reads as "in order"), but only where the
 * comparison is expected: IMS has a connected accounting connector and is posting to it.
 */
import { getAccountingSettingsFor, getActiveAccountingConnectorInfo, isAccountingConnectorConnected } from '@/lib/accounting'
import { xeroProducerSeamVerdict } from '@/lib/domain/accounting/xero-producer-seam'
import { LEDGER_NOT_COMPARED_CODES, ledgerNotComparedSentence, type LedgerComparisonName } from '@/lib/domain/nightly-check/ledger-not-compared'
import type { AccountingInvariantFinding } from './invariants'

/** False: no connector, not connected, sync switched off, or Xero writes held (IMS does not post yet, so there is nothing to compare). */
export async function isLedgerComparisonExpected(now: Date = new Date()): Promise<boolean> {
  const connector = (await getActiveAccountingConnectorInfo())?.id
  if (!connector) return false
  if (!(await isAccountingConnectorConnected(connector))) return false
  if (!(await getAccountingSettingsFor(connector)).syncEnabled) return false
  const today = now.toISOString().slice(0, 10)
  return xeroProducerSeamVerdict({ connector, type: 'DAILY_BATCH_INVENTORY_ALLOC', payload: { date: today }, now }).kind !== 'shadow'
}

/**
 * One finding per comparison that did not run. INFO on purpose: the go-live gate and the reconciliation pack ask for every warning to be
 * accepted in writing, and this finding must not change their verdict. The nightly check still lists it and notifies it.
 */
export async function ledgerComparisonNotRunFindings(
  results: ReadonlyArray<readonly [LedgerComparisonName, { available: true } | { available: false; reason: string }]>,
): Promise<AccountingInvariantFinding[]> {
  const notRun = results.flatMap(([name, result]) => (result.available ? [] : [{ code: LEDGER_NOT_COMPARED_CODES[name], reason: result.reason }]))
  if (notRun.length === 0 || !(await isLedgerComparisonExpected())) return []
  return notRun.map(({ code, reason }) => ({ severity: 'info', code, message: ledgerNotComparedSentence(code, reason), details: { reason } }))
}

/**
 * The Allocated Inventory check has its own "could not run" finding, a WARNING that the report always carries: the go-live gate, the preflight and
 * the reconciliation pack read the report. Only the NIGHTLY CHECK leaves it off its list and its notification where no comparison is expected.
 * If that question cannot be answered, the finding stays.
 */
export async function findingsForNightlyCheck<T extends { code: string }>(findings: T[], now: Date): Promise<T[]> {
  const unavailable = (finding: T) => finding.code === 'allocated_inventory_check_unavailable'
  if (!findings.some(unavailable) || (await isLedgerComparisonExpected(now).catch(() => true))) return findings
  return findings.filter((finding) => !unavailable(finding))
}
