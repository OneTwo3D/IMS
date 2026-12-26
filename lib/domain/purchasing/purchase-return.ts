import { randomUUID } from 'node:crypto'

import { Prisma, type PurchaseOrderStatus, type SupplierReturnOutcome } from '@/app/generated/prisma/client'
import { getAccountingSettings, queueAccountingSyncTx, readStockReceiptAccountsTx } from '@/lib/accounting'
import { accountingPayloadKey } from '@/lib/accounting/payload-key'
import { logActivity } from '@/lib/activity-log'
import { businessDateYmd } from '@/lib/business-date'
import { cogsEntryDataFromConsumed, consumeFifoLayersStrict, getPoLineAttributableLayerQty } from '@/lib/cost-layers'
import { assertNoPendingDeletion } from '@/lib/domain/accounting/document-delete-pending'
import { postingIsOwed, reportPostingNotQueued, type EnqueueOutcomeLike } from '@/lib/domain/accounting/enqueue-outcome'
import { loadGrirPoValuation, recordGrirSupplierReturn, returnGoodsValueByLine } from '@/lib/domain/accounting/grir-subledger-movement'
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { recordTransitSubledgerMovement } from '@/lib/domain/accounting/transit-subledger-movement'
import {
  loadPurchaseOrderLineLandedQty,
  PO_LANDED_QTY_EPSILON,
  requirePoLineLandedQty,
  purchaseOrderLineRemainderNumber,
} from '@/lib/domain/inventory/po-line-landed-quantity'
import { buildReplacementValueRows, type ReplacementReturnLine } from '@/lib/domain/purchasing/replacement-value'
import { buildStockMovementValueFieldsFromConsumed } from '@/lib/domain/inventory/stock-movement-value'
import { addMoney, multiplyMoney, roundQuantity, toDecimal } from '@/lib/domain/math/decimal'
import { creditedUnitsOfLine, orderCreditUnits, parseReturnedUnits } from '@/lib/domain/purchasing/credited-units'
import { isShortClosingCredit, SHORT_CLOSING_CREDIT_SELECT } from '@/lib/domain/purchasing/short-closing-credit'
import { returnCreditCheckNotice } from '@/lib/domain/purchasing/return-credit-notice'
import { supplierCreditCeilingForeign } from '@/lib/domain/purchasing/supplier-credit-cap'
import {
  billCreditRate,
  NO_BILL_FX_RECONCILE,
  purchaseFxOrderHasHistory,
  reconcilePurchaseBillFx,
  reportPurchaseFxVarianceNotQueued,
  type PurchaseBillFxReconcileResult,
} from '@/lib/domain/purchasing/purchase-bill-fx'
import { computePurchaseOrderOverBilling, type PurchaseOrderOverBillingSummary } from '@/lib/domain/purchasing/purchasing-reversal-alerts'
import { computeReturnCreditNoteDraft } from '@/lib/domain/purchasing/return-credit-note'
import { validatePurchaseOrderStatusTransition, validateReplacementReopen } from '@/lib/domain/workflows/action-guards'
import { lockPurchaseOrders } from '@/lib/domain/wms/transfer-asn-lock-order'
import { releaseOverallocations } from '@/lib/fulfillment/overallocation-rebalancer'
import { lockAccountingMappingSelection } from '@/lib/integration-plugin-selection-lock'
import { enqueueStockSync } from '@/lib/shopping'

/**
 * THE supplier return: the engine of the purchase order page's return and of the handheld scanner's. Permission is the caller's.
 * `returnPurchaseOrderInTx` books inside the caller's transaction (run it with PURCHASE_RETURN_TX_OPTIONS); after the commit the
 * caller runs `finishPurchaseReturn`.
 */

export const PURCHASE_RETURN_TX_OPTIONS = { maxWait: 5000, timeout: 20000 }

/** The order statuses goods can be returned from. */
export const RETURNABLE_PO_STATUSES: PurchaseOrderStatus[] = ['PO_SENT', 'PARTIALLY_RECEIVED', 'RECEIVED', 'INVOICED', 'PARTIALLY_RETURNED']

export type ReturnLineInput = {
  poLineId: string
  qtyReturned: number
  warehouseId: string
}

export type PurchaseReturnOrder = {
  id: string
  reference: string
  supplierId: string
  currency: string
  lines: Array<{ id: string; productId: string }>
}

/** A return the order or the stock does not allow. Its text names quantities only. */
export class PurchaseReturnRefusal extends Error {
  constructor(message: string, readonly reason: 'status' | 'quantity') {
    super(message)
    this.name = 'PurchaseReturnRefusal'
  }
}

type AccountingSettings = Awaited<ReturnType<typeof getAccountingSettings>>

export type BookedPurchaseReturn = {
  purchaseReturnId: string
  returnRef: string
  /** What the accounting enqueue answered; undefined when it never ran. Reported after the commit. */
  postingOutcome: EnqueueOutcomeLike | undefined
  overBilling: PurchaseOrderOverBillingSummary
  creditNote: { id: string; amountForeign: number; invoiceId: string } | null
  suppressedReturnCredit: number
  severalBills: boolean
  handEnteredCredit: boolean
  earlierUnitsUnpaid: boolean
  earlierCreditCounted: boolean
  billFx: PurchaseBillFxReconcileResult
}

export type ReturnCreditResult = {
  overBilling: PurchaseOrderOverBillingSummary
  creditNote: { id: string; amountForeign: number; invoiceId: string } | null
  suppressedReturnCredit: number
  /** Over-billed on more than one bill: no draft was worked out. */
  severalBills: boolean
  /** The order has a hand-entered credit note, so a draft covers only the return it answers. */
  handEnteredCredit: boolean
  /** Units returned earlier that no return credit records (a hand-entered note may or may not cover them). */
  earlierUnitsUnpaid: boolean
  /** An earlier return credit that records no units made the draft smaller, or left none. */
  earlierCreditCounted: boolean
}

