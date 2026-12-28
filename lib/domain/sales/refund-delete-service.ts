import { restageReturnCasesOfOrder } from '@/lib/domain/returns/stage'
import { isRefundAwaitingPayment } from '@/lib/domain/sales/refund-payment-hold'
import { Prisma } from '@/app/generated/prisma/client'
import { businessDateYmd } from '@/lib/business-date'
import { parseBatchDay } from '@/lib/domain/accounting/daily-batch-event-date'
import type { db } from '@/lib/db'
import { isRegisteredAccountingConnector } from '@/lib/connectors/accounting-registry'
import { queueAccountingSyncTxWithOutcome } from '@/lib/accounting'
import { ledgerStanding, mayHaveReachedLedger, namesADocument } from '@/lib/domain/accounting/ledger-standing'
import { UNCLAIMED_ATTEMPT_REVISION } from '@/lib/domain/accounting/sync-log-attempt'
import { ATTEMPT_PROVEN_NEVER_MADE_WHERE, STAMPED_MONEY_TYPES } from '@/lib/domain/accounting/money-attempt-provenance'
import { voidMirroredAccountingEventsForOrder } from '@/lib/domain/accounting/accounting-event-mirror'
import { recordCogsSubledgerMovement } from '@/lib/domain/accounting/cogs-subledger-movement'
import { XERO_BOOKS_LOCK_DATE_KEY } from '@/lib/connectors/xero/books-lock-date'
import { lockSalesOrder, lockStockLevels } from '@/lib/domain/sales/allocation-service'
import { resolveRefundReservationReleaseOutbox } from '@/lib/domain/sales/refund-reservation-release-outbox'
import { REFUND_DELETE_TASK_REASONS } from '@/lib/domain/sales/refund-delete-task-reasons'
import { buildOutboxIdempotencyKey } from '@/lib/domain/integrations/outbox'
import { lockPostingKey } from '@/lib/domain/accounting/posting-suppression'
import { ADOPTION_RECLASS_POSTING_SCOPE } from '@/lib/domain/accounting/posting-refusal-kinds'
import { toDecimal } from '@/lib/domain/math/decimal'
import { refundCreditNotePostingKey } from '@/lib/domain/accounting/refund-credit-note-refusal'
import {
  IMS_RECORDED_REFUND_SOURCE,
  REFUND_DELETE_SETTING,
  creditNoteDay,
  refundDeleteCounterDate,
  isOnOrBeforeLockDate,
  refundDeleteEnabledFromSetting,
  refundDeleteRefusals,
  refundDispositionAfterDelete,
  type RefundDeleteEvaluation,
  type RefundDeleteRefusal,
} from '@/lib/domain/sales/refund-delete-policy'
import { findOrderShipmentShortfall } from '@/lib/domain/sales/shipment-service'
import { isFullyShippedTerminalStatus } from '@/lib/domain/accounting/revenue-recognition'

/**
 * o3d-ngmt.22: DELETE A REFUND RECORDED IN ERROR, AND UNWIND EXACTLY WHAT IT POSTED.
 *
 * Everything below runs in ONE transaction under the order lock (the lock createSalesOrderRefund and the dispatch both take), so it is
 * serialised against a second refund and against a shipment on the same order. The pieces, and the one rule behind them: each is undone from
 * the RECORD of what the refund did, never recomputed (see refund-delete-policy.ts for why that makes the result independent of how refund
 * COGS reversal is valued).
 *
 *   stock         the refund's own RETURN_INBOUND movement(s) and the cost layers that return created (tagged by `returnMovementId`) are
 *                 removed and the stock level goes down by the recorded quantity. Refused if any of it has since been consumed, revalued,
 *                 reserved or moved.
 *   COGS journal  the refund's COGS_REVERSAL row. Never sent: retired (CANCELLED). Posted: a counter-journal is queued with its debit and
 *                 credit lines swapped, at the amounts the original carries. Either way the COGS sub-ledger gets the exact opposite of the
 *                 row the refund recorded, so the sub-ledger nets back to the pre-refund state.
 *   credit note   never sent: retired. Posted: a CREDIT_NOTE_VOID row is queued through the outbox (idempotent and resumable: the void reads
 *                 the document first). Nothing is sent from here, and nothing at all leaves while the outbound write hold is on.
 *   reservations  the durable release job is resolved so it cannot run against a refund that no longer exists; the caller re-allocates the
 *                 order after the commit.
 *   the record    SOFT DELETE: the refund row stays for audit, marked deleted (deletedAt) and skipped by readers, and its lines are copied whole into the tombstone; the credit note's PDF
 *                 records are withdrawn and its fetch state closed; a tombstone (SalesOrderRefundDeletion) keeps
 *                 what it carried and what was reversed, and is the idempotency anchor for a retry.
 *
 * WHAT IT DELIBERATELY DOES NOT UNWIND, AND REFUSES INSTEAD: a refund that moved unearned revenue / allocated inventory, routed goods in transit,
 * was netted by a daily batch, or fed the Group B per-shipment return costing. Those mutate order-level accounting state (the deferral and
 * allocation attribution) that cannot be put back from the refund's own record.
 */

type Tx = Prisma.TransactionClient
export type RefundDeleteClient = typeof db | Tx

function isTx(client: RefundDeleteClient): client is Tx {
  return typeof (client as typeof db).$transaction !== 'function'
}

async function inTransaction<T>(client: RefundDeleteClient, fn: (tx: Tx) => Promise<T>): Promise<T> {
  // A copy of the options, never the shared object (see runInTransaction in refund-service.ts for the P2028 this avoids).
  return isTx(client) ? fn(client) : (client as typeof db).$transaction(fn, { maxWait: 5000, timeout: 30000 })
}

export const SYNC_ROW_SELECT = {
  id: true,
  type: true,
  status: true,
  connector: true,
  externalTransactionId: true,
  abandonedBeforeRemoteCall: true,
  settlementBasis: true,
  attemptRevision: true,
  remoteAttemptedAt: true,
  attemptStampingCustodyAt: true,
  payload: true,
} as const

type SyncRow = {
  id: string
  type: string
  status: string
  connector: string
  externalTransactionId: string | null
  abandonedBeforeRemoteCall: boolean | null
  settlementBasis: string | null
  attemptRevision: number
  remoteAttemptedAt: Date | null
  attemptStampingCustodyAt: Date | null
  payload: unknown
}

function payloadRecord(payload: unknown): Record<string, unknown> {
  return typeof payload === 'object' && payload !== null && !Array.isArray(payload) ? (payload as Record<string, unknown>) : {}
}

/**
 * A queued row that has provably never been attempted: nothing could have reached the ledger from it.
 *
 * #1127 R2 (defence in depth): `remoteAttemptedAt` is stamped by the MONEY fence only (STAMPED_MONEY_TYPES). A credit note, a COGS reversal or any other type is
 * never stamped, so for those a null stamp under custody proves nothing about a claim whose response was lost; such a row counts as never attempted only while it
 * has never been CLAIMED (attemptRevision still UNCLAIMED_ATTEMPT_REVISION; a claim mints revision >= 1), as the orphan sweep and the cancelled-order retirement
 * require.
 */
function neverAttempted(row: SyncRow): boolean {
  const stampedType = (STAMPED_MONEY_TYPES as readonly string[]).includes(row.type)
  return row.remoteAttemptedAt === null && row.attemptStampingCustodyAt !== null && !namesADocument(row)
    && (stampedType || row.attemptRevision === UNCLAIMED_ATTEMPT_REVISION)
}

export type SyncDisposition =
  | { kind: 'ignore' }
  | { kind: 'retire' }
  | { kind: 'posted' }
  | { kind: 'refuse'; refusal: RefundDeleteRefusal }

/**
 * What one of the refund's accounting rows needs. Decided from the row's own standing (ledger-standing.ts), with the unproven answer being
 * a refusal: a row that may have reached the ledger without IMS recording it is never retired on a guess.
 */
export function classifyRefundSyncRow(row: SyncRow, what: string): SyncDisposition {
  const standing = ledgerStanding(row)
  // Proven never posted (a cancelled row stamped so): finished business. A shadow, an assertion or an unproven cancel may stand in the ledger.
  if (standing === 'PROVEN_NOT_POSTED') return { kind: 'ignore' }
  if (standing === 'CONFIRMED_POSTED' || standing === 'ASSERTED_POSTED') return { kind: 'posted' }
  if (row.status === 'PROCESSING') return { kind: 'refuse', refusal: refundDeleteRefusals.accountingInFlight(what) }
  if ((row.status === 'PENDING' || row.status === 'FAILED') && neverAttempted(row)) return { kind: 'retire' }
  return { kind: 'refuse', refusal: refundDeleteRefusals.accountingUncertain(what) }
}

type MovementPlan = { id: string; productId: string; warehouseId: string; qty: Prisma.Decimal; unitCostBase: Prisma.Decimal | null; totalValueBase: Prisma.Decimal | null }
type LayerPlan = { id: string; productId: string; warehouseId: string; qty: Prisma.Decimal }

export type RefundDeletePlan = {
  refundId: string
  orderId: string
  /** The CREDIT_NOTE_VOID row of a two-phase delete already queued for this refund, if any. */
  voidRow: { id: string; status: string } | null
  creditNote: { row: SyncRow | null; disposition: SyncDisposition['kind']; ledgerId: string | null; connector: string | null; number: string | null }
  cogs: { row: SyncRow | null; disposition: SyncDisposition['kind'] }
  /** A removal withdrawal only: the refund's never-sent UNEARNED_REV_REVERSAL / ALLOCATION_REVERSAL journals, retired with it. */
  journals: SyncRow[]
  movements: MovementPlan[]
  layers: LayerPlan[]
}

export type RefundDeleteEvaluationResult = RefundDeleteEvaluation & { plan: RefundDeletePlan | null; alreadyDeleted: boolean }

async function readLockDate(tx: Tx): Promise<string | null> {
  const row = await tx.setting.findUnique({ where: { key: XERO_BOOKS_LOCK_DATE_KEY }, select: { value: true } })
  return row?.value ?? null
}

/**
 * Whether deleting the refund would leave an order that is marked as shipped owing units it did not owe before: units
 * refunded before they went. An order with no shipment at all that already owed units is one IMS never tracked the
 * dispatch of (an imported history), and is left alone.
 */
async function deleteWouldLeaveShippedOrderShort(tx: Tx, orderId: string, without: { refundId: string; refundStatus: string }): Promise<boolean> {
  const before = await findOrderShipmentShortfall(tx as never, orderId) ?? []
  const after = await findOrderShipmentShortfall(tx as never, orderId, without) ?? []
  const owed = new Map(before.map((line) => [`${line.lineId}|${line.productId}`, line.outstandingQty]))
  if (!after.some((line) => line.outstandingQty > (owed.get(`${line.lineId}|${line.productId}`) ?? 0))) return false
  return before.length === 0 || await tx.shipment.count({ where: { orderId, releaseOnly: false } }) > 0
}

/**
 * EVERY REASON A REFUND CANNOT BE DELETED, from what is stored. Read only and race-free only under the order lock: the writer calls it
 * under that lock, the order page calls it without one just to say why a button is missing (the writer re-checks).
 */
