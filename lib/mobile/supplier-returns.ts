import { getAccountingSettings } from '@/lib/accounting'
import { logActivity, logActivityInTransaction } from '@/lib/activity-log'
import { db } from '@/lib/db'
import { PendingDocumentDeletionError } from '@/lib/domain/accounting/document-delete-pending'
import { getGoodsInWarehouse } from '@/lib/domain/inventory/goods-in-warehouse'
import { getInventoryConstraintMessage } from '@/lib/domain/inventory/prisma-errors'
import { claimRequestId, RequestIdClaimedError } from '@/lib/domain/inventory/request-claim'
import { toDecimal } from '@/lib/domain/math/decimal'
import { isPurchaseFxRefusalError } from '@/lib/domain/purchasing/purchase-receipt-fx'
import {
  finishPurchaseReturn,
  PURCHASE_RETURN_TX_OPTIONS,
  PurchaseReturnRefusal,
  RETURNABLE_PO_STATUSES,
  returnPurchaseOrderInTx,
  runPurchaseReturnStockFollowUps,
  type BookedPurchaseReturn,
} from '@/lib/domain/purchasing/purchase-return'
import { writePendingReturnReports } from '@/lib/domain/purchasing/return-reports'
import { loadReturnableQty } from '@/lib/domain/purchasing/supplier-return-limits'
import { assertRequestIdUnusedElsewhere, requestIdConflict } from '@/lib/mobile/committed'
import type { SupplierReturnOutcomeName, SupplierReturnSource } from '@/lib/mobile/dto'
import { findQuarantineWarehouse } from '@/lib/mobile/quarantine'
import { MobileApiError } from '@/lib/mobile/route'

/**
 * Returning goods to the supplier with the handheld scanner: the purchase order page's return (lib/domain/purchasing/purchase-return.ts),
 * out of goods-in or quarantine only, and limited to what is received, free and still attributable to the order line
 * (lib/domain/purchasing/supplier-return-limits.ts). Permission is the caller's. No answer here carries a cost or a price.
 */

export type SupplierReturnInput = {
  requestId: string
  poLineId: string
  warehouseId: string
  qty: number
  outcome: SupplierReturnOutcomeName
  reasonId: string
  note: string | null
}

export type SupplierReturnAnswer = { requestId: string; reference: string }

const WRONG_WAREHOUSE = 'Goods can be returned to the supplier from goods-in or quarantine only.'
const NO_LONGER_RETURNABLE = 'That quantity can no longer be returned from this order. Look again.'

export async function loadActiveSupplierReturnReasons(): Promise<Array<{ id: string; name: string }>> {
  return db.supplierReturnReason.findMany({ where: { active: true }, select: { id: true, name: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] })
}

/** Goods-in and quarantine, as the IMS runs them itself. */
async function assertReturnWarehouse(warehouseId: string): Promise<void> {
  const [goodsIn, quarantine] = await Promise.all([getGoodsInWarehouse(), findQuarantineWarehouse()])
  if (warehouseId !== goodsIn?.id && warehouseId !== quarantine?.id) throw new MobileApiError(422, 'refused', WRONG_WAREHOUSE)
}

/** The order lines a product can be returned from, out of this warehouse, newest receipt first; lines with nothing are left out. */
export async function loadSupplierReturnSources(productId: string, warehouseId: string): Promise<SupplierReturnSource[]> {
  await assertReturnWarehouse(warehouseId)
  const lines = await db.purchaseOrderLine.findMany({
    where: { productId, qtyReceived: { gt: 0 }, po: { status: { in: RETURNABLE_PO_STATUSES } } },
    select: {
      id: true,
      qtyReceived: true,
      qtyReturned: true,
      po: { select: { id: true, reference: true, supplier: { select: { name: true } } } },
      receiptLines: { select: { receipt: { select: { receivedAt: true } } }, orderBy: { receipt: { receivedAt: 'desc' } }, take: 1 },
    },
  })
  const returnable = await loadReturnableQty(db, { productId, warehouseId, lines })
  const time = (value: string | null) => (value ? Date.parse(value) : 0)
  return lines
    .flatMap((line): SupplierReturnSource[] => {
      const qty = returnable.get(line.id)!
      if (qty.lte(0)) return []
      return [{
        poId: line.po.id,
        poLineId: line.id,
        reference: line.po.reference,
        supplier: line.po.supplier.name,
        receivedAt: line.receiptLines[0]?.receipt.receivedAt.toISOString() ?? null,
        returnable: qty.toString(),
      }]
    })
    .sort((a, b) => (time(b.receivedAt) - time(a.receivedAt)) || (a.reference < b.reference ? 1 : a.reference > b.reference ? -1 : 0))
}