const NO_RETURN_CREDIT: ReturnCreditResult = {
  // The summary of an order with no bills.
  overBilling: computePurchaseOrderOverBilling({ lines: [], invoices: [] }),
  creditNote: null,
  suppressedReturnCredit: 0,
  severalBills: false,
  handEnteredCredit: false,
  earlierUnitsUnpaid: false,
  earlierCreditCounted: false,
}

/**
 * The order's status once a return's quantities are written: after booking a return, and after a supplier who was to send
 * a replacement is to credit instead.
 */
export async function applyStatusAfterSupplierReturn(tx: Prisma.TransactionClient, id: string, statusBeforeReturn: PurchaseOrderStatus): Promise<void> {
  const updatedLines = await tx.purchaseOrderLine.findMany({
    where: { poId: id },
    select: { id: true, qty: true, qtyReceived: true, qtyReturned: true, qtyReopened: true, qtyReplaced: true, qtyClosedShort: true, qtyClosedBilled: true },
  })
  const anyReturned = updatedLines.some((line) => Number(line.qtyReturned) > 0)
  const allReceivedReturned = updatedLines
    .filter((line) => Number(line.qtyReceived) > 0)
    .every((line) => Number(line.qtyReturned) >= Number(line.qtyReceived) - 1e-6)
  if (!anyReturned) return
  // A return is a stock event; it must not strand the unreceived balance. While any line still has quantity
  // outstanding (ordered minus LANDED, the same definition receipt and book-in use) the order stays open for
  // receipt, edit, close and cancel: PARTIALLY_RECEIVED. Only an order with nothing left to receive moves to
  // PARTIALLY_RETURNED / RETURNED. A RECEIVED / INVOICED order has nothing outstanding by definition.
  const landedAfterReturn = await loadPurchaseOrderLineLandedQty(tx, updatedLines)
  const remainders = updatedLines.map((line) => purchaseOrderLineRemainderNumber(
    { qty: Number(line.qty), qtyReopened: Number(line.qtyReopened), qtyReplaced: Number(line.qtyReplaced), qtyClosedShort: Number(line.qtyClosedShort) },
    requirePoLineLandedQty(landedAfterReturn, line.id).qtyNumber,
  ))
  // Replacements awaited keep the order open whatever it was; an ordinary balance only on an order that was not yet fully received.
  const hasOutstanding = remainders.some((remainder) => remainder.awaitingReplacement > PO_LANDED_QTY_EPSILON)
    || (['PO_SENT', 'SHIPPED', 'PARTIALLY_RECEIVED', 'PARTIALLY_RETURNED'].includes(statusBeforeReturn)
      && remainders.some((remainder) => remainder.total > PO_LANDED_QTY_EPSILON))
  const statusAfterReturn: PurchaseOrderStatus = hasOutstanding
    ? (statusBeforeReturn === 'PO_SENT' || statusBeforeReturn === 'SHIPPED' ? statusBeforeReturn : 'PARTIALLY_RECEIVED')
    : (allReceivedReturned ? 'RETURNED' : 'PARTIALLY_RETURNED')
  if (statusAfterReturn !== statusBeforeReturn) {
    const returnTransition = statusAfterReturn === 'PARTIALLY_RECEIVED' && (statusBeforeReturn === 'RECEIVED' || statusBeforeReturn === 'INVOICED')
      ? validateReplacementReopen(statusBeforeReturn)
      : validatePurchaseOrderStatusTransition(statusBeforeReturn, statusAfterReturn)
    if (!returnTransition.success) throw new Error(returnTransition.error)
    await tx.purchaseOrder.update({ where: { id }, data: { status: statusAfterReturn } })
  }
}

/**
 * The DRAFT supplier credit for billed goods the order no longer keeps, under `returnRef`: the reference of the return it
 * answers. Read under the purchase order's row lock, after that return's quantities are written. Raises nothing for an
 * unbilled order.
 */