export async function evaluateRefundDeletion(client: RefundDeleteClient, refundId: string, opts: { voidConfirmed?: boolean; removalWithdrawal?: boolean } = {}): Promise<RefundDeleteEvaluationResult> {
  const tx = client as Tx
  const refund = await tx.salesOrderRefund.findUnique({
    where: { id: refundId },
    select: {
      id: true,
      orderId: true,
      source: true,
      externalRefundId: true,
      chargeback: true,
      deletedAt: true,
      creditNoteNumber: true,
      accountingCreditNoteId: true,
      accountingCreditNoteConnector: true,
      accountingRetryRequired: true,
      paymentState: true,
      returnInTransit: true,
      returnCostSplit: true,
      deferralAdjustmentRef: true,
      allocatedReliefAmount: true,
      refundedAt: true,
      totalsBasis: true,
      payments: { select: { id: true } },
      returnExpectation: { select: { id: true } },
      exchangeLines: { select: { id: true }, take: 1 },
      order: {
        select: {
          id: true,
          status: true,
          erasedAt: true,
          totalBase: true,
          taxBase: true,
          storeCreditForeign: true,
          storeCreditAssessment: true,
          fxRateToBase: true,
          customer: { select: { gdprAnonymisedAt: true } },
        },
      },
    },
  })
  // SOFT DELETE: a deleted refund is still a row, marked. It reads as already deleted (the idempotent retry), never as a live refund to refuse or unwind again.
  if (refund?.deletedAt) return { eligible: false, refusals: [], plan: null, alreadyDeleted: true }
  if (!refund) {
    const tombstone = await tx.salesOrderRefundDeletion.findUnique({ where: { refundId }, select: { id: true } })
    return { eligible: false, refusals: [], plan: null, alreadyDeleted: tombstone !== null }
  }

  const refusals: RefundDeleteRefusal[] = []
  const setting = await tx.setting.findUnique({ where: { key: REFUND_DELETE_SETTING }, select: { value: true } })
  // A REMOVAL WITHDRAWAL (the payment came back, so the credit note IMS raised for it must not go out) is IMS's own act and never an operator's delete: it does not depend on the
  // delete setting and is allowed for an automatically raised refund. It still refuses everything else below, and it never queues a void (see `removalWithdrawal` in deleteSalesOrderRefund).
  if (!opts.removalWithdrawal && !refundDeleteEnabledFromSetting(setting?.value)) refusals.push(refundDeleteRefusals.settingOff())

  const order = refund.order
  if (order.erasedAt !== null || order.customer?.gdprAnonymisedAt != null) refusals.push(refundDeleteRefusals.orderErased())

  if (refund.externalRefundId !== null || refund.source === 'WOO_SYNC') refusals.push(refundDeleteRefusals.woocommerceOrigin())
  else if (!opts.removalWithdrawal && (refund.source !== IMS_RECORDED_REFUND_SOURCE || refund.chargeback)) refusals.push(refundDeleteRefusals.automaticOrigin())
  else if (opts.removalWithdrawal && refund.chargeback) refusals.push(refundDeleteRefusals.automaticOrigin())

  if (toDecimal(order.storeCreditForeign).gt(0) || order.storeCreditAssessment === 'REVIEW_REQUIRED') refusals.push(refundDeleteRefusals.storeCreditOrder())

  if (refund.payments.length > 0) refusals.push(refundDeleteRefusals.creditNoteSettled(refund.payments.length))
  if (refund.returnExpectation !== null || refund.returnInTransit) refusals.push(refundDeleteRefusals.inTransitReturn())
  // A refund that came with an exchange has replacement lines on the order pointing at it: they hold stock and sit on the invoice, so the refund is not taken out from under them.
  if (refund.exchangeLines.length > 0) refusals.push(refundDeleteRefusals.exchangeRefund())
  // A requested refund is withdrawn by its own step (not built yet), never by a delete: the delete would leave its unposted revenue amount counted.
  if (isRefundAwaitingPayment(refund)) refusals.push(refundDeleteRefusals.awaitingPayment())
  if (refund.accountingRetryRequired) refusals.push(refundDeleteRefusals.accountingUnfinished())
  if (refund.deferralAdjustmentRef !== null) refusals.push(refundDeleteRefusals.journalUnsupported('revenue through a daily-batch deferral adjustment'))
  if (refund.allocatedReliefAmount !== null && toDecimal(refund.allocatedReliefAmount).gt(0)) refusals.push(refundDeleteRefusals.journalUnsupported('allocated inventory'))
  // A refund that returned stock of a shipment not yet journaled leaves its cost to the daily batch (returnCostSplit). Until the batch books it,
  // deleting the refund simply takes it out of the batch's reading; once the batch has booked it (a sub-ledger row keyed on the refund), it is posted.
  if (refund.returnCostSplit !== null) {
    const booked = await tx.cogsSubledgerMovement.count({ where: { sourceRef: refund.id, idempotencyKey: { startsWith: 'refund-unjournaled-return:' } } })
    // The sub-ledger row is not proof enough: an all-warranty return books DR Inventory / CR warranty account and its COGS row is zero (never written). Group B books the credit in the same
    // transaction that journals the shipment, so a split shipment that is now journaled has been booked.
    const splitShipmentIds = (Array.isArray(refund.returnCostSplit) ? refund.returnCostSplit as Array<{ shipmentId?: string }> : []).flatMap((part) => (part?.shipmentId ? [part.shipmentId] : []))
    const journaledSplitShipments = splitShipmentIds.length === 0 ? 0 : await tx.shipment.count({ where: { id: { in: splitShipmentIds }, shipmentJournalDate: { not: null } } })
    if (booked > 0 || journaledSplitShipments > 0) refusals.push(refundDeleteRefusals.journalUnsupported('returned-stock cost already booked by the daily batch'))
  }

  // The other refunds on the order: the status must be recomputable after this one goes.
  const remaining = await tx.salesOrderRefund.findMany({ where: { orderId: refund.orderId, id: { not: refund.id }, deletedAt: null }, select: { totalBase: true, totalsBasis: true } })
  const dispositionAfter = refundDispositionAfterDelete({ orderTotalBase: order.totalBase, orderTaxBase: order.taxBase, orderStoreCreditForeign: order.storeCreditForeign, orderStoreCreditAssessment: order.storeCreditAssessment, orderFxRateToBase: order.fxRateToBase, remaining })
  if (dispositionAfter === null) refusals.push(refundDeleteRefusals.legacyBasis())
  // IMS's own withdrawal is not held to this: refusing it would let a credit note for money that was received go out.
  else if (!opts.removalWithdrawal && isFullyShippedTerminalStatus(order.status)
    && await deleteWouldLeaveShippedOrderShort(tx, order.id, { refundId: refund.id, refundStatus: dispositionAfter })) {
    refusals.push(refundDeleteRefusals.orderClosedShort())
  }

  // ---- accounting rows ----
  const syncs = (await tx.accountingSyncLog.findMany({ where: { referenceType: 'SalesOrderRefund', referenceId: refund.id }, select: SYNC_ROW_SELECT })) as SyncRow[]
  let creditNoteRow: SyncRow | null = null
  let cogsRow: SyncRow | null = null
  let voidRow: { id: string; status: string } | null = null
  let creditDisposition: SyncDisposition['kind'] = 'ignore'
  let cogsDisposition: SyncDisposition['kind'] = 'ignore'
  const journals: SyncRow[] = []
  for (const row of syncs) {
    // A removal withdrawal under the producer hold: the credit note (and its journals) are SHADOWS (IMS recorded them instead of queuing, another system owns the posting), so IMS
    // never sent anything and there is nothing to retire; the refund is simply soft-deleted. Any OTHER row is judged as usual.
    if (opts.removalWithdrawal && ledgerStanding(row) === 'SHADOW_NOT_SENT_BY_IMS') continue
    if (row.type === 'CREDIT_NOTE_VOID') {
      // The void of a two-phase delete: not an obstacle (the delete is waiting on it). A cancelled one never ran and is ignored.
      if (mayHaveReachedLedger(row)) voidRow = { id: row.id, status: row.status }
    } else if (row.type === 'CREDIT_NOTE') {
      const verdict = classifyRefundSyncRow(row, 'credit note')
      if (verdict.kind === 'refuse') refusals.push(verdict.refusal)
      else if (verdict.kind !== 'ignore') { creditNoteRow = row; creditDisposition = verdict.kind }
    } else if (row.type === 'COGS_REVERSAL') {
      const verdict = classifyRefundSyncRow(row, 'COGS reversal')
      if (verdict.kind === 'refuse') refusals.push(verdict.refusal)
      else if (verdict.kind !== 'ignore') { cogsRow = row; cogsDisposition = verdict.kind }
    } else if (opts.removalWithdrawal && (row.type === 'UNEARNED_REV_REVERSAL' || row.type === 'ALLOCATION_REVERSAL')) {
      // The journals staged beside a removal credit note: retired with it when never sent, so Unearned Revenue and Sales are not moved for a credit that is not owed.
      const verdict = classifyRefundSyncRow(row, row.type === 'UNEARNED_REV_REVERSAL' ? 'unearned revenue reversal journal' : 'allocation reversal journal')
      if (verdict.kind === 'refuse') refusals.push(verdict.refusal)
      else if (verdict.kind === 'posted') refusals.push(refundDeleteRefusals.journalUnsupported('unearned revenue or allocated inventory that is already posted'))
      else if (verdict.kind === 'retire') journals.push(row)
    } else if (mayHaveReachedLedger(row)) {
      refusals.push(refundDeleteRefusals.journalUnsupported(row.type === 'UNEARNED_REV_REVERSAL' || row.type === 'ALLOCATION_REVERSAL' ? 'unearned revenue or allocated inventory' : 'an accounting entry of a kind a delete does not unwind'))
    }
  }
  const ledgerId = creditNoteRow?.externalTransactionId ?? refund.accountingCreditNoteId ?? null
  if (creditDisposition === 'retire' && refund.accountingCreditNoteId) creditDisposition = 'posted'
  // A withdrawal never voids: a credit note that has already been sent is the operator's to deal with in the ledger.
  if (opts.removalWithdrawal && creditDisposition === 'posted') refusals.push(refundDeleteRefusals.journalUnsupported('a credit note that has already been sent to the accounting system'))
  if (creditDisposition === 'posted') {
    if (!ledgerId) refusals.push(refundDeleteRefusals.accountingUncertain('credit note'))
    const connector = refund.accountingCreditNoteConnector ?? creditNoteRow?.connector ?? null
    if (!isRegisteredAccountingConnector(connector)) refusals.push(refundDeleteRefusals.accountingUncertain('credit note'))
  }

  // ---- the lock date: the credit note's own day, and the journal's when one will be countered ----
  const lockDate = await readLockDate(tx)
  if (creditDisposition === 'posted' && !opts.voidConfirmed) {
    const day = creditNoteDay(payloadRecord(creditNoteRow?.payload).date, refund.refundedAt)
    if (isOnOrBeforeLockDate(day, lockDate)) refusals.push(refundDeleteRefusals.booksLocked(day, lockDate as string))
  }
  if (cogsDisposition === 'posted') {
    const day = creditNoteDay(payloadRecord(cogsRow?.payload).date, refund.refundedAt)
    if (isOnOrBeforeLockDate(day, lockDate)) refusals.push(refundDeleteRefusals.booksLocked(day, lockDate as string))
  }

  // ---- reservation release in flight ----
  const releaseKey = buildOutboxIdempotencyKey('sales', 'refund.reservation-release', refund.id)
  const release = await tx.integrationOutbox.findFirst({ where: { connector: 'sales', operation: 'refund.reservation-release', idempotencyKey: releaseKey, status: 'PROCESSING' }, select: { id: true } })
  if (release) refusals.push(refundDeleteRefusals.warehouseReleaseInFlight())

  // ---- stock ----
  const movements: MovementPlan[] = []
  const layers: LayerPlan[] = []
  const movementRows = await tx.stockMovement.findMany({
    where: { type: 'RETURN_INBOUND', referenceType: 'SalesOrderRefund', referenceId: refund.id },
    select: { id: true, productId: true, toWarehouseId: true, qty: true, unitCostBase: true, totalValueBase: true },
  })
  if (movementRows.length > 0) {
    const layerRows = await tx.costLayer.findMany({
      where: { returnMovementId: { in: movementRows.map((movement) => movement.id) } },
      select: { id: true, productId: true, warehouseId: true, receivedQty: true, remainingQty: true, returnMovementId: true },
    })
    const layerQtyByMovement = new Map<string, Prisma.Decimal>()
    for (const layer of layerRows) {
      if (layer.returnMovementId) layerQtyByMovement.set(layer.returnMovementId, (layerQtyByMovement.get(layer.returnMovementId) ?? toDecimal(0)).add(layer.receivedQty))
    }
    const revalued = layerRows.length > 0
      ? await tx.costLayerRevaluation.count({ where: { costLayerId: { in: layerRows.map((layer) => layer.id) } } })
      : 0
    const consumed = layerRows.filter((layer) => !toDecimal(layer.remainingQty).eq(toDecimal(layer.receivedQty)))
    const cogsUse = layerRows.length > 0 ? await tx.cogsEntry.count({ where: { costLayerId: { in: layerRows.map((layer) => layer.id) } } }) : 0
    // Every return movement must be matched EXACTLY by the layers tagged to it: the same total quantity. An untagged movement (a return made before layers were
    // tagged, whatever its value: a zero-cost return still creates a layer) or one whose tagged layers fall short cannot be proved to leave no layer behind, so it is refused.
    const untraceable = movementRows.some((movement) => !(layerQtyByMovement.get(movement.id) ?? toDecimal(0)).eq(toDecimal(movement.qty)))
    if (untraceable) refusals.push(refundDeleteRefusals.stockUntraceable())
    // No allocation, shipment line or derived layer may point at a layer being removed (an order's allocation pins layer ids in its cost snapshot).
    if (layerRows.length > 0) {
      const ids = layerRows.map((layer) => layer.id)
      const pinned = (snapshot: unknown): boolean => { const text = JSON.stringify(snapshot ?? null); return ids.some((id) => text.includes(id)) }
      const products = [...new Set(layerRows.map((layer) => layer.productId))]
      const [allocations, shipmentLines, derived] = await Promise.all([
        tx.orderAllocation.findMany({ where: { productId: { in: products } }, select: { costLayerSnapshot: true } }),
        tx.shipmentLine.findMany({ where: { productId: { in: products } }, select: { costLayerSnapshot: true } }),
        tx.costLayerSourceLine.count({ where: { sourceCostLayerId: { in: ids } } }),
      ])
      if (allocations.some((row) => pinned(row.costLayerSnapshot)) || shipmentLines.some((row) => pinned(row.costLayerSnapshot)) || derived > 0) {
        refusals.push(refundDeleteRefusals.stockMoved('an order allocation or shipment is costed against those cost layers'))
      }
    }
    if (consumed.length > 0 || revalued > 0 || cogsUse > 0) {
      refusals.push(refundDeleteRefusals.stockMoved(`${consumed.length > 0 ? 'cost layers partly consumed' : revalued > 0 ? 'cost layers revalued' : 'cost layers drawn on by a sale'}`))
    }
    // Available stock (not reserved) must still cover what the return put there.
    const wanted = new Map<string, { productId: string; warehouseId: string; qty: Prisma.Decimal }>()
    for (const movement of movementRows) {
      if (!movement.toWarehouseId) continue
      const key = `${movement.productId}:${movement.toWarehouseId}`
      const entry = wanted.get(key) ?? { productId: movement.productId, warehouseId: movement.toWarehouseId, qty: toDecimal(0) }
      entry.qty = entry.qty.add(movement.qty)
      wanted.set(key, entry)
      movements.push({ id: movement.id, productId: movement.productId, warehouseId: movement.toWarehouseId, qty: toDecimal(movement.qty), unitCostBase: movement.unitCostBase, totalValueBase: movement.totalValueBase })
    }
    for (const entry of wanted.values()) {
      const level = await tx.stockLevel.findUnique({ where: { productId_warehouseId: { productId: entry.productId, warehouseId: entry.warehouseId } }, select: { quantity: true, reservedQty: true } })
      const available = toDecimal(level?.quantity ?? 0).sub(toDecimal(level?.reservedQty ?? 0))
      if (available.lt(entry.qty)) refusals.push(refundDeleteRefusals.stockMoved(`only ${available.toString()} of ${entry.qty.toString()} returned units are still free`))
    }
    for (const layer of layerRows) layers.push({ id: layer.id, productId: layer.productId, warehouseId: layer.warehouseId, qty: toDecimal(layer.receivedQty) })
  }

  const unique = new Map(refusals.map((refusal) => [refusal.message, refusal]))
  const list = [...unique.values()]
  return {
    eligible: list.length === 0,
    refusals: list,
    alreadyDeleted: false,
    plan: {
      voidRow,
      refundId: refund.id,
      orderId: refund.orderId,
      creditNote: { row: creditNoteRow, disposition: creditDisposition, ledgerId, connector: refund.accountingCreditNoteConnector ?? creditNoteRow?.connector ?? null, number: refund.creditNoteNumber },
      cogs: { row: cogsRow, disposition: cogsDisposition },
      journals,
      movements,
      layers,
    },
  }
}

