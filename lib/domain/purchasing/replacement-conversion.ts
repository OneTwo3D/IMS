/**
 * "SUPPLIER WILL CREDIT INSTEAD": the way back from a return the supplier was to replace. Every unit of the return that has not
 * arrived stops being awaited, and from then on the order behaves as if those units had been returned for credit: the line no
 * longer expects them, the supplier may no longer bill them, and billed ones get the same DRAFT credit a credit return raises,
 * under the return's reference. Nothing is posted here: posting that credit is what clears goods in transit and GR/IR (an
 * unbilled unit has no credit to post, and clears when the supplier bills the units kept). Permission is the caller's.
 */
import { Prisma } from '@/app/generated/prisma/client'
import { logActivityInTransaction } from '@/lib/activity-log'
import { roundQuantity, toDecimal } from '@/lib/domain/math/decimal'
import { purchaseFxOrderHasHistory, NO_BILL_FX_RECONCILE, reconcilePurchaseBillFx, type PurchaseBillFxReconcileResult } from '@/lib/domain/purchasing/purchase-bill-fx'
import {
  applyStatusAfterSupplierReturn,
  draftReturnCredit,
  RETURNABLE_PO_STATUSES,
  type ReturnCreditResult,
} from '@/lib/domain/purchasing/purchase-return'
import { linkedFreightOrderIds, receiveCompletedFreightForGoodsOrders } from '@/lib/domain/purchasing/linked-freight-receipt'
import { keepPendingReturnReport, pendingReturnReport } from '@/lib/domain/purchasing/return-reports'
import { openReplacementQty } from '@/lib/domain/purchasing/replacement-value'
import { lockPurchaseOrders } from '@/lib/domain/wms/transfer-asn-lock-order'

/** A conversion the order or the return does not allow. Its text names quantities only. */
export class ReplacementConversionRefusal extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ReplacementConversionRefusal'
  }
}

export type ReplacementConversion =
  /** An earlier request had already converted this return: nothing was written. */
  | { converted: false; productIds: string[] }
  | {
      converted: true
      po: { id: string; reference: string; currency: string }
      units: number
      productIds: string[]
      credit: ReturnCreditResult
      billFx: PurchaseBillFxReconcileResult
    }