export async function draftReturnCredit(tx: Prisma.TransactionClient, input: {
  po: Pick<PurchaseReturnOrder, 'id' | 'supplierId' | 'currency'>
  returnRef: string
  reason: string
  userId: string
  /** The units of each order line this return (or this change to a credit) sends back for credit. */
  returnUnits: ReadonlyMap<string, number>
}): Promise<ReturnCreditResult> {
  const { po, returnRef, reason } = input
  const id = po.id
  // audit-C4: compute over-billing inside the tx so qtyReturned reflects
  // exactly this return (a concurrent return cannot inflate the figure).
  const billingLines = await tx.purchaseOrderLine.findMany({
    where: { poId: id },
    select: { id: true, productId: true, qtyReceived: true, qtyReturned: true, qtyReopened: true, qtyReplaced: true, qtyClosedShort: true, qtyClosedBilled: true, product: { select: { sku: true } } },
  })
  const billingInvoices = await tx.purchaseInvoice.findMany({
    where: { poId: id },
    select: {
      id: true, invoiceNumber: true, totalBase: true,
      subtotalForeign: true, totalForeign: true, fxRateToBase: true, fxRateSource: true, fxEventRateToBase: true, createdAt: true,
      lines: { select: { poLineId: true, qtyBilled: true, totalBase: true, totalForeign: true, taxRateValue: true, taxReverseCharge: true } },
    },
  })
  const postedCredits = await tx.supplierCreditNote.findMany({ where: { poId: id }, select: { status: true, isReturnGenerated: true, returnedUnits: true, shortClosingBills: SHORT_CLOSING_CREDIT_SELECT } })
  const creditUnits = orderCreditUnits(postedCredits)
  const overBillingComputed = computePurchaseOrderOverBilling({
    lines: billingLines.map((l) => ({ id: l.id, productId: l.productId, sku: l.product?.sku ?? null, qtyCredited: creditedUnitsOfLine(creditUnits.posted.get(l.id), l), qtyReceived: l.qtyReceived, qtyReturned: l.qtyReturned, qtyReopened: l.qtyReopened, qtyReplaced: l.qtyReplaced, qtyClosedShort: l.qtyClosedShort, qtyClosedBilled: l.qtyClosedBilled })),
    invoices: billingInvoices.map((inv) => ({ id: inv.id, invoiceNumber: inv.invoiceNumber, totalBase: inv.totalBase, lines: inv.lines })),
  })

  // Auto-create a DRAFT supplier credit note for the returned (over-billed)
  // goods so the AP liability is reduced; finance reviews + posts it. Net out
  // credit notes already recorded against the bill so repeated returns top up
  // rather than double-credit.
  let createdCreditNote: { id: string; amountForeign: number; invoiceId: string } | null = null
  let suppressedReturnCreditForeign = 0
  let severalBills = false
  let earlierUnitsUnpaid = false
  let earlierCreditCounted = false
  const handEnteredCredit = postedCredits.some((credit) => !credit.isReturnGenerated && !isShortClosingCredit(credit))
  if (billingInvoices.length > 0) {
    const invoiceIds = billingInvoices.map((inv) => inv.id)
    // Split existing credits: ALL credits cap the bill's total credit, but
    // the return top-up nets against RETURN-generated credits only — a manual
    // allowance must not silently suppress the return credit (audit-rz6e).
    const existingCredits = await tx.supplierCreditNote.groupBy({
      by: ['purchaseInvoiceId', 'isReturnGenerated'],
      where: { purchaseInvoiceId: { in: invoiceIds } },
      _sum: { amountForeign: true },
    })
    const allCreditedByInvoice = new Map<string, number>()
    const returnCreditedByInvoice = new Map<string, number>()
    for (const c of existingCredits) {
      if (!c.purchaseInvoiceId) continue
      const amount = Number(c._sum.amountForeign ?? 0)
      allCreditedByInvoice.set(c.purchaseInvoiceId, (allCreditedByInvoice.get(c.purchaseInvoiceId) ?? 0) + amount)
      if (c.isReturnGenerated) {
        returnCreditedByInvoice.set(c.purchaseInvoiceId, (returnCreditedByInvoice.get(c.purchaseInvoiceId) ?? 0) + amount)
      }
    }
    // What the earlier return credits record they cover. One that records nothing leaves it unknown, and this draft records nothing either.
    const earlierReturnCredits = returnCreditedByInvoice.size === 0 ? [] : await tx.supplierCreditNote.findMany({
      where: { poId: id, isReturnGenerated: true },
      select: { returnedUnits: true },
    })
    const knownCreditedUnits = new Map<string, number>()
    let allRecorded = true
    for (const earlier of earlierReturnCredits) {
      const units = parseReturnedUnits(earlier.returnedUnits)
      if (!units) { allRecorded = false; continue }
      for (const [poLineId, qty] of units) knownCreditedUnits.set(poLineId, (knownCreditedUnits.get(poLineId) ?? 0) + qty)
    }
    const { draft, suppressedForeign, severalBills: overSeveralBills = false, earlierUnitsUnpaid: owedFromEarlier = false, earlierCreditCounted: countedEarlier = false } = computeReturnCreditNoteDraft({
      coveredUnits: allRecorded ? knownCreditedUnits : null,
      knownCreditedUnits,
      currentReturnUnits: input.returnUnits,
      hasHandEnteredCredit: handEnteredCredit,
      poLines: billingLines.map((l) => ({ poLineId: l.id, qtyReceived: l.qtyReceived, qtyReturned: l.qtyReturned, qtyReopened: l.qtyReopened, qtyReplaced: l.qtyReplaced, qtyClosedShort: l.qtyClosedShort, qtyClosedBilled: l.qtyClosedBilled })),
      bills: billingInvoices.map((inv) => ({
        invoiceId: inv.id,
        subtotalForeign: inv.subtotalForeign,
        totalForeign: inv.totalForeign,
        // What is owed to the supplier: the credit's ceiling and gross-up (a reverse-charge bill's stored total includes VAT it accounts for itself).
        netPayableForeign: supplierCreditCeilingForeign(inv, po.currency),
        // Per-event FX (step 3b): a credit reverses its bill at the BILL's rate: the exact rate of a bill valued under the switch (its 8dp copy otherwise).
        fxRateToBase: billCreditRate(inv).rateToBase,
        alreadyCreditedForeign: allCreditedByInvoice.get(inv.id) ?? 0,
        alreadyReturnCreditedForeign: returnCreditedByInvoice.get(inv.id) ?? 0,
        createdAt: inv.createdAt.getTime(),
        lines: inv.lines.map((il) => ({ poLineId: il.poLineId, qtyBilled: il.qtyBilled, totalForeign: il.totalForeign })),
      })),
    })
    suppressedReturnCreditForeign = suppressedForeign
    severalBills = overSeveralBills
    earlierUnitsUnpaid = owedFromEarlier
    earlierCreditCounted = countedEarlier
    if (draft) {
      // o3d-ngmt.21: the bill the return would credit must not be on its way out of Xero. Read under the purchase order's lock (taken first,
      // above), which the bill delete's request and its completion take before the bill: a request committed first refuses the return here,
      // one that arrives later waits and then refuses on this credit note.
      await assertNoPendingDeletion(draft.invoiceId, tx)
      const creditRate = billCreditRate(billingInvoices.find((inv) => inv.id === draft.invoiceId)!)
      const cn = await tx.supplierCreditNote.create({
        data: {
          poId: id,
          purchaseInvoiceId: draft.invoiceId,
          supplierId: po.supplierId,
          reference: returnRef,
          amountForeign: draft.amountForeign,
          amountBase: draft.amountBase,
          currency: po.currency,
          fxRateToBase: draft.fxRateToBase,
          ...creditRate.columns,
          reason: `Supplier return ${returnRef}${reason ? ` — ${reason}` : ''}`,
          status: 'DRAFT',
          isReturnGenerated: true,
          ...(draft.returnedUnits ? { returnedUnits: draft.returnedUnits } : {}),
          createdBy: input.userId,
        },
        select: { id: true },
      })
      createdCreditNote = { id: cn.id, amountForeign: draft.amountForeign, invoiceId: draft.invoiceId }
    }
  }
  return { overBilling: overBillingComputed, creditNote: createdCreditNote, suppressedReturnCredit: suppressedReturnCreditForeign, severalBills, handEnteredCredit, earlierUnitsUnpaid, earlierCreditCounted }
}