export class RefundDeleteRefused extends Error {
  readonly refusals: RefundDeleteRefusal[]
  constructor(refusals: RefundDeleteRefusal[]) {
    super(refusals.map((refusal) => refusal.message).join(' '))
    this.name = 'RefundDeleteRefused'
    this.refusals = refusals
  }
}

export type RefundDeleteResult =
  | { success: true; pending?: boolean; alreadyDeleted: boolean; orderId: string | null; creditNoteNumber: string | null; productIds: string[]; voidQueued: boolean; counterJournalQueued: boolean }
  | { success: false; error: string; refusals: RefundDeleteRefusal[] }

export function swappedLines(payload: Record<string, unknown>): Array<Record<string, unknown>> | null {
  const lines = payload.lines
  if (!Array.isArray(lines) || lines.length === 0) return null
  const swapped: Array<Record<string, unknown>> = []
  for (const line of lines) {
    if (typeof line !== 'object' || line === null) return null
    const record = line as Record<string, unknown>
    const next: Record<string, unknown> = { ...record }
    delete next.debit
    delete next.credit
    if (typeof record.debit === 'number') next.credit = record.debit
    if (typeof record.credit === 'number') next.debit = record.credit
    swapped.push(next)
  }
  return swapped
}

/** The recorded 6dp base of a COGS reversal row: the structured field, else the journal's credit lines (the reading the sub-ledger writer used). */
function recordedCogsBase(payload: Record<string, unknown>): number | null {
  const warrantyBase = typeof payload._cogsReversalWarrantyBase === 'number' && Number.isFinite(payload._cogsReversalWarrantyBase) ? payload._cogsReversalWarrantyBase : 0
  const structured = payload._cogsReversalBase
  if (typeof structured === 'number' && Number.isFinite(structured) && structured > 0) return structured - warrantyBase > 0.0000005 ? Math.round((structured - warrantyBase) * 1e6) / 1e6 : null
  const lines = Array.isArray(payload.lines) ? payload.lines : []
  let credit = 0
  for (const line of lines) {
    // A warranty-account credit is not a COGS movement.
    if (typeof line === 'object' && line !== null && (line as Record<string, unknown>)._warranty !== true && typeof (line as Record<string, unknown>).credit === 'number') credit += (line as Record<string, unknown>).credit as number
  }
  return credit > 0 ? credit : null
}

/** The credit note's own payload day when it names one (the void is never dated before the note it voids), else null. */
const creditNoteOwnDay = (payload: unknown): string | null => { const d = payloadRecord(payload).date; return typeof d === 'string' ? parseBatchDay(d) : null }

const COGS_REVERSAL_KEY = (refundId: string): string => `sales-order-refund:${refundId}:cogs-reversal`

