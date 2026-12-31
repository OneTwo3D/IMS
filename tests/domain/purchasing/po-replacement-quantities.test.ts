import assert from 'node:assert/strict'
import test from 'node:test'
import { Prisma } from '@/app/generated/prisma/client'
import { returnCreditAllocation } from '@/lib/domain/accounting/grir-subledger-movement'
import { resolveBackInStockDates } from '@/lib/domain/inventory/back-in-stock-date'
import {
  derivePurchaseOrderReceiptStatus,
  hasPoOrdinaryOutstandingQty,
  hasPoOutstandingQty,
  purchaseOrderLineAwaitingReplacementQty,
  purchaseOrderLineCreditableReturnedQty,
  purchaseOrderLineKeptQty,
  purchaseOrderLineRemainder,
  resolvePurchaseOrderLineLandedQty,
  resolvePurchaseOrderLineOutstandingQty,
} from '@/lib/domain/inventory/po-line-landed-quantity'
import { loadReorderChartSources, type ReplenishmentReportClient } from '@/lib/domain/inventory/replenishment-reports'
import { purchaseBillDialogCap } from '@/lib/domain/purchasing/bill-dialog-cap'
import { outstandingPoValueBase } from '@/lib/domain/purchasing/outstanding-po-value'
import { lineQtyFloor } from '@/lib/domain/purchasing/po-edit-plan'
import { computePrepaidReconciliation } from '@/lib/domain/purchasing/prepaid-reconciliation'
import { validatePurchaseInvoiceLineLimits } from '@/lib/domain/purchasing/purchase-invoice-edit'
import { getLeadTimeReport, getObservedLeadTimeP95ByProduct, getOpenPurchaseOrdersReport, getSupplierPerformanceReport, type PurchasingAnalyticsClient } from '@/lib/domain/purchasing/purchasing-analytics'
import { computePurchaseOrderOverBilling } from '@/lib/domain/purchasing/purchasing-reversal-alerts'
import { headerDiscountedReturnCreditBase } from '@/lib/domain/purchasing/return-credit-basis'
import { computeReturnCreditNoteDraft } from '@/lib/domain/purchasing/return-credit-note'
import { decidePeg } from '@/lib/domain/sales/peg-service'
import { imsSide } from '@/lib/reconciliation-pack/purchase-order-items'

/**
 * The replacement columns are zero in every row today, so nothing else exercises them. Two states of a line of 10:
 *
 *   ARRIVED  10 ordered, 12 landed (10 plus 2 sent again), 2 returned, 2 reopened, 2 replaced
 *   AWAITED  10 ordered, 10 landed, 2 returned, 2 reopened, none replaced yet
 *
 * Goods figures count the awaited units; money figures do not.
 */
const D = (value: number | string) => new Prisma.Decimal(value)
const ARRIVED = { qty: 10, qtyReceived: 12, qtyReturned: 2, qtyReopened: 2, qtyReplaced: 2, qtyClosedShort: 0, qtyClosedBilled: 0 }
const AWAITED = { qty: 10, qtyReceived: 10, qtyReturned: 2, qtyReopened: 2, qtyReplaced: 0, qtyClosedShort: 0, qtyClosedBilled: 0 }

const landed = (qtyReceived: number) => resolvePurchaseOrderLineLandedQty({ poLineId: 'l1', qtyReceived, wmsAsnLines: [] })
const outstanding = (line: typeof ARRIVED) => resolvePurchaseOrderLineOutstandingQty({ ...line, landed: landed(line.qtyReceived), poStatus: 'PARTIALLY_RECEIVED' })