export async function returnPurchaseOrderInTx(tx: Prisma.TransactionClient, input: {
  po: PurchaseReturnOrder
  /** Only lines with a quantity above 0. */
  lines: ReturnLineInput[]
  reason: string
  notes?: string | null
  idempotencyKey?: string | null
  reasonId?: string
  outcome?: SupplierReturnOutcome
  userId: string
  accountingSettings: AccountingSettings
  /** Runs under the order, stock-row and line locks, before anything is written; throws to refuse. */
  check?: () => Promise<void>
}): Promise<BookedPurchaseReturn> {
  const { po, lines: linesWithQty, reason, notes, idempotencyKey, accountingSettings } = input
  const id = po.id
  const returnable = RETURNABLE_PO_STATUSES
  const forReplacement = input.outcome === 'REPLACEMENT'
  // The line's quantities are kept at 4dp; the value rows must add up to them exactly.
  if (forReplacement && linesWithQty.some((rl) => toDecimal(rl.qtyReturned).decimalPlaces() > 4)) {
    throw new PurchaseReturnRefusal('A quantity to be replaced can have at most 4 decimal places', 'quantity')
  }
  const returnRef = `RTN-${po.reference}-${Date.now().toString(36).toUpperCase()}`
  let totalReturnedCostBase = toDecimal(0)
  // o3d-j625 r3 (Codex HIGH 1 family): what the accounting enqueue inside the transaction answered,
  // so a decline is reported after the commit instead of disappearing. `undefined` = the enqueue never ran.
  // A HOLDER, NOT A BARE `let` (the idiom lib/accounting.ts uses for the same reason). TypeScript
  // narrows a `let` by the assignments it can SEE, and the assignment here happens inside a callback
  // it cannot — so the variable collapses to its initialiser's type and every later read of it is
  // type-checked against a value the compiler believes is the only one possible. The runtime is
  // unaffected, which is exactly what makes it dangerous: the guard still works and the types stop
  // being able to say so. A property of an object is re-widened by the intervening call.
  const returnPostingOutcome: { outcome?: EnqueueOutcomeLike } = {}

  // ─── o3d-6nd55 r5 (Codex round-4 HIGH): THE PARENT ORDER, BEFORE THE FIRST STOCK ROW ───
  //
  // THE DEADLOCK. This transaction updates the parent order at the end (its status), so it has
  // always ACQUIRED the parent — just last. The manual receipt takes the parent FIRST (:1828) and
  // reaches a stock row later (:1994), and so does PO-backed alignment. Receipt holds the parent
  // and wants the stock row; the return holds the stock row and wants the parent; PostgreSQL aborts
  // one, failing an operator's return or receipt, or aborting alignment.
  //
  // IT IS OLDER THAN THIS BRANCH, and saying so matters for how it is read: the final parent update
  // gave this transaction the stock→parent order long before o3d-6nd55 existed. What r3 did was take
  // the parent EXPLICITLY but still below the stock locks, which widened the window rather than
  // opening it. Either way it is this branch's to fix, because this branch is what makes the
  // opposite order load-bearing: alignment now holds the parent precisely so it can trust the cost
  // rows it reads.
  //
  // THE PARENT ONLY — NOT `lockPurchaseOrdersWithCostRows`, WHICH IS WHAT R3 GOT WRONG. This path
  // touches no `freight_cost_lines`, and the combined helper would take `purchase_order_lines` HERE,
  // above the stock locks — breaking the audit-18s1 agreement immediately below, which exists so the
  // return and the receipt take {stock_levels, purchase_order_lines} in the SAME order. The gate this
  // needs is the parent; the line locks stay exactly where audit-18s1 put them.
  await lockPurchaseOrders(tx, [id])
  // The status gate above read the order UNLOCKED. A close or cancel that committed in between would otherwise be
  // overwritten by the status write below (a CLOSED order flipping back to PARTIALLY_RETURNED), so it is re-read here,
  // under the lock, and the return is refused. Close and return serialise on this row.
  const lockedStatusRow = await tx.purchaseOrder.findUnique({ where: { id }, select: { status: true } })
  if (!lockedStatusRow || !returnable.includes(lockedStatusRow.status)) {
    throw new PurchaseReturnRefusal('Cannot return from a PO in this status', 'status')
  }
  const statusBeforeReturn = lockedStatusRow.status

  // audit-18s1: acquire locks in the SAME order the goods-receipt path uses
  // (stock_levels first, then PO lines) to avoid an AB/BA deadlock — receipt
  // locks a stock_levels row then updates the PO line, so a return must not
  // lock them in the opposite order. Lock stock rows in a canonical
  // (productId, warehouseId) order so two concurrent returns touching
  // overlapping rows can't deadlock each other either.
  // o3d-6nd55 r5: still true, and now reached with the parent already held.
  const stockPairs = Array.from(
    new Map(
      linesWithQty.map((rl) => {
        const productId = po.lines.find((l) => l.id === rl.poLineId)!.productId
        return [`${productId}::${rl.warehouseId}`, { productId, warehouseId: rl.warehouseId }]
      }),
    ).values(),
  ).sort((a, b) =>
    a.productId === b.productId
      ? a.warehouseId.localeCompare(b.warehouseId)
      : a.productId.localeCompare(b.productId),
  )
  for (const pair of stockPairs) {
    await tx.stockLevel.upsert({
      where: { productId_warehouseId: { productId: pair.productId, warehouseId: pair.warehouseId } },
      create: { productId: pair.productId, warehouseId: pair.warehouseId, quantity: 0 },
      update: {},
    })
    await tx.$queryRaw`
      SELECT "productId" FROM stock_levels
      WHERE "productId" = ${pair.productId} AND "warehouseId" = ${pair.warehouseId}
      FOR UPDATE
    `
  }

  // Now lock the PO lines being returned and re-validate net-received under
  // the lock. The pre-tx check reads a stale snapshot, so two concurrent
  // returns could each pass it and both increment qtyReturned (over-return).
  // Locking + re-checking here serialises returns against the same lines and
  // makes a duplicate full submit fail (no returnable qty remains).
  const poLineIds = Array.from(new Set(linesWithQty.map((rl) => rl.poLineId))).sort()
  await tx.$queryRaw`
    SELECT id FROM purchase_order_lines
    WHERE id IN (${Prisma.join(poLineIds)})
    ORDER BY id
    FOR UPDATE
  `
  const lockedLines = await tx.purchaseOrderLine.findMany({
    where: { id: { in: poLineIds } },
    select: { id: true, productId: true, qtyReceived: true, qtyReturned: true },
  })
  const lockedById = new Map(lockedLines.map((l) => [l.id, l]))
  // Aggregate requested qty per line so multiple return rows for one PO line
  // are validated against the same remaining-returnable figure.
  const requestedByLine = new Map<string, number>()
  for (const rl of linesWithQty) {
    requestedByLine.set(rl.poLineId, (requestedByLine.get(rl.poLineId) ?? 0) + rl.qtyReturned)
  }
  for (const [poLineId, requested] of requestedByLine) {
    const locked = lockedById.get(poLineId)
    if (!locked) throw new PurchaseReturnRefusal('Invalid PO line', 'quantity')
    const netReceived = Number(locked.qtyReceived) - Number(locked.qtyReturned)
    if (requested > netReceived + 1e-6) {
      throw new PurchaseReturnRefusal('Cannot return more than net received quantity', 'quantity')
    }
  }

  // The caller's own limits, read under every lock taken above. Nothing has been written yet.
  await input.check?.()

  const returnLineIds = forReplacement ? linesWithQty.map(() => randomUUID()) : []
  const purchaseReturn = await tx.purchaseReturn.create({
    data: {
      poId: id,
      reference: returnRef,
      idempotencyKey: idempotencyKey || null,
      reason: reason || null,
      notes: notes || null,
      reasonId: input.reasonId ?? null,
      outcome: input.outcome ?? null,
      // Booked is not posted: the return is listed as waiting until someone marks the parcel as sent.
      state: 'AWAITING_SHIPMENT',
      lines: {
        create: linesWithQty.map((rl, index) => ({
          ...(forReplacement ? { id: returnLineIds[index] } : {}),
          poLineId: rl.poLineId,
          qtyReturned: rl.qtyReturned,
          warehouseId: rl.warehouseId || null,
        })),
      },
    },
    select: { id: true },
  })
  /** What each line consumed, layer by layer: the value a replacement has to bring back. */
  const consumedByReturnLine: Array<Awaited<ReturnType<typeof consumeFifoLayersStrict>>['consumed']> = []
  // Per-event FX (step 3b): the layers each line's return consumed, so GR/IR takes back their own goods cost.
  const returnConsumed: Array<{ poLineId: string; costLayerId: string; qty: Prisma.Decimal }> = []

  for (const rl of linesWithQty) {
    const poLine = po.lines.find((l) => l.id === rl.poLineId)!
    await tx.stockLevel.upsert({
      where: { productId_warehouseId: { productId: poLine.productId, warehouseId: rl.warehouseId } },
      create: { productId: poLine.productId, warehouseId: rl.warehouseId, quantity: 0 },
      update: {},
    })
    await tx.$queryRaw`
      SELECT "productId", "warehouseId"
      FROM stock_levels
      WHERE "productId" = ${poLine.productId}
        AND "warehouseId" = ${rl.warehouseId}
      FOR UPDATE
    `
    const lockedLevel = await tx.stockLevel.findUnique({
      where: { productId_warehouseId: { productId: poLine.productId, warehouseId: rl.warehouseId } },
      select: { quantity: true },
    })
    if (!lockedLevel || Number(lockedLevel.quantity) < rl.qtyReturned) {
      throw new PurchaseReturnRefusal(`Insufficient stock to return (only ${Number(lockedLevel?.quantity ?? 0)} available)`, 'quantity')
    }
    const movement = await tx.stockMovement.create({
      data: {
        type: 'ADJUSTMENT',
        productId: poLine.productId,
        fromWarehouseId: rl.warehouseId,
        qty: rl.qtyReturned,
        note: `Return to supplier against ${po.reference}${reason ? ` — ${reason}` : ''}`,
        referenceType: 'PurchaseReturn',
        referenceId: purchaseReturn.id,
      },
    })
    // Only the returned PO line's own layers (or layers a transfer recreated from them): the units going back cost what THIS
    // order paid, which is what the supplier credit note is for. Taking other orders' layers would value the reversal
    // differently from the credit and strand the difference in transit, so a return beyond that quantity is refused.
    const attributableQty = await getPoLineAttributableLayerQty(tx, poLine.productId, rl.warehouseId, rl.poLineId)
    if (attributableQty.lt(toDecimal(rl.qtyReturned).sub('0.000001'))) {
      throw new PurchaseReturnRefusal(`Cannot return ${rl.qtyReturned} against this order's line: only ${roundQuantity(attributableQty, 6).toNumber()} of the stock in this warehouse is still attributable to it (the rest has been sold, used or came from other orders). Return no more than ${roundQuantity(attributableQty, 6).toNumber()}.`, 'quantity')
    }
    const { consumed } = await consumeFifoLayersStrict(tx, poLine.productId, rl.warehouseId, rl.qtyReturned, { onlyPoLineId: rl.poLineId })
    consumedByReturnLine.push(consumed)
    for (const entry of consumed) returnConsumed.push({ poLineId: rl.poLineId, costLayerId: entry.costLayerId, qty: entry.qty })
    await tx.stockMovement.update({
      where: { id: movement.id },
      data: buildStockMovementValueFieldsFromConsumed(consumed, rl.qtyReturned),
    })
    totalReturnedCostBase = consumed.reduce(
      (sum, entry) => addMoney(sum, multiplyMoney(entry.qty, entry.unitCostBase)),
      totalReturnedCostBase,
    )
    if (consumed.length > 0) {
      await tx.cogsEntry.createMany({
        data: consumed.map((entry) => cogsEntryDataFromConsumed(movement.id, entry)),
      })
    }
    await tx.stockLevel.updateMany({
      where: { productId: poLine.productId, warehouseId: rl.warehouseId },
      data: { quantity: { decrement: rl.qtyReturned } },
    })
    await tx.purchaseOrderLine.update({
      where: { id: rl.poLineId },
      data: {
        qtyReturned: { increment: rl.qtyReturned },
        // The line is to be sent this many again: it expects them, and keeps them in what the supplier may bill.
        ...(forReplacement ? { qtyReopened: { increment: rl.qtyReturned } } : {}),
      },
    })
  }
  // GR/IR accrual: a return reverses the receipt portion, the returned quantity at the PO goods unit cost (same transaction, always recorded).
  // Per-event FX (step 3b): a line whose consumed layers were valued under the switch is reversed at those layers' own goods cost instead.
  const grirByLine = await recordGrirSupplierReturn(tx, {
    poId: id,
    returnId: purchaseReturn.id,
    at: new Date(),
    lines: linesWithQty.map((rl) => ({ poLineId: rl.poLineId, qty: rl.qtyReturned })),
    goodsValueByLine: await returnGoodsValueByLine(tx, id, returnConsumed),
  })
  if (forReplacement) {
    const layers = await tx.costLayer.findMany({
      where: { id: { in: [...new Set(returnConsumed.map((entry) => entry.costLayerId))] } },
      select: { id: true, goodsUnitCostBase: true, fxRateToBase: true, fxRateSource: true },
    })
    const layerById = new Map(layers.map((layer) => [layer.id, layer]))
    const lines: ReplacementReturnLine[] = linesWithQty.map((rl, index) => ({
      returnLineId: returnLineIds[index]!,
      poLineId: rl.poLineId,
      qtyReturned: toDecimal(rl.qtyReturned),
      consumed: consumedByReturnLine[index]!.map((entry) => {
        const layer = layerById.get(entry.costLayerId)!
        return {
          costLayerId: entry.costLayerId,
          qty: entry.qty,
          unitCostBase: toDecimal(entry.unitCostBase),
          goodsUnitCostBase: layer.goodsUnitCostBase,
          fxRateToBase: layer.fxRateToBase,
          fxRateSource: layer.fxRateSource,
        }
      }),
    }))
    await tx.purchaseReturnReplacementValue.createMany({
      data: buildReplacementValueRows({
        lines,
        // The same rounding the journal below posts.
        journalAmount: roundQuantity(totalReturnedCostBase, 2),
        grirByLine,
        poUnitCostByLine: (await loadGrirPoValuation(tx, id)).goodsUnitCostByLine,
      }),
    })
  }
  await applyStatusAfterSupplierReturn(tx, id, statusBeforeReturn)

  // A return to be replaced is owed no money back: no draft credit and no over-billing warning.
  const credit = forReplacement
    ? NO_RETURN_CREDIT
    : await draftReturnCredit(tx, {
      po, returnRef, reason, userId: input.userId,
      returnUnits: linesWithQty.reduce((units, line) => units.set(line.poLineId, (units.get(line.poLineId) ?? 0) + line.qtyReturned), new Map<string, number>()),
    })

  if (accountingSettings.syncEnabled && totalReturnedCostBase.gt(0.000001)) {
    const amount = roundQuantity(totalReturnedCostBase, 2).toNumber()
    // o3d-nne7i: same as the receipt - the two codes come from the locked in-transaction read, not the pooled one.
    let returnTransitAccount = accountingSettings.transitAccount
    let returnInventoryAccount = accountingSettings.inventoryAccount
    if (accountingSettings.connector) {
      await lockAccountingMappingSelection(tx, accountingSettings.connector)
      const lockedAccounts = await readStockReceiptAccountsTx(tx, accountingSettings.connector)
      returnTransitAccount = lockedAccounts.transitAccount
      returnInventoryAccount = lockedAccounts.inventoryAccount
    }
    const payload = {
      date: businessDateYmd(new Date()),
      reference: returnRef,
      narration: `Supplier return for PO ${po.reference}`,
      lines: [
        {
          accountCode: returnTransitAccount,
          description: `Reverse supplier return ${returnRef}`,
          debit: amount,
        },
        {
          accountCode: returnInventoryAccount,
          description: `Reduce inventory for supplier return ${returnRef}`,
          credit: amount,
        },
      ],
    }
    const returnIdempotencyKey = accountingPayloadKey(`purchase-return:${purchaseReturn.id}`, payload)
    // o3d-j625 r3 (Codex HIGH 1 family) — WHAT THE ENQUEUE ANSWERED, CAPTURED FOR REPORTING AFTER
    // THE COMMIT.
    //
    // `queued` was read only to gate the subledger row — correctly — and the decline itself went
    // nowhere: the supplier return commits and the action returns success with no GL posting and no warning.
    // `reportOutcome` is used rather than the `WithOutcome` adapter because the whole ANSWER is
    // wanted (a `not-configured` must not be reported as owed) while the boolean the gate below
    // reads stays exactly as it is.
    //
    // Captured, not logged here: an activity-log write uses its own connection, so logging inside
    // this transaction would leave the report standing if the transaction later rolled back.
    const queued = await queueAccountingSyncTx(tx, {
      type: 'INVENTORY_ADJUSTMENT',
      referenceType: 'PurchaseReturn',
      referenceId: purchaseReturn.id,
      payload,
      idempotencyKey: returnIdempotencyKey,
      // o3d-j625 r2: `payload.lines` are `accountingSettings.transitAccount` and
      // `accountingSettings.inventoryAccount`, so the row goes through that chart's connector.
      chartConnector: accountingSettings.connector,
      reportOutcome: (outcome) => { returnPostingOutcome.outcome = outcome },
    })
    // 6oyu.4 (khdw): a supplier return reverses received stock DR transit / CR
    // inventory → DEBITS the transit clearing account (+amount). Record the transit
    // subledger row atomically with the queued journal, keyed the same — only when
    // actually queued (record on the queue's OWN decision, bcz9.4).
    if (queued) {
      await recordTransitSubledgerMovement(tx, {
        sourceType: 'SUPPLIER_RETURN',
        sourceRef: purchaseReturn.id,
        idempotencyKey: returnIdempotencyKey,
        baseDelta: amount,
        journalDate: payload.date,
      })
    }
  }
  // Per-event FX (step 3b): a return changes what each line holds as received, so the order's bills are re-matched (the returned goods no longer
  // carry an exchange-rate difference; their credit reverses the bill at the bill's rate). Only an order the switch manages; nothing otherwise.
  const billFx = await purchaseFxOrderHasHistory(tx, id)
    ? await reconcilePurchaseBillFx(tx, { poId: id, connector: accountingSettings.connector, syncEnabled: accountingSettings.syncEnabled, at: new Date() })
    : NO_BILL_FX_RECONCILE
  return {
    purchaseReturnId: purchaseReturn.id,
    returnRef,
    postingOutcome: returnPostingOutcome.outcome,
    ...credit,
    billFx,
  }
}