export async function deleteSalesOrderRefund(
  client: RefundDeleteClient,
  input: { refundId: string; actorUserId: string | null; reason: string | null; now?: Date; /** IMS's own withdrawal of the credit note it raised for a payment removal that has come back (lib/domain/accounting/removal-credit-note-lifecycle.ts): see evaluateRefundDeletion. */ removalWithdrawal?: boolean; /** Set by the void worker once the ledger has confirmed the void: the second phase of deleting a refund whose credit note was posted. */ voidConfirmed?: { syncLogId: string } },
): Promise<RefundDeleteResult> {
  const now = input.now ?? new Date()
  // The BUSINESS (London) day: the refund's credit note and COGS reversal are dated on it (businessDateYmd(now) at refund time), so a counter dated on the UTC day could land before what it counters.
  const today = businessDateYmd(now)
  try {
    return await inTransaction(client, async (tx): Promise<RefundDeleteResult> => {
      // The order is found without a lock only to know WHICH row to lock; every decision below is taken under it.
      const located = await tx.salesOrderRefund.findUnique({ where: { id: input.refundId }, select: { orderId: true, deletedAt: true } })
      if (located?.deletedAt) {
        const done = await tx.salesOrderRefundDeletion.findUnique({ where: { refundId: input.refundId }, select: { creditNoteNumber: true } })
        return { success: true, alreadyDeleted: true, orderId: located.orderId, creditNoteNumber: done?.creditNoteNumber ?? null, productIds: [], voidQueued: false, counterJournalQueued: false }
      }
      if (!located) {
        const tombstone = await tx.salesOrderRefundDeletion.findUnique({ where: { refundId: input.refundId }, select: { orderId: true, creditNoteNumber: true } })
        if (tombstone) return { success: true, alreadyDeleted: true, orderId: tombstone.orderId, creditNoteNumber: tombstone.creditNoteNumber, productIds: [], voidQueued: false, counterJournalQueued: false }
        return { success: false, error: 'This refund no longer exists.', refusals: [] }
      }
      await lockSalesOrder(tx, located.orderId)
      const pre = await evaluateRefundDeletion(tx, input.refundId, { voidConfirmed: input.voidConfirmed !== undefined, removalWithdrawal: input.removalWithdrawal })
      if (pre.alreadyDeleted) return { success: true, alreadyDeleted: true, orderId: located.orderId, creditNoteNumber: null, productIds: [], voidQueued: false, counterJournalQueued: false }
      if (!pre.plan) return { success: false, error: 'This refund no longer exists.', refusals: [] }
      // Stock rows are locked in the order every writer takes them (order, then stock levels), then the verdict is read again: what the
      // first read saw may have moved while this waited for the lock.
      const productIds = [...new Set(pre.plan.movements.map((movement) => movement.productId))]
      const warehouseIds = [...new Set(pre.plan.movements.map((movement) => movement.warehouseId))]
      await lockStockLevels(tx, productIds, warehouseIds)
      const verdict = productIds.length > 0 ? await evaluateRefundDeletion(tx, input.refundId, { voidConfirmed: input.voidConfirmed !== undefined, removalWithdrawal: input.removalWithdrawal }) : pre
      if (!verdict.eligible || !verdict.plan) return { success: false, error: verdict.refusals.map((refusal) => refusal.message).join(' '), refusals: verdict.refusals }
      const plan = verdict.plan

      // A void row already SYNCED means the ledger confirmed it and only the second phase is missing: resume it.
      const confirmed = input.voidConfirmed ?? (plan.voidRow?.status === 'SYNCED' ? { syncLogId: plan.voidRow.id } : undefined)

      // ---- PHASE 1 (a credit note that was POSTED): queue the void and change NOTHING else. ----
      // The ledger may refuse (allocated, paid), and IMS must not read it inside this transaction. So the refund, its stock and its journals stay exactly as they
      // are until the void worker has had the ledger confirm the void; the worker then calls this function again with `voidConfirmed` (phase 2, below).
      if (plan.creditNote.disposition === 'posted' && !confirmed) {
        const connector = plan.creditNote.connector
        if (!isRegisteredAccountingConnector(connector) || !plan.creditNote.ledgerId) throw new RefundDeleteRefused([refundDeleteRefusals.accountingUncertain('credit note')])
        const outcome = await queueAccountingSyncTxWithOutcome(tx, {
          type: 'CREDIT_NOTE_VOID',
          referenceType: 'SalesOrderRefund',
          referenceId: plan.refundId,
          idempotencyKey: `refund-delete:${plan.refundId}:credit-note-void`,
          chartConnector: connector,
          documentConnector: connector,
          connector,
          payload: { creditNoteId: plan.creditNote.ledgerId, creditNoteNumber: plan.creditNote.number, date: refundDeleteCounterDate(creditNoteOwnDay(plan.creditNote.row?.payload), now), _refundDelete: { actorUserId: input.actorUserId, reason: input.reason, [REFUND_DELETE_VOID_STAMPS_ATTEMPTS]: true } },
        })
        if (!outcome.queued && outcome.reason !== 'already-queued') throw new RefundDeleteRefused([refundDeleteRefusals.accountingNotQueued('credit note void', outcome.reason)])
        await tx.activityLog.create({
          data: {
            entityType: 'SALES_ORDER', entityId: plan.orderId, action: 'refund_delete_requested', tag: 'sales', level: 'INFO', userId: input.actorUserId,
            description: `Requested deletion of refund ${plan.creditNote.number ?? plan.refundId}: its credit note change is queued. The refund and its stock stay as they are until the accounting system confirms it.`,
            metadata: { refundId: plan.refundId },
          },
        })
        return { success: true, pending: true, alreadyDeleted: false, orderId: plan.orderId, creditNoteNumber: plan.creditNote.number, productIds: [], voidQueued: true, counterJournalQueued: false }
      }

      // soft-delete exception: the delete itself reads the refund row it is about to mark.
      const refund = await tx.salesOrderRefund.findUniqueOrThrow({
        where: { id: plan.refundId },
        select: { id: true, orderId: true, creditNoteNumber: true, accountingCreditNoteId: true, totalBase: true, totalForeign: true },
      })

      const reversal: Record<string, unknown> = { movements: [], layers: [], retired: [], subledger: [] }

      // ---- 1. STOCK: the recorded return goes back out, exactly ----
      for (const layer of plan.layers) {
        await tx.costLayer.delete({ where: { id: layer.id } })
        ;(reversal.layers as unknown[]).push({ id: layer.id, productId: layer.productId, warehouseId: layer.warehouseId, qty: layer.qty.toString() })
      }
      for (const movement of plan.movements) {
        await tx.stockLevel.update({ where: { productId_warehouseId: { productId: movement.productId, warehouseId: movement.warehouseId } }, data: { quantity: { decrement: movement.qty } } })
        await tx.stockMovement.delete({ where: { id: movement.id } })
        ;(reversal.movements as unknown[]).push({ id: movement.id, productId: movement.productId, warehouseId: movement.warehouseId, qty: movement.qty.toString(), unitCostBase: movement.unitCostBase?.toString() ?? null, totalValueBase: movement.totalValueBase?.toString() ?? null })
      }

      // ---- 2. THE COGS REVERSAL: retire or counter it, and give the sub-ledger the exact opposite of its own row ----
      let counterJournalQueued = false
      if (plan.cogs.row) {
        const row = plan.cogs.row
        const payload = payloadRecord(row.payload)
        const base = recordedCogsBase(payload)
        const originalDate = typeof payload.date === 'string' ? payload.date : today
        if (plan.cogs.disposition === 'retire') {
          await retireSyncRow(tx, row, 'Cancelled: the refund this COGS reversal belonged to was deleted before it posted.')
          await voidMirroredAccountingEventsForOrder(tx, { types: ['COGS_REVERSAL'], referenceType: 'SalesOrderRefund', referenceId: refund.id, reason: 'refund deleted' })
          if (base !== null) await recordCogsSubledgerMovement(tx, { sourceType: 'REFUND_REVERSAL', sourceRef: refund.id, idempotencyKey: `${COGS_REVERSAL_KEY(refund.id)}:refund-delete`, baseDelta: base, journalDate: originalDate })
        } else {
          // Never dated before what it counters: the later of the original's own day and today's business day.
          const counterDate = refundDeleteCounterDate(originalDate, now)
          const lines = swappedLines(payload)
          if (!lines) throw new RefundDeleteRefused([refundDeleteRefusals.accountingUncertain('COGS reversal')])
          if (!isRegisteredAccountingConnector(row.connector)) throw new RefundDeleteRefused([refundDeleteRefusals.accountingUncertain('COGS reversal')])
          const outcome = await queueAccountingSyncTxWithOutcome(tx, {
            type: 'COGS_REVERSAL',
            referenceType: 'SalesOrderRefundDeletion',
            referenceId: refund.id,
            idempotencyKey: `refund-delete:${refund.id}:cogs-reversal-counter`,
            chartConnector: row.connector,
            connector: 'xero',
            payload: {
              date: counterDate,
              reference: `COGS reversal removed: ${refund.creditNoteNumber ?? refund.id}`,
              narration: `Refund ${refund.creditNoteNumber ?? refund.id} was deleted: its COGS reversal is reversed`,
              lines,
            },
          })
          if (!outcome.queued && outcome.reason !== 'already-queued') throw new RefundDeleteRefused([refundDeleteRefusals.accountingNotQueued('COGS reversal journal', outcome.reason)])
          counterJournalQueued = true
          if (base !== null && outcome.reason !== 'shadowed') await recordCogsSubledgerMovement(tx, { sourceType: 'REFUND_REVERSAL', sourceRef: refund.id, idempotencyKey: `${COGS_REVERSAL_KEY(refund.id)}:refund-delete`, baseDelta: base, journalDate: counterDate })
        }
        ;(reversal.subledger as unknown[]).push({ key: `${COGS_REVERSAL_KEY(refund.id)}:refund-delete`, baseDelta: base })
        ;(reversal.retired as unknown[]).push({ syncLogId: row.id, type: 'COGS_REVERSAL', how: plan.cogs.disposition })
      }

      // ---- 2b. A REMOVAL WITHDRAWAL: the never-sent unearned revenue / allocation journals go with the credit note ----
      for (const journal of plan.journals) {
        await retireSyncRow(tx, journal, 'Cancelled: the refund this journal belonged to was withdrawn before it posted.')
        await voidMirroredAccountingEventsForOrder(tx, { types: [journal.type], referenceType: 'SalesOrderRefund', referenceId: refund.id, reason: 'refund withdrawn' })
        ;(reversal.retired as unknown[]).push({ syncLogId: journal.id, type: journal.type, how: 'retire' })
      }

      // ---- 3. THE CREDIT NOTE: retire an unsent one; a posted one was voided by phase 1's worker and is confirmed here ----
      let voidSyncLogId: string | null = null
      let voidQueued = false
      if (plan.creditNote.row || plan.creditNote.disposition === 'posted') {
        if (plan.creditNote.disposition === 'retire' && plan.creditNote.row) {
          await retireSyncRow(tx, plan.creditNote.row, 'Cancelled: the refund this credit note belonged to was deleted before it posted.')
          await voidMirroredAccountingEventsForOrder(tx, { types: ['CREDIT_NOTE'], referenceType: 'SalesOrderRefund', referenceId: refund.id, reason: 'refund deleted' })
          ;(reversal.retired as unknown[]).push({ syncLogId: plan.creditNote.row.id, type: 'CREDIT_NOTE', how: 'retire' })
        } else if (plan.creditNote.disposition === 'posted' && confirmed) {
          // Phase 2: the ledger has confirmed the void (the worker read the credit note and set it Voided).
          voidSyncLogId = confirmed.syncLogId
          voidQueued = true
          ;(reversal.retired as unknown[]).push({ syncLogId: plan.creditNote.row?.id ?? null, type: 'CREDIT_NOTE', how: 'void-confirmed', voidSyncLogId })
        }
      }

      // ---- 4. THE RESERVATION RELEASE JOBS: resolved, so nothing runs against a refund that is gone ----
      await resolveRefundReservationReleaseOutbox(refund.id, { client: tx as never })
      await tx.integrationOutbox.updateMany({
        where: { connector: 'sales', operation: 'refund.unmatched-warning', idempotencyKey: buildOutboxIdempotencyKey('sales', 'refund.unmatched-warning', refund.id), status: { in: ['PENDING', 'RETRYABLE_FAILED'] } },
        data: { status: 'SUCCEEDED', lockedAt: null, lockedBy: null, nextAttemptAt: null },
      })

      // A "Refund in WooCommerce" task raised for an IMS refund on a storefront order tells a person to pay the customer back in the shop. For a refund recorded in
      // error that is the wrong instruction, so it is marked done (by the person deleting the refund, with the delete in the activity log) rather than left to be actioned.
      const shopTasks = await tx.wmsOperatorTask.updateMany({
        where: { connector: 'woocommerce', reason: 'SHOP_REFUND_DUE', externalOrderId: refund.id, status: 'OPEN' },
        data: { status: 'DONE', doneAt: now, doneBy: input.actorUserId },
      })
      reversal.shopRefundTasksClosed = shopTasks.count
      // #1132 R2-LOW-5: the refund delete's own operator tasks (voided in Xero but not unwound; the void entry gave up) are about this refund
      // still standing. It is deleted now, so they are closed with it, by the same actor, and the delete's activity row says so.
      const deleteTasks = await tx.wmsOperatorTask.updateMany({
        where: { connector: 'xero', externalOrderId: refund.id, reason: { in: [...REFUND_DELETE_TASK_REASONS] }, status: 'OPEN' },
        data: { status: 'DONE', doneAt: now, doneBy: input.actorUserId },
      })
      reversal.refundDeleteTasksClosed = deleteTasks.count

      // The owed-posting record an adopting refund raised (a margin reclass for returned stock the warehouse had already restocked) names a refund that is
      // gone after this delete: close it, so a person does not post a reclass for it. A row somebody has claimed to post by hand is left to them (the predicate `handPostClaimedAt: null`; a claimed row is never resolved from under an operator). The adoption itself is released by the refund's soft delete.
      // The reclass task's posting key is locked first, the lock the mark and the unmark hold, so a concurrent unmark is wholly before this block (and its
      // reopened row is seen and closed below) or wholly after the commit (and refuses, seeing the refund deleted).
      await lockPostingKey(tx as never, { type: 'INVENTORY_ADJUSTMENT', referenceType: 'SalesOrderRefund', referenceId: refund.id, scope: ADOPTION_RECLASS_POSTING_SCOPE })
      await tx.accountingPostingRefusal.updateMany({
        where: { type: 'INVENTORY_ADJUSTMENT', referenceType: 'SalesOrderRefund', referenceId: refund.id, scope: ADOPTION_RECLASS_POSTING_SCOPE, resolvedAt: null, handPostClaimedAt: null },
        data: { resolvedAt: now, resolution: 'refund_deleted', resolvedBy: input.actorUserId },
      })
      // A row an UNMARK reopened is claimed by the unmarker automatically (the claim only stops IMS posting it meanwhile; nobody is in the ledger). It is
      // still a task for a refund that no longer exists, so it is closed too, but only while that automatic claim is the one standing: a claim taken or
      // re-taken by a person later has a different time and is left to them. The claim is cleared with the resolution, as the mark clears it.
      const unmarkClaimed = await tx.accountingPostingRefusal.findMany({
        where: { type: 'INVENTORY_ADJUSTMENT', referenceType: 'SalesOrderRefund', referenceId: refund.id, scope: ADOPTION_RECLASS_POSTING_SCOPE, resolvedAt: null, handPostClaimedAt: { not: null }, unmarkedAt: { not: null } },
        select: { id: true, handPostClaimedAt: true, unmarkedAt: true },
      })
      for (const claimed of unmarkClaimed) {
        if (claimed.handPostClaimedAt == null || claimed.unmarkedAt == null || claimed.handPostClaimedAt.getTime() !== claimed.unmarkedAt.getTime()) continue
        await tx.accountingPostingRefusal.updateMany({
          where: { id: claimed.id, resolvedAt: null, handPostClaimedAt: claimed.handPostClaimedAt },
          data: {
            resolvedAt: now, resolution: 'refund_deleted', resolvedBy: input.actorUserId,
            handPostClaimedAt: null, handPostClaimedBy: null, handPostDeferredCount: 0, handPostDeferredAt: null, handPostDeclineUncountedAt: null,
          },
        })
      }

      // A credit note IMS refused to queue (an earlier attempt may have reached the ledger) is no longer wanted: close its inbox row, unless somebody
      // is settling it by hand.
      await lockPostingKey(tx as never, refundCreditNotePostingKey(refund.id))
      await tx.accountingPostingRefusal.updateMany({
        where: { ...refundCreditNotePostingKey(refund.id), resolvedAt: null, handPostClaimedAt: null },
        data: { resolvedAt: now, resolution: 'refund_deleted', resolvedBy: input.actorUserId },
      })

      // ---- 5. THE RECORD: SOFT DELETE (owner decision 2026-11-18). The refund row is KEPT for audit and marked deleted (readers skip it); its LINES are hard-deleted below and live on in the tombstone. ----
      // PDF evidence is withdrawn (kept, still attached) and the credit note's fetch state is closed (DONE, nothing scheduled), not removed.
      await tx.salesOrderInvoiceDocument.updateMany({ where: { refundId: refund.id }, data: { withdrawnAt: now } })
      await tx.invoiceDocumentFetchState.updateMany({ where: { refundId: refund.id }, data: { status: 'DONE', nextAttemptAt: null, leaseUntil: null, leaseHolder: null } })
      // THE LINES are copied whole into the tombstone's reversal record and then removed: every line-level reader (refundable quantity, demand netting, shipment
      // netting, analytics) keys off the lines, and a deleted refund's units must not count against any of them. The refund row stays; its lines live in the audit record.
      const keptLines = await tx.salesOrderRefundLine.findMany({ where: { refundId: refund.id } })
      reversal.lines = JSON.parse(JSON.stringify(keptLines)) as Prisma.InputJsonValue
      await tx.salesOrderRefundLine.deleteMany({ where: { refundId: refund.id } })
      await tx.salesOrderRefund.update({ where: { id: refund.id }, data: { deletedAt: now, deletedById: input.actorUserId, deleteReason: input.reason } })

      // ---- 6. THE ORDER'S REFUND STATUS, from the refunds that remain ----
      const order = await tx.salesOrder.findUniqueOrThrow({ where: { id: refund.orderId }, select: { totalBase: true, taxBase: true, storeCreditForeign: true, storeCreditAssessment: true, fxRateToBase: true } })
      const remaining = await tx.salesOrderRefund.findMany({ where: { orderId: refund.orderId, deletedAt: null }, select: { totalBase: true, totalsBasis: true } })
      const disposition = refundDispositionAfterDelete({ orderTotalBase: order.totalBase, orderTaxBase: order.taxBase, orderStoreCreditForeign: order.storeCreditForeign, orderStoreCreditAssessment: order.storeCreditAssessment, orderFxRateToBase: order.fxRateToBase, remaining })
      if (disposition === null) throw new RefundDeleteRefused([refundDeleteRefusals.legacyBasis()])
      await tx.salesOrder.update({ where: { id: refund.orderId }, data: { refundStatus: disposition } })
      // No `refreshShopRefundSplits` here: only an order carrying store credit has a money / credit split on its open shop refund
      // tasks, and evaluateRefundDeletion refuses those (storeCreditOrder). Lifting that refusal needs the refresh added here.
      // Its units and money are on the order again.
      await restageReturnCasesOfOrder(tx, refund.orderId, { code: 'order_refunded', now }, { onlyIfChanged: true })

      // ---- 7. THE TOMBSTONE, then the activity row (both in this commit) ----
      await tx.salesOrderRefundDeletion.create({
        data: {
          refundId: refund.id,
          orderId: refund.orderId,
          creditNoteNumber: refund.creditNoteNumber,
          accountingCreditNoteId: plan.creditNote.ledgerId,
          totalBase: refund.totalBase,
          totalForeign: refund.totalForeign,
          reason: input.reason,
          deletedById: input.actorUserId,
          deletedAt: now,
          voidSyncLogId,
          reversal: reversal as Prisma.InputJsonValue,
        },
      })
      await tx.activityLog.create({
        data: {
          entityType: 'SALES_ORDER',
          entityId: refund.orderId,
          action: 'refund_deleted',
          tag: 'sales',
          level: 'WARNING',
          userId: input.actorUserId,
          description: `Deleted refund ${refund.creditNoteNumber ?? refund.id} (recorded in error): ${plan.movements.length} stock movement(s) reversed, ${voidQueued ? 'credit note closed in the accounting system' : plan.creditNote.row ? 'unsent credit note cancelled' : 'no credit note posted'}${plan.cogs.row ? (counterJournalQueued ? ', COGS reversal journal reversed' : ', unsent COGS reversal cancelled') : ''}.`,
          metadata: { refundId: refund.id, creditNoteNumber: refund.creditNoteNumber, totalBase: refund.totalBase.toString(), voidSyncLogId, counterJournalQueued, productIds },
        },
      })
      return { success: true, alreadyDeleted: false, orderId: refund.orderId, creditNoteNumber: refund.creditNoteNumber, productIds, voidQueued, counterJournalQueued }
    })
  } catch (error) {
    if (error instanceof RefundDeleteRefused) return { success: false, error: error.message, refusals: error.refusals }
    throw error
  }
}