const RETURN_SELECT = {
  id: true,
  reference: true,
  notes: true,
  reasonId: true,
  outcome: true,
  lines: { select: { poLineId: true, warehouseId: true, qtyReturned: true, poLine: { select: { productId: true } } } },
} as const

type CommittedReturn = { returnId: string; reference: string; pairs: Array<{ productId: string; warehouseId: string }> }

/** Whether this request has been carried out, or its id was used for something else. */
async function matchSupplierReturn(
  client: Pick<typeof db, 'purchaseReturn'>,
  input: SupplierReturnInput,
): Promise<CommittedReturn | 'none' | 'conflict'> {
  const stored = await client.purchaseReturn.findUnique({ where: { idempotencyKey: input.requestId }, select: RETURN_SELECT })
  if (!stored) return 'none'
  const [line, ...others] = stored.lines
  const same = line !== undefined && others.length === 0
    && line.poLineId === input.poLineId && line.warehouseId === input.warehouseId && line.qtyReturned.equals(toDecimal(input.qty))
    && stored.outcome === input.outcome && stored.reasonId === input.reasonId && (stored.notes ?? null) === input.note
  if (!same) return 'conflict'
  return { returnId: stored.id, reference: stored.reference ?? '', pairs: [{ productId: line.poLine.productId, warehouseId: input.warehouseId }] }
}

async function answerCommitted(input: SupplierReturnInput, done: CommittedReturn, writesAllowed: boolean): Promise<SupplierReturnAnswer> {
  // The first attempt may have stopped between its commit and here.
  if (writesAllowed) {
    await runPurchaseReturnStockFollowUps(done)
    await writePendingReturnReports({ id: done.returnId })
  }
  return { requestId: input.requestId, reference: done.reference }
}

/** A repeat's answer; null when nothing was booked under this requestId; 409 when something else was. */
export async function findSupplierReturn(input: SupplierReturnInput, writesAllowed: boolean): Promise<SupplierReturnAnswer | null> {
  const match = await matchSupplierReturn(db, input)
  if (match === 'conflict') throw requestIdConflict()
  if (match === 'none') {
    await assertRequestIdUnusedElsewhere(input.requestId, 'supplier_return')
    return null
  }
  return answerCommitted(input, match, writesAllowed)
}

/** What the scanner is told about a booking that failed; anything unknown is rethrown and becomes 500 `server_error`. */
function asMobileError(error: unknown): unknown {
  if (error instanceof RequestIdClaimedError) return requestIdConflict()
  if (error instanceof PurchaseReturnRefusal) {
    return new MobileApiError(422, 'refused', error.reason === 'status' ? 'This purchase order no longer takes returns.' : NO_LONGER_RETURNABLE)
  }
  // Their own texts can name bills, amounts or rates.
  if (error instanceof PendingDocumentDeletionError) {
    return new MobileApiError(422, 'refused', 'The supplier bill of this order is being deleted, so nothing was booked. Try again later.')
  }
  if (isPurchaseFxRefusalError(error)) {
    return new MobileApiError(422, 'refused', 'The IMS cannot work out the accounting for this return. Nothing was booked; tell an administrator.')
  }
  const constraint = getInventoryConstraintMessage(error)
  return constraint ? new MobileApiError(422, 'refused', constraint) : error
}

/**
 * Books a scanner return in one transaction: the request id is claimed first, a repeat is told apart under that claim, and the
 * returnable quantity is worked out again under the engine's own locks. A credit or a replacement, as on the page's return.
 */
