import { db } from '@/lib/db'
import { getBaseCurrencyCode } from '@/lib/base-currency'
import { getActiveAccountingConnectorInfo, getAccountingSettingsFor } from '@/lib/accounting'
import { toDecimal } from '@/lib/domain/math/decimal'
import {
  AccountBalanceMovementWithheldError,
  MissingAccountBalanceSnapshotError,
  balanceDateString,
  findLatestConfiguredAccountBalanceSnapshot,
  getAccountBalancePeriodMovement,
  glLegProvenance,
} from './account-balance-snapshots'
import { DEFAULT_GL_SWEEP_LIMIT, evaluateAccountGlReconciliation, type AccountGlReconciliation, type GlLegProvenance } from './account-gl-reconciliation'
import { JOURNAL_PAYLOAD_SYNC_TYPES, journalNetMovement } from './journal-account-nets'
import { parseAllocationDebitPasses, sumAllocationDebitPasses } from './allocation-debit-passes'
import { LEDGER_STANDING_SELECT, isShadowedObligation, ledgerStanding } from './ledger-standing'
import { xeroProducerSeamVerdict } from './xero-producer-seam'

/**
 * Allocated Inventory on its own (ACC-M6).
 *
 * The Inventory reconciliation compares Inventory + Allocated Inventory COMBINED with the cost-layer subledger, so a drift that moves
 * value between the two accounts (Group A2 debits Allocated at the PINNED layer cost, Group B credits it at the cost at dispatch) nets
 * to nothing there. This reads the Allocated account by itself:
 *
 *  1. NEGATIVE BALANCE: judged on the GL balance alone.
 *  2. DAILY MOVEMENT vs THE JOURNALS IMS POSTED. The five journal types that touch the account (A2 debit, Group B relief, order
 *     reversal, refund reversals) carry their own Allocated line, so the day's movement of the account in the ledger is compared with
 *     the net of the journals that REACHED the ledger (status SYNCED) and were visible in the balance when it was read. Journals are
 *     placed by the DATE they are posted on and by WHEN they posted (syncedAt against the instant each GL balance was fetched), so a
 *     journal dated yesterday that posted after the morning balance is neither missing nor early. A shadowed (producer-held) journal is
 *     CANCELLED and never counts; while the producer hold is in force the ledger belongs to another system and the whole check stands
 *     down, by name.
 *  3. SHIPPED-ORDER RESIDUE: a shipped order's open Allocated amount should be nil once every shipment is journaled. A remainder is
 *     the pin-vs-dispatch cost spread (by design: Group B relieves at the cost at dispatch). A warning, never a critical.
 *
 * Nothing here posts: it reports. A correcting journal is an accounting decision.
 */

export type AllocatedInventoryGlReconciliationUnavailableReason =
  | 'no_account_configured'
  | 'no_gl_snapshot'
  | 'account_identity_unproven'
  | 'organisation_unproven'
  | 'gl_balance_unproven'

export type AllocatedInventoryComparisonWithheldReason =
  | 'producer_shadow'
  | 'no_opening_snapshot'
  | 'balance_not_comparable'
  | 'journal_posting_at_balance_time'
  | 'journals_not_readable'

/** Reasons that are about timing or missing data, which a stalled run should escalate; the others are structural and stand by name. */
const STRUCTURAL_REASONS: readonly AllocatedInventoryComparisonWithheldReason[] = ['producer_shadow']

export type AllocatedFailedJournal = { id: string; type: string; referenceId: string; date: string }

export type AllocatedInventoryComparison = AccountGlReconciliation & {
  windowOpening: string
  journalCount: number
  failedJournals: AllocatedFailedJournal[]
}

export type AllocatedInventoryGlReconciliationResult =
  | { available: false; reason: AllocatedInventoryGlReconciliationUnavailableReason }
  | {
      available: true
      balanceDate: string
      accountCode: string
      glBalance: number
      glProvenance: GlLegProvenance
      /** The producer hold is in force for the A2 journal: the ledger is another system's, so no check here ran. */
      producerShadow: boolean
      negative: boolean
      comparison?: AllocatedInventoryComparison
      withheld?: {
        reason: AllocatedInventoryComparisonWithheldReason
        detail?: string
        /** The most recent balance date (within the look-back) the comparison could be made for, or null. */
        lastComparedDate: string | null
        /** Consecutive balance dates, newest first, the comparison could not be made for (this one included). */
        consecutiveWithheld: number
      }
    }

