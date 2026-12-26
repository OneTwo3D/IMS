import type { Prisma } from '@/app/generated/prisma/client'
import { returnsOnlyWarehouseIds, wmsReturnRestockRefusal, type ReturnCondition } from '@/lib/domain/inventory/quarantine-warehouse'
import { readLiveCaseReceipts } from '@/lib/domain/returns/case-receipts'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import { findOrdersByShopNumber, shopOrderNumber, shopOrderNumberFromRma } from '@/lib/domain/sales/scanned-return-order'
import { applyReturnInboundStockTx, type RefundReturnRow } from '@/lib/domain/sales/refund-service'
import { loadReturnParcelLedger } from '@/lib/domain/inventory/return-parcel-ledger'
import { receiveReturnAgainstExpectationsTx, type ReceiptAccounting } from '@/lib/domain/sales/return-expectation-receipt'
import { netUnpricedReturnRowsAgainstRefunds, priceUnpricedReturnRows, queueReturnRestockValueJournal } from '@/lib/domain/sales/return-restock-cost'

/**
 * THE RETURNS-INBOX RESTOCK TRANSACTION BODY (the WMS returns-inbox "restock" action runs it inside its own transaction; a database test drives the same code in its
 * own): the arrival against the order's return documents, the netting against what a refund already booked back, the booking, and the row RESTOCKED with the
 * lines it cleared (`cleared_lines`, the parcel ledger's pin). The caller holds no lock: it takes the row lock and the order lock itself.
 */

export type WmsReturnRestockInput = {
  id: string
  warehouseId: string
  condition?: ReturnCondition | null
  adjustmentReasonId?: string | null
}

export type WmsReturnRestockActivityMetadata = {
  inboxId: string
  externalReturnId: string
  warehouseId: string
  warehouseCode: string
  productId: string
  qty: number
  orderId: string | null
  /** Only with the switch return_condition_check_enabled on: the condition the operator recorded. */
  condition?: ReturnCondition | null
}

/** Every unit of the parcel was already booked back into stock by a refund, so nothing is restocked. The message is the operator's text. */
export class ReturnAlreadyRestockedError extends Error {
  constructor(message: string, readonly coveredQty: number) {
    super(message)
  }
}

/** Thrown inside the restock transaction to roll it back; the refusal (with its write-off route) is built after. */
export class UnsellableAtThreePlRefusal extends Error {
  readonly warehouseId: string | null
  constructor(warehouseId: string | null) {
    super('unsellable unit at the 3PL')
    this.warehouseId = warehouseId
  }
}