test('the module: awaiting, ordinary, total, kept and creditable', () => {
  const figures = (line: typeof ARRIVED) => ({
    awaiting: purchaseOrderLineAwaitingReplacementQty(line).toNumber(),
    ordinary: outstanding(line).ordinary.toNumber(),
    total: outstanding(line).total.toNumber(),
    remainder: purchaseOrderLineRemainder(line, line.qtyReceived).total.toNumber(),
    kept: purchaseOrderLineKeptQty(line).toNumber(),
    creditable: purchaseOrderLineCreditableReturnedQty(line).toNumber(),
    status: derivePurchaseOrderReceiptStatus([{ ...line, landed: landed(line.qtyReceived) }]),
    floor: lineQtyFloor({ ...line, landedQty: line.qtyReceived, returnedQty: line.qtyReturned, billedQty: 0 }),
  })
  assert.deepEqual(figures(ARRIVED), { awaiting: 0, ordinary: 0, total: 0, remainder: 0, kept: 10, creditable: 0, status: 'RECEIVED', floor: 10 })
  assert.deepEqual(figures(AWAITED), { awaiting: 2, ordinary: 0, total: 2, remainder: 2, kept: 10, creditable: 0, status: 'PARTIALLY_RECEIVED', floor: 10 })
  assert.equal(hasPoOutstandingQty(outstanding(AWAITED)), true)
  assert.equal(hasPoOrdinaryOutstandingQty(outstanding(AWAITED)), false)
})

test('money still to pay leaves the awaited units out', () => {
  const orders = [{ subtotalBase: 50, lines: [{ id: 'l1', qty: 10, unitCostBase: 5 }] }]
  assert.equal(outstandingPoValueBase(orders, new Map([['l1', outstanding(AWAITED)]])), 0)
  // 8 of 10 landed and 2 awaited: 4 units to come, 2 of them to be paid for.
  const part = outstanding({ ...AWAITED, qtyReceived: 8 })
  assert.equal(part.total.toNumber(), 4)
  assert.equal(outstandingPoValueBase(orders, new Map([['l1', part]])), 10)
})

test('a peg may claim an awaited unit, and not one that has already arrived again', () => {
  const peg = (line: typeof ARRIVED, qty: number) => decidePeg({
    qty: D(qty), salesLineQty: D(10), salesLineRefundedQty: D(0), salesLineAllocated: D(0), salesLineOtherPegRemaining: D(0),
    purchaseLineQty: D(line.qty), purchaseLineReopened: D(line.qtyReopened), purchaseLineReplaced: D(line.qtyReplaced), purchaseLineClosedShort: D(0), purchaseLineClosedBilled: D(0),
    purchaseLineLanded: D(line.qtyReceived), purchaseLineOtherPegRemaining: D(0),
  }).ok
  assert.equal(peg(AWAITED, 2), true)
  assert.equal(peg(AWAITED, 3), false)
  assert.equal(peg(ARRIVED, 1), false)
})

test('back-in-stock dating: awaited units still date the product, arrived ones do not', () => {
  const eta = new Date('2099-01-05T00:00:00Z')
  const now = new Date('2098-12-01T00:00:00Z')
  const dates = (line: typeof ARRIVED) => resolveBackInStockDates([{ id: 'l1', productId: 'p', ...line, expectedDelivery: eta, po: { expectedDelivery: null } }], [], now)
  assert.equal(dates(AWAITED).get('p'), '2099-01-05')
  assert.equal(dates(ARRIVED).has('p'), false)
})

const poLine = (line: typeof ARRIVED) => ({ id: 'l1', productId: 'p', sku: 'SKU', product: { sku: 'SKU' }, ...line })