/** The stock work that follows a committed return. Never throws; also run when a scanner return is repeated. */
export async function runPurchaseReturnStockFollowUps(
  done: { returnId: string; reference: string; pairs: Array<{ productId: string; warehouseId: string }> },
): Promise<void> {
  const { returnId, reference: returnRef, pairs } = done
  try {
    await releaseOverallocations(pairs, {
      source: 'stock_adjustment',
      referenceId: returnId,
      referenceLabel: `supplier return ${returnRef}`,
    })
  } catch (rebalanceError) {
    console.error(rebalanceError)
  }

  try {
    const returnedProductIds = [...new Set(pairs.map((pair) => pair.productId))]
    if (returnedProductIds.length > 0) {
      await enqueueStockSync(returnedProductIds, 'IMS_CHANGE')
    }
  } catch (syncError) {
    console.error(syncError)
  }
}

/** A repeat of a page return: the first attempt may have stopped between its commit and its stock work. Never throws. */
export async function repeatPurchaseReturnStockFollowUps(client: Pick<Prisma.TransactionClient, 'purchaseReturn'>, idempotencyKey: string): Promise<void> {
  try {
    const stored = await client.purchaseReturn.findUnique({
      where: { idempotencyKey },
      select: { id: true, reference: true, lines: { select: { warehouseId: true, poLine: { select: { productId: true } } } } },
    })
    if (!stored) return
    await runPurchaseReturnStockFollowUps({
      returnId: stored.id,
      reference: stored.reference ?? '',
      pairs: stored.lines.flatMap((line) => (line.warehouseId ? [{ productId: line.poLine.productId, warehouseId: line.warehouseId }] : [])),
    })
  } catch (error) {
    console.error(error)
  }
}

