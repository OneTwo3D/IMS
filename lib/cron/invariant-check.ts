import { createHash, randomUUID } from 'node:crypto'

import { logActivity } from '@/lib/activity-log'
import type { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { getActiveAccountingConnectorInfo } from '@/lib/accounting'
import { getBaseCurrencyCode } from '@/lib/base-currency'
import { INVARIANT_WARNING_BASELINE_LOCK_KEY } from '@/lib/db/advisory-locks'
import {
  runAccountingInvariantReport,
  type AccountingInvariantFinding,
  type AccountingInvariantReport,
} from '@/lib/domain/accounting/invariants'
import {
  runInventoryInvariantReport,
  type InventoryInvariantFinding,
  type InventoryInvariantReport,
} from '@/lib/domain/inventory/invariants'
import {
  runRefundStatusReconciliationReport,
  type RefundStatusReconciliationFinding,
  type RefundStatusReconciliationReport,
} from '@/lib/domain/sales/refund-status-reconciliation'
import { xeroProducerSeamVerdict } from '@/lib/domain/accounting/xero-producer-seam'
import {
  NIGHTLY_CHECK_LIST_LIMIT,
  NIGHTLY_CHECK_PATH,
  NIGHTLY_CHECK_RESULT_SETTING,
  type NightlyCheckResult,
} from '@/lib/domain/nightly-check/result'
import { findingsForNightlyCheck, xeroConnectionMissingFindings } from '@/lib/domain/accounting/ledger-comparison-not-run'
import {
  DOMAIN_TEXT,
  HELD_EXPLANATION,
  isNotCheckedCode,
  PROBLEM_TEXT,
  UNKNOWN_PROBLEM_TEXT,
  WARNING_TEXT,
  xeroComparisonOf,
  xeroComparisonSentence,
  type XeroComparison,
} from '@/lib/domain/nightly-check/words'
import { isLedgerNotComparedCode, ledgerNotComparedSentence, XERO_CONNECTION_MISSING_CODE, XERO_CONNECTION_MISSING_SENTENCE } from '@/lib/domain/nightly-check/ledger-not-compared'
import { notify } from '@/lib/notifications'

const CRITICAL_FINDINGS_HASH_SETTING = 'cron_invariant_check_critical_findings_hash'
const NOTIFIABLE_WARNING_COUNTS_SETTING = 'cron_invariant_check_notifiable_warning_counts'

/**
 * The WARNING-level findings an admin is told about, in addition to every critical one. Short on purpose: each is a
 * standing state that needs an operator's decision, not a drift that tidies itself, so a notification is actionable.
 *
 *  - stock_cost_layer_quantity_mismatch: on-hand above the remaining FIFO layers (unlayered stock; understates
 *    valuation and mis-costs a later consumption).
 *  - transfer_stranded_in_transit: goods dispatched and not received within the stranded window.
 *  - accounting_sync_failed: a posting that failed and is held in the backlog.
 *  - refund_missing_credit_note_sync / refund_missing_reversal_sync: refund money not yet mirrored in the ledger.
 *  - refund_reversal_record_undecidable: a refund that still owes accounting and must be decided by hand.
 *  - refund_return_stock_not_booked: a released refund whose returned goods never reached stock.
 *  - return_in_transit_overdue / return_in_transit_check_failed: a refund's returned goods still in transit past the alert age (30 days by default), or the check itself failed.
 *  - allocated_inventory_*: the Allocated Inventory cost spread on shipped orders, a comparison that could not be made, or a check that failed.
 *    A level difference (and a foreign posting while the producer hold stands) is a warning until the operator UI lands, then critical; it notifies here meanwhile.
 *
 * A comparison with the ledger that could not run (isLedgerNotComparedCode) is counted here too, although it is INFO (see
 * ledger-comparison-not-run.ts), and is told in its own sentence instead of a count. So is a missing Xero connection (XERO_CONNECTION_MISSING_CODE). allocated_inventory_check_unavailable is listed and
 * notified only where a comparison is expected, although the report always carries it.
 *
 * Notification is on CHANGE only: a code that newly appears or whose count rises. See notifiableWarningIncreases.
 */
export const NOTIFIABLE_WARNING_CODES: readonly string[] = [
  'stock_cost_layer_quantity_mismatch',
  'transfer_stranded_in_transit',
  'return_in_transit_overdue',
  'return_in_transit_check_failed',
  'accounting_sync_failed',
  'refund_missing_credit_note_sync',
  'refund_missing_reversal_sync',
  'refund_reversal_record_undecidable',
  'refund_return_stock_not_booked',
  'allocated_inventory_shipped_order_residue',
  'allocated_inventory_comparison_withheld',
  'allocated_inventory_level_difference',
  'allocated_inventory_foreign_posting_while_held',
  'allocated_inventory_check_unavailable',
  'allocated_inventory_check_failed',
  'allocated_inventory_residue_check_failed',
]

export type NotifiableWarningCounts = Record<string, number>

/** The findings a report appends when it stopped at its row cap: the list is then INCOMPLETE and says nothing about absence. */
export const REPORT_TRUNCATION_CODES: readonly string[] = [
  'invariant_report_truncated',
  'refund_status_reconciliation_row_cap_reached',
]

export function reportsWereTruncated(findings: ReadonlyArray<{ code: string }>): boolean {
  return findings.some((finding) => REPORT_TRUNCATION_CODES.includes(finding.code))
}

/** The INFO findings that are notified, each in its own sentence instead of a count. */
function hasOwnSentence(code: string): boolean {
  return isLedgerNotComparedCode(code) || code === XERO_CONNECTION_MISSING_CODE
}

export function countNotifiableWarnings(
  findings: ReadonlyArray<{ severity: string; code: string }>,
): NotifiableWarningCounts {
  const counts: NotifiableWarningCounts = {}
  for (const finding of findings) {
    const notCompared = finding.severity === 'info' && hasOwnSentence(finding.code)
    if (!notCompared && (finding.severity !== 'warning' || !NOTIFIABLE_WARNING_CODES.includes(finding.code))) continue
    counts[finding.code] = (counts[finding.code] ?? 0) + 1
  }
  return counts
}

/** Why each comparison with the ledger did not run, by finding code. */
export function ledgerNotComparedReasons(findings: ReadonlyArray<{ code: string; details?: unknown }>): Record<string, string> {
  const reasons: Record<string, string> = {}
  for (const finding of findings) {
    if (!isLedgerNotComparedCode(finding.code)) continue
    const reason = (finding.details as { reason?: unknown } | null | undefined)?.reason
    reasons[finding.code] = typeof reason === 'string' ? reason : ''
  }
  return reasons
}

/** The codes whose count is above the previous run's (a code absent before counts as zero). Falling counts are not news. */
export function notifiableWarningIncreases(
  previous: NotifiableWarningCounts,
  current: NotifiableWarningCounts,
): Array<{ code: string; previous: number; current: number }> {
  return Object.entries(current)
    .filter(([code, count]) => count > (previous[code] ?? 0))
    .map(([code, count]) => ({ code, previous: previous[code] ?? 0, current: count }))
    .sort((a, b) => a.code.localeCompare(b.code))
}

type WarningBaseline = { counts: NotifiableWarningCounts; checkedAt: string; truncated?: boolean }

function parseWarningBaseline(raw: string | null | undefined): WarningBaseline | null {
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const { counts, checkedAt, truncated } = parsed as { counts?: unknown; checkedAt?: unknown; truncated?: unknown }
    if (typeof checkedAt !== 'string' || !counts || typeof counts !== 'object' || Array.isArray(counts)) return null
    const clean: NotifiableWarningCounts = {}
    for (const [code, value] of Object.entries(counts)) {
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) clean[code] = value
    }
    return { counts: clean, checkedAt, ...(truncated === true ? { truncated: true } : {}) }
  } catch {
    return null
  }
}

