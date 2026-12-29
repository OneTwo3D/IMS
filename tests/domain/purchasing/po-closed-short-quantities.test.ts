import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Prisma, PurchaseOrderStatus } from '@/app/generated/prisma/client'
import {
  derivePurchaseOrderReceiptStatus,
  purchaseOrderLineBillableOrderedQty,
  purchaseOrderLineExpectedQty,
  purchaseOrderLineKeptQty,
  purchaseOrderLineRemainder,
  purchaseOrderLineRemainderNumber,
  resolvePoLineShortClosingBilledQty,
  resolvePurchaseOrderLineLandedQty,
} from '@/lib/domain/inventory/po-line-landed-quantity'
import { purchaseBillDialogCap, purchaseBillEditMaxQty, purchaseBillOrderedQty, purchaseBillQtyCap } from '@/lib/domain/purchasing/bill-dialog-cap'
import { landedAllocationBasis } from '@/lib/domain/purchasing/landed-cost-allocation'
import { computeBilledAheadOfReceipt } from '@/lib/domain/purchasing/po-close-short'
import { billedClosingPriceRefusal, lineIsTouched, lineQtyFloor, PO_BILLED_CLOSING_PRICE_MESSAGE } from '@/lib/domain/purchasing/po-edit-plan'
import { computePrepaidReconciliation } from '@/lib/domain/purchasing/prepaid-reconciliation'
import { validatePurchaseInvoiceLineLimits } from '@/lib/domain/purchasing/purchase-invoice-edit'
import { getPurchasePriceVarianceReport, getSpendReport, type PurchasingAnalyticsClient } from '@/lib/domain/purchasing/purchasing-analytics'

const D = (value: number | string) => new Prisma.Decimal(value)

function prng(seed: number) {
  let state = seed
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648
    return state / 2147483648
  }
}

// ── The shared rule with both columns ────────────────────────────────────────

test('quantities of a line with units closed as missing', () => {
  // [qty, closedShort, closedBilled, received, returned, reopened, replaced] -> [remainder, kept, billable, expected]
  const table: Array<[number, number, number, number, number, number, number, [number, number, number, number]]> = [
    [10, 0, 0, 8, 0, 0, 0, [2, 8, 10, 10]],
    [10, 2, 0, 8, 0, 0, 0, [0, 8, 8, 8]],
    [10, 2, 2, 8, 0, 0, 0, [0, 10, 10, 8]],
    [10, 2, 1, 8, 0, 0, 0, [0, 9, 9, 8]],
    [10, 2, 0, 0, 0, 0, 0, [8, 0, 8, 8]],
    // closed and awaiting a replacement together: 1 returned to be sent again, not arrived yet
    [10, 2, 2, 8, 1, 1, 0, [0, 10, 10, 8]],
    [10, 2, 0, 8, 1, 1, 0, [0, 8, 8, 8]],
    // the replacement arrived (received counts it again)
    [10, 2, 0, 9, 1, 1, 1, [0, 8, 8, 8]],
  ]
  for (const [qty, short, billed, received, returned, reopened, replaced, [remainder, kept, billable, expected]] of table) {
    const facts = { qty, qtyClosedShort: short, qtyClosedBilled: billed, qtyReopened: reopened, qtyReplaced: replaced }
    const label = JSON.stringify([qty, short, billed, received, returned, reopened, replaced])
    assert.equal(purchaseOrderLineRemainder(facts, received).ordinarySigned.toNumber(), remainder, `remainder ${label}`)
    assert.equal(purchaseOrderLineRemainderNumber(facts, received).ordinarySigned, remainder, `remainder number ${label}`)
    assert.equal(purchaseOrderLineKeptQty({ ...facts, qtyReceived: received, qtyReturned: returned }).toNumber(), kept, `kept ${label}`)
    assert.equal(purchaseOrderLineBillableOrderedQty(facts).toNumber(), billable, `billable ${label}`)
    assert.equal(purchaseOrderLineExpectedQty(facts).toNumber(), expected, `expected ${label}`)
    assert.equal(purchaseBillOrderedQty(facts), billable, `dialog billable ${label}`)
  }
  const landed = resolvePurchaseOrderLineLandedQty({ poLineId: 'l', qtyReceived: 8, wmsAsnLines: [] })
  const line = { qty: 10, qtyClosedShort: 2, qtyClosedBilled: 0, qtyReopened: 0, qtyReplaced: 0, landed }
  assert.equal(derivePurchaseOrderReceiptStatus([line]), 'RECEIVED', 'nothing more is expected once the missing units are closed')
  assert.equal(derivePurchaseOrderReceiptStatus([{ ...line, qtyReopened: 1 }]), 'PARTIALLY_RECEIVED', 'a replacement still awaited')
})

