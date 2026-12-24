import { createHash } from 'node:crypto'
import type { Prisma } from '@/app/generated/prisma/client'
import { logActivityInTransaction } from '@/lib/activity-log'
import { GROUP_B_RELIEF_UNPROVED_MARKER, isReleasableWithheldRefusal, noteAfterBlockingReasonsCleared, proveJournalPosting } from '@/lib/domain/accounting/allocation-debit-posting-proof'
import { parseAllocationDebitPasses } from '@/lib/domain/accounting/allocation-debit-passes'
import { JOURNAL_PAYLOAD_SYNC_TYPES } from '@/lib/domain/accounting/journal-account-nets'
import { LEDGER_STANDING_SELECT, ledgerStanding, workSlotStanding } from '@/lib/domain/accounting/ledger-standing'
import { lockSalesOrder, reverseOrphanedAllocationPosting } from '@/lib/domain/sales/allocation-service'
import type { db } from '@/lib/db'

/**
 * RELEASING A FULL REFUND'S WITHHELD ALLOCATED INVENTORY REVERSAL AFTER THE JOURNALS IT WAITED ON WERE CHECKED IN THE LEDGER.
 *
 * `stageRefundAccountingReversals` withholds a refund's Allocated Inventory credit when a journal it depends on rests on an operator's assertion
 * (the Group A2 debit, an order-level reversal, a re-allocation trim's ALLOCATION_REVERSAL, or an earlier refund's reversal) and records the reason in
 * `allocationBasisUnresolved`. On a FULL refund nothing re-runs that staging, so once the journals are confirmed
 * (`confirmJournalVerifiedInLedger`) this is the one step that raises the credit.
 *
 * WHAT MAKES IT SAFE (each of these is a test):
 *   - SCOPED. It runs only for the orders of the journal that was JUST confirmed (`orderIdsOfConfirmedJournal`), never as a sweep, and never on the
 *     idempotent path of an already-confirmed journal (the caller's rule).
 *   - EVERY JOURNAL THE REFUSAL DEPENDS ON MUST READ CONFIRMED. Under the order lock, every journal-type sync row of the order (its own, its refunds',
 *     and the A2 batch row its stamp names) that holds the work slot must stand CONFIRMED_POSTED (`unconfirmedJournalsOfOrder`). One that is still asserted,
 *     live or unknown keeps the refund withheld and the reason names it. The recorded relief figures the whole-open-debit reversal nets are NOT trusted
 *     for this: they carry no standing, so a relief journal that is only an operator's word would be netted at face value.
 *   - ONCE. One transaction under the order lock re-reads the refund, runs the whole-open-debit reversal and clears the note it acts on; a repeat finds
 *     nothing and the reversal is net of its own earlier journal.
 *
 * GROUP B RELIEF is judged per shipment by what its journal says about the figure the reversal nets (`assessJournalsOfOrder`): a journal PROVEN
 * not posted (or one an administrator's stored NOT_POSTED decision settles) resolves that shipment's relief at GBP 0 (the credit is the whole open amount, not a refusal); an
 * ASSERTED not-posted journal is NOT zeroed by itself; a journal that is cancelled without proof, a shadow, or no
 * longer on record (retention deletes cancelled and shadow rows) is UNKNOWN and keeps the refund withheld: a missing row is never read as a settled one. Those
 * cannot clear by themselves, so an administrator decides them with `resolveWithheldReliefAction` (permission `settings.company`, fresh session, note,
 * audit row), honoured only for a journal in that state and applied in the same locked transaction as the credit, which is queued once.
 *
 * A PARTIAL refund is deliberately NOT released here (the order's open debit also covers units the customer still holds); the order's own later
 * cancel / close / full refund / unwind reverses the whole open debit, which proves once the journals are confirmed.
 *
 * The journals checked also include the Group B shipment-relief batch rows the order's shipments name (`Shipment.allocatedReliefSyncLogId`) and every A2
 * pass journal the order records (`allocationBatchPasses`), not only the latest A2 row.
 *
 * RETRYABLE ON ITS OWN TERMS. The release is an idempotent, gated check, so it runs from three places: the confirmation of a journal (for that journal's
 * orders), the per-order "Retry release" action, and the accounting cron's re-check of every withheld full refund (`sweepWithheldFullRefunds`). A refund
 * withheld because a reversal was still queued, or because the release failed after the confirmation, is therefore picked up automatically once everything it
 * waits on is confirmed; nobody needs to "confirm again". (A Group B relief journal in an unknown state does NOT clear by itself: see above.)
 */
export type WithheldRefundReleaseResult = {
  released: Array<{ refundId: string; orderId: string; outcome: 'reversed' | 'nothing_open' }>
  stillWithheld: Array<{ refundId: string; orderId: string; reason: string; /** Group B relief the refusal waits on that will NOT change by itself: the operator exit (`resolveWithheldReliefAction`) decides these. */ operatorExit?: ReliefOperatorExit[] }>
  /** Orders whose release THREW (lock or transaction timeout, DB error): isolated per order so one cannot stop the rest, and reported. */
  failed: Array<{ refundId: string; orderId: string; error: string }>
}

/**
 * The refusal records `reverseOrphanedAllocationPosting` writes each time it declines to credit: the ERROR unproved / unqueued rows and the WARNING
 * unpostable one (accounts not configured). All three repeat on every tick for a persistent cause.
 */
const REFUSAL_ACTIONS = ['allocation_reversal_unproved', 'allocation_reversal_unqueued', 'allocation_reversal_unpostable']
/** A random token / id inside a refusal's description (the unqueued row embeds the reversal token, a fresh UUID per call) must not make a repeat read as new. */
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
/** One row per order that remembers the last refusal the release logged, so the scheduled re-check logs only a CHANGED reason. */
const REFUSAL_STATE_ACTION = 'refund_release_refusal_state'

