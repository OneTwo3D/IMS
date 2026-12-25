import { db } from '@/lib/db'
import { getBaseCurrencyCode } from '@/lib/base-currency'
import { getActiveAccountingConnectorInfo, getAccountingSettingsFor } from '@/lib/accounting'
import { toDecimal } from '@/lib/domain/math/decimal'
import {
  AccountBalanceMovementWithheldError,
  type AccountBalanceMovementWithheldReason,
  balanceDateString,
  findLatestConfiguredAccountBalanceSnapshot,
  glLegProvenance,
} from './account-balance-snapshots'
import type { GlLegProvenance } from './account-gl-reconciliation'
import {
  ALLOCATED_LEVEL_TOLERANCE,
  computeAllocatedLevel,
  decideLevelObservation,
  readLevelItems,
  recordAllocatedLevelObservation,
  type AllocatedLevelBreakdown,
  type AllocatedLevelJournal,
  type AllocatedLevelWithheldReason,
  type LevelItemState,
  type LevelObservationDecision,
} from './allocated-level'
import { parseAllocationDebitPasses, sumAllocationDebitPasses } from './allocation-debit-passes'
import { LEDGER_STANDING_SELECT, ledgerStanding } from './ledger-standing'
import { xeroProducerSeamVerdict } from './xero-producer-seam'

/**
 * Allocated Inventory on its own (ACC-M6), as a LEVEL reconciliation.
 *
 * The Inventory reconciliation compares Inventory + Allocated Inventory COMBINED with the cost-layer subledger, so a drift that moves value
 * between the two accounts (Group A2 debits Allocated at the PINNED layer cost, Group B credits it at the cost at dispatch) nets to nothing
 * there. This reads the Allocated account by itself, as a balance rather than a day's movement:
 *
 *  1. THE LEVEL. The ledger balance for the latest balance date against the level IMS expects (allocated-level.ts): open A2 debits on unshipped
 *     orders + the lifetime pin-vs-dispatch spread + the hand postings an operator recorded, from the £0 the account was opened at (owner ruling
 *     2026-12-12: only IMS posts to it, so a posting by Xeroom, Qoblex or a person that nobody recorded is itself drift). A comparison every
 *     night covers the whole lifetime, so a night that cannot be compared is withheld by name and the next night loses nothing.
 *  2. THE OPEN ITEM. A difference beyond the tolerance is carried forward as an open item until an operator acknowledges it. It does not clear
 *     because a later night looks clean, so the gate (which reads one run) cannot miss a drift that showed on one night only.
 *  3. NEGATIVE BALANCE: judged against the expected level, which by design can itself be negative (the spread); a negative balance the level
 *     explains is not a finding.
 *  4. SHIPPED-ORDER RESIDUE (a listing of the orders behind the spread, 120 days): a warning, never a critical.
 *
 * While the producer hold is in force (Xeroom still writes the books) IMS posts nothing to this account, so the expected level is only what IMS
 * posted before the hold and anything beyond it is a posting by another system: the same comparison is the switch-week check.
 *
 * Nothing here posts: it reports. A correcting journal is an accounting decision.
 */

export type AllocatedInventoryGlReconciliationUnavailableReason =
  | 'no_account_configured'
  | 'no_gl_snapshot'
  | 'account_identity_unproven'
  | 'organisation_unproven'
  | 'gl_balance_unproven'

export type AllocatedInventoryComparisonWithheldReason = 'balance_stale' | AllocatedLevelWithheldReason

export type AllocatedInventoryLevelComparison = {
  expected: number
  glBalance: number
  /** The ledger balance less the expected level. */
  difference: number
  tolerance: number
  beyondTolerance: boolean
  breakdown: AllocatedLevelBreakdown
  /** Reversal journals whose standing is unproven (failed, asserted): candidates that may explain a difference. */
  uncertainJournals: AllocatedLevelJournal[]
  /** What the stored items say about this difference (open, acknowledged baseline, clean). */
  decision: LevelObservationDecision
}