export async function convertReplacementToCreditInTx(tx: Prisma.TransactionClient, input: {
  poId: string
  returnId: string
  /** How many units the person was shown, and confirmed. */
  units: number
  /** The submit's own id, kept on the activity entry. */
  requestId: string
  userId: string
  accountingSettings: { connector: Parameters<typeof reconcilePurchaseBillFx>[1]['connector']; syncEnabled: boolean }
}): Promise<ReplacementConversion> {
  const { poId, returnId, accountingSettings } = input
  // The order's row first: the receipt, the return, close and cancel all take it, so the rows read below cannot move.
  await lockPurchaseOrders(tx, [poId, ...await linkedFreightOrderIds(tx, [poId])])
  const po = await tx.purchaseOrder.findUnique({ where: { id: poId }, select: { id: true, reference: true, status: true, currency: true, supplierId: true } })
  const purchaseReturn = await tx.purchaseReturn.findFirst({
    where: { id: returnId, poId },
    select: { reference: true, reason: true, outcome: true },
  })
  if (!po || !purchaseReturn?.reference) throw new ReplacementConversionRefusal('Return not found on this purchase order. Reload the page.')
  if (purchaseReturn.outcome !== 'REPLACEMENT') throw new ReplacementConversionRefusal('This return did not ask for a replacement.')

  const rows = await tx.purchaseReturnReplacementValue.findMany({
    where: { returnLine: { returnId } },
    select: { id: true, poLineId: true, qty: true, qtyReplaced: true, qtyCancelled: true },
  })
  const openRows = rows.filter((row) => openReplacementQty(row).gt(0))
  const confirmed = roundQuantity(toDecimal(input.units), 4)
  const open = openRows.reduce((sum, row) => sum.add(openReplacementQty(row)), toDecimal(0))
  const notWhatWasShown = () => new ReplacementConversionRefusal(
    `${open.toNumber()} ${open.eq(1) ? 'unit' : 'units'} of this return ${open.eq(1) ? 'is' : 'are'} awaited as a replacement now, not ${confirmed.toNumber()}. Nothing was changed. Close this and check the return.`,
  )
  if (openRows.length === 0) {
    // A repeat of a request that succeeded: what it confirmed is what the rows hold as credited.
    const credited = rows.reduce((sum, row) => sum.add(row.qtyCancelled), toDecimal(0))
    if (credited.gt(0)) {
      if (credited.eq(confirmed)) {
        const lines = await tx.purchaseOrderLine.findMany({
          where: { id: { in: rows.filter((row) => row.qtyCancelled.gt(0)).map((row) => row.poLineId) } },
          select: { productId: true },
        })
        return { converted: false, productIds: [...new Set(lines.map((line) => line.productId))] }
      }
      throw notWhatWasShown()
    }
    throw new ReplacementConversionRefusal('The replacement for this return has already arrived, so there is nothing to credit.')
  }
  if (![...RETURNABLE_PO_STATUSES, 'SHIPPED'].includes(po.status)) {
    throw new ReplacementConversionRefusal('A replacement cannot be changed to a credit on a purchase order in this status.')
  }

  if (!open.eq(confirmed)) throw notWhatWasShown()

  const openByLine = new Map<string, Prisma.Decimal>()
  for (const row of openRows) openByLine.set(row.poLineId, (openByLine.get(row.poLineId) ?? toDecimal(0)).add(openReplacementQty(row)))
  const poLineIds = [...openByLine.keys()].sort()
  await tx.$queryRaw`SELECT id FROM purchase_order_lines WHERE id IN (${Prisma.join(poLineIds)}) ORDER BY id FOR UPDATE`

  for (const row of openRows) {
    await tx.purchaseReturnReplacementValue.update({ where: { id: row.id }, data: { qtyCancelled: row.qty.sub(row.qtyReplaced) } })
  }
  for (const poLineId of poLineIds) {
    await tx.purchaseOrderLine.update({ where: { id: poLineId }, data: { qtyReopened: { decrement: openByLine.get(poLineId)!.toFixed(4) } } })
  }
  await applyStatusAfterSupplierReturn(tx, poId, po.status)
  await receiveCompletedFreightForGoodsOrders(tx, [poId])

  const credit = await draftReturnCredit(tx, { po, returnRef: purchaseReturn.reference, reason: purchaseReturn.reason ?? '', userId: input.userId,
    returnUnits: new Map([...openByLine].map(([poLineId, qty]) => [poLineId, qty.toNumber()])),
  })
  // As after a return: what each line holds as billed and received has changed, so an order the per-event rates manage is re-matched.
  const billFx = await purchaseFxOrderHasHistory(tx, poId)
    ? await reconcilePurchaseBillFx(tx, { poId, connector: accountingSettings.connector, syncEnabled: accountingSettings.syncEnabled, at: new Date() })
    : NO_BILL_FX_RECONCILE

  const units = roundQuantity([...openByLine.values()].reduce((sum, qty) => sum.add(qty), toDecimal(0)), 4).toNumber()
  await logActivityInTransaction(tx, {
    userId: input.userId,
    entityType: 'PURCHASE_ORDER',
    entityId: poId,
    action: 'replacement_converted_to_credit',
    tag: 'purchase',
    level: 'INFO',
    description: `Supplier will credit instead of replacing ${units} ${units === 1 ? 'unit' : 'units'} of return ${purchaseReturn.reference} on PO ${po.reference}`,
    metadata: {
      reference: po.reference, returnReference: purchaseReturn.reference, requestId: input.requestId, units,
      ...(credit.creditNote ? { draftCreditNoteId: credit.creditNote.id } : {}),
    },
  })

  // Kept with the return, so that a repeat of this request can report it if this process dies after the commit. After the entry
  // above: the report's time must not be earlier than this conversion's own entry.
  await keepPendingReturnReport(tx, returnId, pendingReturnReport({
    userId: input.userId,
    po: { id: po.id, reference: po.reference, currency: po.currency },
    chartConnector: accountingSettings.connector,
    credit,
    billFx,
  }))

  const products = await tx.purchaseOrderLine.findMany({ where: { id: { in: poLineIds } }, select: { productId: true } })
  return {
    converted: true,
    po: { id: po.id, reference: po.reference, currency: po.currency },
    units,
    productIds: [...new Set(products.map((line) => line.productId))],
    credit,
    billFx,
  }
}