/** What finance must be told after the commit about the bills a return (or its conversion to a credit) leaves over-billed. */
export async function logReturnCreditWarnings(po: { id: string; reference: string; currency: string }, booked: ReturnCreditResult): Promise<void> {
  const id = po.id
  const { overBilling, creditNote, suppressedReturnCredit } = booked
  // audit-C4: returns reverse stock/cost but never touch supplier bills. When a
  // line is now billed beyond what is kept, flag the over-billed bill(s) so
  // finance can raise a supplier credit. Computed inside the tx above; logging
  // is isolated so a log failure can't fail the already-committed return.
  try {
    if (overBilling.hasInvoices && overBilling.hasOverBilling) {
      await logActivity({
        entityType: 'PURCHASE_ORDER',
        entityId: id,
        action: 'return_overbilled_bill',
        tag: 'purchase',
        level: creditNote ? 'INFO' : 'WARNING',
        description: creditNote
          ? withLedgerCheck(`Return on PO ${po.reference} leaves ${overBilling.totalOverBilledQty} returned unit(s) still billed — a DRAFT supplier credit note of ${po.currency} ${creditNote.amountForeign.toFixed(2)} was created for review. Post it to credit the supplier bill.`)
          : booked.earlierCreditCounted
            ? withLedgerCheck(`Return on PO ${po.reference} leaves ${overBilling.totalOverBilledQty} returned unit(s) still billed. Check the supplier credit notes before raising a credit by hand: an earlier return credit does not say which units it covers and may already pay for these.`)
            : `Return on PO ${po.reference} leaves ${overBilling.totalOverBilledQty} returned unit(s) still billed — ${overBilling.totalOverBilledValueBase} over-billed (base currency) across ${overBilling.bills.length} bill(s). Raise a supplier credit.`,
        metadata: {
          reference: po.reference,
          totalOverBilledQty: overBilling.totalOverBilledQty,
          totalOverBilledValueBase: overBilling.totalOverBilledValueBase,
          overBilledLines: overBilling.lines,
          bills: overBilling.bills,
          ...(creditNote ? { draftCreditNoteId: creditNote.id, draftCreditNoteAmountForeign: creditNote.amountForeign, currency: po.currency } : {}),
        },
      })
    }

    // audit-rz6e: the over-billing warrants more return credit than could be
    // auto-created because existing (e.g. manual) credit notes already consumed
    // the bill's creditable capacity. Surface the CUMULATIVE outstanding amount
    // (for the current return state) so finance raises it manually instead of
    // it silently vanishing — treat the latest warning as the running figure,
    // not additive across repeated returns. Threshold at 1 cent so sub-cent
    // rounding noise can't warn (and the toFixed(2) figure is meaningful).
    const checkNote = returnCreditCheckNotice(booked)
    if (checkNote) {
      await logActivity({
        entityType: 'PURCHASE_ORDER',
        entityId: id,
        action: booked.handEnteredCredit ? 'return_credit_check_hand_entered' : 'return_credit_check_earlier',
        tag: 'purchase',
        level: 'WARNING',
        description: `Return on PO ${po.reference}: ${checkNote}`,
        metadata: { reference: po.reference, ...(creditNote ? { draftCreditNoteId: creditNote.id } : {}), earlierUnitsUnpaid: booked.earlierUnitsUnpaid },
      })
    }

    if (suppressedReturnCredit >= 0.01) {
      await logActivity({
        entityType: 'PURCHASE_ORDER',
        entityId: id,
        action: 'return_credit_suppressed',
        tag: 'purchase',
        level: 'WARNING',
        description: withLedgerCheck(`Return on PO ${po.reference}: ${po.currency} ${suppressedReturnCredit.toFixed(2)} of ${booked.handEnteredCredit ? "this return's credit" : 'return credit (cumulative)'} could not be auto-created because existing credit notes (e.g. a manual allowance) already use the bill's creditable amount. Review and raise the outstanding supplier credit manually.`),
        metadata: { reference: po.reference, suppressedReturnCreditForeign: suppressedReturnCredit, currency: po.currency },
      })
    }
  } catch (billingWarnError) {
    console.error(billingWarnError)
  }
}