test('billing: the cap, over-billing and the dialog use what is kept', () => {
  const validate = (line: typeof ARRIVED, billed: number) => validatePurchaseInvoiceLineLimits({
    lineData: [{ poLineId: 'l1', qtyBilled: billed, totalForeign: 5 * billed, description: null } as never],
    alreadyBilledLines: [],
    poLineById: new Map([['l1', poLine(line)]]),
    costLineById: new Map(),
  })
  for (const line of [ARRIVED, AWAITED]) {
    assert.doesNotThrow(() => validate(line, 10))
    assert.throws(() => validate(line, 11))
    assert.equal(purchaseBillDialogCap({ qty: line.qty, qtyKept: purchaseOrderLineKeptQty(line).toNumber(), qtyBilled: 0, qtyClosedShort: 0, qtyClosedBilled: 0 }, false), 10)
  }
  // The same return with no replacement asked for: only 8 may be billed.
  assert.throws(() => validate({ ...AWAITED, qtyReopened: 0 }, 9), /exceeds net received qty 8/)
  assert.equal(purchaseBillDialogCap({ qty: 10, qtyKept: 12, qtyBilled: 3, qtyClosedShort: 0, qtyClosedBilled: 0 }, false), 7, 'an over-received line offers no more than was ordered')
  assert.equal(purchaseBillDialogCap({ qty: 10, qtyKept: 8, qtyBilled: 3, qtyClosedShort: 0, qtyClosedBilled: 0 }, true), 7, 'a prepaid supplier bills up to the ordered quantity')

  const over = (line: typeof ARRIVED) => computePurchaseOrderOverBilling({
    lines: [poLine(line)],
    invoices: [{ id: 'i1', invoiceNumber: 'B1', totalBase: 50, lines: [{ poLineId: 'l1', qtyBilled: 10, totalBase: 50 }] }],
  }).totalOverBilledQty
  assert.equal(over(ARRIVED), '0')
  assert.equal(over(AWAITED), '0')
  assert.equal(over({ ...AWAITED, qtyReopened: 0 }), '2')
})

test('billing: no return credit is drafted for a unit to be replaced', () => {
  const draft = (line: typeof ARRIVED) => computeReturnCreditNoteDraft({
    poLines: [{ poLineId: 'l1', ...line }],
    bills: [{
      id: 'i1', fxRateToBase: 1, totalForeign: 50, alreadyCreditedForeign: 0, alreadyReturnCreditedForeign: 0, createdAt: 1,
      lines: [{ poLineId: 'l1', qtyBilled: 10, totalForeign: 50, taxForeign: 0 }],
    } as never],
  }).draft
  assert.equal(draft(ARRIVED), null)
  assert.equal(draft(AWAITED), null)
  assert.equal(draft({ ...AWAITED, qtyReopened: 0 })?.amountForeign, 10)
})

test('billing: a prepaid replacement is not counted as a second delivery', () => {
  const reconcile = (line: typeof ARRIVED) => computePrepaidReconciliation({
    isPrepaidSupplier: true,
    lines: [poLine(line)],
    invoices: [{ lines: [{ poLineId: 'l1', qtyBilled: 12, totalBase: 60 }] }],
  })
  assert.equal(reconcile(ARRIVED).totalShortfallQty, '2', '12 receipts are 10 units, once each')
  assert.equal(reconcile(AWAITED).totalShortfallQty, '2')
  assert.equal(reconcile(AWAITED).hasUnderBilled, false)
})

test('GR/IR: a later credit does not clear units that are to be sent again', async () => {
  const allocate = async (line: typeof ARRIVED, netQty: number) => {
    const client = {
      purchaseOrderLine: { findMany: async () => [{ id: 'l1', qtyReturned: line.qtyReturned, qtyReopened: line.qtyReopened, qtyReplaced: line.qtyReplaced }] },
      grirSubledgerMovement: { groupBy: async () => [{ poLineId: 'l1', sourceType: 'PURCHASE_RECEIPT', _sum: { qtyDelta: netQty } }] },
      purchaseInvoiceLine: { groupBy: async () => [] },
    } as never
    return (await returnCreditAllocation(client, 'po', 100)).get('l1')?.toNumber() ?? 0
  }
  assert.equal(await allocate(AWAITED, -2), 0)
  assert.equal(await allocate(ARRIVED, -2), 0, 'both returned units were asked for again')
  assert.equal(await allocate({ ...AWAITED, qtyReopened: 0 }, -2), 2)
  // 3 returned, 2 of them to be replaced: one is creditable.
  assert.equal(await allocate({ ...AWAITED, qtyReturned: 3 }, -3), 1)
})