const LOOKBACK_DAYS = 40
const POSTING_GRACE_MS = 10 * 60_000
const MAX_STEP_BACK = 4

type SyncRow = { id: string; createdAt: Date; type: string; status: string; externalTransactionId: string | null; abandonedBeforeRemoteCall: boolean | null; syncedAt: Date | null; referenceId: string; settlementBasis: string | null; payload: unknown; payloadAccountNets: unknown }

const ymd = (date: Date) => date.toISOString().slice(0, 10)
const addDays = (iso: string, n: number) => ymd(new Date(new Date(`${iso}T00:00:00.000Z`).getTime() + n * 86_400_000))

function payloadDate(payload: unknown): string | null {
  const date = (payload as { date?: unknown } | null)?.date
  return typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null
}

type DayOutcome = { kind: 'compared'; comparison: AllocatedInventoryComparison } | { kind: 'withheld'; reason: AllocatedInventoryComparisonWithheldReason; detail?: string }

/** The comparison for ONE balance date: the ledger's movement over the day against the net of the journals visible in it. */
async function compareDay(input: { connector: string; accountCode: string; currency: string; balanceDate: Date; sweepLimit: number }): Promise<DayOutcome> {
  let movement
  try {
    movement = await getAccountBalancePeriodMovement({ connector: input.connector, accountCode: input.accountCode, currency: input.currency, dateFrom: input.balanceDate, dateTo: input.balanceDate })
  } catch (error) {
    if (error instanceof MissingAccountBalanceSnapshotError) return { kind: 'withheld', reason: 'no_opening_snapshot', detail: `no ${error.reason === 'missing_closing_snapshot' ? 'closing' : 'previous-day'} balance for the account` }
    if (error instanceof AccountBalanceMovementWithheldError) return { kind: 'withheld', reason: 'balance_not_comparable', detail: error.reason }
    throw error
  }
  const closingDate = balanceDateString(movement.closing.balanceDate)
  const openingDate = balanceDateString(movement.opening.balanceDate)
  const tCur = movement.closing.fetchedAt
  const tPrev = movement.opening.fetchedAt

  const rows = await db.accountingSyncLog.findMany({
    where: { connector: input.connector, type: { in: [...JOURNAL_PAYLOAD_SYNC_TYPES] as never }, createdAt: { gte: new Date(new Date(`${closingDate}T00:00:00.000Z`).getTime() - LOOKBACK_DAYS * 86_400_000) } },
    select: { ...LEDGER_STANDING_SELECT, id: true, createdAt: true, type: true, syncedAt: true, referenceId: true, payload: true, payloadAccountNets: true },
  }) as SyncRow[]

  let journalNet = toDecimal(0)
  let journalCount = 0
  let unreadable = 0
  let nearSnapshot = 0
  let shadowInWindow = 0
  const failed: AllocatedFailedJournal[] = []
  for (const row of rows) {
    const date = payloadDate(row.payload)
    const inWindow = date !== null && date > openingDate && date <= closingDate
    // A shadow is a posting IMS did not send: the ledger's side of that day belongs to another writer.
    if (isShadowedObligation(row)) { if (inWindow) shadowInWindow += 1; continue }
    const standing = ledgerStanding(row)
    if (standing === 'LIVE_WORK' || standing === 'PROVEN_NOT_POSTED') continue // not in the ledger (yet); a later syncedAt places it in a later window
    if (standing !== 'CONFIRMED_POSTED') {
      // FAILED, cancelled without proof, or a person's say-so: it MAY have reached the ledger, and nothing here can prove an amount from it.
      if (inWindow) failed.push({ id: row.id, type: row.type, referenceId: row.referenceId, date: date as string })
      continue
    }
    if (!row.syncedAt) { if (row.createdAt.getTime() > tPrev.getTime()) unreadable += 1; continue }
    const at = row.syncedAt.getTime()
    if (Math.abs(at - tCur.getTime()) < POSTING_GRACE_MS || Math.abs(at - tPrev.getTime()) < POSTING_GRACE_MS) nearSnapshot += 1
    // Visible in the closing balance: dated on or before it AND posted before it was read; already in the opening balance: the same, a day earlier.
    if (at > tCur.getTime()) continue
    if (date === null) { if (at > tPrev.getTime()) unreadable += 1; continue }
    if (date > closingDate) continue
    if (date <= openingDate && at <= tPrev.getTime()) continue
    const net = journalNetMovement(row, input.accountCode, 'debit')
    if (net === null) { unreadable += 1; continue }
    if (net !== 0) { journalNet = journalNet.add(net); journalCount += 1 }
  }
  if (shadowInWindow > 0) return { kind: 'withheld', reason: 'producer_shadow', detail: `${shadowInWindow} journal(s) dated in the window were held for another system` }
  if (nearSnapshot > 0) return { kind: 'withheld', reason: 'journal_posting_at_balance_time', detail: `${nearSnapshot} journal(s) posted within ten minutes of a balance being read` }
  if (unreadable > 0) return { kind: 'withheld', reason: 'journals_not_readable', detail: `${unreadable} posted journal(s) could not be placed or read (compacted, undated, or settled on a basis that does not prove a posting)` }

  const evaluated = evaluateAccountGlReconciliation({ subledgerValue: journalNet.toNumber(), glBalance: movement.movementBase.toNumber(), sweepLimit: input.sweepLimit })
  return { kind: 'compared', comparison: { ...evaluated, windowOpening: openingDate, journalCount, failedJournals: failed } }
}

