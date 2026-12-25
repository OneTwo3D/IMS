import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

// WooCommerce rate 182 "Taxes & Duties" is mapped to the IMS rate of the same name: 0%, accounting type NONE.
const MAPPING_182 = { taxRate: { id: 'r-duties', name: 'Taxes & Duties', rate: 0, accountingTaxType: 'NONE', reverseCharge: false, active: true } }

const MAPPINGS: Record<string, typeof MAPPING_182> = {
  '182': MAPPING_182,
  '5': { taxRate: { id: 'r-std', name: 'Standard', rate: 0.2, accountingTaxType: 'OUTPUT2', reverseCharge: false, active: true } },
  '10': { taxRate: { id: 'r-exempt', name: 'Exempt', rate: 0, accountingTaxType: 'EXEMPTOUTPUT', reverseCharge: false, active: true } },
  '9': { taxRate: { id: 'r-zero', name: 'Zero Rated (0%)', rate: 0, accountingTaxType: 'ZERORATEDOUTPUT', reverseCharge: false, active: true } },
}

/** The rows the importer reads for the export zero rate. */
let exportRows: Array<Record<string, unknown>> = []
const exportRow = (id: string) => ({ id, rate: 0, accountingTaxType: 'ZERORATEDOUTPUT', reverseCharge: false, active: true, countryCode: null })

mock.module('@/lib/db', {
  namedExports: {
    db: {
      product: { findMany: async () => [] },
      taxRate: { findMany: async (args?: { where?: { accountingTaxType?: string } }) => args?.where?.accountingTaxType === 'ZERORATEDOUTPUT' ? exportRows : [], findFirst: async () => null },
      shoppingTaxRateMapping: { findUnique: async (args: { where: { connector_externalTaxRateId: { externalTaxRateId: string } } }) => MAPPINGS[args.where.connector_externalTaxRateId.externalTaxRateId] ?? null },
    },
  },
})

const orderImport = () => import('@/lib/connectors/woocommerce/sync/order-import')

type Order = Parameters<Awaited<ReturnType<typeof orderImport>>['resolveWcOrderTaxResolution']>[0]

const order = (over: Record<string, unknown> = {}): Order => ({
  id: 1, number: '1001', total: '100.00', total_tax: '0.00', currency: 'EUR',
  shipping: { country: 'DE' }, billing: { country: 'DE' },
  line_items: [{ id: 1, name: 'Widget', product_id: 1, variation_id: 0, quantity: 1, subtotal: '100.00', subtotal_tax: '0', total: '100.00', total_tax: '0', sku: 'W', taxes: [{ id: 182, total: '0', subtotal: '0' }], meta_data: [] }],
  shipping_lines: [],
  fee_lines: [],
  tax_lines: [{ id: 9, rate_code: 'TD', rate_id: 182, label: 'Taxes & Duties', compound: false, rate_percent: 0, tax_total: '0', shipping_tax_total: '0' }],
  meta_data: [],
  ...over,
}) as unknown as Order

const mappedLine = { productId: 'p1', sku: 'W', description: 'Widget', qty: 1, unitPriceForeign: 100, discountAmount: 0, taxForeign: 0, externalTaxRateId: 182 as number | null }

async function reconcile(wcOrder: Order, lines = [mappedLine]) {
  const { resolveWcOrderTaxResolution, reconcileWcDocumentWithOrder } = await orderImport()
  const resolution = await resolveWcOrderTaxResolution(wcOrder, lines as never)
  const shippingForeign = wcOrder.shipping_lines.reduce((s, l) => s + Number(l.total ?? 0), 0)
  return reconcileWcDocumentWithOrder(wcOrder, lines as never, resolution, shippingForeign, 'EUR')
}

test('a 0% rate named on the goods lines and mapped to a NONE rate does not hold the invoice', async () => {
  const r = await reconcile(order())
  assert.equal(r.unreconciledReason, null)
  assert.equal(r.documentTotalsToTheOrder, true)
})

test('the same order with taxed shipping that names the 0% rate as well still reconciles', async () => {
  const wc = order({ shipping_lines: [{ id: 2, method_title: 'DHL', method_id: 'x', total: '10.00', total_tax: '0', taxes: [{ id: 182, total: '0' }] }] })
  const r = await reconcile(wc)
  assert.equal(r.unreconciledReason, null)
})