const RELEASE_TX_OPTIONS = { maxWait: 30_000, timeout: 60_000 } as const
const PAGE = 200
/**
 * The refund notes the release acts on: a refusal that names an operator's assertion (Group A2 debit, order-level / trim / earlier-refund reversal) OR a Group B
 * shipment-relief journal that is not a confirmed posting (its text names no operator, so it carries a stable marker instead). The gate in `releaseOne` still decides.
 */
const RELEASABLE_NOTE_FILTER = {
  OR: [
    { allocationBasisUnresolved: { contains: 'operator', mode: 'insensitive' } },
    { allocationBasisUnresolved: { contains: GROUP_B_RELIEF_UNPROVED_MARKER } },
  ],
} satisfies Prisma.SalesOrderRefundWhereInput

/**
 * The orders a confirmed journal row speaks about: its own order, its refund's order, the orders whose latest A2 stamp names it, and the orders of
 * the shipments whose Group B relief it is. Paged, never truncated. (An EARLIER A2 pass is not mapped here: the cron re-check and the retry action cover it.)
 */
export async function orderIdsOfConfirmedJournal(
  client: Pick<typeof db, 'salesOrder' | 'salesOrderRefund' | 'shipment'>,
  row: { id: string; referenceType: string; referenceId: string },
): Promise<string[]> {
  const ids = new Set<string>()
  if (row.referenceType === 'SalesOrder') ids.add(row.referenceId)
  if (row.referenceType === 'SalesOrderRefund') {
    const refund = await client.salesOrderRefund.findUnique({ where: { id: row.referenceId }, select: { orderId: true } })
    if (refund) ids.add(refund.orderId)
  }
  for (let cursor: string | undefined; ;) {
    const page = await client.salesOrder.findMany({
      where: { allocationBatchSyncLogId: row.id },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    })
    for (const order of page) ids.add(order.id)
    if (page.length < PAGE) break
    cursor = page[page.length - 1].id
  }
  for (let cursor: string | undefined; ;) {
    const page = await client.shipment.findMany({
      where: { allocatedReliefSyncLogId: row.id },
      select: { id: true, orderId: true },
      orderBy: { id: 'asc' },
      take: PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    })
    for (const shipment of page) ids.add(shipment.orderId)
    if (page.length < PAGE) break
    cursor = page[page.length - 1].id
  }
  return [...ids]
}

/** Every order with a FULL refund still withheld on an operator assertion or an unconfirmed Group B relief journal. Paged by refund id, never truncated. */
export async function withheldFullRefundOrderIds(client: Pick<typeof db, 'salesOrderRefund'>): Promise<string[]> {
  const ids = new Set<string>()
  for (let cursor: string | undefined; ;) {
    const page = await client.salesOrderRefund.findMany({
      where: { deletedAt: null, ...RELEASABLE_NOTE_FILTER, order: { refundStatus: 'FULL' } },
      select: { id: true, orderId: true },
      orderBy: { id: 'asc' },
      take: PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    })
    for (const refund of page) ids.add(refund.orderId)
    if (page.length < PAGE) break
    cursor = page[page.length - 1].id
  }
  return [...ids]
}

/** What the operator can say about a Group B relief journal whose state will not change by itself. */
export type ReliefOutcome = 'NOT_POSTED' | 'POSTED'
export type ReliefOperatorExit = { shipmentId: string; journalId: string; standing: string; recordedRelief: number }

export type JournalAssessment = {
  /** Journals the release still waits on. A Group B relief journal that will not change by itself carries `operatorExit`. */
  unconfirmed: Array<{ id: string; type: string; standing: string; operatorExit?: ReliefOperatorExit[]; /** A journal that reads CONFIRMED_POSTED but whose recorded relief does not check out against it (accounting has to look; no decision applies). */ mismatch?: true }>
  /** Shipments whose Group B relief is KNOWN to be GBP 0 (journal PROVEN not posted, or an administrator's stored NOT_POSTED decision): the reversal nets nothing for them. */
  zeroedReliefShipmentIds: Set<string>
  /** Why each shipment is zeroed, for the audit record. */
  zeroedBecause: Array<{ shipmentId: string; journalId: string; standing: string; by: 'standing' | 'operator'; recordedRelief: number; decidedByUserId?: string; note?: string }>
  /** Every administrator decision APPLIED to this assessment, whichever answer (NOT_POSTED zeroes the shipment, POSTED nets its relief). Recorded in the release row so a later contradiction knows the decision was used. */
  decidedRelief: Array<{ shipmentId: string; journalId: string; outcome: ReliefOutcome; recordedRelief: number }>
}

/** The Group B relief journal states that cannot change by themselves and are not an answer: only a person can say whether the relief posted. */
const OPERATOR_EXIT_STANDINGS = new Set(['UNKNOWN', 'SHADOW_NOT_SENT_BY_IMS', 'ASSERTED_NOT_POSTED', 'NOT_ON_RECORD'])

/**
 * The refund service's checks on a relief journal that credited Allocated Inventory (resolveAllocatedReliefPosting), for a Group B journal that has since confirmed:
 * the stamps name the ledger and account credited today, the journal's own connector is that ledger, it credits the account at all, and its credit covers the recorded
 * share. A journal whose lines have been compacted off is not refused (it is counted from the record, and reported on the note, exactly as the refund service does).
 */
