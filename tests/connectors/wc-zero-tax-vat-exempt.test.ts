import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

const rate = (id: string, name: string, value: number, type: string, countryCode: string | null = null) =>
  ({ id, name, rate: value, accountingTaxType: type, reverseCharge: false, active: true, countryCode, usedFor: 'BOTH', taxCategory: 'STANDARD', isCompound: false, reportingCategory: null, components: [] })
const DEFAULT = rate('r-uk', 'UK VAT 20%', 0.2, 'OUTPUT2', 'GB')
const HR = rate('r-hr', 'HR VAT 25%', 0.25, 'OUTPUT2', 'HR')
const ZERO = rate('r-zero', 'Zero Rated (0%)', 0, 'ZERORATEDOUTPUT')
const DUTIES = rate('r-duties', 'Taxes & Duties', 0, 'NONE')

let zeroRows = [ZERO]
let defaultRate = DEFAULT
const MAPPINGS: Record<string, unknown> = { '139': { taxRate: ZERO }, '182': { taxRate: DUTIES } }

mock.module('@/lib/db', {
  namedExports: {
    db: {
      product: { findMany: async () => [] },
      taxRate: {
        findMany: async (args?: { where?: { accountingTaxType?: string; countryCode?: unknown } }) =>
          args?.where?.accountingTaxType === 'ZERORATEDOUTPUT' ? zeroRows : typeof args?.where?.countryCode === 'string' ? (args.where.countryCode === 'hr' ? [HR] : []) : [defaultRate, HR, ...zeroRows],
        findFirst: async () => defaultRate,
      },
      shoppingTaxRateMapping: { findUnique: async (args: { where: { connector_externalTaxRateId: { externalTaxRateId: string } } }) => MAPPINGS[args.where.connector_externalTaxRateId.externalTaxRateId] ?? null },
    },
  },
})

const orderImport = () => import('@/lib/connectors/woocommerce/sync/order-import')
type Order = Parameters<Awaited<ReturnType<typeof orderImport>>['resolveWcOrderTaxResolution']>[0]

const exemptMeta = [{ id: 1, key: 'is_vat_exempt', value: 'yes' }]

/** An EU business order: goods and shipping with no tax, no tax lines, no rate ids. */
const order = (over: Record<string, unknown> = {}, country = 'HR'): Order => ({
  id: 1, number: '1001', total: '110.00', total_tax: '0.00', currency: 'EUR',
  shipping: { country }, billing: { country },
  line_items: [{ id: 1, name: 'Widget', product_id: 1, variation_id: 0, quantity: 1, subtotal: '100.00', subtotal_tax: '0', total: '100.00', total_tax: '0.00', sku: 'W', taxes: [], meta_data: [] }],
  shipping_lines: [{ id: 2, method_title: 'Post', method_id: 'x', total: '10.00', total_tax: '0.00', taxes: [] }],
  fee_lines: [],
  tax_lines: [],
  meta_data: exemptMeta,
  ...over,
}) as unknown as Order

const line = { productId: 'p1', sku: 'W', description: 'Widget', qty: 1, unitPriceForeign: 100, discountAmount: 0, taxForeign: 0, externalTaxRateId: null as number | null }

async function run(wcOrder: Order) {
  const m = await orderImport()
  const lines = [line] as never
  const resolution = await m.resolveWcOrderTaxResolution(wcOrder, lines)
  const shippingForeign = wcOrder.shipping_lines.reduce((s, l) => s + Number(l.total ?? 0), 0)
  const rec = m.reconcileWcDocumentWithOrder(wcOrder, lines, resolution, shippingForeign, 'EUR')
  return { resolution, rec }
}

test('VAT-exempt EU order with no tax: the zero rate, never the destination rate', async () => {
  zeroRows = [ZERO]
  const { resolution, rec } = await run(order())
  assert.equal(resolution.lineTaxResolved[0]?.taxRateId, 'r-zero')
  assert.equal(resolution.lineSources[0], 'vat-exempt')
  assert.equal(resolution.taxRateName, 'Zero Rated (0%)')
  assert.equal(resolution.taxRateValue, 0)
  assert.equal(resolution.accountingTaxType, 'ZERORATEDOUTPUT')
  assert.equal(rec.shippingTax.taxType, 'ZERORATEDOUTPUT')
  assert.equal(rec.unreconciledReason, null)
})

test('VAT-exempt export with no tax also takes the zero rate', async () => {
  zeroRows = [ZERO]
  const { resolution, rec } = await run(order({}, 'NO'))
  assert.equal(resolution.lineTaxResolved[0]?.taxRateId, 'r-zero')
  assert.equal(rec.unreconciledReason, null)
})