/** Retire one never-sent accounting row: CANCELLED, with the fence advanced so a worker holding an older attempt cannot write back over it. False when a worker got there first. */
export async function retireNeverSentSyncRow(tx: Tx, row: SyncRow, reason: string): Promise<boolean> {
  const fenced = row.attemptRevision !== UNCLAIMED_ATTEMPT_REVISION
  const retired = await tx.accountingSyncLog.updateMany({
    // The stamp below says "never attempted", so the update only lands on a row that proves it (the same predicate the stamp is true of).
    where: { id: row.id, externalTransactionId: null, status: { in: ['PENDING', 'FAILED'] }, attemptRevision: row.attemptRevision, ...ATTEMPT_PROVEN_NEVER_MADE_WHERE },
    data: { status: 'CANCELLED', errorMessage: reason, processingStartedAt: null, abandonedBeforeRemoteCall: true, ...(fenced ? { attemptRevision: { increment: 1 } } : {}) },
  })
  return retired.count > 0
}

async function retireSyncRow(tx: Tx, row: SyncRow, reason: string): Promise<void> {
  // Lost the compare-and-swap: a worker claimed it between the read and here. Rolling back is the only safe answer.
  if (!await retireNeverSentSyncRow(tx, row, reason)) throw new RefundDeleteRefused([refundDeleteRefusals.accountingInFlight('accounting entry')])
}

/** The worker's follow-ups after a committed phase 2, reported to it (it records them), never swallowed and never undoing the delete. */
export type RefundDeleteFollowUps = { stockSyncFailed: boolean; reallocationWarning: string | null }

/**
 * o3d-0syfq (finding 2): what the server action does after a delete commits, for the worker's phase 2 too. The refund released the order's
 * reservation when it was recorded; deleting it restores the order's demand, so the order is re-reserved (PROCESSING / ALLOCATED only, re-asserted
 * under the order lock, and never once a shipment exists), and the stock change is queued for the storefront. A failure is reported as a warning for a
 * person (the reallocation sweep also picks up an order left short), never as a failure of the committed delete.
 *
 * #1132 MED-2: IDEMPOTENT, and run off the tombstone. Both halves are safe to repeat (allocation takes only the demand still unreserved; a
 * second storefront push sends the same figure), so a worker that crashed after phase 2 committed runs them again on its retry, which finds
 * the tombstone's `followUpsDoneAt` still empty (see completeRefundDeleteFollowUpsIfOwed).
 */
async function runRefundDeleteFollowUps(orderId: string | null, productIds: string[]): Promise<RefundDeleteFollowUps> {
  let reallocationFailure: string | null = null
  if (orderId) {
    try {
      const { db: appDb } = await import('@/lib/db')
      const order = await appDb.salesOrder.findUnique({ where: { id: orderId }, select: { status: true } })
      if (order && (order.status === 'PROCESSING' || order.status === 'ALLOCATED')) {
        const [{ autoAllocateOrder }, { INTERNAL_ACTION_BYPASS }] = await Promise.all([import('@/app/actions/allocation'), import('@/lib/internal-action-bypass')])
        const allocated = await autoAllocateOrder(orderId, { internalBypassToken: INTERNAL_ACTION_BYPASS, refuseIfShipmentsExist: true, requireStatusUnderLock: ['PROCESSING', 'ALLOCATED'] })
        // Only a rolled-back allocation is a failure to report: a declined one (a shipment exists) or a skipped one (status moved) changed nothing and is left silent.
        if (!allocated.success && allocated.failed) reallocationFailure = `The order's stock could not be re-reserved automatically${allocated.error ? ` (${allocated.error})` : ''}; allocate it from the order page.`
      }
    } catch (error) {
      reallocationFailure = `The order's stock could not be re-reserved automatically (${error instanceof Error ? error.message : String(error)}); allocate it from the order page.`
    }
  }
  let stockSyncFailed = false
  if (productIds.length > 0) {
    try {
      const { enqueueStockSync } = await import('@/lib/shopping')
      await enqueueStockSync(productIds, 'IMS_CHANGE')
    } catch {
      stockSyncFailed = true
    }
  }
  return { stockSyncFailed, reallocationWarning: reallocationFailure }
}