export async function restockWmsReturnInboxTx(
  tx: Prisma.TransactionClient,
  data: WmsReturnRestockInput,
  context: { receiptAccounting: ReceiptAccounting; conditionCheck: boolean; now?: Date; /** The WMS connector id of the inbox row (the caller names it) and the name shown to the operator. */ connector: string; connectorLabel: string },
): Promise<{ returnedProductIds: string[]; successMessage: string; activityMetadata: WmsReturnRestockActivityMetadata | null; partlyCoveredQty: number }> {
  const { receiptAccounting, conditionCheck, connector, connectorLabel } = context
  const now = context.now ?? new Date()
  let returnedProductIds: string[] = []
  let successMessage = `${connectorLabel} return restocked.`
  let activityMetadata: WmsReturnRestockActivityMetadata | null = null
  let partlyCoveredQty = 0
  await tx.$queryRaw`SELECT id FROM wms_returns_inbox WHERE id = ${data.id} FOR UPDATE`

  const [item, warehouse] = await Promise.all([
    tx.wmsReturnsInbox.findFirst({
      where: {
        id: data.id,
        connector,
      },
      select: {
        id: true,
        externalReturnId: true,
        status: true,
        orderId: true,
        productId: true,
        sku: true,
        qty: true,
        reference: true,
        receivedAt: true,
        warehouseId: true,
        order: {
          select: {
            id: true,
            orderNumber: true,
            externalOrderNumber: true,
          },
        },
      },
    }),
    tx.warehouse.findUnique({
      where: { id: data.warehouseId },
      select: {
        id: true,
        code: true,
        name: true,
        active: true,
        type: true,
      },
    }),
  ])

  if (!item) {
    throw new Error(`${connectorLabel} return inbox item not found.`)
  }
  if (item.status === 'RESTOCKED') {
    throw new Error(`This ${connectorLabel} return has already been restocked.`)
  }
  if (!warehouse || !warehouse.active) {
    throw new Error('Select an active warehouse for restocking.')
  }
  // The write-off route of an unsellable unit depends on the binding of the warehouse the return arrived at (the inbox row's own warehouse,
  // set from the binding when it was polled); only read when that refusal can fire.
  // An unsellable unit at the 3PL is refused; its write-off route is read AFTER this transaction rolls back (not under the row lock).
  // Exception: a return staged in a binding's returns-only warehouse (not any binding's main warehouse) is not counted by the warehouse system,
  // so it may be booked Unsellable straight into an IMS quarantine warehouse (the general condition rule below still applies).
  const returnsOnly = conditionCheck && data.condition === 'UNSELLABLE' && (await returnsOnlyWarehouseIds(tx, [item.warehouseId])).has(item.warehouseId ?? '')
  if (conditionCheck && data.condition === 'UNSELLABLE' && !returnsOnly) throw new UnsellableAtThreePlRefusal(item.warehouseId)
  const conditionRefusal = wmsReturnRestockRefusal({ enabled: conditionCheck, condition: data.condition ?? null, warehouse, returnsOnly })
  if (conditionRefusal) throw new Error(conditionRefusal)
  if (!item.productId) {
    throw new Error(`This ${connectorLabel} return cannot be restocked because its SKU is not mapped to an IMS product.`)
  }

  const qty = Number(item.qty ?? 0)
  if (!Number.isFinite(qty) || qty <= 0) {
    throw new Error(`This ${connectorLabel} return does not have a positive quantity to restock.`)
  }

  let rows: RefundReturnRow[] = [{
    productId: item.productId,
    qty,
  }]
  // What this restock cleared, recorded on the row below (the parcel ledger pins a document's received units to the parcel that cleared them).
  let clearedLines: Array<{ lineId: string; qty: string }> = []
  let bookedByRefundQty = 0
  // A parcel for an order whose refund sent its goods in transit CLEARS that refund's return expectation: the
  // units come back at the refund's own dispatch cost and Stock in Transit is released to Inventory. Whatever
  // no expectation covers (an over-return, a legacy refund that already restocked, no refund at all) is booked
  // exactly as before. Order lock first, then the expectation lines: the refund transaction takes them in the
  // same order, so the two serialise.
  if (item.orderId) {
    await lockSalesOrder(tx, item.orderId)
    const arrivedAt = item.receivedAt && item.receivedAt.getTime() < now.getTime() ? item.receivedAt : now
    const receipt = await receiveReturnAgainstExpectationsTx(tx, {
      inboxId: item.id,
      orderId: item.orderId,
      productId: item.productId,
      qty,
      arrivedAt,
      accounting: receiptAccounting,
    })
    if (receipt.expectationIds.length > 0) rows = receipt.rows
    clearedLines = receipt.cleared
    bookedByRefundQty = receipt.bookedByRefundQty.toNumber()
  }

  // Units a refund already restocked (or whose expectation covers them) are not restocked or journalled again: the
  // refund's own COGS reversal already credited them. Only the uncovered remainder is valued below.
  if (item.orderId) {
    const netted = await netUnpricedReturnRowsAgainstRefunds(tx, { inboxId: item.id, orderId: item.orderId, rows, bookedByRefundQty })
    if (netted.coveredQty > 0) {
      if (netted.rows.length === 0) {
        // The refunded unit may in fact be an EARLIER row an operator closed as Replaced or Inspect (it proves nothing while closed that way). Name only the rows the
        // ledger's fence lets stand for a booking that has no parcel (not resolved before that booking existed): any other row was an earlier return's.
        const ledger = await loadReturnParcelLedger(tx, { orderIds: [item.orderId], productIds: [item.productId] })
        const candidates = (await tx.wmsReturnsInbox.findMany({
          where: { orderId: item.orderId, productId: item.productId, id: { not: item.id }, status: { in: ['REPLACED', 'INSPECT'] }, erasedAt: null },
          select: { externalReturnId: true, status: true, resolvedAt: true, firstClosedAt: true },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        })).filter((row) => ledger.bookingShortfalls.some((shortfall) => row.status === 'INSPECT' || (row.firstClosedAt ?? row.resolvedAt) == null || (row.firstClosedAt ?? row.resolvedAt)!.getTime() >= shortfall.at.getTime()))
        const candidateHint = candidates.length === 0
          ? ''
          : ` Only if you know that an earlier parcel of this order and product was in fact this refund's own unit (${candidates.map((row) => `${row.externalReturnId}, closed ${row.status === 'REPLACED' ? 'Replaced' : 'Inspect'}`).join('; ')}) should you re-close that one as Refunded only instead and leave this parcel to be restocked. Never do that for a genuine exchange or an unrelated unit: the refund's unit would be counted as covered and this parcel stocked as well, one unit twice.`
        throw new ReturnAlreadyRestockedError(
          `These ${netted.coveredQty} unit${netted.coveredQty === 1 ? ' was' : 's were'} already booked back into stock by a refund on this order when that refund was made, and this parcel is the one that refund's units belong to. Mark this item Refunded only (closing it as Replaced or Inspect does not count: only Refunded only proves the refunded unit came back); it was not restocked again and nothing was valued or journalled.${candidateHint}`,
          netted.coveredQty,
        )
      }
      partlyCoveredQty = netted.coveredQty
    }
    rows = netted.rows
  }
  // Goods booked in on a return case are back already. A unit no return document expects may be one of them, so it is
  // booked in on the case, where the units are counted one by one.
  if (item.orderId && rows.some((row) => row.unitCostBase == null)) {
    const onCase = (await readLiveCaseReceipts(tx, item.orderId)).filter((receipt) => rows.some((row) => row.unitCostBase == null && row.productId === receipt.productId))
    if (onCase.length > 0) {
      throw new Error(`Goods of this product are already booked in on return case ${[...new Set(onCase.map((receipt) => receipt.caseNumber))].join(', ')} for this order. If this is the same parcel, mark this item Refunded only; if more goods arrived, book them in on the case.`)
    }
  }
  // A row not linked to an order may still name one in its reference (an order number or an RMA).
  if (!item.orderId && item.reference) {
    for (const order of await findOrdersByShopNumber(tx, shopOrderNumberFromRma(item.reference))) {
      await lockSalesOrder(tx, order.id)
      const onCase = (await readLiveCaseReceipts(tx, order.id)).filter((receipt) => receipt.productId === item.productId)
      if (onCase.length > 0) {
        throw new Error(`Goods of this product are already booked in on return case ${[...new Set(onCase.map((receipt) => receipt.caseNumber))].join(', ')} for order ${shopOrderNumber(order)}, which this item names. If this is the same parcel, mark this item Refunded only; if more goods arrived, book them in on the case.`)
      }
    }
  }
  // A row no expectation priced has no unit cost; give it one so the units enter with a cost layer.
  const pricedRows = await priceUnpricedReturnRows(tx, warehouse.id, rows)
  const alreadyBooked = await tx.stockMovement.count({
    where: { type: 'RETURN_INBOUND', referenceType: 'WmsReturnsInbox', referenceId: item.id, toWarehouseId: warehouse.id },
  })
  const returnedRows = await applyReturnInboundStockTx(tx, {
    referenceType: 'WmsReturnsInbox',
    referenceId: item.id,
    warehouseId: warehouse.id,
    rows: pricedRows,
    note: `${connectorLabel} return restock`,
  })
  // The value that pricing added is journalled in this transaction (Dr Inventory / Cr COGS), so the GL ties to the layers.
  if (alreadyBooked === 0) {
    await queueReturnRestockValueJournal(tx, {
      inboxId: item.id,
      warehouse: { id: warehouse.id, code: warehouse.code, name: warehouse.name },
      originalRows: rows,
      pricedRows,
      adjustmentReasonId: data.adjustmentReasonId ?? null,
    })
  }

  await tx.wmsReturnsInbox.update({
    where: { id: item.id },
    data: {
      status: 'RESTOCKED',
      warehouseId: warehouse.id,
      clearedLines,
      resolvedAt: now,
      resolutionNote: `Restocked ${qty - partlyCoveredQty} unit${qty - partlyCoveredQty === 1 ? '' : 's'} to ${warehouse.code}${conditionCheck && data.condition === 'SELLABLE' ? ' (condition: sellable)' : ''}${partlyCoveredQty > 0 ? `; ${partlyCoveredQty} already restocked by the refund` : ''}`,
    },
  })

  returnedProductIds = returnedRows.map((row) => row.productId)
  successMessage = `Restocked ${qty - partlyCoveredQty} unit${qty - partlyCoveredQty === 1 ? '' : 's'} of ${item.sku ?? 'the product'} to ${warehouse.code}.${partlyCoveredQty > 0 ? ` ${partlyCoveredQty} unit${partlyCoveredQty === 1 ? ' was' : 's were'} already covered by the refund's restock, so only the remainder was valued.` : ''}`
  activityMetadata = {
    inboxId: item.id,
    externalReturnId: item.externalReturnId,
    warehouseId: warehouse.id,
    warehouseCode: warehouse.code,
    productId: item.productId,
    qty,
    orderId: item.orderId,
    ...(conditionCheck ? { condition: data.condition ?? null } : {}),
  }
  return { returnedProductIds, successMessage, activityMetadata, partlyCoveredQty }
}