export type AllocatedInventoryGlReconciliationResult =
  | { available: false; reason: AllocatedInventoryGlReconciliationUnavailableReason; /** The stored open item, whatever tonight's comparison could or could not do. */ openItem?: LevelItemState | null }
  | {
      available: true
      /** The stored open item, read independently of tonight's comparison: an open difference stays reported on a night that cannot be compared. */
      openItem?: LevelItemState | null
      balanceDate: string
      accountCode: string
      glBalance: number
      glProvenance: GlLegProvenance
      /** The producer hold is in force for the allocation journal: another system writes the books, IMS posts nothing to this account. */
      producerHold: boolean
      negative: boolean
      level?: AllocatedInventoryLevelComparison
      withheld?: { reason: AllocatedInventoryComparisonWithheldReason; detail?: string }
    }

const ymd = (date: Date) => date.toISOString().slice(0, 10)
const addDays = (iso: string, n: number) => ymd(new Date(new Date(`${iso}T00:00:00.000Z`).getTime() + n * 86_400_000))

/** The date in London now, as YYYY-MM-DD. */
function londonToday(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
}

/** The stored OPEN item of the configured account (read only), or null: for a night when the comparison itself failed or could not run. */
export async function loadStoredAllocatedOpenItem(): Promise<LevelItemState | null> {
  const connectorInfo = await getActiveAccountingConnectorInfo()
  if (!connectorInfo) return null
  const accountCode = (await getAccountingSettingsFor(connectorInfo.id)).allocatedInventoryAccount?.trim()
  if (!accountCode) return null
  return (await readLevelItems({ connector: connectorInfo.id, accountCode })).open
}

export async function loadAllocatedInventoryGlReconciliation(options?: { now?: Date; tolerance?: number; /** A WRITE: store the night's comparison on the open item. Only the scheduled check passes it. */ record?: boolean }): Promise<AllocatedInventoryGlReconciliationResult> {
  const now = options?.now ?? new Date()
  const tolerance = options?.tolerance ?? ALLOCATED_LEVEL_TOLERANCE
  const connectorInfo = await getActiveAccountingConnectorInfo()
  if (!connectorInfo) return { available: false, reason: 'no_account_configured' }
  const connector = connectorInfo.id
  const settings = await getAccountingSettingsFor(connector)
  const accountCode = settings.allocatedInventoryAccount?.trim()
  if (!accountCode) return { available: false, reason: 'no_account_configured' }
  // Every outcome below carries the stored open item, read AFTER any recording, so the gate sees it whether or not tonight could be compared.
  const withItem = async (result: AllocatedInventoryGlReconciliationResult): Promise<AllocatedInventoryGlReconciliationResult> => ({ ...result, openItem: (await readLevelItems({ connector, accountCode })).open })
  const currency = await getBaseCurrencyCode()

  let snapshot
  try {
    snapshot = await findLatestConfiguredAccountBalanceSnapshot({ connector, accountCode, balanceDate: now, currency })
  } catch (error) {
    if (error instanceof AccountBalanceMovementWithheldError) return withItem({ available: false, reason: unavailableReason(error.reason) })
    throw error
  }
  if (!snapshot) return withItem({ available: false, reason: 'no_gl_snapshot' })

  const balanceDate = balanceDateString(snapshot.balanceDate)
  const glBalance = Math.round(Number(snapshot.amountBase) * 100) / 100
  const producerHold = xeroProducerSeamVerdict({ connector, type: 'DAILY_BATCH_INVENTORY_ALLOC', payload: { date: balanceDate } }).kind === 'shadow'
  const base = { available: true as const, balanceDate, accountCode, glBalance: Number(snapshot.amountBase), glProvenance: glLegProvenance(snapshot), producerHold, negative: glBalance < -0.005 }

  // A balance older than yesterday in London describes a past the ledger has since moved on from: the next pull compares it.
  if (balanceDate < addDays(londonToday(now), -1)) return withItem({ ...base, withheld: { reason: 'balance_stale', detail: `the latest balance is for ${balanceDate}` } })

  const computed = await computeAllocatedLevel({ connector, accountCode, balanceDate, fetchedAt: snapshot.fetchedAt })
  if (computed.kind === 'withheld') return withItem({ ...base, withheld: { reason: computed.reason, detail: computed.detail } })

  const difference = Math.round((glBalance - computed.expected) * 100) / 100
  const details = { balanceDate, producerHold, breakdown: computed.breakdown, uncertainJournals: computed.uncertainJournals, glProvenance: base.glProvenance }
  const decision = options?.record
    ? await recordAllocatedLevelObservation({ connector, accountCode, balanceDate, glBalance, expected: computed.expected, details, now, tolerance })
    : decideLevelObservation({ difference, balanceDate, tolerance, ...(await readLevelItems({ connector, accountCode })) })
  return withItem({
    ...base,
    level: { expected: computed.expected, glBalance, difference, tolerance, beyondTolerance: Math.abs(difference) > tolerance, breakdown: computed.breakdown, uncertainJournals: computed.uncertainJournals, decision },
  })
}

