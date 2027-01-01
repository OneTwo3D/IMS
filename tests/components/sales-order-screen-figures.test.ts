import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { OrderCostFigures } from '../../components/sales/order-cost-figures.tsx'
import { OrderFormTotals } from '../../components/sales/order-form-totals.tsx'
import { OrderLineNotes } from '../../components/sales/order-line-notes.tsx'
import { ShortLineBadge } from '../../components/sales/short-line-badge.tsx'
import {
  allocationUnitsInShipments, freeStockByProduct, nothingLeftToShip, orderFormStockNote, shortLineStatuses, stockShortageChips,
} from '../../lib/domain/sales/allocation-shortage.ts'
import { refundableUnits, refundedUnitsOfLine, refundQtyProblem } from '../../lib/domain/sales/refund-line-refundable.ts'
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

test('short lines: units with free stock are plain Unallocated; only a stock shortage is Backorder or red', () => {
  const free = freeStockByProduct({ a: { w1: { available: 6 }, w2: { available: 4 }, q: { available: 50 } }, b: { w1: { available: 2 } } }, ['w1', 'w2'])
  assert.equal(free.get('a'), 10, 'only the warehouses that can be allocated from count')
  const statuses = shortLineStatuses([line('held', 'a', 2), line('back', 'b', 5, true), line('stop', 'c', 7)], requirements, free)
  assert.deepEqual([statuses.get('held')!.label, statuses.get('held')!.tone], ['Unallocated', 'neutral'])
  assert.deepEqual([statuses.get('back')!.label, statuses.get('back')!.tone], ['Backorder', 'warning'])
  assert.match(statuses.get('back')!.detail, /covers only 2 .*"Continue selling"/)
  assert.deepEqual([statuses.get('stop')!.label, statuses.get('stop')!.tone], ['Unallocated', 'danger'])
  assert.match(statuses.get('stop')!.detail, /No free stock\..*"Stop selling"/)
  assert.deepEqual(stockShortageChips([{ lineId: 'held', short: 2 }, { lineId: 'back', short: 5 }, { lineId: 'stop', short: 1 }], statuses), [
    { text: 'Backorder: 5 units short', tone: 'warning' },
    { text: 'Unallocated: 1 unit short', tone: 'danger' },
  ])
  const badge = renderToStaticMarkup(createElement(ShortLineBadge, { short: 2, remaining: 3, status: statuses.get('held')! }))
  assert.match(badge, /Stock is available but not allocated/)
  assert.doesNotMatch(badge, /red|destructive/)
})

test('short lines: lines share the free stock, and a kit is covered by its scarcest component', () => {
  const statuses = shortLineStatuses(
    [line('held', 'a', 8), line('kit', 'k', 3, true, true)],
    requirements,
    new Map([['a', 10], ['d', 5]]),
  )
  assert.equal(statuses.get('held')!.tone, 'neutral')
  assert.equal(statuses.get('kit')!.label, 'Backorder (component-limited)')
  assert.match(statuses.get('kit')!.detail, /covers only 1 /)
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

test('order form: a line warning and a stock shortage are written under the line', () => {
  assert.equal(orderFormStockNote({ qty: 3, available: 3, oversellAllowed: false }), null)
  assert.equal(orderFormStockNote({ qty: 10, available: 3, oversellAllowed: false }), '3 available in this warehouse, 7 short. The product is set to "Stop selling": the rest will stay Unallocated.')
  assert.match(orderFormStockNote({ qty: 2, available: -1, oversellAllowed: true })!, /^0 available .* 2 short\..*Backorder\.$/)
  const html = renderToStaticMarkup(createElement('table', null, createElement('tbody', null, createElement(OrderLineNotes, { notes: ['Rate not found', null], colSpan: 7 }))))
  assert.match(html, /Rate not found/)
  assert.equal(renderToStaticMarkup(createElement(OrderLineNotes, { notes: [null, null], colSpan: 7 })), '')
  assert.match(FORM, /<OrderLineNotes notes=\{\[line\.taxRateWarning, stockNote\]\}/)
})