/** #1132 MED-2: the tombstone records that the post-commit follow-ups ran, so a retry after a crash knows whether they are still owed. */
export async function markRefundDeleteFollowUpsDone(client: typeof db, refundId: string, at: Date = new Date()): Promise<void> {
  await client.salesOrderRefundDeletion.updateMany({ where: { refundId, followUpsDoneAt: null }, data: { followUpsDoneAt: at } })
}

/** The product ids a tombstone's recorded stock reversal touched (the storefront push of the follow-ups). */
function tombstoneProductIds(reversal: unknown): string[] {
  const movements = payloadRecord(reversal).movements
  if (!Array.isArray(movements)) return []
  return [...new Set(movements.map((movement) => payloadRecord(movement).productId).filter((id): id is string => typeof id === 'string' && id !== ''))]
}

/**
 * #1132 MED-2: a refund already deleted whose follow-ups never ran (the worker stopped between phase 2's commit and them): run them now, from
 * the tombstone, and mark them done. Null when nothing is owed (done already, or no tombstone).
 */
async function completeRefundDeleteFollowUpsIfOwed(client: typeof db, refundId: string): Promise<(RefundDeleteFollowUps & { orderId: string; productIds: string[] }) | null> {
  const tombstone = await client.salesOrderRefundDeletion.findUnique({ where: { refundId }, select: { orderId: true, reversal: true, followUpsDoneAt: true } })
  if (!tombstone || tombstone.followUpsDoneAt !== null) return null
  const productIds = tombstoneProductIds(tombstone.reversal)
  const followUps = await runRefundDeleteFollowUps(tombstone.orderId, productIds)
  await markRefundDeleteFollowUpsDone(client, refundId)
  return { ...followUps, orderId: tombstone.orderId, productIds }
}

/**
 * o3d-0syfq (review HIGH-1): THE TIME BUDGET OF THE WORKER'S LOCKED TRANSACTION.
 *
 * The transaction holds the order, stock-level and cost-layer locks while the ledger is asked, so it must never outlive the ledger call it wraps:
 *  - every lock wait is capped (`lock_timeout`), so a busy row fails the attempt quickly instead of eating the deadline;
 *  - the ledger is called BOUNDED (no in-request sleep or retry, a hard timeout per call: see XeroBoundedCall), two calls at most (read, then
 *    write);
 *  - the void is not started unless that worst case, plus a margin for the commit, fits in what is left of the transaction's own timeout.
 *
 * #1132 R2-MED-1: and nothing unbounded sits between the deadline check and the socket. The Xero token is resolved (refreshed if due) BEFORE the
 * transaction (`ledger.prepare`), and passed into the calls; a grant is valid for XERO_TOKEN_MIN_VALIDITY_MS, longer than this transaction can
 * run. The claim fence and the egress authorisation still await the database, so every call carries `deadlineAt` (the transaction's deadline less
 * the commit margin): the transport aborts the attempt at it and, re-reading the clock at the last statement before the socket, does not send
 * at all when too little of it is left. The POST can therefore never leave after this transaction can have timed out and rolled back.
 */
export const REFUND_DELETE_VOID_TX_TIMEOUT_MS = 90_000
export const REFUND_DELETE_VOID_TX_MAX_WAIT_MS = 10_000
export const REFUND_DELETE_LOCK_TIMEOUT_MS = 5_000
export const REFUND_DELETE_VOID_CALL_TIMEOUT_MS = 15_000
const REFUND_DELETE_VOID_CALLS = 2
export const REFUND_DELETE_COMMIT_MARGIN_MS = 10_000
export const REFUND_DELETE_VOID_WORST_CASE_MS = REFUND_DELETE_VOID_CALLS * REFUND_DELETE_VOID_CALL_TIMEOUT_MS + REFUND_DELETE_COMMIT_MARGIN_MS

/**
 * What the bounded ledger calls are handed: the per-call timeout and the deadline the reply must be back by (epoch ms). `beforePost`, on the void
 * only: asked immediately before the void request is built (after the read showed the credit note still standing); a sentence means it is not sent.
 */
export type RefundDeleteBoundedCall = { timeoutMs: number; deadlineAt?: number; beforePost?: () => Promise<string | null> }

export type VoidThenCompleteResult =
  | {
      ok: true
      alreadyDeleted: boolean
      orderId: string | null
      productIds: string[]
      stockSyncFailed: boolean
      reallocationWarning: string | null
      /** #1132 MED-2: the follow-ups ran in this call (a fresh phase 2, or ones a crashed earlier attempt still owed). */
      followUpsRan: boolean
    }
  /**
   * `voided`: what IMS knows of Xero. `false`: nothing was sent, or Xero was read and the credit note is not voided. `true`: Xero holds it voided
   * (the refund still stands in IMS; an operator task says so when the unwind refuses). `'unknown'`: the attempt ended in a way that may have left
   * the void sent (a lost transaction or reply); the next attempt reads the credit note first. `passthrough`: what `voidInLedger` handed back
   * with its failure (the claim fence's own result).
   *
   * #1132 R2-MED-2 `notSent`: THIS attempt sent no void (refused before it, no time, a lock wait, the transport's own named refusal, Xero's 429):
   * the caller hands the work back without spending a retry. #1132 MED-3 `refusedUnderLocks` + `provenNeverSent`: the delete itself was refused
   * under the locks and no attempt of this void row can have reached Xero, so the row may be closed for good (retireRefusedRefundDeleteVoid).
   *
   * o3d-2gv2g MED-1: `provenNeverSent` is true only when the row's own facts say so AND Xero was read and shows the credit note standing
   * (`ledgerStatus`, the status read). The row's facts alone are not enough: a rolled-back or deploy-overlap build that claims the row (which
   * re-asserts custody) and posts the void without stamping it leaves the same facts as a row that never sent one. `ledgerUnread`: the row's facts
   * say never sent, but Xero could not be read (an error, a timeout, the call budget): nothing is closed on an unread, the work is handed back
   * without spending a retry and Xero is read again on the next attempt.
   */
  | { ok: false; voided: boolean | 'unknown'; error: string; passthrough?: unknown; notSent?: true; refusedUnderLocks?: true; provenNeverSent?: boolean; ledgerStatus?: string; ledgerUnread?: true }

export type RefundDeleteLedger = {
  /**
   * #1132 R2-MED-1: called BEFORE the locked transaction (and before its deadline is fixed): resolve what the bounded calls need (the Xero token,
   * refreshed if due). Returns a refusal sentence when they cannot be made; nothing is then sent and the attempt is handed back.
   */
  prepare?: () => Promise<string | null>
  /** The claim fence and the void, as the last thing before the socket, called with the bound the call must keep. */
  voidInLedger: (bounded: RefundDeleteBoundedCall) => Promise<{ success: boolean; error?: string; notSent?: boolean }>
  /** READ ONLY: the credit note's status in the ledger (`VOIDED`, ...), or null when it cannot be read. */
  readCreditNoteStatus: (bounded: RefundDeleteBoundedCall) => Promise<string | null>
}

type FailureKind = 'refused' | 'void-failed' | 'void-not-sent' | 'no-time' | 'not-started' | 'unknown'

/** Thrown inside the locked transaction to roll ALL of it back (the unwind included) with the outcome to report. */
class RollbackWith extends Error {
  constructor(readonly outcome: { kind: Exclude<FailureKind, 'unknown' | 'not-started'>; error: string; passthrough?: unknown }) {
    super(outcome.error)
    this.name = 'RollbackWith'
  }
}

/** The void row facts that say whether an attempt of it may have reached the ledger. */
type VoidRowFacts = { retryCount: number; attemptRevision: number; remoteAttemptedAt: Date | null; createDispatchedAt: Date | null; attemptStampingCustodyAt: Date | null; payload: unknown } | null

/** #1132 MED-3: the payload marker of a void row whose worker stamps `remoteAttemptedAt` before every void POST (rows queued from this build on). */
export const REFUND_DELETE_VOID_STAMPS_ATTEMPTS = 'stampsVoidAttempts'

function stampsVoidAttempts(payload: unknown): boolean {
  return payloadRecord(payloadRecord(payload)._refundDelete)[REFUND_DELETE_VOID_STAMPS_ATTEMPTS] === true
}

/**
 * #1132 MED-3: THE ROW'S OWN FACTS SAY NO ATTEMPT OF THIS VOID ROW REACHED THE LEDGER. A row queued by this build carries the marker, and its
 * worker stamps `remoteAttemptedAt` (on its own connection, so it survives a rollback) immediately before every void POST: an unstamped row
 * under custody has never sent one from a build that stamps. An older row has no stamp to read, so only a row never failed and never re-claimed
 * counts (the pre-#1132 rule).
 *
 * o3d-2gv2g MED-1: NECESSARY, NOT SUFFICIENT. A rollback to (or a deploy overlap with) a build that does not stamp can claim the row, which
 * re-asserts custody, and post the void unstamped. So a row is never closed as never sent on these facts alone: reportVoidFailure always reads
 * the credit note in Xero first, and retireRefusedRefundDeleteVoid requires that read.
 */
export function voidRowProvenNeverSent(row: VoidRowFacts): boolean {
  if (!row) return false
  if (row.remoteAttemptedAt !== null || row.createDispatchedAt !== null) return false
  if (stampsVoidAttempts(row.payload) && row.attemptStampingCustodyAt !== null) return true
  return row.retryCount === 0 && row.attemptRevision <= 1
}

const VOID_ROW_FACTS_SELECT = { retryCount: true, attemptRevision: true, remoteAttemptedAt: true, createDispatchedAt: true, attemptStampingCustodyAt: true, payload: true } as const


/** The operator task for the one state the delete cannot repair itself: Xero holds the credit note voided, IMS still holds the refund. */
async function raiseVoidedButStandingTask(client: typeof db, input: { refundId: string; orderId: string; creditNoteNumber: string | null; why: string }): Promise<void> {
  const { raiseWmsOperatorTask } = await import('@/lib/domain/wms/operator-tasks')
  const order = await client.salesOrder.findUnique({ where: { id: input.orderId }, select: { orderNumber: true } })
  const cn = input.creditNoteNumber ?? input.refundId
  const queryText = `Credit note ${cn} is voided in Xero, but the IMS refund still stands: IMS could not unwind it (${input.why}). `
    + 'Clear the cause (for example, the returned stock another order used) and retry the Credit note void entry on the sync page, which then deletes the refund in IMS. Do not re-create the credit note in Xero.'
  const created = await raiseWmsOperatorTask(client, {
    connector: 'xero', orderId: input.orderId, externalOrderId: input.refundId, reason: 'REFUND_DELETE_VOIDED_NOT_UNWOUND',
    queryText, dedupeBasis: `refund-delete-voided:${input.refundId}`, payload: { orderNumber: order?.orderNumber ?? null },
  })
  // #1132 R2-LOW-4: the ERROR row goes with the task, once: a retry that finds the task already raised writes nothing more.
  if (!created) return
  await client.activityLog.create({
    data: {
      entityType: 'SALES_ORDER', entityId: input.orderId, action: 'refund_delete_voided_not_unwound', tag: 'sales', level: 'ERROR', userId: null,
      description: queryText, metadata: { refundId: input.refundId, creditNoteNumber: input.creditNoteNumber },
    },
  })
}