export type WarningBaselineOutcome = {
  /** False when a NEWER run's baseline was already stored (this run stood down) or the alert had nobody to go to. Nothing was written. */
  applied: boolean
  /** True when an alert was due but no active admin exists: the baseline was RETAINED so the alert is still due, and the caller logs it. */
  undeliverable?: boolean
  increases: Array<{ code: string; previous: number; current: number }>
}

export type WarningBaselineTx = Pick<Prisma.TransactionClient, 'setting' | 'user' | 'notification' | '$executeRaw'>

/**
 * Move the named-warning baseline AND tell the admins, in ONE transaction. The notification rows are inserted with the
 * transaction's own client (notify() swallows a failed insert and would let the baseline advance over an alert nobody
 * received); if any insert fails the whole step rolls back, the baseline stays where it was, and the next run sees the
 * same increase and tries again. A transaction-scoped advisory lock serialises the step, and the stored baseline carries
 * the START time of the run that wrote it, so an older run that finishes late stands down instead of overwriting a
 * newer baseline.
 */
async function activeAdminIds(tx: WarningBaselineTx): Promise<string[]> {
  return (await tx.user.findMany({ where: { role: 'ADMIN', active: true }, select: { id: true } })).map((admin) => admin.id)
}

async function writeBaseline(tx: WarningBaselineTx, baseline: WarningBaseline): Promise<void> {
  const value = JSON.stringify(baseline satisfies WarningBaseline)
  await tx.setting.upsert({
    where: { key: NOTIFIABLE_WARNING_COUNTS_SETTING },
    create: { key: NOTIFIABLE_WARNING_COUNTS_SETTING, value },
    update: { value },
  })
}