test('a return to be replaced is no credit against the order value', () => {
  const po = (outcome: string | null, qtyCancelled = 0) => ({
    subtotalBase: 50, lines: [{ totalBase: 50 }],
    returns: [{ outcome, lines: [{ qtyReturned: 2, poLine: { unitCostBase: 5 }, replacementValues: [{ qtyCancelled }] }] }],
  })
  assert.equal(headerDiscountedReturnCreditBase(po('REPLACEMENT')), 0)
  assert.equal(headerDiscountedReturnCreditBase(po('REPLACEMENT', 1)), 5, 'the unit the supplier credits instead is one')
  assert.equal(headerDiscountedReturnCreditBase(po('CREDIT')), 10)
  assert.equal(headerDiscountedReturnCreditBase(po(null)), 10)
})

test('the reconciliation with Qoblex compares ordinary units', () => {
  const side = (line: typeof ARRIVED) => {
    const result = imsSide([{
      id: 'po', reference: 'X-PO-1', status: 'PARTIALLY_RECEIVED', currency: 'GBP', createdAt: '2026-03-01T10:00:00.000Z', discount: '0',
      lines: [{ id: 'l1', sku: 'SKU', qty: String(line.qty), qtyReceived: String(line.qtyReceived), qtyReopened: String(line.qtyReopened), qtyReplaced: String(line.qtyReplaced), qtyClosedShort: '0', qtyClosedBilled: '0', unitCostBase: '5' }],
    }], 'X-')
    assert.ok(result.ok)
    return [...result.orders.values()][0]!.lines.get('SKU')!.outstanding.toString()
  }
  assert.equal(side(ARRIVED), '0')
  assert.equal(side(AWAITED), '0')
  assert.equal(side({ ...ARRIVED, qtyReceived: 10, qtyReplaced: 0, qtyClosedShort: 0, qtyClosedBilled: 0 }), '0')
})

const NOW = () => new Date('2026-06-01T00:00:00.000Z')
const none = { findMany: async () => [] }

async function reorderInbound(line: typeof ARRIVED): Promise<number> {
  const client = {
    product: none, stockLevel: none, stockMovement: none,
    purchaseOrderLine: {
      findMany: async () => [{
        id: 'l1', productId: 'p', ...line, expectedDelivery: new Date('2026-07-01T00:00:00.000Z'),
        po: { status: 'PARTIALLY_RECEIVED', supplierId: 's', expectedDelivery: null, destinationWarehouseId: 'w', supplier: { name: 'S' } },
      }],
    },
    wmsAsnLineMap: none, purchaseReceipt: none, salesOrderLine: none, orderAllocation: none, shipmentLine: none, salesOrderRefundLine: none, productionOrder: none, bomItem: none,
  } as unknown as ReplenishmentReportClient
  const sources = await loadReorderChartSources({}, 'p', 30, { deps: { client, now: NOW } })
  return sources.arrivals.reduce((sum, arrival) => sum + Number(arrival.qty), 0)
}

test('the reorder and open-order reports count awaited units as incoming, and value only ordinary ones', async () => {
  const openRows = async (line: typeof ARRIVED) => {
    const client: PurchasingAnalyticsClient = {
      purchaseOrderLine: none, purchaseReceipt: none, purchaseReturnLine: none, supplierProduct: none, costLayer: none, wmsAsnLineMap: none,
      purchaseOrder: {
        findMany: async () => [{
          id: 'po', reference: 'PO', status: 'PARTIALLY_RECEIVED', poSentAt: null, expectedDelivery: null, createdAt: NOW(), supplierId: 's', supplier: { name: 'S' },
          lines: [{ id: 'l1', ...line, unitCostBase: D(5), expectedDelivery: null }],
        }],
      },
    }
    return (await getOpenPurchaseOrdersReport({}, { paginate: false, deps: { client, now: NOW } })).rows
  }
  assert.equal(await reorderInbound(AWAITED), 2)
  assert.equal(await reorderInbound(ARRIVED), 0)
  const awaited = await openRows(AWAITED)
  assert.equal(Number(awaited[0]!.outstandingQty), 2)
  assert.equal(Number(awaited[0]!.outstandingValueBase), 0)
  assert.equal((await openRows(ARRIVED)).length, 0)
})