test('an UNMAPPED rate on the goods lines is still held', async () => {
  const wc = order({ tax_lines: [{ id: 9, rate_code: 'X', rate_id: 999, label: 'X', compound: false, rate_percent: 0, tax_total: '0', shipping_tax_total: '0' }] })
  wc.line_items[0].taxes = [{ id: 999, total: '0', subtotal: '0' }]
  const r = await reconcile(wc, [{ ...mappedLine, externalTaxRateId: 999 }])
  assert.notEqual(r.unreconciledReason, null)
})

test('a real tax amount that the 0% rate does not reproduce is still held', async () => {
  const wc = order({ total_tax: '20.00' })
  wc.line_items[0].total_tax = '20.00'
  const r = await reconcile(wc, [{ ...mappedLine, taxForeign: 20 }])
  assert.notEqual(r.unreconciledReason, null)
})

const tl = (rate_id: number, tax_total = '0') => ({ id: 9, rate_code: 'X', rate_id, label: 'X', compound: false, rate_percent: 0, tax_total, shipping_tax_total: '0' })
const goods = (id: number, taxId: number, total: string, tax: string) => ({ id, name: `W${id}`, product_id: id, variation_id: 0, quantity: 1, subtotal: total, subtotal_tax: tax, total, total_tax: tax, sku: `W${id}`, taxes: [{ id: taxId, total: tax, subtotal: tax }], meta_data: [] })
const ship = (taxes: Array<{ id: number; total: string }>) => [{ id: 2, method_title: 'Post', method_id: 'x', total: '10.00', total_tax: '0', taxes }]
const mixedLines = [{ ...mappedLine, sku: 'A', externalTaxRateId: 5, taxForeign: 20 }, { ...mappedLine, sku: 'B', externalTaxRateId: 182 }]
const mixed = (shipping_lines: unknown) => order({ line_items: [goods(1, 5, '100.00', '20.00'), goods(2, 182, '100.00', '0')], shipping_lines, tax_lines: [tl(5, '20.00'), tl(182)] })

test('mixed order: goods on a NONE rate (182) leave untaxed unnamed shipping held, because the poster refuses NONE on shipping', async () => {
  const r = await reconcile(mixed(ship([])), mixedLines)
  assert.notEqual(r.unreconciledReason, null)
  assert.equal(r.shippingTax.resolved, false)
})

test('mixed order: goods on a ZERORATEDOUTPUT rate resolve untaxed unnamed shipping, and the poster check accepts the document', async () => {
  const { findSalesDocumentTaxTypeProblems } = await import('@/lib/domain/accounting/sales-document-tax-types')
  const wc = order({ line_items: [goods(1, 5, '100.00', '20.00'), goods(2, 9, '100.00', '0')], shipping_lines: ship([]), tax_lines: [tl(5, '20.00'), tl(9)] })
  const r = await reconcile(wc, [mixedLines[0], { ...mappedLine, sku: 'B', externalTaxRateId: 9 }])
  assert.equal(r.unreconciledReason, null)
  assert.equal(r.shippingTax.taxType, 'ZERORATEDOUTPUT')
  assert.deepEqual(findSalesDocumentTaxTypeProblems({ lines: [], shippingAmount: 10, shippingAccountCode: '200', shippingTaxType: r.shippingTax.taxType ?? undefined }), [])
})

test('mixed order: taxed shipping is untouched, and an untaxed shipping line that names its own rate keeps it', async () => {
  const taxed = order({ line_items: [goods(1, 5, '100.00', '20.00'), goods(2, 182, '100.00', '0')], shipping_lines: [{ id: 2, method_title: 'Post', method_id: 'x', total: '10.00', total_tax: '2.00', taxes: [{ id: 5, total: '2.00' }] }], tax_lines: [{ ...tl(5, '22.00') }, tl(182)] })
  assert.equal((await reconcile(taxed, mixedLines)).unreconciledReason, null)
  const named = await reconcile(mixed(ship([{ id: 9, total: '0' }])), mixedLines)
  assert.equal(named.shippingTax.taxType, 'ZERORATEDOUTPUT')
})

test('mixed order: two DIFFERENT 0% types on the goods stay ambiguous (held)', async () => {
  const wc = order({ line_items: [goods(1, 5, '100.00', '20.00'), goods(2, 182, '100.00', '0'), goods(3, 9, '100.00', '0')], shipping_lines: ship([]), tax_lines: [tl(5, '20.00'), tl(182), tl(9)] })
  const r = await reconcile(wc, [...mixedLines, { ...mappedLine, sku: 'C', externalTaxRateId: 9 }])
  assert.notEqual(r.unreconciledReason, null)
})