async function confirmedReliefRefusal(
  ledger: { activeConnector: string | null; allocatedInventoryAccount: string | null },
  shipment: { id: string; allocatedReliefConnector: string | null; allocatedReliefAccountCode: string | null },
  row: Parameters<typeof proveJournalPosting>[0][number] & { connector: string | null },
  recorded: number,
): Promise<string | null> {
  const subject = `shipment ${shipment.id}`
  // No ledger or no account today: the whole-open-debit reversal refuses (and logs why) on its own, so nothing is credited either way.
  if (!ledger.activeConnector || !ledger.allocatedInventoryAccount) return null
  if (shipment.allocatedReliefConnector && shipment.allocatedReliefConnector !== ledger.activeConnector) return `${subject} credited Allocated Inventory on ${shipment.allocatedReliefConnector}, but this reversal would be raised on ${ledger.activeConnector}`
  if (shipment.allocatedReliefAccountCode && shipment.allocatedReliefAccountCode !== ledger.allocatedInventoryAccount) return `${subject} credited account ${shipment.allocatedReliefAccountCode}, but Allocated Inventory is configured as ${ledger.allocatedInventoryAccount} today`
  if (row.connector && row.connector !== ledger.activeConnector) return `its journal was raised on ${row.connector}, but this reversal would be raised on ${ledger.activeConnector}`
  const proof = proveJournalPosting([row], ledger.allocatedInventoryAccount, 'credit')
  if (proof.kind === 'illegible') return null
  if (proof.kind === 'unproved') return `its journal is ${proof.statuses}, not a connector-confirmed posting`
  if (proof.amount <= 0) return `${subject} records £${recorded.toFixed(2)} of relief but its journal credits nothing to ${ledger.allocatedInventoryAccount}`
  if (recorded > proof.amount + 0.005) return `${subject} records £${recorded.toFixed(2)} of relief, more than the £${proof.amount.toFixed(2)} its journal credited to ${ledger.allocatedInventoryAccount} in total`
  return null
}

/**
 * JUDGE EVERY JOURNAL THE RELEASE DEPENDS ON, under the order lock.
 *
 * A journal the order NAMES as relief or debit (A2 pass rows) is judged in ANY state: a CANCELLED / FAILED relief journal does not hold the work slot,
 * yet the recorded relief it names would still be netted at face value. The order's other journal-type rows (its own, its refunds') are limited to
 * those that hold the work slot.
 *
 * GROUP B SHIPMENT RELIEF is judged per shipment, by what its named journal says about the relief figure the reversal would net:
 *   CONFIRMED_POSTED                           the relief posted: netted at face value (a ledger fact).
 *   PROVEN_NOT_POSTED                          the relief is KNOWN to be GBP 0 (IMS proved it never reached the ledger): the shipment is resolved at GBP 0
 *                                              and the whole A2 amount it would have left open is credited. No refusal. ONLY this standing zeroes by itself.
 *   ASSERTED_NOT_POSTED                        a person's word, and in practice the pre-cut-off exit ("the incumbent system owns the period"), the same meaning as a
 *                                              shadow: IMS did not send it, and whoever owns it may have posted it. NOT proof, so it is judged like a shadow: the
 *                                              operator exit decides it (the refund service refuses the same row).
 *   queued / asserted-posted / FAILED          waits: it can still change by itself (confirm it, or it posts).
 *   UNKNOWN (cancelled without proof) / SHADOW / the row is NOT ON RECORD
 *                                              unknown, and it will not change by itself. A row that retention deleted (a cancelled one, a proven-not-posted
 *                                              one, a shadow) cannot be told apart from a settled one: the gate FAILS SAFE and refuses, so what
 *                                              retention does to a row never turns a refusal into a credit. The operator exit decides it.
 * An administrator's decision, stored per journal (`accounting_relief_decisions`) and read here by every caller (the cron included), is honoured only for a journal in
 * that last state; it never overrides a journal the ledger or the queue already answers. A decision a LATER ledger fact contradicts is raised by
 * `raiseContradictedReliefDecisions` (the scheduled re-check), never silently kept.
 */
