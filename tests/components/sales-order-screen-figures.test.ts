import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { OrderCostFigures } from '../../components/sales/order-cost-figures.tsx'
import { OrderFormTotals, vatRowsOf } from '../../components/sales/order-form-totals.tsx'
import { OrderLineNotes } from '../../components/sales/order-line-notes.tsx'
import { ShortLineBadge } from '../../components/sales/short-line-badge.tsx'
import {
  allocationUnitsInShipments, freeStockByWarehouse, nothingLeftToShip, orderFormStockNote, shortLineStatuses, stockShortageChips,
} from '../../lib/domain/sales/allocation-shortage.ts'
import { returnedUnitsOfLine, shippedUnitsOfLine } from '../../lib/domain/sales/order-line-units.ts'
import { orderMarginPercent } from '../../lib/domain/sales/order-margin.ts'
import { refundableUnits, refundedUnitsOfLine, refundQtyProblem, refundQtyProblems } from '../../lib/domain/sales/refund-line-refundable.ts'
import { taxRateLabel } from '../../lib/tax/tax-rate-label.ts'

const DETAIL = readFileSync('app/(dashboard)/sales/[id]/so-detail-client.tsx', 'utf8')
const FORM = readFileSync('app/(dashboard)/sales/so-form.tsx', 'utf8')

