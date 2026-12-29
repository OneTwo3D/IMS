import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * A WooCommerce item or fee line can name several tax rates. The money check reads every one of them, so the importer must look every one of them
 * up: a mapped rate that is only the SECOND entry was reported as having no mapping. The extra lookups feed the check and nothing else.
 */

// Rate 112 is UK VAT at 20%, 182 is "Taxes & Duties" at 0%, 500 is a second 20% rate that sorts higher than 112, 600 is mapped to a retired rate.
const rate = (id: string, name: string, value: number, type: string, active = true) => ({ taxRate: { id, name, rate: value, accountingTaxType: type, reverseCharge: false, active } })
const MAPPINGS: Record<string, ReturnType<typeof rate>> = {
  '112': rate('r-uk', 'UK VAT', 0.2, 'OUTPUT2'),
  '182': rate('r-duties', 'Taxes & Duties', 0, 'NONE'),
  '277': rate('r-de', 'DE VAT', 0.19, 'DE_VAT'),
  '500': rate('r-high', 'Other Rate', 0.25, 'OTHER'),
  '600': rate('r-old', 'Retired', 0, 'NONE', false),
}

const logged: string[] = []
mock.module('@/lib/activity-log', { namedExports: { logActivity: async (entry: { action: string }) => { logged.push(entry.action) } } })
mock.module('@/lib/db', {
  namedExports: {
    db: {
      product: { findMany: async () => [] },
      taxRate: { findMany: async () => [], findFirst: async () => ({ id: 'r-default', name: 'Default', rate: 0.2, accountingTaxType: 'OUTPUT2', reverseCharge: false }) },
      shoppingTaxRateMapping: { findUnique: async (args: { where: { connector_externalTaxRateId: { externalTaxRateId: string } } }) => MAPPINGS[args.where.connector_externalTaxRateId.externalTaxRateId] ?? null },
    },
  },
})

const orderImport = () => import('@/lib/connectors/woocommerce/sync/order-import')
type Order = Parameters<Awaited<ReturnType<typeof orderImport>>['resolveWcOrderTaxResolution']>[0]

type Tax = { id: number; total: string }
const tax = (id: number, total = '0'): Tax => ({ id, total })
const item = (taxes: Tax[], total = '50.00', totalTax = '10.00') => ({ id: 1, name: 'Sprocket', product_id: 1, variation_id: 0, quantity: 1, subtotal: total, subtotal_tax: totalTax, total, total_tax: totalTax, sku: 'SPR', taxes: taxes.map((t) => ({ ...t, subtotal: t.total })), meta_data: [] })
const taxLine = (rate_id: number, tax_total: string, shipping_tax_total = '0') => ({ id: rate_id, rate_code: 'X', rate_id, label: 'X', compound: false, rate_percent: 0, tax_total, shipping_tax_total })

const order = (over: Record<string, unknown> = {}): Order => ({
  id: 1, number: '2001', total: '60.00', total_tax: '10.00', currency: 'GBP',
  shipping: { country: 'GB' }, billing: { country: 'GB' },
  line_items: [item([tax(112, '10.00'), tax(182)])],
  shipping_lines: [{ id: 2, method_title: 'Free', method_id: 'free_shipping', total: '0.00', total_tax: '0', taxes: [] }],
  fee_lines: [],
  tax_lines: [taxLine(112, '10.00')],
  meta_data: [],
  ...over,
}) as unknown as Order

const line = (over: Record<string, unknown> = {}) => ({ productId: 'p1', sku: 'SPR', description: 'Sprocket', qty: 1, unitPriceForeign: 50, discountAmount: 0, taxForeign: 10, externalTaxRateId: 112 as number | null, ...over })

async function run(wcOrder: Order, lines = [line()]) {
  const { resolveWcOrderTaxResolution, reconcileWcDocumentWithOrder } = await orderImport()
  logged.length = 0
  const resolution = await resolveWcOrderTaxResolution(wcOrder, lines as never)
  const shippingForeign = wcOrder.shipping_lines.reduce((s, l) => s + Number(l.total ?? 0), 0)
  return { resolution, reconciled: reconcileWcDocumentWithOrder(wcOrder, lines as never, resolution, shippingForeign, wcOrder.currency), logged: [...logged] }
}

test('UK order with free shipping: a mapped 0% rate that is only the second rate on an item line is not reported as unmapped', async () => {
  const { resolution, reconciled } = await run(order())
  assert.equal(reconciled.unreconciledReason, null)
  assert.equal(reconciled.documentTotalsToTheOrder, true)
  assert.equal(resolution.orderDefaultTaxRateId, 'r-uk')
  assert.deepEqual(resolution.lineSources, ['woo-rate'])
  assert.deepEqual([...resolution.wcResolvedById.keys()], [112], 'the map that prices the document holds what it held before')
})