export async function assessJournalsOfOrder(
  tx: Pick<Prisma.TransactionClient, 'accountingSyncLog' | 'accountingReliefDecision' | 'salesOrder' | 'salesOrderRefund' | 'shipment'>,
  orderId: string,
): Promise<JournalAssessment> {
  const order = await tx.salesOrder.findUnique({ where: { id: orderId }, select: { allocationBatchSyncLogId: true, allocationBatchPasses: true } })
  const refunds = await tx.salesOrderRefund.findMany({ where: { orderId }, select: { id: true } })
  // The Group B shipment-relief journals the order's shipments name, and every A2 pass journal (not only the latest): each is relief or debit the credit nets.
  const shipments = await tx.shipment.findMany({ where: { orderId }, select: { id: true, allocatedReliefSyncLogId: true, allocatedReliefAmount: true, allocatedReliefConnector: true, allocatedReliefAccountCode: true } })
  const debitIds = new Set<string>()
  if (order?.allocationBatchSyncLogId) debitIds.add(order.allocationBatchSyncLogId)
  for (const pass of parseAllocationDebitPasses(order?.allocationBatchPasses) ?? []) if (pass.syncLogId) debitIds.add(pass.syncLogId)
  const reliefShipments = shipments.filter((shipment) => shipment.allocatedReliefSyncLogId && !debitIds.has(shipment.allocatedReliefSyncLogId))
  const reliefIds = new Set(reliefShipments.map((shipment) => shipment.allocatedReliefSyncLogId as string))
  const namedIds = new Set<string>([...debitIds, ...reliefIds])
  const rows = await tx.accountingSyncLog.findMany({
    where: {
      type: { in: [...JOURNAL_PAYLOAD_SYNC_TYPES] as never },
      OR: [
        { referenceType: 'SalesOrder', referenceId: orderId },
        { referenceType: 'SalesOrderRefund', referenceId: { in: refunds.map((refund) => refund.id) } },
        ...(namedIds.size > 0 ? [{ id: { in: [...namedIds] } }] : []),
      ],
    },
    select: { id: true, type: true, connector: true, payload: true, payloadAccountNets: true, ...LEDGER_STANDING_SELECT },
  })
  const unconfirmed: JournalAssessment['unconfirmed'] = rows
    .filter((row) => !reliefIds.has(row.id) && (debitIds.has(row.id) || workSlotStanding(row).slot === 'OCCUPIED'))
    .map((row) => ({ id: row.id, type: row.type, standing: ledgerStanding(row) }))
    .filter((row) => row.standing !== 'CONFIRMED_POSTED')

  const zeroedReliefShipmentIds = new Set<string>()
  const zeroedBecause: JournalAssessment['zeroedBecause'] = []
  const decidedRelief: JournalAssessment['decidedRelief'] = []
  const byId = new Map(rows.map((row) => [row.id, row]))
  const decisions = new Map(
    (reliefIds.size > 0 ? await tx.accountingReliefDecision.findMany({ where: { syncLogId: { in: [...reliefIds] } }, select: { syncLogId: true, outcome: true, decidedByUserId: true, note: true, conflictRaisedAt: true } }) : [])
      .map((decision) => [decision.syncLogId, decision]),
  )
  const blockingRelief = new Map<string, JournalAssessment['unconfirmed'][number]>()
  const addBlocking = (journalId: string, type: string, standing: string, exit?: ReliefOperatorExit, mismatch?: true) => {
    const existing = blockingRelief.get(journalId)
    if (existing) { if (exit) (existing.operatorExit ??= []).push(exit); return }
    blockingRelief.set(journalId, { id: journalId, type, standing, ...(exit ? { operatorExit: [exit] } : {}), ...(mismatch ? { mismatch } : {}) })
  }
  // The ledger the refund service would credit on TODAY (read once, only when a confirmed relief journal has to be re-checked).
  let ledger: { activeConnector: string | null; allocatedInventoryAccount: string | null } | undefined
  const readLedger = async () => {
    if (ledger) return ledger
    const { getAccountingSettingsFor, getActiveAccountingConnectorInfo } = await import('@/lib/accounting')
    const activeConnector = (await getActiveAccountingConnectorInfo().catch(() => null))?.id ?? null
    const settings = activeConnector ? await getAccountingSettingsFor(activeConnector).catch(() => null) : null
    return (ledger = { activeConnector, allocatedInventoryAccount: settings?.allocatedInventoryAccount ?? null })
  }
  for (const shipment of reliefShipments) {
    const journalId = shipment.allocatedReliefSyncLogId as string
    const recordedRelief = shipment.allocatedReliefAmount ? Number(shipment.allocatedReliefAmount.toString()) : 0
    const row = byId.get(journalId)
    const standing = row ? ledgerStanding(row) : 'NOT_ON_RECORD'
    if (standing === 'CONFIRMED_POSTED') {
      // A journal that was unproved when the refund was staged and has CONFIRMED since was never put through the refund service's amount and account checks: they are
      // re-run here, against the ledger as it is now, before its recorded relief is netted at face value. Any failure keeps the refund withheld.
      const refusal = recordedRelief > 0.005 && row ? await confirmedReliefRefusal(await readLedger(), shipment, row, recordedRelief) : null
      if (refusal) addBlocking(journalId, row?.type ?? 'DAILY_BATCH_GROUP_B', `CONFIRMED_POSTED, but the relief recorded for it does not check out: ${refusal}`, undefined, true)
      continue
    }
    if (standing === 'PROVEN_NOT_POSTED') {
      zeroedReliefShipmentIds.add(shipment.id)
      zeroedBecause.push({ shipmentId: shipment.id, journalId, standing, by: 'standing', recordedRelief })
      continue
    }
    // A journal that cannot say whether it posted, for a shipment that recorded no relief, has nothing to net either way: whether the row is gone or still there.
    const mayStillPost = row ? ['PENDING', 'PROCESSING', 'FAILED'].includes(row.status) : false
    if (!mayStillPost && recordedRelief <= 0.005 && (!row || OPERATOR_EXIT_STANDINGS.has(standing))) continue
    const operatorOnly = OPERATOR_EXIT_STANDINGS.has(standing) && !mayStillPost
    if (!operatorOnly) { addBlocking(journalId, row?.type ?? 'DAILY_BATCH_GROUP_B', standing); continue }
    const decision = decisions.get(journalId)
    // A decision the ledger has since contradicted (an alert was raised) is no longer relied on: the journal reads as undecided and the refund stays withheld.
    if (decision?.conflictRaisedAt) { addBlocking(journalId, row?.type ?? 'DAILY_BATCH_GROUP_B', `${standing} (a stored administrator decision on it was contradicted by the ledger; see the relief_decision_contradicted error on the journal)`); continue }
    if (decision?.outcome === 'NOT_POSTED') {
      zeroedReliefShipmentIds.add(shipment.id)
      zeroedBecause.push({ shipmentId: shipment.id, journalId, standing, by: 'operator', recordedRelief, decidedByUserId: decision.decidedByUserId, note: decision.note })
      decidedRelief.push({ shipmentId: shipment.id, journalId, outcome: 'NOT_POSTED', recordedRelief })
      continue
    }
    if (decision?.outcome === 'POSTED') { decidedRelief.push({ shipmentId: shipment.id, journalId, outcome: 'POSTED', recordedRelief }); continue }
    addBlocking(journalId, row?.type ?? 'DAILY_BATCH_GROUP_B', standing, { shipmentId: shipment.id, journalId, standing, recordedRelief })
  }
  unconfirmed.push(...blockingRelief.values())
  return { unconfirmed, zeroedReliefShipmentIds, zeroedBecause, decidedRelief }
}

/** The journals of an order that do NOT stand CONFIRMED_POSTED and are not resolved (empty = nothing blocks the release). See {@link assessJournalsOfOrder}. */
export async function unconfirmedJournalsOfOrder(
  tx: Pick<Prisma.TransactionClient, 'accountingSyncLog' | 'accountingReliefDecision' | 'salesOrder' | 'salesOrderRefund' | 'shipment'>,
  orderId: string,
): Promise<Array<{ id: string; type: string; standing: string }>> {
  return (await assessJournalsOfOrder(tx, orderId)).unconfirmed.map(({ id, type, standing }) => ({ id, type, standing }))
}