test('which of the units being closed were billed: unbilled ones are closed first', () => {
  const billedPart = (billed: number, short: number, closedBilled: number, closing: number) =>
    resolvePoLineShortClosingBilledQty({ billed, qty: 10, qtyClosedShort: short, qtyClosedBilled: closedBilled, closingQty: closing }).toNumber()
  assert.equal(billedPart(0, 0, 0, 2), 0)
  assert.equal(billedPart(8, 0, 0, 2), 0, 'the two closed were the two never billed')
  assert.equal(billedPart(9, 0, 0, 2), 1)
  assert.equal(billedPart(10, 0, 0, 2), 2)
  assert.equal(billedPart(10, 1, 1, 2), 2, 'what an earlier closing settled is not settled again')
  assert.equal(billedPart(9, 1, 0, 1), 1, 'the one unbilled unit was closed before, so this one is billed')
})

// ── With both columns at zero, everything is as before ────────────────────────

test('with nothing closed every result is what the earlier formulas give', () => {
  const rnd = prng(11)
  const int = (n: number) => Math.floor(rnd() * n)
  const q = (n: number) => (rnd() < 0.8 ? int(n) : int(n * 10000) / 10000)
  const max0 = (value: Prisma.Decimal) => Prisma.Decimal.max(D(0), value)
  const round4 = (value: number) => Math.round(value * 10_000) / 10_000
  for (let i = 0; i < 3000; i++) {
    const qty = q(20) + 1
    const received = q(25)
    const returned = Math.min(received, q(5))
    const reopened = Math.min(returned, q(3))
    const replaced = Math.min(reopened, q(3))
    const landed = q(25)
    const billed = q(20)
    const facts = { qty, qtyClosedShort: 0, qtyClosedBilled: 0, qtyReopened: reopened, qtyReplaced: replaced }
    const awaiting = max0(D(reopened).sub(replaced))

    const oldRemainder = D(qty).sub(max0(D(0)).add(D(landed).sub(replaced)))
    assert.equal(purchaseOrderLineRemainder(facts, landed).ordinarySigned.toString(), oldRemainder.toString())
    assert.equal(purchaseOrderLineRemainderNumber(facts, landed).ordinarySigned, qty - (landed - replaced))
    const oldKept = max0(D(received).sub(returned).add(awaiting))
    assert.equal(purchaseOrderLineKeptQty({ ...facts, qtyReceived: received, qtyReturned: returned }).toString(), oldKept.toString())
    assert.equal(purchaseOrderLineExpectedQty(facts).toString(), D(qty).toString())
    assert.equal(purchaseOrderLineBillableOrderedQty(facts).toString(), D(qty).toString())
    assert.equal(purchaseBillOrderedQty(facts), qty)

    const line = { qty, qtyKept: oldKept.toNumber(), qtyBilled: billed, qtyCredited: q(4), qtyClosedShort: 0, qtyClosedBilled: 0 }
    const rowQty = Math.min(billed, q(10))
    for (const prepaid of [false, true]) {
      const oldCap = prepaid ? qty : Math.min(qty, round4(line.qtyKept + Math.max(0, Math.min(line.qtyCredited, billed))))
      assert.equal(purchaseBillQtyCap(line, billed, prepaid), oldCap)
      assert.equal(purchaseBillDialogCap(line, prepaid), prepaid ? qty - billed : Math.max(0, round4(oldCap - billed)))
      const elsewhere = billed - rowQty
      assert.equal(purchaseBillEditMaxQty(line, rowQty, prepaid), Math.min(round4(qty - elsewhere), Math.max(Math.max(0, round4(oldCap - elsewhere)), rowQty)))
    }

    const basis = landedAllocationBasis({ qty, qtyClosedShort: 0, totalBase: qty * 3 })
    assert.deepEqual(basis, { qty, totalBase: qty * 3 })

    const editLine = { qty, landedQty: landed, billedQty: billed, returnedQty: returned, qtyReopened: reopened, qtyReplaced: replaced, qtyClosedShort: 0, qtyClosedBilled: 0, receiptLineCount: 0 }
    assert.equal(lineQtyFloor(editLine), Math.max(max0(D(landed).sub(replaced)).toNumber(), billed, max0(D(returned).sub(reopened)).toNumber(), 0))
    assert.equal(lineIsTouched(editLine), landed > 0.0001 || billed > 0.0001 || returned > 0.0001)

    const ahead = computeBilledAheadOfReceipt({ lines: [{ id: 'l', sku: null, landedQty: landed, closedBilledQty: 0 }], invoiceLines: [{ poLineId: 'l', qtyBilled: billed, totalBase: billed * 2 }] })
    assert.equal(ahead.length > 0, billed > 0 && billed - landed > 0.0001)
  }
})