export async function returnToSupplierFromScanner(input: SupplierReturnInput, userId: string): Promise<SupplierReturnAnswer> {
  const { requestId, poLineId, warehouseId, qty, reasonId, note } = input
  await assertReturnWarehouse(warehouseId)

  const notFound = () => new MobileApiError(404, 'not_found', 'Purchase order line not found.')
  const owner = await db.purchaseOrderLine.findUnique({ where: { id: poLineId }, select: { poId: true } })
  if (!owner) throw notFound()
  const po = await db.purchaseOrder.findUnique({
    where: { id: owner.poId },
    select: { id: true, reference: true, supplierId: true, currency: true, lines: { select: { id: true, productId: true } } },
  })
  const productId = po?.lines.find((line) => line.id === poLineId)?.productId
  if (!po || !productId) throw notFound()
  const accountingSettings = await getAccountingSettings()
  const lines = [{ poLineId, qtyReturned: qty, warehouseId }]

  let outcome: { replayed: CommittedReturn } | { replayed: null; booked: BookedPurchaseReturn; reason: string }
  try {
    outcome = await db.$transaction(async (tx) => {
      await claimRequestId(tx, requestId, 'supplier_return')
      const earlier = await matchSupplierReturn(tx, input)
      if (earlier === 'conflict') throw requestIdConflict()
      if (earlier !== 'none') return { replayed: earlier }

      const reason = await tx.supplierReturnReason.findFirst({ where: { id: reasonId, active: true }, select: { name: true } })
      if (!reason) throw new MobileApiError(422, 'refused', 'That return reason is not in use. Look again.')

      const booked = await returnPurchaseOrderInTx(tx, {
        po,
        lines,
        reason: reason.name,
        notes: note,
        idempotencyKey: requestId,
        reasonId,
        outcome: input.outcome,
        userId,
        accountingSettings,
        check: async () => {
          const line = await tx.purchaseOrderLine.findUniqueOrThrow({ where: { id: poLineId }, select: { id: true, qtyReceived: true, qtyReturned: true } })
          const returnable = (await loadReturnableQty(tx, { productId, warehouseId, lines: [line] })).get(poLineId)!
          if (toDecimal(qty).gt(returnable)) throw new PurchaseReturnRefusal(NO_LONGER_RETURNABLE, 'quantity')
        },
      })
      // Commits or rolls back with the return: a repeat writes nothing, so an entry written afterwards could be lost for good.
      for (const entry of [
        { entityType: 'PURCHASE_ORDER', action: 'returned', tag: 'purchase', description: `Created return for PO ${po.reference}` },
        { entityType: 'STOCK_ADJUSTMENT', action: 'purchase_return', tag: 'stock', description: `Returned stock for PO ${po.reference}` },
      ] as const) {
        await logActivityInTransaction(tx, {
          ...entry,
          userId,
          entityId: po.id,
          level: 'INFO',
          metadata: { reference: po.reference, lineCount: 1, reason: reason.name },
        })
      }
      return { replayed: null, booked, reason: reason.name }
    }, PURCHASE_RETURN_TX_OPTIONS)
  } catch (error) {
    const known = asMobileError(error)
    if (!(known instanceof MobileApiError)) {
      await logActivity({
        entityType: 'PURCHASE_ORDER',
        entityId: po.id,
        action: 'returned',
        tag: 'purchase',
        level: 'ERROR',
        description: `Failed to return PO ${po.id}: ${error instanceof Error ? error.message : 'unknown error'}`,
      })
    }
    throw known
  }

  if (outcome.replayed) return answerCommitted(input, outcome.replayed, true)
  const { booked, reason } = outcome
  // The return is committed: a report or warning that fails must not tell the scanner it was not booked.
  try {
    await finishPurchaseReturn({ po, lines, reason, booked, bookingLogged: true, outcome: input.outcome })
  } catch (error) {
    console.error('[mobile-api] supplier return follow-up failed', error instanceof Error ? error.name : typeof error)
  }
  return { requestId, reference: booked.returnRef }
}