/** The reason a refusal on unconfirmed journals gives: what waits on itself, and what only a person can resolve. */
function unconfirmedReason(unconfirmed: JournalAssessment['unconfirmed']): string {
  const list = unconfirmed.map((row) => `${row.type} ${row.id}: ${row.standing}`).join('; ')
  const stuck = unconfirmed.filter((row) => row.operatorExit)
  const mismatched = unconfirmed.filter((row) => row.mismatch)
  const waiting = unconfirmed.length - stuck.length - mismatched.length
  const parts = [`another journal on this order is not confirmed in the ledger yet (${list})`]
  if (waiting > 0) parts.push('for a journal that is queued or only asserted the credit is raised automatically once it is confirmed or has posted')
  if (stuck.length > 0) {
    parts.push(
      'a Group B relief journal that is cancelled without proof, a shadow, settled as not posted by an operator, or no longer on record will NOT change by itself and nothing releases it automatically: an administrator must state, journal by journal, whether its relief posted '
      + '("Resolve relief" on the Sync page, with a note; the decision is kept against the journal and logged)',
    )
  }
  if (mismatched.length > 0) parts.push('a confirmed Group B relief journal whose amount, account or ledger does not match the relief recorded for it is not netted: the refund stays withheld until accounting has reconciled it (no decision applies to a confirmed journal)')
  return parts.join('; ')
}

export async function releaseWithheldFullRefundAllocationReversals(
  client: Pick<typeof db, '$transaction' | 'salesOrderRefund'>,
  options: { orderIds: readonly string[]; userId: string | null; userLabel: string; reason: string; /** Scheduled path: drop the refusal records of a refusal whose reason is unchanged since the last one logged. */ dedupeRefusals?: boolean },
): Promise<WithheldRefundReleaseResult> {
  const result: WithheldRefundReleaseResult = { released: [], stillWithheld: [], failed: [] }
  const orderIds = [...new Set(options.orderIds)]
  if (orderIds.length === 0) return result
  const candidates = await client.salesOrderRefund.findMany({
    where: {
      orderId: { in: orderIds },
      deletedAt: null,
      ...RELEASABLE_NOTE_FILTER,
      order: { refundStatus: 'FULL' },
    },
    orderBy: { createdAt: 'asc' },
    select: { id: true, orderId: true },
  })
  // One order's whole open debit is reversed once: the first refund of the order that releases clears every refund's note on it.
  const done = new Set<string>()
  // An order that threw is not tried again by its other withheld refunds in this pass (N timeouts per tick otherwise, and N failures reported).
  const failedOrders = new Set<string>()
  for (const candidate of candidates) {
    if (done.has(candidate.orderId) || failedOrders.has(candidate.orderId)) continue
    let outcome: Awaited<ReturnType<typeof releaseOne>>
    try {
      outcome = await releaseOne(client, candidate.id, candidate.orderId, options)
    } catch (error) {
      // One order that throws must not stop the others (nor go first, and fail, on every tick).
      failedOrders.add(candidate.orderId)
      result.failed.push({ refundId: candidate.id, orderId: candidate.orderId, error: (error instanceof Error ? error.message : String(error)).slice(0, 300) })
      continue
    }
    if (outcome.released) {
      done.add(candidate.orderId)
      result.released.push({ refundId: candidate.id, orderId: candidate.orderId, outcome: outcome.outcome })
    } else if (outcome.reason !== 'already released') {
      result.stillWithheld.push({ refundId: candidate.id, orderId: candidate.orderId, reason: outcome.reason, ...(outcome.operatorExit ? { operatorExit: outcome.operatorExit } : {}) })
    }
  }
  return result
}