/** Everything after the commit: the reports, the activity entries and warnings, and the stock follow-ups. */
export async function finishPurchaseReturn(input: {
  po: PurchaseReturnOrder
  lines: ReturnLineInput[]
  reason: string
  booked: BookedPurchaseReturn
  chartConnector: AccountingSettings['connector']
  /** The caller wrote the "returned" entry inside its transaction. */
  bookingLogged?: boolean
  outcome?: SupplierReturnOutcome | null
}): Promise<void> {
  const { po, lines: linesWithQty, reason, booked } = input
  const id = po.id
  const accountingSettings = { connector: input.chartConnector }
  await reportPurchaseFxVarianceNotQueued(id, po.reference, booked.billFx)

  // o3d-j625 r3 (Codex HIGH 1 family): the enqueue declined and the local state committed anyway.
  if (booked.postingOutcome && postingIsOwed(booked.postingOutcome)) {
    await reportPostingNotQueued({
      entityType: 'PURCHASE_ORDER',
      entityId: id,
      action: 'supplier_return_journal_not_queued',
      // o3d-j625 r6 (review H4): which site refused, and so whether its row clears itself or is marked handled.
      kind: 'supplier_return_reversal',
      posting: `the supplier return journal for PO ${po.reference}`,
      committed: 'the return is booked and the stock reduced in IMS',
      remedy:
        'The reversal out of inventory into goods-in-transit is NOT in the ledger. Post it by hand.',
      outcome: booked.postingOutcome,
      metadata: { reference: po.reference, chartConnector: accountingSettings.connector },
    })
  }

  if (!input.bookingLogged) {
    await logActivity({
      entityType: 'PURCHASE_ORDER',
      entityId: id,
      action: 'returned',
      tag: 'purchase',
      level: 'INFO',
      description: input.outcome === 'REPLACEMENT'
        ? `Created return for PO ${po.reference}; the supplier is to send a replacement`
        : `Created return for PO ${po.reference}`,
      metadata: { reference: po.reference, lineCount: linesWithQty.length, reason, ...(input.outcome === 'REPLACEMENT' ? { outcome: input.outcome } : {}) },
    })

    // Log stock movement for the return
    await logActivity({
      entityType: 'STOCK_ADJUSTMENT',
      entityId: id,
      action: 'purchase_return',
      tag: 'stock',
      level: 'INFO',
      description: `Returned stock for PO ${po.reference}`,
      metadata: { reference: po.reference, lineCount: linesWithQty.length, reason },
    })
  }

  await logReturnCreditWarnings(po, booked)

  await runPurchaseReturnStockFollowUps({
    returnId: booked.purchaseReturnId,
    reference: booked.returnRef,
    pairs: linesWithQty.map((rl) => ({ productId: po.lines.find((l) => l.id === rl.poLineId)!.productId, warehouseId: rl.warehouseId })),
  })
}