export async function loadAllocatedInventoryGlReconciliation(options?: { now?: Date; sweepLimit?: number }): Promise<AllocatedInventoryGlReconciliationResult> {
  const connectorInfo = await getActiveAccountingConnectorInfo()
  if (!connectorInfo) return { available: false, reason: 'no_account_configured' }
  const connector = connectorInfo.id
  const settings = await getAccountingSettingsFor(connector)
  const accountCode = settings.allocatedInventoryAccount?.trim()
  if (!accountCode) return { available: false, reason: 'no_account_configured' }
  const currency = await getBaseCurrencyCode()

  const latest = async (on: Date | string) => {
    try {
      return { snapshot: await findLatestConfiguredAccountBalanceSnapshot({ connector, accountCode, balanceDate: on, currency }) }
    } catch (error) {
      if (error instanceof AccountBalanceMovementWithheldError) {
        return { reason: (error.reason === 'balance_provenance_unproven' ? 'gl_balance_unproven' : error.reason === 'organisation_unproven' ? 'organisation_unproven' : 'account_identity_unproven') as AllocatedInventoryGlReconciliationUnavailableReason }
      }
      throw error
    }
  }
  const first = await latest(options?.now ?? new Date())
  if ('reason' in first && first.reason) return { available: false, reason: first.reason }
  const snapshot = first.snapshot
  if (!snapshot) return { available: false, reason: 'no_gl_snapshot' }

  const balanceDate = balanceDateString(snapshot.balanceDate)
  const glBalance = Number(snapshot.amountBase)
  const base = { available: true as const, balanceDate, accountCode, glBalance, glProvenance: glLegProvenance(snapshot) }
  const sweepLimit = options?.sweepLimit ?? DEFAULT_GL_SWEEP_LIMIT

  // While the producer hold is in force another system writes this account in the ledger: its balance and its movement say nothing about IMS.
  if (xeroProducerSeamVerdict({ connector, type: 'DAILY_BATCH_INVENTORY_ALLOC', payload: { date: balanceDate } }).kind === 'shadow') {
    return { ...base, producerShadow: true, negative: false, withheld: { reason: 'producer_shadow', detail: 'the Xero producer hold is in force for the allocation journal', lastComparedDate: null, consecutiveWithheld: 1 } }
  }
  const negative = Math.round(glBalance * 100) / 100 < -0.005

  const today = await compareDay({ connector, accountCode, currency, balanceDate: snapshot.balanceDate, sweepLimit })
  if (today.kind === 'compared') return { ...base, producerShadow: false, negative, comparison: today.comparison }

  // Not comparable today: walk back to say when it last was, and how many nights it has stood.
  let consecutive = 1
  let lastCompared: string | null = null
  let cursor = balanceDate
  for (let step = 0; step < MAX_STEP_BACK; step += 1) {
    const earlier = await latest(addDays(cursor, -1))
    if (('reason' in earlier && earlier.reason) || !earlier.snapshot) break
    cursor = balanceDateString(earlier.snapshot.balanceDate)
    const outcome = await compareDay({ connector, accountCode, currency, balanceDate: earlier.snapshot.balanceDate, sweepLimit })
    if (outcome.kind === 'compared') { lastCompared = cursor; break }
    consecutive += 1
  }
  return { ...base, producerShadow: false, negative, withheld: { reason: today.reason, ...(today.detail ? { detail: today.detail } : {}), lastComparedDate: lastCompared, consecutiveWithheld: consecutive } }
}