async function releaseOne(
  client: Pick<typeof db, '$transaction'>,
  refundId: string,
  orderId: string,
  options: { userId: string | null; userLabel: string; reason: string; dedupeRefusals?: boolean},
): Promise<{ released: true; outcome: 'reversed' | 'nothing_open' } | { released: false; reason: string; operatorExit?: ReliefOperatorExit[] }> {
  return client.$transaction(async (tx: Prisma.TransactionClient) => {
    await lockSalesOrder(tx, orderId)
    // Re-read under the lock: a concurrent release (or a staging) may have cleared the note already.
    const refund = await tx.salesOrderRefund.findUnique({
      where: { id: refundId },
      select: { id: true, deletedAt: true, allocationBasisUnresolved: true, order: { select: { refundStatus: true } } },
    })
    if (!refund || refund.deletedAt || !refund.allocationBasisUnresolved) return { released: false as const, reason: 'already released' }
    if (refund.order.refundStatus !== 'FULL') return { released: false as const, reason: 'the order is no longer fully refunded' }
    // EVERY blocking reason of EVERY withheld refund of the order must be one this gate re-checks. A reason it does not look at (relief on another connector / account, relief
    // naming no journal, relief larger than its journal, a prior refund's reversal cancelled without proof) would be netted at face value and its finding wiped by the clear below.
    const withheldNotes = await tx.salesOrderRefund.findMany({ where: { orderId, deletedAt: null, ...RELEASABLE_NOTE_FILTER }, select: { id: true, allocationBasisUnresolved: true } })
    if (!isReleasableWithheldRefusal(refund.allocationBasisUnresolved) || withheldNotes.some((row) => !isReleasableWithheldRefusal(row.allocationBasisUnresolved ?? ''))) {
      return { released: false as const, reason: 'the refund is also withheld for a reason this release does not re-check (relief on another connector or account, relief naming no journal, relief larger than its journal, or an earlier refund\'s reversal that is unproved): its note is left untouched; see the finding on the order' }
    }

    // Goods that left and are still waiting for the daily batch keep their Allocated debit for it (DR COGS); crediting the
    // whole open balance now would give it back to Inventory. Released on a later pass.
    const awaitingBatch = await tx.shipment.count({ where: { orderId, status: 'SHIPPED', shipmentJournalDate: null, cogsRelievedFromInventoryAt: null, lines: { some: { qty: { gt: 0 } } } } })
    if (awaitingBatch > 0) return { released: false as const, reason: 'a dispatched shipment of this order is waiting for the daily batch; the release is retried after it has been journaled' }

    // EVERY journal the refusal may depend on must read confirmed, judged now, under the lock. Nothing is queued while one does not.
    const assessment = await assessJournalsOfOrder(tx, orderId)
    if (assessment.unconfirmed.length > 0) {
      const operatorExit = assessment.unconfirmed.flatMap((row) => row.operatorExit ?? [])
      return { released: false as const, reason: unconfirmedReason(assessment.unconfirmed), ...(operatorExit.length > 0 ? { operatorExit } : {}) }
    }

    const knownRefusalIds = new Set((await tx.activityLog.findMany({ where: { entityType: 'SALES_ORDER', entityId: orderId, action: { in: REFUSAL_ACTIONS } }, select: { id: true } })).map((row) => row.id))
    const reversal = await reverseOrphanedAllocationPosting(tx, orderId, [], {
      why: `full refund ${refundId}: the journals it was withheld on were checked in the ledger`,
      zeroedReliefShipmentIds: assessment.zeroedReliefShipmentIds,
    })
    if (reversal === 'not_reversed') {
      await dedupeRefusalRecords(tx, orderId, knownRefusalIds, options.dedupeRefusals === true)
      return { released: false as const, reason: 'the reversal is still refused (see the Allocated Inventory reversal finding on the order): the open balance cannot be established. It is retried automatically; check the finding on the order.' }
    }
    // A release that now succeeds forgets the remembered refusal, so a later stuck cycle is logged afresh.
    await tx.activityLog.deleteMany({ where: { entityType: 'SALES_ORDER', entityId: orderId, action: REFUSAL_STATE_ACTION } })
    // Credited (or nothing was open): every refund of the order withheld on an assertion is resolved by the order's whole open debit being reversed.
    // The A2 stamp is cleared with it, exactly as a full refund whose basis resolved does.
    // Only the blocking-reasons head is cleared: the assumed-relief and cap findings after the end marker are not re-checked by the gate (and the release nets the same
    // assumed figures), so they stay on the note and the standing finding keeps reporting them. A legacy note (no end marker) carries none the release can keep.
    let clearedCount = 0
    for (const note of withheldNotes) {
      const cleared = await tx.salesOrderRefund.updateMany({
        // The note as read under the lock: a note that changed since is left alone.
        where: { id: note.id, deletedAt: null, allocationBasisUnresolved: note.allocationBasisUnresolved },
        data: { allocationBasisUnresolved: noteAfterBlockingReasonsCleared(note.allocationBasisUnresolved ?? '') },
      })
      clearedCount += cleared.count
    }
    const cleared = { count: clearedCount }
    await tx.salesOrder.update({
      where: { id: orderId },
      data: { inventoryAllocatedDate: null, inventoryAllocatedBatchRef: null, allocationBatchSyncLogId: null, allocationBatchConnector: null, allocationBatchAccountCode: null },
    })
    await logActivityInTransaction(tx, {
      entityType: 'SALES_ORDER',
      entityId: orderId,
      action: 'refund_allocation_reversal_released_after_ledger_check',
      tag: 'accounting',
      level: 'WARNING',
      description: `${options.userLabel} checked the journal that withheld the Allocated Inventory reversal of full refund ${refundId} (${options.reason}). `
        + (reversal === 'reversed' ? 'The order\'s whole open Allocated Inventory debit was queued for reversal (DR Inventory / CR Allocated Inventory), capped by the relief already recorded.' : 'Nothing was open to reverse.')
        + ` ${cleared.count} refund note(s) on this order were cleared.`
        + (assessment.zeroedBecause.length > 0
          ? ` Group B relief was netted as GBP 0 for ${assessment.zeroedBecause.length} shipment(s) because its journal did not post: `
            + assessment.zeroedBecause.map((z) => `shipment ${z.shipmentId} (journal ${z.journalId}, ${z.by === 'operator' ? `an administrator (user ${z.decidedByUserId}) stated it did not post: ${z.note}` : z.standing}, recorded relief £${z.recordedRelief.toFixed(2)})`).join('; ') + '.'
          : ''),
      metadata: { orderId, refundId, reversal, clearedNotes: cleared.count, zeroedRelief: assessment.zeroedBecause, decidedRelief: assessment.decidedRelief },
      userId: options.userId,
    })
    return { released: true as const, outcome: reversal }
  }, RELEASE_TX_OPTIONS)
}

/**
 * The refusal records the reversal just wrote (ERROR rows it adds on every refused attempt) are kept on Retry release and confirmation, and on the scheduled
 * re-check only when their content differs from the last refusal remembered for the order: an unchanged refusal repeated every 5 minutes (~288 a day per stuck
 * order) would bury the genuine ERROR rows. The remembered state is one row per order (signature, reason, at), updated in place.
 */
async function dedupeRefusalRecords(tx: Prisma.TransactionClient, orderId: string, knownIds: ReadonlySet<string>, scheduled: boolean): Promise<void> {
  const written = (await tx.activityLog.findMany({
    where: { entityType: 'SALES_ORDER', entityId: orderId, action: { in: REFUSAL_ACTIONS } },
    select: { id: true, action: true, description: true },
    orderBy: { createdAt: 'asc' },
  })).filter((row) => !knownIds.has(row.id))
  if (written.length === 0) return
  const reason = written.map((row) => `${row.action}: ${row.description}`).join('\n')
  // A STABLE KEY: the random token / ids a description embeds are stripped, so the same cause reads as the same refusal tick after tick.
  const signature = createHash('sha256').update(reason.replace(UUID_PATTERN, '<id>')).digest('hex')
  const state = await tx.activityLog.findFirst({ where: { entityType: 'SALES_ORDER', entityId: orderId, action: REFUSAL_STATE_ACTION }, select: { id: true, metadata: true }, orderBy: { createdAt: 'desc' } })
  const lastSignature = (state?.metadata as { signature?: unknown } | null | undefined)?.signature
  const metadata = { signature, reason: reason.slice(0, 2000), at: new Date().toISOString() }
  if (scheduled && lastSignature === signature) {
    // Unchanged since the last refusal that was logged: drop the duplicate rows, keep the state as it was.
    await tx.activityLog.deleteMany({ where: { id: { in: written.map((row) => row.id) } } })
    return
  }
  if (state) await tx.activityLog.update({ where: { id: state.id }, data: { metadata, description: 'The last Allocated Inventory reversal refusal logged for this order (kept so the scheduled re-check logs only a changed reason).' } })
  else {
    await logActivityInTransaction(tx, {
      entityType: 'SALES_ORDER', entityId: orderId, action: REFUSAL_STATE_ACTION, tag: 'accounting', level: 'INFO',
      description: 'The last Allocated Inventory reversal refusal logged for this order (kept so the scheduled re-check logs only a changed reason).',
      metadata, userId: null,
    })
  }
}