test('the supplier score does not read a replacement as over-delivery', async () => {
  const client: PurchasingAnalyticsClient = {
    purchaseOrderLine: none, purchaseReturnLine: none, supplierProduct: none, costLayer: none, wmsAsnLineMap: none, purchaseOrder: none,
    purchaseReceipt: {
      findMany: async () => [{
        id: 'r1', receivedAt: NOW(),
        po: { id: 'po', reference: 'PO', supplierId: 's', expectedDelivery: null, poSentAt: null, createdAt: NOW(), supplier: { name: 'S' } },
        lines: [{ poLineId: 'l1', qtyReceived: 12, qtyReplacement: 2, poLine: { ...ARRIVED, productId: 'p', product: { sku: 'SKU', name: 'P', category: null } } }],
      }],
    },
  }
  const report = await getSupplierPerformanceReport({ dateFrom: '2026-05-01', dateTo: '2026-06-30' }, { paginate: false, deps: { client, now: NOW } })
  assert.equal(Number(report.rows[0]!.receivedQty), 10)
  assert.equal(Number(report.rows[0]!.qtyVariance), 0)
})

/** 10 received 10 days after the order was sent; a later receipt 90 days after that, by default 1 unit which is a replacement. */
function replacedLaterClient(later = { qtyReceived: 1, qtyReplacement: 1 }): PurchasingAnalyticsClient {
  const po = { id: 'po', reference: 'PO', supplierId: 's', expectedDelivery: new Date('2026-05-12T00:00:00Z'), poSentAt: new Date('2026-05-01T00:00:00Z'), createdAt: new Date('2026-05-01T00:00:00Z'), supplier: { name: 'S' } }
  const line = (qtyReceived: number, qtyReplacement: number) => ({ poLineId: 'l1', qtyReceived, qtyReplacement, poLine: { ...ARRIVED, productId: 'p', product: { sku: 'SKU', name: 'P', category: null } } })
  return {
    purchaseOrderLine: none, purchaseReturnLine: { findMany: async () => [] }, supplierProduct: { findMany: async () => [] }, costLayer: none, wmsAsnLineMap: none,
    purchaseOrder: { findMany: async () => [] },
    purchaseReceipt: {
      findMany: async () => [
        { id: 'r1', receivedAt: new Date('2026-05-11T00:00:00Z'), po, lines: [line(10, 0)] },
        { id: 'r2', receivedAt: new Date('2026-08-09T00:00:00Z'), po, lines: [line(later.qtyReceived, later.qtyReplacement)] },
      ],
    },
  }
}
const WIDE = { dateFrom: '2026-05-01', dateTo: '2026-09-30' }
const score = async (client: PurchasingAnalyticsClient) => {
  const row = (await getSupplierPerformanceReport(WIDE, { paginate: false, deps: { client, now: NOW } })).rows[0]!
  return [row.receiptCount, Number(row.receivedQty), Number(row.averageActualLeadTimeDays), Number(row.onTimeRatePct)]
}

test('the supplier score counts no replacement in its quantities, lead time or on-time rate', async () => {
  assert.deepEqual(await score(replacedLaterClient()), [1, 10, 10, 100])
})

test('a receipt of ordered units and a replacement together stays, with the ordered units only', async () => {
  assert.deepEqual(await score(replacedLaterClient({ qtyReceived: 3, qtyReplacement: 1 })), [2, 12, 55, 50])
})

test('the lead time report leaves a replacement receipt out', async () => {
  const report = await getLeadTimeReport(WIDE, { paginate: false, deps: { client: replacedLaterClient(), now: NOW } })
  assert.deepEqual([report.rows[0]!.receiptCount, Number(report.rows[0]!.p95LeadTimeDays)], [1, 10])
})

test('the observed P95 lead time leaves a replacement receipt out', async () => {
  const observed = await getObservedLeadTimeP95ByProduct({ client: replacedLaterClient(), now: () => new Date('2026-09-30T00:00:00Z') })
  assert.equal(observed.get('p'), 10)
})
