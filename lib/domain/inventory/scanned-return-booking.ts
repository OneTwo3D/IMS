import { logActivityInTransaction } from '@/lib/activity-log'
import { db } from '@/lib/db'
import { claimRequestId } from '@/lib/domain/inventory/request-claim'
import { MANUAL_ARRIVAL_CONNECTOR, RETURN_BOOKING_CONNECTORS, SCANNED_RETURN_CONNECTOR, scannedReturnIdPrefix, scannedReturnLineKey } from '@/lib/domain/inventory/scanned-return-source'
import { ReturnAlreadyRestockedError, restockWmsReturnInboxTx } from '@/lib/domain/inventory/wms-return-restock'
import { toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import { ReturnExpectationError } from '@/lib/domain/sales/return-expectation'
import { readReceiptAccounting } from '@/lib/domain/sales/return-expectation-receipt'
import { NoReturnUnitCostError } from '@/lib/domain/sales/return-restock-cost'
import { loadReturnQuantities, SCANNED_ORDER_SELECT, shopOrderNumber, stillOut } from '@/lib/domain/sales/scanned-return-order'
import { bookedArrivalExtraQuery, raiseWmsOperatorTask, scannedReturnExtraQuery } from '@/lib/domain/wms/operator-tasks'

/**
 * A RETURN BOOKED BY THE SCANNER, OR AN ARRIVAL BOOKED BY HAND: one returns-inbox row per product and reason (connector `cambridge-scan` or
 * `manual-arrival`), each restocked into the chosen warehouse by the SAME transaction body the returns inbox uses (restockWmsReturnInboxTx: expectation
 * receipt, netting against refunds, valuation, journals). All products, or none. No refund is made and nobody is told.
 *
 * What is still out and what a refund already booked back are judged on a product's SUM over its reasons. Its rows are then created and restocked one
 * after another, so to the parcel ledger they are separate parcels arriving in turn: each sees the ones before it as already restocked.
 */

export type ReturnBookingLine = { productId: string; qty: number; reasonId: string }

export type ReturnBookingInput = {
  requestId: string
  orderId: string
  /** Kept as the row's reference and named in the task and the activity log. */
  rma: string
  /** One line per product and reason (the caller merges exact duplicates). */
  lines: ReadonlyArray<ReturnBookingLine>
  /** Whether the operator has confirmed this many units of the product over what the order accounts for. */
  confirmsExtra: (productId: string, excess: Decimal) => boolean
  /**
   * The target is where transfers of earlier arrivals are received (goods-in): units already booked back into another warehouse are then refused,
   * because booking them again as a return would double the stock.
   */
  refuseBookedElsewhere: boolean
  warehouse: { id: string; code: string }
  adjustmentReasonId: string
  userId: string
}

export type ScannedReturnInput = Omit<ReturnBookingInput, 'confirmsExtra' | 'refuseBookedElsewhere'> & { confirmExtra: boolean }

export type ReturnExtra = { productId: string; sku: string; quantity: string }

export type ScannedReturnResult =
  | { ok: true }
  | { ok: false; code: 'not_found' | 'refused' | 'already_in_stock'; message: string }
  | { ok: false; code: 'not_on_order'; message: string; extras: ReturnExtra[] }

type ReturnBookingSource = {
  connector: string
  connectorLabel: string
  /** What to do instead of booking a kit or a service. */
  kitHint: string
  activityAction: string
  activityText: (rma: string, orderNumber: string, products: number, warehouseCode: string) => string
}

const SCANNER_SOURCE: ReturnBookingSource = {
  connector: SCANNED_RETURN_CONNECTOR,
  connectorLabel: 'Scanned',
  kitHint: 'Scan the items that came back.',
  activityAction: 'scanned_return_booked',
  activityText: (rma, number, products, code) => `Scanned return ${rma} for order ${number}: ${products} product(s) booked into ${code}`,
}

const MANUAL_ARRIVAL_SOURCE: ReturnBookingSource = {
  connector: MANUAL_ARRIVAL_CONNECTOR,
  connectorLabel: 'Booked arrival',
  kitHint: 'Book the items that came back.',
  activityAction: 'return_arrival_booked',
  activityText: (_rma, number, products, code) => `Booked the arrival of a return for order ${number}: ${products} product(s) into ${code}`,
}

/** Thrown inside the transaction to roll everything back with an answer. */
class Refused extends Error {
  constructor(readonly code: 'not_found' | 'refused' | 'already_in_stock' | 'not_on_order', message: string, readonly extras: ReturnExtra[] = []) {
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

export function bookScannedReturn(input: ScannedReturnInput): Promise<ScannedReturnResult> {
  const { confirmExtra, ...rest } = input
  // The scanner's warehouse is goods-in.
  return bookReturn({ ...rest, confirmsExtra: () => confirmExtra, refuseBookedElsewhere: true }, SCANNER_SOURCE)
}

export function bookManualArrival(input: ReturnBookingInput): Promise<ScannedReturnResult> {
  return bookReturn(input, MANUAL_ARRIVAL_SOURCE)
}

async function bookReturn(input: ReturnBookingInput, source: ReturnBookingSource): Promise<ScannedReturnResult> {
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
      if (await tx.wmsReturnsInbox.findFirst({ where: { connector: { in: RETURN_BOOKING_CONNECTORS }, externalReturnId: { startsWith: scannedReturnIdPrefix(input.requestId) } }, select: { id: true } })) {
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
      const extras: ReturnExtra[] = []
      let unconfirmedExtras = 0
      const bookedElsewhere: Array<{ sku: string; quantity: Decimal; warehouseIds: string[] }> = []
      for (const [productId, productLines] of byProduct) {
        const product = productById.get(productId)
        if (!product) throw new Refused('not_found', 'Product not found.')
        if (product.type === 'KIT' || product.type === 'VARIABLE' || product.type === 'NON_INVENTORY') {
          throw new Refused('refused', `${product.sku} holds no stock of its own. ${source.kitHint}`)
        }
        if (productLines.some((line) => !reasonById.has(line.reasonId))) {
          throw new Refused('refused', 'That return reason no longer exists or is inactive. Choose another.')
        }

        const known = quantities.get(productId)
        const total = productLines.reduce((sum, line) => sum.add(toDecimal(line.qty)), toDecimal(0))
        const excess = total.sub(stillOut(known))
        if (excess.gt(0)) extras.push({ productId, sku: product.sku, quantity: excess.toString() })
        // An excess that earlier arrivals in OTHER warehouses explain is those units again, on their way here: never booked, confirmed or not.
        const elsewhere = input.refuseBookedElsewhere && excess.gt(0)
          ? [...(known?.arrivedByWarehouse ?? [])].filter(([warehouseId, qty]) => warehouseId !== input.warehouse.id && qty.gt(0))
          : []
        if (elsewhere.length > 0) {
          const arrived = elsewhere.reduce((sum, [, qty]) => sum.add(qty), toDecimal(0))
          bookedElsewhere.push({ sku: product.sku, quantity: arrived.lt(excess) ? arrived : excess, warehouseIds: elsewhere.map(([warehouseId]) => warehouseId) })
          continue
        }
        // An unconfirmed extra is not booked at all, unless a refund booked this product back: then the netting below says whether this IS that unit.
        const unconfirmed = excess.gt(0) && !input.confirmsExtra(productId, excess)
        if (unconfirmed) unconfirmedExtras += 1
        if (unconfirmed && !known?.restockedByRefund.gt(0)) continue

        let covered: Decimal = toDecimal(0)
        for (const line of productLines) {
          const row = await tx.wmsReturnsInbox.create({
            data: {
              connector: source.connector,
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
              { receiptAccounting, conditionCheck: false, now, connector: source.connector, connectorLabel: source.connectorLabel },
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
      if (bookedElsewhere.length > 0) {
        const warehouses = await tx.warehouse.findMany({ where: { id: { in: bookedElsewhere.flatMap((item) => item.warehouseIds) } }, select: { id: true, code: true } })
        const codeOf = new Map(warehouses.map((warehouse) => [warehouse.id, warehouse.code]))
        const items = bookedElsewhere.map((item) => `${item.quantity} x ${item.sku} (in ${item.warehouseIds.map((id) => codeOf.get(id) ?? id).join(', ')})`)
        const refunded = alreadyIn.length > 0 ? ` Also already in stock, booked back by a refund: ${listed(alreadyIn)}.` : ''
        throw new Refused('already_in_stock', `Already booked back into stock when the return arrived: ${items.join(', ')}. Nothing was booked, so the stock is not counted twice. If these units have come on from there, receive the stock transfer instead (create it first if there is none). Leave these units out. If more of the product came back than that, add the rest in the IMS with a stock adjustment.${refunded}`)
      }
      if (alreadyIn.length > 0) {
        throw new Refused('already_in_stock', `Already in stock, booked back by a refund: ${listed(alreadyIn)}. Nothing was booked. Leave these units out. If more of the product came back than the refund covered, add them in the IMS with a stock adjustment.`)
      }
      if (unconfirmedExtras > 0) {
        throw new Refused('not_on_order', `Not on order ${number}, or over what is still out, by: ${listed(extras)}. Nothing was booked. Confirm to book anyway.`, extras)
      }
      if (extras.length > 0) {
        await raiseWmsOperatorTask(tx, {
          connector: source.connector,
          orderId: order.id,
          externalOrderId: number,
          reason: 'SCANNED_RETURN_EXTRA',
          queryText: source === SCANNER_SOURCE
            ? scannedReturnExtraQuery(order.orderNumber ?? number, input.rma, input.warehouse.code, extras)
            : bookedArrivalExtraQuery(order.orderNumber ?? number, input.warehouse.code, extras),
          payload: { orderNumber: order.orderNumber },
          dedupeBasis: input.requestId,
        })
      }
      await logActivityInTransaction(tx, {
        userId: input.userId,
        entityType: 'SALES_ORDER',
        entityId: order.id,
        action: source.activityAction,
        tag: 'stock',
        description: source.activityText(input.rma, number, byProduct.size, input.warehouse.code),
        metadata: { requestId: input.requestId, warehouseId: input.warehouse.id, lines: lines.map((line) => ({ productId: line.productId, qty: line.qty, reasonId: line.reasonId })), extras: extras.length },
      })
    }, { maxWait: 5_000, timeout: 60_000 })
  } catch (error) {
    if (error instanceof Refused) {
      return error.code === 'not_on_order'
        ? { ok: false, code: error.code, message: error.message, extras: error.extras }
        : { ok: false, code: error.code, message: error.message }
    }
    throw error
  }
  return { ok: true }
}