// ── Readers ──────────────────────────────────────────────────────────────────

test('billing: units closed before they were billed cannot be billed, billed ones stay on their bill', () => {
  const check = (qtyClosedShort: number, qtyClosedBilled: number, billedNow: number, prepaid: boolean) => () => validatePurchaseInvoiceLineLimits({
    lineData: [{ poLineId: 'l1', qtyBilled: billedNow, totalForeign: billedNow, description: null } as never],
    alreadyBilledLines: [{ poLineId: 'l1', costLineId: null, qtyBilled: 8, totalForeign: 8 } as never],
    poLineById: new Map([['l1', { qty: 10, qtyReceived: 8, qtyReturned: 0, qtyReopened: 0, qtyReplaced: 0, qtyClosedShort, qtyClosedBilled, product: { sku: 'A' } } as never]]),
    costLineById: new Map(),
    allowBillBeforeReceipt: prepaid,
  })
  assert.doesNotThrow(check(0, 0, 2, true))
  assert.throws(check(2, 0, 1, true), /2 units of A were closed as missing and cannot be billed/)
  assert.throws(check(1, 0, 2, true), /1 unit of A was closed as missing/)
  assert.doesNotThrow(check(1, 0, 1, true))
  assert.throws(check(2, 0, 1, false), /closed as missing|net received|remaining/)
})

test('close short: billed units already closed as missing are not ahead of receipt', () => {
  const ahead = (closedBilledQty: number) => computeBilledAheadOfReceipt({
    lines: [{ id: 'l1', sku: 'A', landedQty: 7, closedBilledQty }],
    invoiceLines: [{ poLineId: 'l1', qtyBilled: 10, totalBase: 100 }],
  }).map((line) => [line.excessQty, line.excessValueBase])
  assert.deepEqual(ahead(0), [[3, 30]])
  assert.deepEqual(ahead(2), [[1, 10]])
  assert.deepEqual(ahead(3), [])
})

test('order edit: closed units stay part of the line, and billed closings freeze the prices', () => {
  const base = { qty: 10, landedQty: 0, billedQty: 0, returnedQty: 0, qtyReopened: 0, qtyReplaced: 0, qtyClosedShort: 0, qtyClosedBilled: 0, receiptLineCount: 0 }
  assert.equal(lineIsTouched({ ...base, qtyClosedShort: 2 }), true)
  assert.equal(lineQtyFloor({ ...base, qtyClosedShort: 2 }), 2)
  assert.equal(lineQtyFloor({ ...base, landedQty: 5, qtyClosedShort: 2 }), 7)
  // 6 billed, 2 other units closed unbilled: the line cannot drop below 8, or the bill would exceed what is billable
  assert.equal(lineQtyFloor({ ...base, billedQty: 6, qtyClosedShort: 2 }), 8)
  assert.equal(lineQtyFloor({ ...base, billedQty: 6, qtyClosedShort: 2, qtyClosedBilled: 2 }), 6)
  assert.equal(billedClosingPriceRefusal([{ qtyClosedBilled: 0 }], true), null)
  assert.equal(billedClosingPriceRefusal([{ qtyClosedBilled: 1 }], false), null)
  assert.equal(billedClosingPriceRefusal([{ qtyClosedBilled: 0 }, { qtyClosedBilled: 1 }], true), PO_BILLED_CLOSING_PRICE_MESSAGE)
})

test('prepaid shortfall: billed units closed as missing are settled', () => {
  const shortfall = (qtyClosedBilled: number) => computePrepaidReconciliation({
    isPrepaidSupplier: true,
    lines: [{ id: 'l1', productId: 'p1', sku: 'SKU-1', qtyReceived: 8, qtyReturned: 0, qtyReopened: 0, qtyReplaced: 0, qtyClosedShort: qtyClosedBilled, qtyClosedBilled }],
    invoices: [{ lines: [{ poLineId: 'l1', qtyBilled: 10, totalBase: 100 }] }],
  }).totalShortfallQty
  assert.equal(shortfall(0), '2')
  assert.equal(shortfall(1), '1')
  assert.equal(shortfall(2), '0')
})