export const PURCHASE_RETURN_KEY_REUSED_MESSAGE =
  'This return was already booked with other figures. Reload the page and check the order\'s returns before booking anything more.'

type SubmittedReturn = { poId: string; lines: ReturnLineInput[]; reason: string; notes?: string | null; outcome?: SupplierReturnOutcome | null }

/** What is stored under a page return's key, against what is submitted now: nothing, the same return, or another one. */
export async function matchPurchaseReturnSubmit(
  client: Pick<Prisma.TransactionClient, 'purchaseReturn'>,
  idempotencyKey: string,
  submitted: SubmittedReturn,
): Promise<'none' | 'same' | 'other'> {
  const stored = await client.purchaseReturn.findUnique({
    where: { idempotencyKey },
    select: { poId: true, reason: true, notes: true, outcome: true, lines: { select: { poLineId: true, warehouseId: true, qtyReturned: true } } },
  })
  if (!stored) return 'none'
  // The quantity as the column keeps it.
  const row = (poLineId: string, warehouseId: string | null, qty: Prisma.Decimal | number) =>
    `${poLineId}|${warehouseId ?? ''}|${toDecimal(qty).toFixed(4)}`
  const was = stored.lines.map((line) => row(line.poLineId, line.warehouseId, line.qtyReturned)).sort().join(',')
  const now = submitted.lines.map((line) => row(line.poLineId, line.warehouseId || null, line.qtyReturned)).sort().join(',')
  // A page return keeps a credit as NULL (as every return before replacements did), a replacement as REPLACEMENT.
  const same = stored.outcome === (submitted.outcome === 'REPLACEMENT' ? 'REPLACEMENT' : null) && stored.poId === submitted.poId && was === now
    && (stored.reason ?? '') === (submitted.reason || '') && (stored.notes ?? '') === (submitted.notes || '')
  return same ? 'same' : 'other'
}
