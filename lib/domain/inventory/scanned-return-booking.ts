import { logActivityInTransaction } from '@/lib/activity-log'
import { db } from '@/lib/db'
import { claimRequestId } from '@/lib/domain/inventory/request-claim'
import { SCANNED_RETURN_CONNECTOR, scannedReturnIdPrefix, scannedReturnLineKey } from '@/lib/domain/inventory/scanned-return-source'
import { ReturnAlreadyRestockedError, restockWmsReturnInboxTx } from '@/lib/domain/inventory/wms-return-restock'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import { ReturnExpectationError } from '@/lib/domain/sales/return-expectation'
import { readReceiptAccounting } from '@/lib/domain/sales/return-expectation-receipt'
import { NoReturnUnitCostError } from '@/lib/domain/sales/return-restock-cost'
import { loadReturnQuantities, SCANNED_ORDER_SELECT, shopOrderNumber, stillOut } from '@/lib/domain/sales/scanned-return-order'
import { raiseWmsOperatorTask, scannedReturnExtraQuery } from '@/lib/domain/wms/operator-tasks'

/**
 * A RETURN BOOKED BY THE SCANNER: one returns-inbox row per product and reason (connector `cambridge-scan`), each restocked into goods-in by the SAME
 * transaction body the returns inbox uses (restockWmsReturnInboxTx: expectation receipt, netting against refunds, valuation, journals). All
 * products, or none. No refund is made and nobody is told.
 *
 * What is still out and what a refund already booked back are judged on a product's SUM over its reasons. Its rows are then created and restocked one
 * after another, so to the parcel ledger they are separate parcels arriving in turn: each sees the ones before it as already restocked.
 */

export type ScannedReturnInput = {
  requestId: string
  orderId: string
  rma: string
  /** One line per product and reason (the caller merges exact duplicates). */
  lines: ReadonlyArray<{ productId: string; qty: number; reasonId: string }>
  confirmExtra: boolean
  warehouse: { id: string; code: string }
  adjustmentReasonId: string
  userId: string
}

export type ScannedReturnResult =
  | { ok: true }
  | { ok: false; code: 'not_found' | 'refused' | 'already_in_stock' | 'not_on_order'; message: string }

/** Thrown inside the transaction to roll everything back with an answer. */
class Refused extends Error {
  constructor(readonly code: 'not_found' | 'refused' | 'already_in_stock' | 'not_on_order', message: string) {
    super(message)
  }
}

/** A request whose rows exist already: the route compares it and replays or conflicts. */
export class ScannedReturnExistsError extends Error {}

function heldMessage(sku: string, error: ReturnExpectationError): string {
  const tail = 'Nothing was booked. Leave this item out to book the others.'
  if (error.code === 'awaiting_refund_valuation') {
    return `${sku} is held: the refund it belongs to has not been valued yet. ${tail} Try again once the refund has been valued.`
  }
  if (error.code.startsWith('writeoff_')) {
    return `${sku} is held: it closes a return document with written-off units whose cost-of-sales journal cannot be posted right now. ${tail} Ask for the accounting setup to be checked.`
  }
  return `${sku} is held: the accounting entry for the refund it belongs to is not ready. ${tail} Ask for the accounting setup to be checked.`
}

const listed = (items: ReadonlyArray<{ sku: string; quantity: string }>) => items.map((item) => `${item.quantity} x ${item.sku}`).join(', ')