/**
 * RECORD AN ADMINISTRATOR'S DECISION ON ONE GROUP B RELIEF JOURNAL (the durable half of the operator exit). One row per journal: the release and its scheduled
 * re-check read it, so a decision followed by a refused reversal is retried with the decision still applied.
 *  - Refused unless the journal is in a state only a person can answer: cancelled without proof, a shadow, settled as not posted, or no longer on record (and a shipment names it).
 *    A journal that is confirmed, proven not posted, queued or failed is answered (or may still be answered) by the ledger and the queue, never by a decision.
 *  - The same answer again is a no-op; the CONTRADICTING answer is refused (the first stands: two administrators cannot give one journal opposite treatment).
 */
export async function recordReliefDecision(
  client: Pick<typeof db, 'accountingSyncLog' | 'accountingReliefDecision' | 'shipment'> & Partial<Pick<typeof db, '$transaction'>>,
  input: { syncLogId: string; outcome: ReliefOutcome; userId: string; note: string },
  /** When given (and the client can open a transaction), the journal-level activity row is written IN THE SAME transaction as the stored decision, so a decision never exists without its trace. */
  audit?: { userLabel: string },
): Promise<{ ok: true; created: boolean } | { ok: false; code: 'NOT_DECIDABLE' | 'CONTRADICTS_EARLIER_DECISION' | 'NO_SHIPMENT'; reason: string }> {
  const named = await client.shipment.findFirst({ where: { allocatedReliefSyncLogId: input.syncLogId }, select: { id: true } })
  if (!named) return { ok: false, code: 'NO_SHIPMENT', reason: `no shipment names journal ${input.syncLogId} as its Group B relief` }
  const row = await client.accountingSyncLog.findUnique({ where: { id: input.syncLogId }, select: { id: true, ...LEDGER_STANDING_SELECT } })
  if (row) {
    const standing = ledgerStanding(row)
    if (!OPERATOR_EXIT_STANDINGS.has(standing) || ['PENDING', 'PROCESSING', 'FAILED'].includes(row.status)) {
      return { ok: false, code: 'NOT_DECIDABLE', reason: `journal ${input.syncLogId} reads ${standing} (${row.status}): the ledger or the queue answers for it, so no decision is taken` }
    }
  }
  const earlier = await client.accountingReliefDecision.findUnique({ where: { syncLogId: input.syncLogId }, select: { outcome: true } })
  if (earlier) {
    return earlier.outcome === input.outcome
      ? { ok: true, created: false }
      : { ok: false, code: 'CONTRADICTS_EARLIER_DECISION', reason: `journal ${input.syncLogId} was already decided ${earlier.outcome} by an administrator; a contradicting decision is refused (resolve it with accounting, not by deciding again)` }
  }
  try {
    const data = { syncLogId: input.syncLogId, outcome: input.outcome, decidedByUserId: input.userId, note: input.note }
    if (audit && client.$transaction) {
      await client.$transaction(async (tx: Prisma.TransactionClient) => {
        await tx.accountingReliefDecision.create({ data })
        await logActivityInTransaction(tx, {
          entityType: 'SYSTEM',
          entityId: input.syncLogId,
          action: 'relief_decision_recorded',
          tag: 'accounting',
          level: 'WARNING',
          description: `${audit.userLabel} decided that Group B relief journal ${input.syncLogId} ${input.outcome === 'NOT_POSTED' ? 'did NOT post (relief GBP 0)' : 'POSTED (the recorded relief is netted)'} with the note "${input.note}". The decision is kept against the journal and applied to any fully refunded order withheld on it, now or later.`,
          metadata: { syncLogId: input.syncLogId, outcome: input.outcome, note: input.note },
          userId: input.userId,
        })
      })
    } else {
      await client.accountingReliefDecision.create({ data })
    }
    return { ok: true, created: true }
  } catch (error) {
    if ((error as { code?: string } | null)?.code !== 'P2002') throw error
    const raced = await client.accountingReliefDecision.findUnique({ where: { syncLogId: input.syncLogId }, select: { outcome: true } })
    return raced?.outcome === input.outcome ? { ok: true, created: false } : { ok: false, code: 'CONTRADICTS_EARLIER_DECISION', reason: `journal ${input.syncLogId} was decided the other way at the same moment; the first decision stands` }
  }
}

/**
 * A STORED DECISION THAT A LATER LEDGER FACT CONTRADICTS, RAISED LOUDLY (once). NOT_POSTED on a journal that has since read CONFIRMED_POSTED (or ASSERTED_POSTED) means the
 * relief posted AND any credit raised on it was raised without netting it (a double credit of the recorded relief); POSTED on one since PROVEN_NOT_POSTED means the
 * relief was netted although it never posted (the credit was short). An ERROR activity row names the journal, the decision, who made it and the orders whose
 * shipments name it. Run by the scheduled re-check; `conflictRaisedAt` makes it once per decision.
 */