test('no tax and NOT marked VAT exempt: the existing resolution, held by the document check', async () => {
  zeroRows = [ZERO]
  for (const meta of [[], [{ id: 1, key: 'is_vat_exempt', value: 'no' }]]) {
    const { resolution, rec } = await run(order({ meta_data: meta }))
    assert.equal(resolution.lineTaxResolved[0]?.taxRateId, 'r-hr')
    assert.equal(rec.documentTotalsToTheOrder, false)
    assert.match(rec.unreconciledReason ?? '', /does not match the tax WooCommerce charged/)
  }
})

test('VAT exempt but no zero rate configured, or a UK destination: held, not guessed', async () => {
  zeroRows = []
  const none = await run(order())
  assert.match(none.rec.unreconciledReason ?? '', /no active 0% sales VAT rate/)
  zeroRows = [ZERO]
  const uk = await run(order({}, 'GB'))
  assert.match(uk.rec.unreconciledReason ?? '', /neither in the EU nor an export/)
})

test('VAT exempt UK order whose fallback rate is some other 0% rate: the tax agrees, and it is still held', async () => {
  zeroRows = [ZERO]
  defaultRate = rate('r-none', 'No VAT', 0, 'NONE', 'GB')
  try {
    const { resolution, rec } = await run(order({}, 'GB'))
    assert.equal(resolution.lineTaxResolved[0]?.taxRateValue, 0)
    assert.equal(rec.documentTaxReconciliation.reconciles, true)
    assert.equal(rec.documentTotalsToTheOrder, false)
    assert.match(rec.unreconciledReason ?? '', /neither in the EU nor an export/)
  } finally {
    defaultRate = DEFAULT
  }
})

test('VAT exempt UK order whose goods name a mapped 0% rate: that mapping decides, not held', async () => {
  zeroRows = [ZERO]
  const wc = order({ tax_lines: [{ id: 139, rate_id: 139, rate_code: '139', label: '139', compound: false, rate_percent: 0, tax_total: '0', shipping_tax_total: '0' }] }, 'GB')
  const m = await orderImport()
  const lines = [{ ...line, externalTaxRateId: 139 }] as never
  const resolution = await m.resolveWcOrderTaxResolution(wc, lines)
  assert.equal(resolution.zeroTaxUnresolved, null)
})

test('an order that did charge tax is not touched by the exempt mark', async () => {
  zeroRows = [ZERO]
  const { resolution } = await run(order({ total_tax: '25.00' }))
  assert.equal(resolution.lineTaxResolved[0]?.taxRateId, 'r-hr')
  assert.equal(resolution.zeroTaxUnresolved, null)
})

test('US zero-tax order with two 0% tax lines and an untaxed duty fee: shipping is zero-rated', async () => {
  zeroRows = [ZERO]
  const wc = order({
    currency: 'USD', meta_data: [],
    line_items: [{ id: 1, name: 'Widget', product_id: 1, variation_id: 0, quantity: 1, subtotal: '100.00', subtotal_tax: '0', total: '100.00', total_tax: '0.00', sku: 'W', taxes: [{ id: 139, total: '0', subtotal: '0' }], meta_data: [] }],
    shipping_lines: [{ id: 2, method_title: 'Post', method_id: 'x', total: '10.00', total_tax: '0.00', taxes: [{ id: 139, total: '0' }, { id: 182, total: '0' }] }],
    fee_lines: [{ id: 3, name: 'Import Duty', total: '5.00', total_tax: '0.00', tax_status: 'none', tax_class: '', taxes: [], meta_data: [] }],
    tax_lines: [139, 182].map((id) => ({ id, rate_id: id, rate_code: String(id), label: String(id), compound: false, rate_percent: 0, tax_total: '0', shipping_tax_total: '0' })),
  }, 'US')
  const m = await orderImport()
  const lines = [{ ...line, externalTaxRateId: 139 }, { ...line, productId: null, sku: '', description: 'Import Duty', unitPriceForeign: 5, forceNoTax: true, isFeeLine: true }] as never
  const resolution = await m.resolveWcOrderTaxResolution(wc, lines)
  const rec = m.reconcileWcDocumentWithOrder(wc, lines, resolution, 10, 'USD')
  assert.equal(rec.shippingTax.taxType, 'ZERORATEDOUTPUT')
  assert.equal(rec.unreconciledReason, null)
})

test('exempt EU order whose tax line maps to NONE: untaxed shipping still gets a type the poster accepts', async () => {
  zeroRows = [ZERO]
  const { resolution, rec } = await run(order({ tax_lines: [{ id: 9, rate_id: 182, rate_code: 'DUTY', label: 'Taxes & Duties', rate_percent: 0, tax_total: '0.00', shipping_tax_total: '0.00' }] }))
  assert.equal(resolution.accountingTaxType, 'ZERORATEDOUTPUT')
  assert.equal(rec.shippingTax.taxType, 'ZERORATEDOUTPUT')
  assert.equal(rec.unreconciledReason, null)
})