test('mixed order: no 0% rate named on the goods, untaxed shipping is still held', async () => {
  const wc = order({ line_items: [goods(1, 5, '100.00', '20.00')], shipping_lines: ship([]), tax_lines: [tl(5, '20.00')] })
  const r = await reconcile(wc, [mixedLines[0]])
  assert.notEqual(r.unreconciledReason, null)
})

test('export order: untaxed unnamed shipping uses the export Zero Rated rate, not the goods-named NONE rate', async () => {
  const { resolveWcShippingTaxRate } = await orderImport()
  const NONE = { taxRateId: 'r-duties', accountingTaxType: 'NONE', taxRateValue: 0, source: 'mapped' as const }
  const STD = { taxRateId: 'r-std', accountingTaxType: 'OUTPUT2', taxRateValue: 0.2, source: 'mapped' as const }
  const ZERO = { taxRateId: 'r-zero', accountingTaxType: 'ZERORATEDOUTPUT', taxRateValue: 0, source: 'mapped' as const }
  const base = { shippingLines: [{ total_tax: '0.00', taxes: [] }], shippingNetForeign: 10, rateById: new Map(), orderDefault: STD, namedZeroRates: [NONE], currency: 'USD' }
  assert.equal(resolveWcShippingTaxRate({ ...base, exportZeroRate: ZERO }).taxType, 'ZERORATEDOUTPUT')
  const ZERO_GOODS = { ...ZERO, taxRateId: 'r-zero-goods' }
  assert.equal(resolveWcShippingTaxRate({ ...base, namedZeroRates: [ZERO_GOODS] }).taxType, 'ZERORATEDOUTPUT')
  const none = resolveWcShippingTaxRate(base)
  assert.equal(none.resolved, false, 'NONE is refused by the poster on shipping, so it is not adopted')
})

test('an UNMAPPED rate named on the shipping line stays unresolved (no goods-named fallback)', async () => {
  const r = await reconcile(mixed(ship([{ id: 777, total: '0' }])), mixedLines)
  assert.notEqual(r.unreconciledReason, null)
})

test('a fee line on the 0% rate does not count as a goods-named rate', async () => {
  const wc = order({ line_items: [goods(1, 5, '100.00', '20.00')], fee_lines: [{ id: 4, name: 'Duty', total: '5.00', total_tax: '0', taxes: [{ id: 182, total: '0' }] }], shipping_lines: ship([]), tax_lines: [tl(5, '20.00'), tl(182)] })
  const r = await reconcile(wc, [mixedLines[0], { ...mappedLine, sku: 'F', unitPriceForeign: 5, externalTaxRateId: 182, isFeeLine: true } as never])
  assert.notEqual(r.unreconciledReason, null)
})

test('export order: untaxed shipping naming two other 0% types takes the one eligible export zero rate; none or several, or a UK/EU destination, stays held', async () => {
  const { resolveWcOrderTaxResolution, reconcileWcDocumentWithOrder } = await orderImport()
  const shippingOn = async (country: string, rows: typeof exportRows) => {
    exportRows = rows
    const wc = order({ currency: 'USD', shipping: { country }, billing: { country }, shipping_lines: ship([{ id: 182, total: '0' }, { id: 10, total: '0' }]), tax_lines: [tl(182), tl(10)] })
    const resolution = await resolveWcOrderTaxResolution(wc, [mappedLine] as never)
    return reconcileWcDocumentWithOrder(wc, [mappedLine] as never, resolution, 10, 'USD').shippingTax
  }
  const one = await shippingOn('US', [exportRow('r-zero')])
  assert.deepEqual([one.resolved, one.taxType, one.taxRateId], [true, 'ZERORATEDOUTPUT', 'r-zero'])
  assert.equal((await shippingOn('US', [])).resolved, false)
  assert.equal((await shippingOn('US', [exportRow('r-zero'), exportRow('r-zero-2')])).resolved, false)
  assert.equal((await shippingOn('DE', [exportRow('r-zero')])).resolved, false)
  assert.equal((await shippingOn('GB', [exportRow('r-zero')])).resolved, false)
  exportRows = []
})