export async function raiseContradictedReliefDecisions(
  client: Pick<typeof db, 'accountingSyncLog' | 'accountingReliefDecision' | 'shipment' | 'activityLog'>,
): Promise<number> {
  let raised = 0
  for (let cursor: string | undefined; ;) {
    const page = await client.accountingReliefDecision.findMany({
      where: { conflictRaisedAt: null },
      select: { id: true, syncLogId: true, outcome: true, decidedByUserId: true, note: true },
      orderBy: { id: 'asc' },
      take: PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    })
    if (page.length === 0) break
    const rows = await client.accountingSyncLog.findMany({ where: { id: { in: page.map((d) => d.syncLogId) } }, select: { id: true, ...LEDGER_STANDING_SELECT } })
    const byId = new Map(rows.map((row) => [row.id, row]))
    for (const decision of page) {
      const row = byId.get(decision.syncLogId)
      const standing = row ? ledgerStanding(row) : null
      // NOT_POSTED is contradicted by the relief having posted (CONFIRMED_POSTED) or by a document id now typed against the journal (ASSERTED_POSTED: a document exists);
      // POSTED is contradicted by IMS having proved the journal never reached the ledger.
      const contradicted = (decision.outcome === 'NOT_POSTED' && (standing === 'CONFIRMED_POSTED' || standing === 'ASSERTED_POSTED')) || (decision.outcome === 'POSTED' && standing === 'PROVEN_NOT_POSTED')
      if (!contradicted) continue
      const shipments = await client.shipment.findMany({ where: { allocatedReliefSyncLogId: decision.syncLogId }, select: { orderId: true }, take: 200 })
      const orderIds = [...new Set(shipments.map((shipment) => shipment.orderId))]
      // The orders that were ACTUALLY released on this decision (the release row names the journal in `decidedRelief`, whichever answer was applied). A decision no release has
      // used yet changed no money, and the wording must not send accounting looking for a correction that does not exist.
      const releases = orderIds.length > 0
        ? await client.activityLog.findMany({ where: { entityType: 'SALES_ORDER', entityId: { in: orderIds }, action: 'refund_allocation_reversal_released_after_ledger_check' }, select: { entityId: true, metadata: true } })
        : []
      const releasedOrderIds = [...new Set(releases.filter((row) => {
        const metadata = row.metadata as { zeroedRelief?: unknown; decidedRelief?: unknown } | null
        const names = (list: unknown, by?: string) => Array.isArray(list) && list.some((entry) => {
          const item = entry as { journalId?: unknown; by?: unknown } | null
          return item?.journalId === decision.syncLogId && (by === undefined || item?.by === by)
        })
        // A journal the release zeroed BY STANDING (proven not posted) was not settled on the decision: only an operator-zeroed entry (a release row written before `decidedRelief` existed) counts.
        return names(metadata?.decidedRelief) || names(metadata?.zeroedRelief, 'operator')
      }).map((row) => row.entityId as string))]
      const used = releasedOrderIds.length > 0
      await client.activityLog.create({
        data: {
          entityType: 'SYSTEM',
          entityId: decision.syncLogId,
          action: 'relief_decision_contradicted',
          tag: 'accounting',
          level: used ? 'ERROR' : 'WARNING',
          description: `An administrator (user ${decision.decidedByUserId}) decided that Group B relief journal ${decision.syncLogId} ${decision.outcome === 'NOT_POSTED' ? 'did NOT post' : 'POSTED'} (${decision.note}), but it now reads ${standing}. `
            + (!used
              ? 'No fully refunded order has been released on that decision yet, so no money moved on it; the stored decision now contradicts the ledger and must not be relied on: do not release a refund on it, and ask accounting what the journal holds. '
              : decision.outcome === 'NOT_POSTED'
              ? 'Its relief DID reach the ledger (or a document exists for it), so the orders released on that decision were credited without netting it: Allocated Inventory is over-credited by that relief. '
              : 'Its relief never reached the ledger, so the orders released on that decision netted relief that was never posted: Allocated Inventory is under-credited by that relief. ')
            + `Orders released on it: ${releasedOrderIds.join(', ') || 'none'}. Orders whose shipments name it: ${orderIds.join(', ') || 'none'}. `
            + (used ? 'Accounting has to correct the accounts for it; the decision cannot be changed in IMS.' : 'The decision cannot be changed in IMS.'),
          metadata: { syncLogId: decision.syncLogId, outcome: decision.outcome, standing, orderIds, releasedOrderIds },
        },
      })
      await client.accountingReliefDecision.update({ where: { id: decision.id }, data: { conflictRaisedAt: new Date() } })
      raised += 1
    }
    if (page.length < PAGE) break
    cursor = page[page.length - 1].id
  }
  return raised
}

/**
 * THE SCHEDULED RE-CHECK: every withheld full refund, in pages, through the same gated release. Idempotent and safe to run on every tick: an order whose
 * journals are not all confirmed is left untouched (the gate refuses before anything is queued), and a released order has no note left to find.
 */
export async function sweepWithheldFullRefunds(
  client: Pick<typeof db, '$transaction' | 'salesOrderRefund'> & Partial<Pick<typeof db, 'accountingSyncLog' | 'accountingReliefDecision' | 'shipment' | 'activityLog'>>,
): Promise<{ orders: number; released: number; stillWithheld: number; failed: Array<{ refundId: string; orderId: string; error: string }> }> {
  // Decisions a later ledger fact contradicts are raised first (once each); a failure here must not stop the release re-check.
  let conflictCheckError: string | null = null
  try { if (client.accountingSyncLog && client.accountingReliefDecision && client.shipment && client.activityLog) await raiseContradictedReliefDecisions(client as Parameters<typeof raiseContradictedReliefDecisions>[0]) } catch (error) { conflictCheckError = (error instanceof Error ? error.message : String(error)).slice(0, 300) }
  const orderIds = await withheldFullRefundOrderIds(client)
  const result = await releaseWithheldFullRefundAllocationReversals(client, { orderIds, userId: null, userLabel: 'the scheduled re-check', reason: 'scheduled re-check of withheld full refunds', dedupeRefusals: true })
  // A failed conflict check is REPORTED (the cron carries `failed` into its errors), not swallowed.
  const failed = conflictCheckError ? [...result.failed, { refundId: '', orderId: 'relief-decision-conflict-check', error: conflictCheckError }] : result.failed
  return { orders: orderIds.length, released: result.released.length, stillWithheld: result.stillWithheld.length, failed }
}