export function isStructuralWithholdReason(reason: AllocatedInventoryComparisonWithheldReason): boolean {
  return STRUCTURAL_REASONS.includes(reason)
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Shipped-order residue
// ---------------------------------------------------------------------------------------------------------------------------------

export type AllocatedOpenRow = {
  allocationBatchAmount: unknown
  allocationReversalAmount: unknown
  shipments?: ReadonlyArray<{ allocatedReliefAmount: unknown }>
  refunds?: ReadonlyArray<{ allocatedReliefAmount: unknown }>
}

/** What is still open on the Allocated Inventory contra for one order: the A2 debit less every recorded credit. 2dp. */
export function openAllocatedForOrder(row: AllocatedOpenRow): number {
  let open = toDecimal(Number(row.allocationBatchAmount ?? 0) || 0).sub(Number(row.allocationReversalAmount ?? 0) || 0)
  for (const credit of [...(row.shipments ?? []), ...(row.refunds ?? [])]) open = open.sub(Number(credit.allocatedReliefAmount ?? 0) || 0)
  return Math.round(open.toNumber() * 100) / 100
}

export type ShippedOrderAllocatedResidue = { orderId: string; orderRef: string; open: number; lastJournaled: string }

export type ShippedOrderAllocatedResidueScan = {
  /** Orders with a residue beyond the tolerance, newest journaled first, capped at `listLimit`. */
  orders: ShippedOrderAllocatedResidue[]
  /** How many orders there are in all (the list is capped). */
  total: number
  /** Σ of the positive residues (left in the account) and of the negative ones (credited out beyond what was debited). */
  strandedTotal: number
  overCreditedTotal: number
  /** Orders read and left out: their A2 debit or Group B relief is not proved to have posted (shadowed, failed, expired), or a refund or reversal touched them. */
  excludedUnproven: number
  excludedRefundedOrReversed: number
  /** Only orders last journaled within this many days are read. */
  windowDays: number
}

export const RESIDUE_WINDOW_DAYS = 120

/**
 * Shipped orders whose Allocated Inventory should be nil and is not. Read: COMPLETED / DELIVERED orders last journaled by Group B within
 * the window, with every shipped shipment journaled. Left out (and counted): orders whose debit or relief journal is not a SYNCED posting
 * (a shadowed, failed or expired journal says nothing about the ledger), and orders a refund or reversal touched (their own findings own them).
 */
export async function scanShippedOrderAllocatedResidue(options?: { tolerance?: number; batchSize?: number; windowDays?: number; listLimit?: number; now?: Date }): Promise<ShippedOrderAllocatedResidueScan> {
  const tolerance = options?.tolerance ?? 0.05
  const batchSize = options?.batchSize ?? 500
  const windowDays = options?.windowDays ?? RESIDUE_WINDOW_DAYS
  const listLimit = options?.listLimit ?? 50
  const since = new Date((options?.now ?? new Date()).getTime() - windowDays * 86_400_000)
  const found: ShippedOrderAllocatedResidue[] = []
  let stranded = 0
  let over = 0
  let excludedUnproven = 0
  let excludedRefundedOrReversed = 0
  let cursor: string | undefined
  for (;;) {
    const rows = await db.salesOrder.findMany({
      where: {
        status: { in: ['COMPLETED', 'DELIVERED'] }, allocationBatchAmount: { not: null }, noRefundClosedAt: null,
        shipments: { some: { status: 'SHIPPED', shipmentJournalDate: { gte: since } } },
      },
      select: {
        id: true, orderNumber: true, externalOrderNumber: true, allocationBatchAmount: true, allocationReversalAmount: true, allocationBatchPasses: true,
        shipments: { where: { status: 'SHIPPED' }, select: { allocatedReliefAmount: true, allocatedReliefSyncLogId: true, shipmentJournalDate: true } },
        refunds: { where: { deletedAt: null }, select: { id: true } },
      },
      orderBy: { id: 'asc' },
      take: batchSize,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    })
    if (rows.length === 0) break
    cursor = rows[rows.length - 1]!.id

    const ids = new Set<string>()
    for (const row of rows) {
      for (const pass of parseAllocationDebitPasses(row.allocationBatchPasses) ?? []) if (pass.syncLogId) ids.add(pass.syncLogId)
      for (const shipment of row.shipments) if (shipment.allocatedReliefSyncLogId) ids.add(shipment.allocatedReliefSyncLogId)
    }
    const posted = new Set<string>()
    if (ids.size > 0) {
      const logs = await db.accountingSyncLog.findMany({ where: { id: { in: [...ids] } }, select: { ...LEDGER_STANDING_SELECT, id: true } })
      for (const log of logs) if (ledgerStanding(log) === 'CONFIRMED_POSTED') posted.add(log.id)
    }

    for (const row of rows) {
      if (row.shipments.length === 0 || row.shipments.some((s) => s.shipmentJournalDate == null)) continue
      if (row.refunds.length > 0 || Math.abs(Number(row.allocationReversalAmount ?? 0)) > 0.005) { excludedRefundedOrReversed += 1; continue }
      const recorded = Number(row.allocationBatchAmount ?? 0)
      const passes = parseAllocationDebitPasses(row.allocationBatchPasses)
      const contributing = (passes ?? []).filter((pass) => Math.abs(pass.amount) > 0.005)
      const debitProved = passes !== null && contributing.length > 0 && Math.abs(sumAllocationDebitPasses(contributing) - recorded) <= 0.005
        && contributing.every((pass) => pass.amount > 0 && pass.syncLogId !== null && posted.has(pass.syncLogId) && (!pass.connector || pass.connector === 'xero'))
      const reliefProved = row.shipments.every((s) => Math.abs(Number(s.allocatedReliefAmount ?? 0)) <= 0.005 || (s.allocatedReliefSyncLogId !== null && posted.has(s.allocatedReliefSyncLogId)))
      if (!debitProved || !reliefProved) { excludedUnproven += 1; continue }
      const open = openAllocatedForOrder({ allocationBatchAmount: row.allocationBatchAmount, allocationReversalAmount: row.allocationReversalAmount, shipments: row.shipments })
      if (Math.abs(open) <= tolerance) continue
      const lastJournaled = row.shipments.reduce((max, s) => (s.shipmentJournalDate && s.shipmentJournalDate.getTime() > max ? s.shipmentJournalDate.getTime() : max), 0)
      found.push({ orderId: row.id, orderRef: row.orderNumber ?? row.externalOrderNumber ?? row.id.slice(0, 8), open, lastJournaled: new Date(lastJournaled).toISOString().slice(0, 10) })
      if (open > 0) stranded += open
      else over += -open
    }
    if (rows.length < batchSize) break
  }
  found.sort((a, b) => (a.lastJournaled < b.lastJournaled ? 1 : a.lastJournaled > b.lastJournaled ? -1 : Math.abs(b.open) - Math.abs(a.open)))
  return {
    orders: found.slice(0, listLimit),
    total: found.length,
    strandedTotal: Math.round(stranded * 100) / 100,
    overCreditedTotal: Math.round(over * 100) / 100,
    excludedUnproven,
    excludedRefundedOrReversed,
    windowDays,
  }
}