const reportDeps = (client: Partial<PurchasingAnalyticsClient>) => {
  const unused = { findMany: async () => [] }
  return {
    deps: {
      client: { purchaseOrder: unused, purchaseOrderLine: unused, wmsAsnLineMap: unused, purchaseReceipt: unused, purchaseReturnLine: unused, supplierProduct: unused, costLayer: unused, ...client } as PurchasingAnalyticsClient,
      now: () => new Date('2026-06-30T00:00:00.000Z'),
    },
  }
}
const june = { dateFrom: '2026-06-01', dateTo: '2026-06-30' }
const supplier = { name: 'Supplier A' }
const product = { sku: 'SKU-1', name: 'Widget', category: { name: 'Parts' } }

test('spend report: the goods value of closed units comes off with its VAT, after the order discount', async () => {
  const order = (qtyClosedShort: number) => ({
    id: 'po-1', reference: 'PO-1', supplierId: 's1', receivedAt: new Date('2026-06-10T00:00:00.000Z'), supplier,
    // two lines of 50 net each, 10% off the order, 20% VAT: subtotal 90, total 108
    totalBase: D(108), subtotalBase: D(90),
    lines: [
      { qty: D(10), qtyClosedShort: D(qtyClosedShort), totalBase: D(50), taxBase: D(10), product },
      { qty: D(5), qtyClosedShort: D(0), totalBase: D(50), taxBase: D(10), product: { category: { name: 'Other' } } },
    ],
  })
  const run = async (closed: number) => {
    const report = await getSpendReport(june, reportDeps({ purchaseOrder: { findMany: async () => [order(closed)] } }))
    return { rows: report.rows.map((row) => [row.categoryName, row.spendBase]), total: report.totals.spendBase, noted: report.notices.some((n) => /closed as never arriving/.test(n)) }
  }
  assert.deepEqual(await run(0), { rows: [['Other', '54'], ['Parts', '54']], total: '108', noted: false })
  // 2 of 10 on the 50 line: (50 + 10 VAT) x 0.9 x 2/10 = 10.80, so no VAT of the closed units is left
  assert.deepEqual(await run(2), { rows: [['Other', '54'], ['Parts', '43.2']], total: '97.2', noted: true })
  assert.deepEqual(await run(10), { rows: [['Other', '54'], ['Parts', '0']], total: '54', noted: true })
})

test('purchase price variance: quantity is what the line still stands for; a wholly closed line is no purchase and no reference', async () => {
  const line = (id: string, day: string, unit: number, qty: number, qtyClosedShort: number) => ({
    id, productId: 'p1', qty: D(qty), qtyClosedShort: D(qtyClosedShort), unitCostBase: D(unit), landedUnitCostBase: D(unit), totalBase: D(unit * qty),
    po: { id, reference: id, supplierId: 's1', poSentAt: null, receivedAt: new Date(`${day}T00:00:00.000Z`), createdAt: new Date('2026-05-01T00:00:00.000Z'), status: PurchaseOrderStatus.RECEIVED, supplier },
    product,
  })
  const lines = [line('prior', '2026-05-15', 8, 10, 0), line('nothing-came', '2026-06-05', 99, 4, 4), line('current', '2026-06-10', 10, 10, 2)]
  const report = await getPurchasePriceVarianceReport(june, reportDeps({
    purchaseOrderLine: { findMany: async () => lines },
    // The same orders, as the landed-cost read sees them: each line received as far as it still stands.
    purchaseOrder: { findMany: async () => lines.map((l) => ({ id: l.po.id, status: 'RECEIVED', lines: [{ ...l, qtyReceived: l.qty.sub(l.qtyClosedShort) }] })) },
  }))
  // 8 expected x (10 - 8); against the wholly closed line it would have been (10 - 99)
  assert.deepEqual(report.rows.map((row) => [row.referenceUnitCostBase, row.varianceTotalBase]), [['8', '16']])
})

test('spend report: a fully closed line with VAT leaves its category at zero, not below it', async () => {
  const report = await getSpendReport(june, reportDeps({ purchaseOrder: { findMany: async () => [{
    id: 'po-1', reference: 'PO-1', supplierId: 's1', receivedAt: new Date('2026-06-10T00:00:00.000Z'), supplier,
    // A 50 + 10 VAT, all closed; B 50 at 0%
    totalBase: D(110), subtotalBase: D(100),
    lines: [
      { qty: D(10), qtyClosedShort: D(10), totalBase: D(50), taxBase: D(10), product },
      { qty: D(10), qtyClosedShort: D(0), totalBase: D(50), taxBase: D(0), product: { category: { name: 'Other' } } },
    ],
  }] } }))
  assert.deepEqual(report.rows.map((row) => [row.categoryName, row.spendBase]), [['Other', '50'], ['Parts', '0']])
  assert.equal(report.totals.spendBase, '50')
})