/**
 * #1132 R2-MED-2: the void entry has used up its retries (its last failure made it FAILED): a person is told. Not raised for a wait (a wait spends
 * no retry).
 *
 * o3d-2gv2g LOW-2: raised by the processor's fenced failure write itself (applyMainSyncFailureRetry), in its transaction, only by the write that
 * made the row FAILED: never from an unfenced read of the retry count beforehand. Once per GIVE-UP, not once per row: `giveUp` is the attempt
 * revision that gave up (every claim moves it, so an operator's retry that fails for good again is a new give-up and is told again; a task marked
 * done no longer swallows it). Not raised while a task for this refund is still open: the open stuck task, or the voided-not-unwound task (Xero
 * holds the credit note voided; that task already says what to do).
 */
/**
 * o3d-2gv2g LOW-2: the canonical lock order (the order before the sync row) for the failure write that gives a refund delete's void up: it then
 * writes the give-up task, whose row references the order. The refund's order is locked first; nothing when the refund is gone.
 */
export async function lockOrderOfRefundDeleteVoid(tx: Pick<Prisma.TransactionClient, 'salesOrderRefund'>, refundId: string): Promise<void> {
  // soft-delete exception: the refund the void row belongs to, standing or not.
  const refund = await tx.salesOrderRefund.findUnique({ where: { id: refundId }, select: { orderId: true } })
  if (refund && typeof (tx as { $queryRaw?: unknown }).$queryRaw === 'function') await lockSalesOrder(tx as Prisma.TransactionClient, refund.orderId)
}

export async function raiseRefundDeleteVoidStuckTask(
  client: Pick<Prisma.TransactionClient, 'salesOrderRefund' | 'wmsOperatorTask' | 'activityLog'>,
  input: { refundId: string; voidSyncLogId: string; giveUp: number; error: string },
): Promise<boolean> {
  // soft-delete exception: the refund the task names is the one still standing.
  const refund = await client.salesOrderRefund.findUnique({ where: { id: input.refundId }, select: { orderId: true, creditNoteNumber: true, deletedAt: true, order: { select: { orderNumber: true } } } })
  if (!refund || refund.deletedAt) return false
  const open = await client.wmsOperatorTask.count({
    where: { connector: 'xero', orderId: refund.orderId, externalOrderId: input.refundId, reason: { in: ['REFUND_DELETE_VOID_STUCK', 'REFUND_DELETE_VOIDED_NOT_UNWOUND'] }, status: 'OPEN' },
  })
  if (open > 0) return false
  const { raiseWmsOperatorTask } = await import('@/lib/domain/wms/operator-tasks')
  const cn = refund.creditNoteNumber ?? input.refundId
  const queryText = `The deletion of refund ${cn} stopped: IMS tried to void its credit note in Xero and gave up after repeated failures (${input.error}). `
    + 'The refund still stands in IMS. Open the credit note in Xero: if it is voided there, clear the cause and retry the Credit note void entry on the sync page (IMS then deletes the refund); '
    + 'if it is not voided, either retry the entry once the cause is cleared, or cancel the entry and keep the refund.'
  const created = await raiseWmsOperatorTask(client, {
    connector: 'xero', orderId: refund.orderId, externalOrderId: input.refundId, reason: 'REFUND_DELETE_VOID_STUCK',
    queryText, dedupeBasis: `refund-delete-void-stuck:${input.voidSyncLogId}:give-up-${input.giveUp}`, payload: { orderNumber: refund.order.orderNumber ?? null },
  })
  if (created) {
    await client.activityLog.create({
      data: {
        entityType: 'SALES_ORDER', entityId: refund.orderId, action: 'refund_delete_void_stuck', tag: 'sales', level: 'ERROR', userId: null,
        description: queryText, metadata: { refundId: input.refundId, voidSyncLogId: input.voidSyncLogId, giveUp: input.giveUp },
      },
    })
  }
  return created
}

/**
 * #1132 MED-3: A REFUSAL UNDER THE LOCKS IS A TERMINAL STATE, NOT LIMBO. The delete was re-decided under the locks and refused, nothing was sent,
 * and no attempt of this void row can have reached Xero (voidRowProvenNeverSent). The row is closed CANCELLED with the proof stamped in the same
 * UPDATE (`abandonedBeforeRemoteCall`, so its standing is PROVEN_NOT_POSTED: the delete no longer waits on it and a new request queues a fresh
 * void under the same key), fenced on the claim this worker holds and re-asserting the proof in the predicate. A WARNING on the order says why
 * and how to ask again. Returns false (nothing changed) when the claim or the proof no longer holds.
 *
 * o3d-2gv2g MED-1: AND ONLY ON XERO'S WORD. `ledgerStatus` is the credit note's status as Xero returned it in this attempt (reportVoidFailure's
 * bounded read). A missing read, or VOIDED / DELETED, retires nothing: the row's facts cannot tell a row that never sent a void from one a
 * rolled-back build voided without stamping.
 */
export async function retireRefusedRefundDeleteVoid(
  client: typeof db,
  input: { voidSyncLogId: string; attemptRevision: number; claimedAt: Date; refundId: string; why: string; ledgerStatus: string | null | undefined },
): Promise<boolean> {
  if (!creditNoteStandsInLedger(input.ledgerStatus)) return false
  const reason = `Cancelled: the refund delete was refused (${input.why}). Nothing was sent to Xero; the refund and its credit note both stand. Request the delete again once the cause is cleared.`
  return client.$transaction(async (tx) => {
    // soft-delete exception: the refund the row belongs to, still standing.
    const refund = await tx.salesOrderRefund.findUnique({ where: { id: input.refundId }, select: { orderId: true, creditNoteNumber: true } })
    // Canonical lock order: the order before the sync row this writes.
    if (refund) await lockSalesOrder(tx, refund.orderId)
    const row = await tx.accountingSyncLog.findUnique({ where: { id: input.voidSyncLogId }, select: VOID_ROW_FACTS_SELECT })
    if (!voidRowProvenNeverSent(row)) return false
    const retired = await tx.accountingSyncLog.updateMany({
      where: {
        id: input.voidSyncLogId, type: 'CREDIT_NOTE_VOID', status: 'PROCESSING', processingStartedAt: input.claimedAt, attemptRevision: input.attemptRevision,
        externalTransactionId: null, remoteAttemptedAt: null, createDispatchedAt: null,
      },
      data: { status: 'CANCELLED', errorMessage: reason, processingStartedAt: null, abandonedBeforeRemoteCall: true, attemptRevision: { increment: 1 } },
    })
    if (retired.count === 0) return false
    // (A CREDIT_NOTE_VOID row has no mirrored accounting event: mirrored-sync-types.ts does not list the type, so there is none to retire.)
    if (refund) {
      await tx.activityLog.create({
        data: {
          entityType: 'SALES_ORDER', entityId: refund.orderId, action: 'refund_delete_void_cancelled', tag: 'sales', level: 'WARNING', userId: null,
          description: `The deletion of refund ${refund.creditNoteNumber ?? input.refundId} was refused when the accounting entry ran: ${input.why} Nothing was sent to Xero, so the refund and its credit note both stand, and the request is closed. Clear the cause and delete the refund again from the order page.`,
          metadata: { refundId: input.refundId, voidSyncLogId: input.voidSyncLogId },
        },
      })
    }
    return true
  }, { maxWait: 5_000, timeout: 20_000 })
}

/** o3d-2gv2g MED-1: Xero was read and the credit note stands there (any status but VOIDED / DELETED). Null or empty: not read, so not known. */
export function creditNoteStandsInLedger(status: string | null | undefined): status is string {
  return typeof status === 'string' && status !== '' && status !== 'VOIDED' && status !== 'DELETED'
}

/** A Postgres lock wait that ran out (`lock_timeout`, SQLSTATE 55P03), however the driver wraps it. */
function isLockTimeout(error: unknown): boolean {
  const text = error instanceof Error ? `${error.message} ${String((error as { code?: unknown }).code ?? '')}` : String(error)
  return /55P03|lock timeout|lock_timeout|canceling statement due to lock timeout/i.test(text)
}

/**
 * o3d-0syfq: THE VOID WORKER'S PHASE 1 -> PHASE 2, FENCED, AND THE VOID LAST.
 *
 * Phase 1 leaves the refund, its returned stock and its cost layers in place while the void waits in the queue, so another order can draw on them.
 * Voiding first and finding out afterwards that phase 2 refuses left Xero without the credit note while IMS still records the refund. So the worker
 * now, in ONE transaction, takes the locks every stock writer takes (the order, then the stock levels, then the refund's own cost layers), each
 * wait capped, re-decides the delete under them, RUNS THE WHOLE UNWIND (phase 2) and only then, as the last statement before the commit, lets the
 * bounded void reach the ledger. Anything that refuses (the re-decision, the unwind itself, too little time left, the void) throws and rolls the
 * whole transaction back, so IMS is unchanged and, for everything before the void, nothing was sent.
 *
 *   refused before the void  the ledger is NOT asked to void. The credit note is READ first, always (o3d-2gv2g MED-1): voided there, the refund
 *                            still stands in IMS, so an operator task says exactly that (never "not voided"); not voided, the refusal stands,
 *                            and when the row's facts also say no attempt was sent (#1132 MED-3) the caller closes the row for good. Unread:
 *                            nothing is closed; the work waits and Xero is read again.
 *   the void fails           the unwind rolls back with it; the entry fails and retries (the void reads the document first, so a retry converges).
 *                            Not sent at all (#1132 R2-MED-2): handed back without spending a retry.
 *   lost after the void      (the commit itself, a crash): the retry runs the unwind again under the locks and its void read finds the credit note
 *                            already voided, so it commits; if the unwind now refuses, the read above raises the task.
 *   lost after the commit    (#1132 MED-2) the retry finds the refund deleted and runs the follow-ups the tombstone still owes.
 */