const money = (n: number) => `£${n.toFixed(2)}`
/** The label and amount of each money row, in page order. */
function moneyRows(html: string): Array<[string, number]> {
  return [...html.matchAll(/<span>([^<]*(?:<!-- -->[^<]*)*)<\/span>(?:<div[^>]*>)?<span class="font-mono[^"]*">(-?)£(-?)([\d.]+)/g)]
    .map((m) => [m[1]!.replaceAll('<!-- -->', ''), Number(m[4]) * (m[2] || m[3] ? -1 : 1)])
}

const totals = { money, subtotal: 116.4, lineDiscounts: 3, orderDiscount: 0, orderDiscountInput: null, shipping: 4.95, fees: 0, total: 118.35 }

test('order form totals: the rows above Total add up to it, and each discount is listed once', () => {
  const html = renderToStaticMarkup(createElement(OrderFormTotals, { ...totals, pricesIncludeVat: true, vatRows: [{ rate: 0.2, amount: 19.73 }] }))
  const rows = moneyRows(html)
  const totalAt = rows.findIndex(([label]) => label === 'Total')
  assert.deepEqual(rows.slice(0, totalAt), [['Subtotal', 116.4], ['Line discounts', -3], ['Shipping', 4.95]])
  assert.equal(Number(rows.slice(0, totalAt).reduce((s, [, v]) => s + v, 0).toFixed(2)), rows[totalAt]![1])
  assert.deepEqual(rows.slice(totalAt + 1), [['of which VAT @ 20%', 19.73]], 'VAT inside the prices is not added again')
  assert.doesNotMatch(html, /Total Discount/)
})

test('order form totals: with prices without VAT the VAT is a row above Total', () => {
  const html = renderToStaticMarkup(createElement(OrderFormTotals, { ...totals, pricesIncludeVat: false, orderDiscount: 10, vatRows: [{ rate: 0.2, amount: 21.67 }], total: 130.02 }))
  const labels = [...html.matchAll(/<span>(?:Subtotal|Line|Order|Shipping|VAT|Total)[^<]*(?:<!-- -->[^<]*)*<\/span>/g)].map((m) => m[0].replace(/<[^>]*>|<!-- -->/g, ''))
  assert.deepEqual(labels, ['Subtotal (net)', 'Line discounts', 'Order Discount', 'Shipping', 'VAT @ 20%', 'Total'])
})

test('the order form feeds the totals with the subtotal before discounts', () => {
  assert.match(FORM, /const linesBeforeAnyDiscount = lines\.reduce\(\(s, l\) => s \+ l\.qty \* l\.unitPrice, 0\)/)
  assert.match(FORM, /<OrderFormTotals[\s\S]{0,200}subtotal=\{linesBeforeAnyDiscount\}/)
  assert.doesNotMatch(FORM, /Total Discount/)
})

test('order page: no margin while part of the order is still to send', () => {
  const partly = renderToStaticMarkup(createElement(OrderCostFigures, { cogsText: '£16.00', marginPercent: 85.8, partlyShipped: true }))
  assert.match(partly, /COGS \(shipped units only\)/)
  assert.doesNotMatch(partly, /85\.8/)
  assert.match(partly, /shown once every unit has shipped/)
  const done = renderToStaticMarkup(createElement(OrderCostFigures, { cogsText: '£32.00', marginPercent: 71.6, partlyShipped: false }))
  assert.match(done, /71\.6%/)
  assert.doesNotMatch(done, /shipped units only/)
  assert.match(DETAIL, /<OrderCostFigures [^\n]*partlyShipped=\{so\.partlyShipped === true\}/)
  assert.match(DETAIL, /cogs > 0 && !costIncomplete \? `\$\{marginPct/)
})

const requirements = new Map([
  ['held', [{ productId: 'a', factor: 1 }]],
  ['back', [{ productId: 'b', factor: 1 }]],
  ['stop', [{ productId: 'c', factor: 1 }]],
  ['kit', [{ productId: 'a', factor: 2 }, { productId: 'd', factor: 1 }]],
])
const line = (lineId: string, productId: string, short: number, oversellAllowed = false, isKit = false) => ({ lineId, productId, short, oversellAllowed, isKit })

/** One warehouse's free stock, by product. */
const stock = (byProduct: Record<string, number>) => new Map(Object.entries(byProduct))

test('short lines: units with free stock are plain Unallocated; only a stock shortage is Backorder or red', () => {
  const free = freeStockByWarehouse({ a: { w1: { available: 6 }, w2: { available: 4 }, q: { available: 50 } }, b: { w1: { available: 2 } } }, ['w1', 'w2'])
  assert.deepEqual([...free.keys()], ['w1', 'w2'], 'only the warehouses that can be allocated from count')
  const statuses = shortLineStatuses([line('held', 'a', 8), line('back', 'b', 5, true), line('stop', 'c', 7)], requirements, free)
  assert.deepEqual([statuses.get('held')!.label, statuses.get('held')!.tone], ['Unallocated', 'neutral'], 'a line may take units from two warehouses')
  assert.deepEqual([statuses.get('back')!.label, statuses.get('back')!.tone], ['Backorder', 'warning'])
  assert.match(statuses.get('back')!.detail, /covers only 2 .*"Continue selling"/)
  assert.deepEqual([statuses.get('stop')!.label, statuses.get('stop')!.tone], ['Unallocated', 'danger'])
  assert.match(statuses.get('stop')!.detail, /No free stock\..*"Stop selling"/)
  // Short 5 with 2 free is 3 units no free stock can cover.
  assert.deepEqual(stockShortageChips([{ lineId: 'held', short: 8 }, { lineId: 'back', short: 5 }, { lineId: 'stop', short: 1 }], statuses), [
    { text: 'Backorder: 3 units short', tone: 'warning' },
    { text: 'Unallocated: 1 unit short', tone: 'danger' },
  ])
  const badge = renderToStaticMarkup(createElement(ShortLineBadge, { short: 2, remaining: 3, status: statuses.get('held')! }))
  assert.match(badge, /Stock is available but not allocated/)
  assert.doesNotMatch(badge, /red|destructive/)
})

test('short lines: lines of one product share the free stock and the chip counts it once', () => {
  const short = [line('held', 'a', 4, true), { ...line('again', 'a', 4, true), lineId: 'again' }]
  const statuses = shortLineStatuses(short, new Map(), new Map([['w1', stock({ a: 5 })]]))
  assert.equal(statuses.get('held')!.tone, 'neutral')
  assert.equal(statuses.get('again')!.coverable, 1)
  assert.deepEqual(stockShortageChips(short, statuses), [{ text: 'Backorder: 3 units short', tone: 'warning' }])
})

test('short lines: a kit needs all its components in one warehouse', () => {
  const kit = [line('kit', 'k', 1, true, true)]
  const apart = shortLineStatuses(kit, requirements, new Map([['w1', stock({ a: 2 })], ['w2', stock({ d: 1 })]]))
  assert.equal(apart.get('kit')!.label, 'Backorder (component-limited)', 'components in different warehouses do not make a kit')
  assert.match(apart.get('kit')!.detail, /No free stock\./)
  const together = shortLineStatuses(kit, requirements, new Map([['w1', stock({ a: 2 })], ['w2', stock({ a: 2, d: 1 })]]))
  assert.equal(together.get('kit')!.tone, 'neutral')
})

test('allocation rows already on a shipment cannot be shipped again', () => {
  const allocations = [{ id: 'al1', lineId: 'l1', productId: 'a', warehouseId: 'w1', qty: 1 }]
  const shipment = (status: string) => ({ status, warehouseId: 'w1', lines: [{ lineId: 'l1', productId: 'a', qty: 1 }] })
  assert.equal(nothingLeftToShip(allocations, [shipment('PENDING')]), false)
  assert.equal(nothingLeftToShip(allocations, [shipment('SHIPPED')]), true)
  assert.equal(allocationUnitsInShipments(allocations, [shipment('PICKING')]).get('al1'), 1)
  assert.equal(nothingLeftToShip([...allocations, { id: 'al2', lineId: 'l2', productId: 'a', warehouseId: 'w1', qty: 2 }], [shipment('SHIPPED')]), false)
  assert.match(DETAIL, /disabled=\{isPending \|\| awaitingPayment \|\| nothingToShip\}/)
})

test('refund dialog: a quantity above what is still refundable is named and blocks Confirm', () => {
  const refunds = [{ lines: [{ salesOrderLineId: 'l1', qty: 1 }, { salesOrderLineId: 'l2', qty: 5 }] }, { lines: [{ salesOrderLineId: 'l1', qty: 0, paidUnits: 1 }] }]
  assert.equal(refundedUnitsOfLine('l1', refunds), 2, 'earlier refunded units and units a return case paid back')
  const room = refundableUnits(3, refundedUnitsOfLine('l1', refunds))
  assert.equal(room, 1)
  assert.equal(refundQtyProblem(1, room, 'Widget A'), null)
  assert.equal(refundQtyProblem(5, room, 'Widget A'), 'Refund qty 5 for "Widget A" exceeds the 1 still refundable on that line.')
  assert.match(refundQtyProblem(-1, room, 'Widget A')!, /cannot be negative/)
  assert.match(DETAIL, /max=\{refundRoom\.get\(l\.id\)\}/)
  assert.match(DETAIL, /disabled=\{isPending \|\| qtyProblems\.size > 0\}/)
  assert.match(DETAIL, /if \(firstProblem\) \{ setError\(firstProblem\); return \}/)
})

test('VAT names state the percentage once', () => {
  assert.equal(taxRateLabel('UK Standard Rate (20%)', 0.2), 'UK Standard Rate (20%)')
  assert.equal(taxRateLabel('Standard', 0.2), 'Standard (20%)')
  assert.equal(taxRateLabel('Reduced 5%', 0.05), 'Reduced 5%')
  assert.equal(taxRateLabel('Rate 15%', 0.05), 'Rate 15% (5%)')
  assert.equal(taxRateLabel('Finland', 0.255), 'Finland (25.5%)')
  assert.doesNotMatch(FORM, /\(t\.rate \* 100\)\.toFixed/)
})

const note = (qty: number, byWarehouse: Record<string, number>, oversellAllowed = false, allocatable = ['w1', 'w2']) => orderFormStockNote({
  productType: 'SIMPLE',
  qty,
  warehouseId: 'w1',
  stockByWarehouse: Object.fromEntries(Object.entries(byWarehouse).map(([id, available]) => [id, { available }])),
  allocatableWarehouseIds: allocatable,
  oversellAllowed,
})

test('order form: a shortage is stated only when all warehouses that can fill the order are short together', () => {
  assert.equal(note(3, { w1: 3 }), null)
  assert.equal(note(10, { w1: 3 }), '3 available in this warehouse, 7 short. The product is set to "Stop selling": the rest will stay Unallocated.')
  assert.equal(note(10, { w1: 3, w2: 7 }), '3 available in this warehouse. The rest can be allocated from another warehouse.')
  assert.equal(note(10, { w1: 3, w2: 5, q: 50 }), '3 available in this warehouse. 8 available in all warehouses that can fill this order: 2 short. The product is set to "Stop selling": the rest will stay Unallocated.')
  assert.equal(note(2, { w1: 9, w2: 4 }, false, ['w2']), 'This warehouse is not used for allocation. The rest can be allocated from another warehouse.')
  assert.match(note(2, { w1: -1 }, true)!, /^0 available .* 2 short\..*Backorder\.$/)
})

test('order form: a line warning and a stock shortage are written under the line', () => {
  const html = renderToStaticMarkup(createElement(OrderLineNotes, { notes: ['Rate not found', null] }))
  assert.doesNotMatch(html, /<tr/, 'no extra table row: a line stays one row')
  assert.match(html, /Rate not found/)
  assert.equal(renderToStaticMarkup(createElement(OrderLineNotes, { notes: [null, null] })), '')
  assert.match(FORM, /<OrderLineNotes notes=\{\[line\.taxRateWarning, stockNote\]\}/)
})

test('refund dialog: no quantity error once the refund is recorded and the dialog stays open', () => {
  const lines = [{ id: 'l1', qty: 2, qtyRefund: 2, description: 'Widget A' }]
  const refunds = [{ lines: [{ salesOrderLineId: 'l1', qty: 2 }] }]
  assert.equal(refundQtyProblems({ recorded: false, lines, refunds }).size, 1)
  assert.equal(refundQtyProblems({ recorded: true, lines, refunds }).size, 0)
  assert.match(DETAIL, /refundQtyProblems\(\{ recorded: Boolean\(warning\),/)
})

test('order form: a negative VAT total is still written as a row, so the rows add up', () => {
  const vatRows = vatRowsOf(new Map([[0.05, 0.001], [0.2, -4]]))
  assert.deepEqual(vatRows, [{ rate: 0.2, amount: -4 }])
  const html = renderToStaticMarkup(createElement(OrderFormTotals, { ...totals, subtotal: -20, lineDiscounts: 0, shipping: 0, pricesIncludeVat: false, vatRows, total: -24 }))
  assert.deepEqual(moneyRows(html), [['Subtotal (net)', -20], ['VAT @ 20%', -4], ['Total', -24]])
  assert.match(FORM, /const vatRows = vatRowsOf\(vatByRate\)\n/)
})

const goodsLine = (totalBase: number, extra: Partial<{ productId: string | null; sku: string | null; externalLineItemId: number | null; wclcFeeKind: string | null; giftCard: boolean }> = {}) =>
  ({ totalBase, productId: 'p', sku: 'SKU', externalLineItemId: null, wclcFeeKind: null, giftCard: false, ...extra })

test('order margin: on goods excluding VAT, without shipping or duty and fee charges', () => {
  const order = { totalBase: 150, taxBase: 25, shippingBase: 10, storeCreditForeign: 0, storeCreditAssessment: null, fxRateToBase: 1, lines: [goodsLine(100), goodsLine(15, { productId: null, sku: null })] }
  assert.equal(orderMarginPercent(order, 40), 60)
  assert.equal(orderMarginPercent(order, null), null)
  assert.equal(orderMarginPercent({ ...order, totalBase: 50 }, 40), null, 'no goods revenue, no percentage')
})

test('order lines: Shipped from the shipments, Returned per order line', () => {
  assert.equal(shippedUnitsOfLine({ coveredByShipments: 2, anyShippedShipment: true, orderStatus: 'ALLOCATED', ordered: 5 }), 2)
  assert.equal(shippedUnitsOfLine({ coveredByShipments: 0, anyShippedShipment: true, orderStatus: 'SHIPPED', ordered: 5 }), 0)
  assert.equal(shippedUnitsOfLine({ coveredByShipments: 0, anyShippedShipment: false, orderStatus: 'COMPLETED', ordered: 5 }), 5)
  assert.equal(shippedUnitsOfLine({ coveredByShipments: 0, anyShippedShipment: false, orderStatus: 'PROCESSING', ordered: 5 }), 0)
  const orderLines = [{ id: 'l1', productId: 'a' }, { id: 'l2', productId: 'a' }, { id: 'l3', productId: 'b' }]
  const refunds = [{ lines: [{ salesOrderLineId: 'l1', productId: 'a', qty: 2 }, { salesOrderLineId: null, productId: 'a', qty: 7 }, { salesOrderLineId: null, productId: 'b', qty: 1 }] }]
  assert.deepEqual(orderLines.map((orderLine) => returnedUnitsOfLine(orderLine, orderLines, refunds)), [2, 0, 1])
  assert.match(DETAIL, /const shipped = shippedUnitsOfLine\(/)
  assert.match(DETAIL, /const returned = returnedUnitsOfLine\(line, so\.lines, so\.refunds \?\? \[\]\)/)
})

test('free stock on the order screens comes from the warehouses the server says the allocator uses', () => {
  assert.match(DETAIL, /freeStockByWarehouse\(stockLevels, allocatableWarehouseIds\)/)
  assert.match(readFileSync('app/(dashboard)/sales/[id]/page.tsx', 'utf8'), /getAllocatableWarehouseIds\(id\),/)
  assert.match(readFileSync('app/(dashboard)/sales/page.tsx', 'utf8'), /getAllocatableWarehouseIds\(\),/)
  assert.match(readFileSync('lib/domain/sales/allocation-service.ts', 'utf8'), /where: allocatableWarehouseWhere\(\{ isShoppingOrder,|\.\.\.allocatableWarehouseWhere\(\{ isShoppingOrder,/)
})

test('order form: a kit is counted as the whole kits each warehouse can build, and nothing is said without that figure', () => {
  const kit = (qty: number, stockByWarehouse: Record<string, { available: number }> | undefined) =>
    orderFormStockNote({ productType: 'KIT', qty, warehouseId: 'w1', stockByWarehouse, allocatableWarehouseIds: ['w1', 'w2'], oversellAllowed: true })
  const built = { w1: { available: 1 }, w2: { available: 2 }, shopless: { available: 9 } }
  assert.equal(kit(3, built), '1 available in this warehouse. The rest can be allocated from another warehouse.')
  assert.equal(kit(5, built), '1 available in this warehouse. 3 available in all warehouses that can fill this order: 2 short. The product is set to "Continue selling": the rest will be Backorder.')
  assert.equal(kit(5, undefined), null)
  assert.equal(orderFormStockNote({ productType: 'NON_INVENTORY', qty: 5, warehouseId: 'w1', stockByWarehouse: {}, allocatableWarehouseIds: ['w1'], oversellAllowed: true }), null)
  // The form asks for every line with a product: kits are not filtered out before the note.
  assert.match(FORM, /const stockNote = warehouseId && !editingConfirmed && product\n/)
  assert.match(FORM, /orderFormStockNote\(\{ productType: product\.type, [^\n]*stockByWarehouse: stockLevels\[line\.productId\],/)
})