export async function bookScannedReturn(input: ScannedReturnInput): Promise<ScannedReturnResult> {
  // Both read before the transaction, as for the returns-inbox restock. The condition check is off (the caller refuses otherwise).
  const receiptAccounting = await readReceiptAccounting()
  // Products in one order for every booking, so stock rows are locked in the same order.
  const lines = [...input.lines].sort((a, b) => (scannedReturnLineKey(a.productId, a.reasonId) < scannedReturnLineKey(b.productId, b.reasonId) ? -1 : 1))
  const byProduct = new Map<string, typeof lines>()
  for (const line of lines) byProduct.set(line.productId, [...(byProduct.get(line.productId) ?? []), line])
  try {
    await db.$transaction(async (tx) => {
      // First, before any other lock: one request id, one write.
      await claimRequestId(tx, input.requestId, 'return')
      if (await tx.wmsReturnsInbox.findFirst({ where: { connector: SCANNED_RETURN_CONNECTOR, externalReturnId: { startsWith: scannedReturnIdPrefix(input.requestId) } }, select: { id: true } })) {
        throw new ScannedReturnExistsError()
      }
      // Under the order lock: a second scanner waits here and then reads what this one booked.
      await lockSalesOrder(tx, input.orderId)
      const order = await tx.salesOrder.findUnique({ where: { id: input.orderId }, select: SCANNED_ORDER_SELECT })
      if (!order) throw new Refused('not_found', 'Order not found.')
      const number = shopOrderNumber(order)
      const quantities = await loadReturnQuantities(tx, order)
      if (![...quantities.values()].some((entry) => entry.shipped.gt(0))) {
        throw new Refused('refused', `Order ${number} has not shipped anything, so nothing can come back from it.`)
      }
      // One after another: an interactive transaction has one connection.
      const products = await tx.product.findMany({ where: { id: { in: [...byProduct.keys()] } }, select: { id: true, sku: true, type: true } })
      const reasons = await tx.returnReason.findMany({ where: { id: { in: lines.map((line) => line.reasonId) }, active: true }, select: { id: true, name: true } })
      const productById = new Map(products.map((product) => [product.id, product]))
      const reasonById = new Map(reasons.map((reason) => [reason.id, reason.name]))

      const now = new Date()
      const alreadyIn: Array<{ sku: string; quantity: string }> = []
      const extras: Array<{ sku: string; quantity: string }> = []
      for (const [productId, productLines] of byProduct) {
        const product = productById.get(productId)
        if (!product) throw new Refused('not_found', 'Product not found.')
        if (product.type === 'KIT' || product.type === 'VARIABLE' || product.type === 'NON_INVENTORY') {
          throw new Refused('refused', `${product.sku} holds no stock of its own. Scan the items that came back.`)
        }
        if (productLines.some((line) => !reasonById.has(line.reasonId))) {
          throw new Refused('refused', 'That return reason no longer exists or is inactive. Choose another.')
        }

        const known = quantities.get(productId)
        const total = productLines.reduce((sum, line) => sum.add(toDecimal(line.qty)), toDecimal(0))
        const excess = total.sub(stillOut(known))
        if (excess.gt(0)) extras.push({ sku: product.sku, quantity: excess.toString() })
        // An unconfirmed extra is not booked at all, unless a refund booked this product back: then the netting below says whether this IS that unit.
        const unconfirmed = excess.gt(0) && !input.confirmExtra
        if (unconfirmed && !known?.restockedByRefund.gt(0)) continue

        let covered: Decimal = toDecimal(0)
        for (const line of productLines) {
          const row = await tx.wmsReturnsInbox.create({
            data: {
              connector: SCANNED_RETURN_CONNECTOR,
              externalReturnId: `${scannedReturnIdPrefix(input.requestId)}${scannedReturnLineKey(productId, line.reasonId)}`,
              orderId: order.id,
              productId,
              sku: product.sku,
              qty: line.qty,
              reason: reasonById.get(line.reasonId)!,
              reference: input.rma,
              warehouseId: input.warehouse.id,
              receivedAt: now,
            },
            select: { id: true },
          })
          try {
            const restocked = await restockWmsReturnInboxTx(
              tx,
              { id: row.id, warehouseId: input.warehouse.id, adjustmentReasonId: input.adjustmentReasonId },
              { receiptAccounting, conditionCheck: false, now, connector: SCANNED_RETURN_CONNECTOR, connectorLabel: 'Scanned' },
            )
            // Partly covered is refused whole, like fully covered.
            covered = covered.add(restocked.partlyCoveredQty)
          } catch (error) {
            if (error instanceof ReturnAlreadyRestockedError) {
              covered = covered.add(error.coveredQty)
              continue
            }
            // The extra is reported below; its cost only matters once it is confirmed.
            if (unconfirmed && error instanceof NoReturnUnitCostError) continue
            if (error instanceof NoReturnUnitCostError) throw new Refused('refused', `${product.sku}: ${error.message}`)
            if (error instanceof ReturnExpectationError) throw new Refused('refused', heldMessage(product.sku, error))
            throw error
          }
        }
        if (covered.gt(0)) alreadyIn.push({ sku: product.sku, quantity: covered.toString() })
      }

      // Before not_on_order: confirming an extra can never override this.
      if (alreadyIn.length > 0) {
        throw new Refused('already_in_stock', `Already in stock, booked back by a refund: ${listed(alreadyIn)}. Nothing was booked. Leave these units out. If more of the product came back than the refund covered, add them in the IMS with a stock adjustment.`)
      }
      if (extras.length > 0 && !input.confirmExtra) {
        throw new Refused('not_on_order', `Not on order ${number}, or over what is still out, by: ${listed(extras)}. Nothing was booked. Confirm to book anyway.`)
      }
      if (extras.length > 0) {
        await raiseWmsOperatorTask(tx, {
          connector: SCANNED_RETURN_CONNECTOR,
          orderId: order.id,
          externalOrderId: number,
          reason: 'SCANNED_RETURN_EXTRA',
          queryText: scannedReturnExtraQuery(order.orderNumber ?? number, input.rma, input.warehouse.code, extras),
          payload: { orderNumber: order.orderNumber },
          dedupeBasis: input.requestId,
        })
      }
      await logActivityInTransaction(tx, {
        userId: input.userId,
        entityType: 'SALES_ORDER',
        entityId: order.id,
        action: 'scanned_return_booked',
        tag: 'stock',
        description: `Scanned return ${input.rma} for order ${number}: ${byProduct.size} product(s) booked into ${input.warehouse.code}`,
        metadata: { requestId: input.requestId, warehouseId: input.warehouse.id, lines: lines.map((line) => ({ productId: line.productId, qty: line.qty, reasonId: line.reasonId })), extras: extras.length },
      })
    }, { maxWait: 5_000, timeout: 60_000 })
  } catch (error) {
    if (error instanceof Refused) return { ok: false, code: error.code, message: error.message }
    throw error
  }
  return { ok: true }
}