function unavailableReason(reason: AccountBalanceMovementWithheldReason): AllocatedInventoryGlReconciliationUnavailableReason {
  switch (reason) {
    case 'balance_provenance_unproven': return 'gl_balance_unproven'
    case 'organisation_unproven': return 'organisation_unproven'
    case 'account_identity_unproven':
    case 'account_identity_changed': return 'account_identity_unproven'
    case 'window_crosses_financial_year_start':
    case 'financial_year_end_unproven': return 'account_identity_unproven' // a lifetime balance account never raises these; named rather than defaulted
    default: {
      const exhaustive: never = reason
      return exhaustive
    }
  }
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

export type ShippedOrderAllocatedResidue = { orderId: string; orderRef: string; open: number; lastJournaled: string; /** True when ordered units were never shipped: the remainder is their debit, not a cost spread. */ unshipped: boolean }

export type ShippedOrderAllocatedResidueScan = {
  /** Orders with a residue beyond the tolerance, newest journaled first, capped at `listLimit`. */
  orders: ShippedOrderAllocatedResidue[]
  /** How many orders there are in all (the list is capped). */
  total: number
  /** Σ of the positive residues (left in the account) and of the negative ones (credited out beyond what was debited). */
  strandedTotal: number
  overCreditedTotal: number
  /** Of the orders above, those with ordered units never shipped (their open debit is the unshipped units', not a spread), and the pounds left on them. */
  unshippedOrders: number
  unshippedStrandedTotal: number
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
  let unshippedOrders = 0
  let unshippedStranded = 0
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
        shipments: { where: { status: 'SHIPPED' }, select: { allocatedReliefAmount: true, allocatedReliefSyncLogId: true, shipmentJournalDate: true, lines: { select: { qty: true } } } },
        refunds: { where: { deletedAt: null }, select: { id: true } },
        lines: { select: { qty: true } },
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
      // Ordered units that were never shipped hold their own debit: that remainder is not the per-shipment cost spread. (A kit's components are counted on both sides.)
      const ordered = row.lines.reduce((sum, l) => sum + Number(l.qty ?? 0), 0)
      const shippedQty = row.shipments.reduce((sum, sh) => sum + sh.lines.reduce((n, l) => n + Number(l.qty ?? 0), 0), 0)
      const unshipped = ordered - shippedQty > 0.0001
      found.push({ orderId: row.id, orderRef: row.orderNumber ?? row.externalOrderNumber ?? row.id.slice(0, 8), open, lastJournaled: new Date(lastJournaled).toISOString().slice(0, 10), unshipped })
      if (open > 0) stranded += open
      else over += -open
      if (unshipped) { unshippedOrders += 1; if (open > 0) unshippedStranded += open }
    }
    if (rows.length < batchSize) break
  }
  found.sort((a, b) => (a.lastJournaled < b.lastJournaled ? 1 : a.lastJournaled > b.lastJournaled ? -1 : Math.abs(b.open) - Math.abs(a.open)))
  return {
    orders: found.slice(0, listLimit),
    total: found.length,
    strandedTotal: Math.round(stranded * 100) / 100,
    overCreditedTotal: Math.round(over * 100) / 100,
    unshippedOrders,
    unshippedStrandedTotal: Math.round(unshippedStranded * 100) / 100,
    excludedUnproven,
    excludedRefundedOrReversed,
    windowDays,
  }
}