test('the same order with paid shipping naming both rates is unchanged: it passed before and passes the same way', async () => {
  const wc = order({
    total: '72.00', total_tax: '12.00',
    shipping_lines: [{ id: 2, method_title: 'Courier', method_id: 'flat_rate', total: '10.00', total_tax: '2.00', taxes: [tax(112, '2.00'), tax(182)] }],
    tax_lines: [taxLine(112, '10.00', '2.00')],
  })
  const { resolution, reconciled } = await run(wc)
  assert.equal(reconciled.unreconciledReason, null)
  assert.deepEqual([reconciled.shippingTax.taxType, reconciled.shippingTax.taxRateId, reconciled.shippingTax.rateValue], ['OUTPUT2', 'r-uk', 0.2])
  assert.deepEqual([...resolution.wcResolvedById.keys()], [112, 182])
  assert.deepEqual(resolution.lineTaxResolved.map((r) => r.taxRateId), ['r-uk'])
})

test('with no tax_lines, an extra item rate that sorts higher does not become the order default', async () => {
  const wc = order({ line_items: [item([tax(112, '10.00'), tax(500)])], tax_lines: [] })
  const { resolution, reconciled } = await run(wc)
  assert.equal(resolution.orderDefaultTaxRateId, 'r-uk')
  assert.equal(resolution.taxRateValue, 0.2)
  assert.equal(reconciled.unreconciledReason, null)
})

test('an extra item rate is not offered to untaxed shipping', async () => {
  const wc = order({ total: '70.00', line_items: [item([tax(112, '10.00'), tax(182)])], shipping_lines: [{ id: 2, method_title: 'Courier', method_id: 'flat_rate', total: '10.00', total_tax: '0', taxes: [] }] })
  const { resolution, reconciled } = await run(wc)
  assert.deepEqual(resolution.namedZeroRates, [])
  assert.equal(reconciled.shippingTax.resolved, false, 'as before: the second rate does not stand in for the shipping')
})

test('a second rate that moved money and is unmapped is still refused', async () => {
  const wc = order({ line_items: [item([tax(112, '10.00'), tax(999)])] })
  const { reconciled } = await run(wc)
  assert.match(reconciled.rateMoneyRefusal ?? '', /tax rate 999 \(on line item "Sprocket"\) has no mapping/)
  assert.doesNotMatch(reconciled.rateMoneyRefusal ?? '', /182|112/)
})

test('a second rate mapped to an inactive IMS rate is refused as inactive, not as unmapped', async () => {
  const wc = order({ line_items: [item([tax(112, '10.00'), tax(600)])] })
  const { reconciled } = await run(wc)
  assert.match(reconciled.rateMoneyRefusal ?? '', /tax rate 600 .*"Retired", which is INACTIVE/)
})

test('looking up a second rate logs no substitution, whether it moved money or not', async () => {
  const moved = await run(order({ line_items: [item([tax(112, '10.00'), tax(999)])] }))
  assert.deepEqual(moved.logged, [])
  const idle = await run(order({ line_items: [item([tax(112, '0'), tax(998)], '0.00', '0')], total: '0.00', total_tax: '0', tax_lines: [] }), [line({ unitPriceForeign: 0, taxForeign: 0 })])
  assert.deepEqual(idle.logged, [])
  assert.equal(idle.reconciled.rateMoneyRefusal, null)
})

test('a second rate on a fee line only is looked up too', async () => {
  const wc = order({ total: '66.00', total_tax: '11.00', fee_lines: [{ id: 4, name: 'Handling', total: '5.00', total_tax: '1.00', taxes: [tax(112, '1.00'), tax(182)] }], tax_lines: [taxLine(112, '11.00')] })
  const { reconciled } = await run(wc, [line(), line({ sku: 'F', unitPriceForeign: 5, taxForeign: 1, isFeeLine: true })])
  assert.equal(reconciled.unreconciledReason, null)
})

test('EU order: a goods line taxed VAT plus the 0% duties rate is not reported as unmapped', async () => {
  const wc = order({
    currency: 'EUR', total: '59.50', total_tax: '9.50', shipping: { country: 'DE' }, billing: { country: 'DE' },
    line_items: [item([tax(277, '9.50'), tax(182)], '50.00', '9.50')], tax_lines: [taxLine(277, '9.50')],
  })
  const { reconciled } = await run(wc, [line({ externalTaxRateId: 277, taxForeign: 9.5 })])
  assert.equal(reconciled.unreconciledReason, null)
})