export async function commitWarningBaselineInTx(
  tx: WarningBaselineTx,
  input: { counts: NotifiableWarningCounts; checkedAt: string; runId: string; truncated?: boolean; notComparedReasons?: Record<string, string> },
): Promise<WarningBaselineOutcome> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${INVARIANT_WARNING_BASELINE_LOCK_KEY})`
  const row = await tx.setting.findUnique({ where: { key: NOTIFIABLE_WARNING_COUNTS_SETTING }, select: { value: true } })
  const baseline = parseWarningBaseline(row?.value)
  if (baseline && baseline.checkedAt > input.checkedAt) return { applied: false, increases: [] }
  // A report that stopped at its row cap lists only the first findings, so a count taken from it is a floor, not a count: a code
  // missing from it is not "cleared" and a code in it is not "newly appeared". The counts are NOT moved. Admins are told ONCE
  // that the named warnings were not evaluated (the flag below dedups it), and the next complete run compares against the
  // counts kept here.
  if (input.truncated === true) {
    if (baseline?.truncated === true) {
      // Already told: only the run time moves.
      await writeBaseline(tx, { counts: baseline.counts, checkedAt: input.checkedAt, truncated: true })
      return { applied: true, increases: [] }
    }
    const admins = await activeAdminIds(tx)
    // Admin-scoped, never a broadcast: with nobody to tell, retain the baseline (so the notice is still due) and say so.
    if (admins.length === 0) return { applied: false, undeliverable: true, increases: [] }
    await writeBaseline(tx, { counts: baseline?.counts ?? {}, checkedAt: input.checkedAt, truncated: true })
    for (const userId of admins) {
      await tx.notification.create({
        data: {
          userId,
          type: 'warning',
          title: 'Nightly check could not look at everything',
          message: 'There were too many problems to list them all, so new warnings were not checked. Fix the listed problems first, or ask an administrator to raise the limit on how many are listed.',
          actionUrl: NIGHTLY_CHECK_PATH,
        },
      })
    }
    return { applied: true, increases: [] }
  }
  const increases = notifiableWarningIncreases(baseline?.counts ?? {}, input.counts)
  if (increases.length === 0) {
    await writeBaseline(tx, { counts: input.counts, checkedAt: input.checkedAt })
    return { applied: true, increases }
  }
  const admins = await activeAdminIds(tx)
  // Admin-scoped, never a broadcast (a null-user notification is visible to every user). With no active admin the baseline is
  // RETAINED, so the rise is still news on the next run that has someone to tell, and the caller logs an ERROR.
  if (admins.length === 0) return { applied: false, undeliverable: true, increases }
  await writeBaseline(tx, { counts: input.counts, checkedAt: input.checkedAt })
  const message = increases
    .map((entry) => (entry.code === XERO_CONNECTION_MISSING_CODE
      ? XERO_CONNECTION_MISSING_SENTENCE
      : isLedgerNotComparedCode(entry.code)
      ? ledgerNotComparedSentence(entry.code, input.notComparedReasons?.[entry.code] ?? '')
      : `${WARNING_TEXT[entry.code] ?? UNKNOWN_PROBLEM_TEXT}: ${entry.current} (was ${entry.previous}).`))
    .join(' ')
  const title = increases.every((entry) => entry.code === XERO_CONNECTION_MISSING_CODE)
    ? 'Nightly check: Xero is not connected'
    : increases.every((entry) => hasOwnSentence(entry.code)) ? 'Nightly check: not compared with Xero' : 'Nightly check: new warnings'
  for (const userId of admins) {
    await tx.notification.create({
      data: { userId, type: 'warning', title, message, actionUrl: NIGHTLY_CHECK_PATH },
    })
  }
  return { applied: true, increases }
}

async function commitWarningBaseline(input: Parameters<typeof commitWarningBaselineInTx>[1]): Promise<WarningBaselineOutcome> {
  return db.$transaction((tx) => commitWarningBaselineInTx(tx, input))
}

const DEFAULT_INVENTORY_INVARIANT_PAGE_SIZE = 500
const DEFAULT_INVENTORY_INVARIANT_MAX_FINDINGS = 5000
const DEFAULT_STOCK_MOVEMENT_LOOKBACK_DAYS = 90

function positiveIntEnv(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function inventoryInvariantPageSize(): number {
  return positiveIntEnv('INVARIANT_CHECK_PAGE_SIZE', DEFAULT_INVENTORY_INVARIANT_PAGE_SIZE)
}

function inventoryInvariantMaxFindings(): number {
  return positiveIntEnv('INVARIANT_CHECK_MAX_FINDINGS', DEFAULT_INVENTORY_INVARIANT_MAX_FINDINGS)
}

function stockMovementLookbackDays(): number {
  return positiveIntEnv('INVARIANT_CHECK_STOCK_MOVEMENT_LOOKBACK_DAYS', DEFAULT_STOCK_MOVEMENT_LOOKBACK_DAYS)
}

type InvariantDomain = 'inventory' | 'accounting' | 'sales'

type InvariantReportSummary = {
  total: number
  info: number
  warning: number
  critical: number
}

export type ScheduledInvariantCriticalFinding = {
  domain: InvariantDomain
  code: string
  message: string
  details: unknown
  productId?: string
  warehouseId?: string
  orderId?: string
  shipmentId?: string
  refundId?: string
  syncLogId?: string
}

export type ScheduledInvariantCheckResult = {
  runId: string
  checkedAt: string
  status: 'completed' | 'partial_failure' | 'failed'
  summary: {
    total: InvariantReportSummary
    inventory: InvariantReportSummary
    accounting: InvariantReportSummary
    sales: InvariantReportSummary
  }
  errors: Array<{
    domain: InvariantDomain
    message: string
  }>
  criticalFindings: ScheduledInvariantCriticalFinding[]
  reports: {
    inventory: InventoryInvariantReport | null
    accounting: AccountingInvariantReport | null
    sales: RefundStatusReconciliationReport | null
  }
}

type ScheduledInvariantCheckDependencies = {
  createRunId?: () => string
  now?: () => Date
  runInventoryReport?: () => Promise<InventoryInvariantReport>
  runAccountingReport?: () => Promise<AccountingInvariantReport>
  runSalesReport?: () => Promise<RefundStatusReconciliationReport>
  writeActivityLog?: typeof logActivity
  notifyAdmins?: (params: Omit<Parameters<typeof notify>[0], 'userId'>) => Promise<void>
  getPreviousCriticalFindingsHash?: () => Promise<string | null>
  setCriticalFindingsHash?: (hash: string | null) => Promise<void>
  commitWarningBaseline?: typeof commitWarningBaseline
  /** Raise the lost store-credit allocation Exceptions rows (a WRITE). Only the cron route passes true; the readiness gate and the preflight are read only and leave it off. */
  raiseStoreCreditRows?: boolean
  /** Store the Allocated Inventory level comparison on its open item (a WRITE). Only the cron route passes true; the gate and the preflight stay read only. */
  recordAllocatedLevel?: boolean
  /** Test seam for the writer above. */
  raiseLostStoreCreditAllocations?: () => Promise<unknown>
  /** Keep the result for the list on the Sync Exceptions page (a WRITE). Only the cron route passes true. */
  recordLatestResult?: boolean
  /** Test seam for the writer above. */
  writeLatestResult?: (result: NightlyCheckResult) => Promise<void>
  /** Test seam: are Xero writes held for a comparison of the balance of this date? */
  xeroComparisonsHeld?: (balanceDate: string | null) => Promise<boolean>
  getCurrencyCode?: () => Promise<string>
}

const EMPTY_SUMMARY: InvariantReportSummary = {
  total: 0,
  info: 0,
  warning: 0,
  critical: 0,
}

function addSummary(
  left: InvariantReportSummary,
  right: InvariantReportSummary,
): InvariantReportSummary {
  return {
    total: left.total + right.total,
    info: left.info + right.info,
    warning: left.warning + right.warning,
    critical: left.critical + right.critical,
  }
}

function toCriticalFinding(
  domain: 'inventory',
  finding: InventoryInvariantFinding,
): ScheduledInvariantCriticalFinding
function toCriticalFinding(
  domain: 'accounting',
  finding: AccountingInvariantFinding,
): ScheduledInvariantCriticalFinding
function toCriticalFinding(
  domain: 'sales',
  finding: RefundStatusReconciliationFinding,
): ScheduledInvariantCriticalFinding
function toCriticalFinding(
  domain: InvariantDomain,
  finding: InventoryInvariantFinding | AccountingInvariantFinding | RefundStatusReconciliationFinding,
): ScheduledInvariantCriticalFinding {
  return {
    domain,
    code: finding.code,
    message: finding.message,
    details: finding.details,
    productId: 'productId' in finding ? finding.productId : undefined,
    warehouseId: 'warehouseId' in finding ? finding.warehouseId : undefined,
    orderId: 'orderId' in finding ? finding.orderId : undefined,
    shipmentId: 'shipmentId' in finding ? finding.shipmentId : undefined,
    refundId: 'refundId' in finding ? finding.refundId : undefined,
    syncLogId: 'syncLogId' in finding ? finding.syncLogId : undefined,
  }
}

function criticalFindingsForReports(
  inventory: InventoryInvariantReport,
  accounting: AccountingInvariantReport,
  sales: RefundStatusReconciliationReport,
): ScheduledInvariantCriticalFinding[] {
  return [
    ...inventory.findings
      .filter((finding) => finding.severity === 'critical')
      .map((finding) => toCriticalFinding('inventory', finding)),
    ...accounting.findings
      .filter((finding) => finding.severity === 'critical')
      .map((finding) => toCriticalFinding('accounting', finding)),
    ...sales.findings
      .filter((finding) => finding.severity === 'critical')
      .map((finding) => toCriticalFinding('sales', finding)),
  ]
}

function activityLevel(summary: InvariantReportSummary): 'INFO' | 'WARNING' | 'ERROR' {
  if (summary.critical > 0) return 'ERROR'
  if (summary.warning > 0) return 'WARNING'
  return 'INFO'
}

function normalizeError(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message
  if (typeof error === 'string' && error.trim()) return error
  return 'Unknown invariant report failure'
}

function resultStatus(
  errors: ScheduledInvariantCheckResult['errors'],
  inventory: InventoryInvariantReport | null,
  accounting: AccountingInvariantReport | null,
  sales: RefundStatusReconciliationReport | null,
): ScheduledInvariantCheckResult['status'] {
  if (errors.length === 0) return 'completed'
  if (inventory || accounting || sales) return 'partial_failure'
  return 'failed'
}

function criticalFindingHashInput(finding: ScheduledInvariantCriticalFinding): Record<string, string | null> {
  return {
    domain: finding.domain,
    code: finding.code,
    productId: finding.productId ?? null,
    warehouseId: finding.warehouseId ?? null,
    orderId: finding.orderId ?? null,
    shipmentId: finding.shipmentId ?? null,
    refundId: finding.refundId ?? null,
    syncLogId: finding.syncLogId ?? null,
  }
}

export function hashCriticalFindings(findings: ScheduledInvariantCriticalFinding[]): string | null {
  if (findings.length === 0) return null

  const payload = findings
    .map((finding) => JSON.stringify(criticalFindingHashInput(finding)))
    .sort()

  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

async function getPreviousCriticalFindingsHash(): Promise<string | null> {
  const setting = await db.setting.findUnique({
    where: { key: CRITICAL_FINDINGS_HASH_SETTING },
    select: { value: true },
  })
  return setting?.value || null
}

async function setCriticalFindingsHash(hash: string | null): Promise<void> {
  await db.setting.upsert({
    where: { key: CRITICAL_FINDINGS_HASH_SETTING },
    create: {
      key: CRITICAL_FINDINGS_HASH_SETTING,
      value: hash ?? '',
    },
    update: {
      value: hash ?? '',
    },
  })
}

async function notifyActiveAdmins(params: Omit<Parameters<typeof notify>[0], 'userId'>): Promise<void> {
  const admins = await db.user.findMany({
    where: {
      role: 'ADMIN',
      active: true,
    },
    select: { id: true },
  })

  await Promise.all(admins.map((admin) => notify({
    ...params,
    userId: admin.id,
  })))
}

/**
 * Is the old system still posting to Xero? Asked of the producer hold the Xero sync itself obeys (the parallel-run state), for the daily
 * batches: held today, or held for the day of a balance that is at most one day old (the day the hold ends, last night's balance was still
 * the old system's). An older balance is not excused, so a balance feed that has stopped cannot keep a comparison quiet after the hold ends.
 * Anything that cannot be read answers "not held", so the finding is reported as critical.
 */
export async function xeroWritesHeldForComparison(balanceDate: string | null, now: Date = new Date()): Promise<boolean> {
  try {
    const connector = (await getActiveAccountingConnectorInfo())?.id
    if (!connector) return false
    const held = (date: string) => xeroProducerSeamVerdict({ connector, type: 'DAILY_BATCH_INVENTORY_ALLOC', payload: { date }, now }).kind === 'shadow'
    const today = now.toISOString().slice(0, 10)
    if (held(today)) return true
    const yesterday = new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10)
    return balanceDate !== null && balanceDate >= yesterday && held(balanceDate)
  } catch {
    return false
  }
}

async function writeNightlyCheckResult(result: NightlyCheckResult): Promise<void> {
  const value = JSON.stringify(result)
  await db.setting.upsert({
    where: { key: NIGHTLY_CHECK_RESULT_SETTING },
    create: { key: NIGHTLY_CHECK_RESULT_SETTING, value },
    update: { value },
  })
}

/** The hash that decides whether the alert is news: the findings to alert on, and which parts could not run. */
function alertHash(findings: ScheduledInvariantCriticalFinding[], failed: InvariantDomain[]): string | null {
  const findingsHash = hashCriticalFindings(findings)
  if (failed.length === 0) return findingsHash
  return createHash('sha256').update(JSON.stringify([findingsHash, [...failed].sort()])).digest('hex')
}

/** How many single comparisons and kinds of problem a notification spells out. The page lists the rest. */
const NOTIFICATION_PROBLEM_KINDS = 5

export function nightlyAlert(input: {
  problems: ScheduledInvariantCriticalFinding[]
  failed: InvariantDomain[]
  currency: string
  heldComparisons: number
}): { title: string; message: string } {
  const sentences: string[] = []
  const kinds = new Map<string, number>()
  for (const finding of input.problems) {
    const comparison = xeroComparisonOf(finding)
    if (comparison) {
      sentences.push(xeroComparisonSentence(comparison, input.currency))
      continue
    }
    const text = PROBLEM_TEXT[finding.code] ?? UNKNOWN_PROBLEM_TEXT
    kinds.set(text, (kinds.get(text) ?? 0) + 1)
  }
  const entries = [...kinds.entries()]
  for (const [text, count] of entries.slice(0, NOTIFICATION_PROBLEM_KINDS)) sentences.push(`${text} (${count}).`)
  const more = entries.length - NOTIFICATION_PROBLEM_KINDS
  if (more > 0) sentences.push(`And ${more} more kind${more === 1 ? '' : 's'} of problem.`)
  if (input.failed.length > 0) {
    sentences.push(`Not checked, so not confirmed as fine: ${input.failed.map((domain) => DOMAIN_TEXT[domain]).join(', ')}.`)
  }
  if (input.heldComparisons > 0) sentences.push('Differences with Xero are also listed; they are expected for now.')
  return {
    title: input.problems.length > 0 ? 'Nightly check found problems' : 'Nightly check did not finish',
    message: sentences.join(' '),
  }
}

export async function runScheduledInvariantCheck(
  dependencies: ScheduledInvariantCheckDependencies = {},
): Promise<ScheduledInvariantCheckResult> {
  const runId = dependencies.createRunId?.() ?? randomUUID()
  const checkedAt = (dependencies.now?.() ?? new Date()).toISOString()
  const runInventoryReport = dependencies.runInventoryReport ?? (() => runInventoryInvariantReport({
    collectionMode: 'sql',
    pageSize: inventoryInvariantPageSize(),
    maxFindings: inventoryInvariantMaxFindings(),
    stockMovementLookbackDays: stockMovementLookbackDays(),
  }))
  // The nightly check also stores the Allocated Inventory level comparison on its open item (a WRITE): only when the caller asks for it, like the store-credit rows.
  const runAccountingReport = dependencies.runAccountingReport ?? (() => runAccountingInvariantReport({ recordAllocatedLevel: dependencies.recordAllocatedLevel === true }))
  const runSalesReport = dependencies.runSalesReport ?? runRefundStatusReconciliationReport
  const writeActivityLog = dependencies.writeActivityLog ?? logActivity
  const notifyAdmins = dependencies.notifyAdmins ?? notifyActiveAdmins
  const readCriticalFindingsHash = dependencies.getPreviousCriticalFindingsHash ?? getPreviousCriticalFindingsHash
  const writeCriticalFindingsHash = dependencies.setCriticalFindingsHash ?? setCriticalFindingsHash
  const advanceWarningBaseline = dependencies.commitWarningBaseline ?? commitWarningBaseline

  const [inventoryResult, accountingResult, salesResult] = await Promise.allSettled([
    runInventoryReport(),
    runAccountingReport(),
    runSalesReport(),
  ])
  // The scheduled WRITER of the lost store-credit allocation rows (the report itself is read only). Only when the caller asks for it explicitly (the cron route): the readiness gate and the preflight write nothing.
  const storeCreditRaiseError: string | null = dependencies.raiseStoreCreditRows === true
    ? await (dependencies.raiseLostStoreCreditAllocations ?? (() => import('@/lib/connectors/xero/store-credit-settlement-sweep').then((m) => m.raiseLostStoreCreditAllocations())))().then(() => null, (error: unknown) => normalizeError(error))
    : null
  const inventory = inventoryResult.status === 'fulfilled' ? inventoryResult.value : null
  const accounting = accountingResult.status === 'fulfilled' ? accountingResult.value : null
  const sales = salesResult.status === 'fulfilled' ? salesResult.value : null
  const errors: ScheduledInvariantCheckResult['errors'] = [
    ...(inventoryResult.status === 'rejected'
      ? [{ domain: 'inventory' as const, message: normalizeError(inventoryResult.reason) }]
      : []),
    ...(accountingResult.status === 'rejected'
      ? [{ domain: 'accounting' as const, message: normalizeError(accountingResult.reason) }]
      : []),
    ...(salesResult.status === 'rejected'
      ? [{ domain: 'sales' as const, message: normalizeError(salesResult.reason) }]
      : []),
    ...(storeCreditRaiseError !== null ? [{ domain: 'accounting' as const, message: `store-credit allocation rows: ${storeCreditRaiseError}` }] : []),
  ]
  const inventorySummary = inventory?.summary ?? EMPTY_SUMMARY
  const accountingSummary = accounting?.summary ?? EMPTY_SUMMARY
  const salesSummary = sales?.summary ?? EMPTY_SUMMARY
  const total = addSummary(addSummary(inventorySummary, accountingSummary), salesSummary)
  const criticalFindings = criticalFindingsForReports(
    inventory ?? { checkedAt, findings: [], summary: EMPTY_SUMMARY },
    accounting ?? { checkedAt, findings: [], summary: EMPTY_SUMMARY },
    sales ?? { checkedAt, findings: [], summary: EMPTY_SUMMARY },
  )
  const status = resultStatus(errors, inventory, accounting, sales)
  const result: ScheduledInvariantCheckResult = {
    runId,
    checkedAt,
    status,
    summary: {
      total,
      inventory: inventorySummary,
      accounting: accountingSummary,
      sales: salesSummary,
    },
    errors,
    criticalFindings,
    reports: {
      inventory,
      accounting,
      sales,
    },
  }

  const failedParts = [...new Set(errors.map((error) => error.domain))]
  // The Xero comparisons are sorted apart for the alert only. The stored severity and the result are untouched: the readiness gate, the
  // preflight, the reconciliation pack and the health page read those.
  const holdAnswers = dependencies.xeroComparisonsHeld ?? ((balanceDate: string | null) => xeroWritesHeldForComparison(balanceDate, new Date(checkedAt)))
  const comparisons: Array<XeroComparison & { expected: boolean }> = []
  const expected = new Set<ScheduledInvariantCriticalFinding>()
  for (const finding of criticalFindings) {
    const comparison = finding.domain === 'accounting' ? xeroComparisonOf(finding) : null
    if (!comparison) continue
    const held = await holdAnswers(comparison.date)
    comparisons.push({ ...comparison, expected: held })
    if (held) expected.add(finding)
  }
  const alertFindings = criticalFindings.filter((finding) => !expected.has(finding))
  const currency = comparisons.length > 0
    ? await (dependencies.getCurrencyCode ?? getBaseCurrencyCode)().catch(() => '')
    : ''

  if (total.total > 0 || errors.length > 0) {
    await writeActivityLog({
      entityType: 'SYSTEM',
      entityId: runId,
      action: 'invariant_check',
      tag: 'system',
      level: errors.length > 0 ? 'ERROR' : activityLevel({ ...total, warning: total.warning + expected.size, critical: total.critical - expected.size }),
      description: `Scheduled invariant check ${runId} ${status} with ${total.total} finding(s), including ${total.critical - expected.size} critical finding(s)${expected.size > 0 ? ` and ${expected.size} comparison(s) with Xero that are expected to differ while Xero writes are held` : ''}`,
      metadata: {
        runId,
        checkedAt,
        status,
        counts: result.summary,
        errors,
        criticalFindings,
      },
      resolveUser: false,
    })
  }

  // What the nightly check lists and notifies, which is not all the report holds (see findingsForNightlyCheck). `result` is not touched.
  const nightlyFindings: Array<{ severity: string; code: string; details?: unknown }> = [
    ...await findingsForNightlyCheck([...(inventory?.findings ?? []), ...(accounting?.findings ?? []), ...(sales?.findings ?? [])], new Date(checkedAt)),
    // No report carries this one. A question that cannot be answered adds nothing: it must not stop the check.
    ...await xeroConnectionMissingFindings(new Date(checkedAt)).catch(() => []),
  ]

  // What the list on the Sync Exceptions page shows. Written before the alert that links to it.
  if (dependencies.recordLatestResult === true) {
    const plain = alertFindings.filter((finding) => !(finding.domain === 'accounting' && xeroComparisonOf(finding)))
    await (dependencies.writeLatestResult ?? writeNightlyCheckResult)({
      checkedAt,
      currency,
      failed: failedParts,
      comparisons,
      problems: plain.slice(0, NIGHTLY_CHECK_LIST_LIMIT).map((finding) => {
        const sku = (finding.details as { sku?: unknown } | null | undefined)?.sku
        return {
          code: finding.code,
          ...(finding.productId ? { productId: finding.productId } : {}),
          ...(finding.orderId ? { orderId: finding.orderId } : {}),
          ...(typeof sku === 'string' ? { sku } : {}),
        }
      }),
      problemCount: plain.length,
      // A comparison that did not run is listed under "Could not be checked", not a second time as a warning.
      warnings: Object.entries(countNotifiableWarnings(nightlyFindings)).filter(([code]) => !hasOwnSentence(code)).map(([code, count]) => ({ code, count })),
      notChecked: [...new Set(nightlyFindings.map((finding) => finding.code).filter(isNotCheckedCode))],
      notCheckedReasons: ledgerNotComparedReasons(nightlyFindings),
    })
  }

  const hash = alertHash(alertFindings, failedParts)
  if (hash !== null) {
    const previousHash = await readCriticalFindingsHash()
    await writeCriticalFindingsHash(hash)

    if (hash !== previousHash) {
      await notifyAdmins({
        type: 'error',
        ...nightlyAlert({ problems: alertFindings, failed: failedParts, currency, heldComparisons: expected.size }),
        actionUrl: NIGHTLY_CHECK_PATH,
      })
    }
  } else {
    await writeCriticalFindingsHash(null)
  }

  // A report that failed to run says nothing about its findings, so the baseline is only moved when all three ran:
  // otherwise a failed domain would read as "cleared" and its next successful run as "newly appeared".
  if (errors.length === 0 && inventory && accounting && sales) {
    const outcome = await advanceWarningBaseline({
      counts: countNotifiableWarnings(nightlyFindings),
      checkedAt,
      runId,
      truncated: reportsWereTruncated(nightlyFindings),
      notComparedReasons: ledgerNotComparedReasons(nightlyFindings),
    })
    if (outcome.undeliverable) {
      await writeActivityLog({
        entityType: 'SYSTEM',
        entityId: runId,
        action: 'invariant_check_warning_alert_undeliverable',
        tag: 'system',
        level: 'ERROR',
        description: `Scheduled invariant check ${runId}: named warning alert undeliverable, no active admin. The baseline was kept, so the alert is still due.`,
        metadata: { runId, checkedAt, increases: outcome.increases, truncated: reportsWereTruncated(nightlyFindings) },
        resolveUser: false,
      })
    }
  }

  return result
}