export async function voidCreditNoteThenCompleteRefundDeletion(
  client: typeof db,
  input: { refundId: string; voidSyncLogId: string; actorUserId: string | null; reason: string | null; /** Test seam: the clock the deadline is read from. */ clock?: () => number },
  ledger: RefundDeleteLedger,
): Promise<VoidThenCompleteResult> {
  const clock = input.clock ?? Date.now
  type Done = { alreadyDeleted: boolean; orderId: string | null; productIds: string[] }
  let done: Done
  let failure: { kind: FailureKind; error: string; passthrough?: unknown }
  // #1132 R2-MED-1: everything the bounded calls need is resolved first, with no lock held and before the deadline is fixed.
  if (ledger.prepare) {
    const unprepared = await ledger.prepare().catch((error: unknown) => `the Xero connection could not be resolved (${error instanceof Error ? error.message : String(error)})`)
    if (unprepared) return { ok: false, voided: false, notSent: true, error: `The credit note void was not started: ${unprepared}. Nothing was sent; it is retried.` }
  }
  const deadline = clock() + REFUND_DELETE_VOID_TX_TIMEOUT_MS
  const readBound: RefundDeleteBoundedCall = { timeoutMs: REFUND_DELETE_VOID_CALL_TIMEOUT_MS }
  let voidStarted = false
  try {
    done = await client.$transaction(async (tx): Promise<Done> => {
      await tx.$executeRaw(Prisma.sql`SET LOCAL lock_timeout = ${Prisma.raw(`'${REFUND_DELETE_LOCK_TIMEOUT_MS}ms'`)}`)
      // soft-delete exception: the worker reads the refund row it is about to delete (a deleted one is the idempotent retry).
      const located = await tx.salesOrderRefund.findUnique({ where: { id: input.refundId }, select: { orderId: true, deletedAt: true } })
      const tombstone = located && !located.deletedAt ? null : await tx.salesOrderRefundDeletion.findUnique({ where: { refundId: input.refundId }, select: { orderId: true } })
      // Phase 2 commits only together with a void the ledger confirmed, so a deleted refund is a finished delete: nothing more is sent.
      if (located?.deletedAt || tombstone) return { alreadyDeleted: true, orderId: located?.orderId ?? tombstone?.orderId ?? null, productIds: [] }
      if (!located) throw new RollbackWith({ kind: 'refused', error: 'the refund it belongs to no longer exists in IMS.' })
      await lockSalesOrder(tx, located.orderId)
      const pre = await evaluateRefundDeletion(tx, input.refundId, { voidConfirmed: true })
      if (!pre.plan) throw new RollbackWith({ kind: 'refused', error: 'the refund it belongs to no longer exists in IMS.' })
      const productIds = [...new Set(pre.plan.movements.map((movement) => movement.productId))]
      const warehouseIds = [...new Set(pre.plan.movements.map((movement) => movement.warehouseId))]
      await lockStockLevels(tx, productIds, warehouseIds)
      const layerIds = pre.plan.layers.map((layer) => layer.id).sort()
      if (layerIds.length > 0) await tx.$queryRaw(Prisma.sql`SELECT id FROM cost_layers WHERE id IN (${Prisma.join(layerIds)}) ORDER BY id FOR UPDATE`)
      const verdict = await evaluateRefundDeletion(tx, input.refundId, { voidConfirmed: true })
      if (!verdict.eligible) throw new RollbackWith({ kind: 'refused', error: verdict.refusals.map((refusal) => refusal.message).join(' ') })
      // THE WHOLE UNWIND FIRST (review HIGH-2): every refusal phase 2 can still make (a COGS row it cannot counter, a journal the queue declines,
      // a retirement that lost its compare-and-set) is made here, before anything is sent.
      const unwound = await deleteSalesOrderRefund(tx, { refundId: input.refundId, actorUserId: input.actorUserId, reason: input.reason, voidConfirmed: { syncLogId: input.voidSyncLogId } })
      if (!unwound.success) throw new RollbackWith({ kind: 'refused', error: unwound.error })
      if (unwound.alreadyDeleted) return { alreadyDeleted: true, orderId: unwound.orderId, productIds: [] }
      // The void is started only if its worst case and the commit fit in what is left of this transaction.
      const left = deadline - clock()
      if (left < REFUND_DELETE_VOID_WORST_CASE_MS) {
        throw new RollbackWith({ kind: 'no-time', error: `only ${Math.max(0, Math.round(left / 1000))}s of the ${REFUND_DELETE_VOID_TX_TIMEOUT_MS / 1000}s allowed were left after the locks, and the void needs up to ${REFUND_DELETE_VOID_WORST_CASE_MS / 1000}s; it is retried.` })
      }
      // THE LAST STATEMENT BEFORE THE COMMIT. Its reply must be back by the deadline less the commit margin (#1132 R2-MED-1).
      voidStarted = true
      // #1132 LOW-3: the books lock date, re-checked under the locks for the credit note's own day, immediately before a void is POSTED (a credit
      // note an earlier attempt already voided is not posted again, so a lock moved since then does not stop the unwind). Phase 1 refused a
      // locked day; the lock can have moved since, and Xero would then refuse the void or change a closed period.
      let lockRefusal: string | null = null
      const beforePost = async (): Promise<string | null> => {
        lockRefusal = await voidLockDateRefusal(tx, input.voidSyncLogId, creditNoteOwnDay(verdict.plan?.creditNote.row?.payload))
        if (lockRefusal) return lockRefusal
        // #1132 MED-3: THE ATTEMPT STAMP, immediately before the void request, written on the app client (its own connection, outside this
        // transaction) so it survives a rollback: a row without it has provably never sent a void (voidRowProvenNeverSent). A stamp that
        // cannot be written throws here, and the void is then not sent.
        await client.accountingSyncLog.updateMany({ where: { id: input.voidSyncLogId, remoteAttemptedAt: null }, data: { remoteAttemptedAt: new Date() } })
        return null
      }
      const voided = await ledger.voidInLedger({ timeoutMs: REFUND_DELETE_VOID_CALL_TIMEOUT_MS, deadlineAt: deadline - REFUND_DELETE_COMMIT_MARGIN_MS, beforePost })
      if (lockRefusal) throw new RollbackWith({ kind: 'refused', error: lockRefusal })
      if (!voided.success) throw new RollbackWith({ kind: voided.notSent ? 'void-not-sent' : 'void-failed', error: voided.error ?? 'the void failed', passthrough: voided })
      return { alreadyDeleted: false, orderId: unwound.orderId, productIds: unwound.productIds }
    }, { maxWait: REFUND_DELETE_VOID_TX_MAX_WAIT_MS, timeout: REFUND_DELETE_VOID_TX_TIMEOUT_MS })
  } catch (error) {
    failure = error instanceof RollbackWith
      ? error.outcome
      // #1132 R2-MED-2: before the void was started (a lock wait that ran out, a read that failed) nothing can have been sent. After it, a lock
      // timeout, the transaction's own timeout or a failed commit leaves whether the void was sent unknown from here.
      : voidStarted
        ? { kind: 'unknown', error: error instanceof Error ? error.message : String(error) }
        : { kind: 'not-started', error: isLockTimeout(error) ? `a row it needs stayed locked by other work for over ${REFUND_DELETE_LOCK_TIMEOUT_MS / 1000}s` : (error instanceof Error ? error.message : String(error)) }
    return reportVoidFailure(client, input, ledger, readBound, failure)
  }
  if (done.alreadyDeleted) {
    // #1132 MED-2: a retry after a crash between phase 2's commit and its follow-ups: the tombstone says whether they are still owed.
    const owed = await completeRefundDeleteFollowUpsIfOwed(client, input.refundId)
    return { ok: true, alreadyDeleted: true, orderId: owed?.orderId ?? done.orderId, productIds: owed?.productIds ?? [], stockSyncFailed: owed?.stockSyncFailed ?? false, reallocationWarning: owed?.reallocationWarning ?? null, followUpsRan: owed !== null }
  }
  const followUps = await runRefundDeleteFollowUps(done.orderId, done.productIds)
  await markRefundDeleteFollowUpsDone(client, input.refundId)
  return { ok: true, alreadyDeleted: false, orderId: done.orderId, productIds: done.productIds, ...followUps, followUpsRan: true }
}

/**
 * #1132 LOW-3: the books lock date against the credit note's own day (else the day the void is dated on, its payload `date`, which is never
 * before it). Phase 1 refused a locked credit-note day; the lock can have moved since. Null when the day is open.
 */
async function voidLockDateRefusal(tx: Tx, voidSyncLogId: string, creditNoteDayKnown: string | null): Promise<string | null> {
  const row = creditNoteDayKnown ? null : await tx.accountingSyncLog.findUnique({ where: { id: voidSyncLogId }, select: { payload: true } })
  const voidDay = payloadRecord(row?.payload).date
  const day = creditNoteDayKnown ?? parseBatchDay(typeof voidDay === 'string' ? voidDay : null)
  const lockDate = await readLockDate(tx)
  if (!day || !isOnOrBeforeLockDate(day, lockDate)) return null
  return refundDeleteRefusals.booksLocked(day, lockDate as string).message
}

/**
 * Nothing was committed. Say truthfully what Xero holds (review HIGH-1 (c)): never "not voided" for a credit note an earlier attempt may have voided.
 */
async function reportVoidFailure(
  client: typeof db,
  input: { refundId: string; voidSyncLogId: string },
  ledger: RefundDeleteLedger,
  bounded: RefundDeleteBoundedCall,
  failure: { kind: FailureKind; error: string; passthrough?: unknown },
): Promise<VoidThenCompleteResult> {
  const passthrough = failure.passthrough !== undefined ? { passthrough: failure.passthrough } : {}
  if (failure.kind === 'void-failed') return { ok: false, voided: 'unknown', error: `The credit note void did not complete, so the refund was not deleted in IMS: ${failure.error}`, ...passthrough }
  if (failure.kind === 'unknown') return { ok: false, voided: 'unknown', error: `The refund delete did not complete (${failure.error}). Whether the credit note was voided in Xero is not known until it is read again; the next attempt reads it first.` }
  // Everything below sent nothing in THIS attempt (#1132 R2-MED-2).
  const notSentHere = { notSent: true as const }
  const refused = failure.kind === 'refused'
  // #1132 R2-LOW-3: worded for what happened, never "not known" for an attempt that sent nothing.
  const notStarted = (detail: string) => failure.kind === 'void-not-sent'
    ? `The credit note void was not sent, so the refund was not deleted in IMS: ${detail}`
    : `The credit note void was not started: ${detail}`
  const row = await client.accountingSyncLog.findUnique({ where: { id: input.voidSyncLogId }, select: VOID_ROW_FACTS_SELECT }).catch(() => null)
  const rowSaysNeverSent = voidRowProvenNeverSent(row)
  // o3d-2gv2g LOW-1: an attempt refused before its void (no time, a lock wait, the transport's own named refusal, the call budget, a 429) is a
  // wait: the next attempt decides, and its void reads the credit note before it writes. Nothing here is decided on what Xero holds, so Xero is
  // not read for it (a stuck entry would otherwise spend a GET on every wait). What Xero holds is not claimed either way.
  if (!refused) return { ok: false, voided: rowSaysNeverSent ? false : 'unknown', ...notSentHere, ...passthrough, error: notStarted(failure.error) }
  // REFUSED UNDER THE LOCKS: the one outcome that can close the row or raise a task, so it is decided on Xero's word. o3d-2gv2g MED-1: ALWAYS
  // read, even when the row's facts say no attempt was sent: a rolled-back or deploy-overlap build can claim the row (re-asserting custody) and
  // post the void without stamping it, leaving exactly those facts while Xero holds the credit note voided.
  const status = await ledger.readCreditNoteStatus(bounded).catch(() => null)
  if (status === null || status === '') {
    // Never closed on an unread. A row whose facts say never sent is handed back without spending a retry (`ledgerUnread`) and read again.
    return {
      ok: false, voided: 'unknown', ...notSentHere, refusedUnderLocks: true, provenNeverSent: false, ...(rowSaysNeverSent ? { ledgerUnread: true as const } : {}),
      error: `The refund was not deleted in IMS (${failure.error}), and the credit note could not be read in Xero, so whether an earlier attempt voided it is not known; it is read again on the next attempt.`,
    }
  }
  if (creditNoteStandsInLedger(status)) {
    return { ok: false, voided: false, ...notSentHere, refusedUnderLocks: true, provenNeverSent: rowSaysNeverSent, ledgerStatus: status, error: `The credit note was not voided, so the refund and its credit note both stand: ${failure.error}` }
  }
  // Voided in Xero, and the unwind refused under the locks: the one state IMS cannot repair itself. A person is told, once.
  // soft-delete exception: the refund the task names is the one still standing.
  const refund = await client.salesOrderRefund.findUnique({ where: { id: input.refundId }, select: { orderId: true, creditNoteNumber: true } })
  if (refund) await raiseVoidedButStandingTask(client, { refundId: input.refundId, orderId: refund.orderId, creditNoteNumber: refund.creditNoteNumber, why: failure.error })
  return { ok: false, voided: true, refusedUnderLocks: true, provenNeverSent: false, error: `The credit note is voided in Xero, but the IMS refund still stands: ${failure.error} An operator task was raised.` }
}
