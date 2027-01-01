import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { salesDocumentTaxTypeRefusal, type SalesDocumentTaxTypeInput } from '@/lib/domain/accounting/sales-document-tax-types'
import { loadEnv, uid } from './po-landed-fixtures'

/**
 * A MANUAL SALES ORDER TO AN EXPORT DESTINATION, against a real database, through the real create path and the real queued invoice payload, with the VAT rates a UK store holds:
 * one general sales rate at 0% with no tax type to send ("No VAT"), the zero-rated output rate on GB only, and country rates for GB and the EU. No network.
 * The refusal asserted is the one the Xero invoice builder applies to the payload.
 */

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const

mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireRole: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireFreshPermission: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })

async function seedWorld() {
  loadEnv()
  const { db } = await import('@/lib/db')
  const tag = uid()
  const leftover = await db.setting.findMany({ where: { OR: [{ key: { startsWith: 'xero_' } }, { key: 'plugin_xero_enabled' }] } })
  await db.setting.deleteMany({ where: { key: { in: leftover.map((r) => r.key) } } })
  const settings: Array<[string, string]> = [['plugin_xero_enabled', 'true'], ['xero_sync_enabled', 'true'], ['xero_sync_sales_invoice', 'submitted'], ['xero_sales_account', '200'], ['xero_shipping_account', '260'], ['xero_discount_account', '210']]
  for (const [key, value] of settings) await db.setting.create({ data: { key, value } })
  await db.user.upsert({ where: { id: 'test-user' }, create: { id: 'test-user', email: 'test-user@example.invalid', name: 'test user', passwordHash: 'x' }, update: {} })
  const org = await db.organisation.findFirst({ select: { id: true, country: true } })
  if (org) await db.organisation.update({ where: { id: org.id }, data: { country: 'GB' } })
  const madeOrg = org ? null : await db.organisation.create({ data: { name: `MX ${tag}`, country: 'GB' }, select: { id: true } })
  // Only the rates below are active: any other general rate in the shared scratch database would change the choice.
  const others = await db.taxRate.findMany({ where: { active: true }, select: { id: true } })
  await db.taxRate.updateMany({ where: { id: { in: others.map((r) => r.id) } }, data: { active: false } })
  const mkRate = (name: string, rate: string, countryCode: string | null, taxCategory: 'STANDARD' | 'ZERO' | 'REDUCED', accountingTaxType: string, usedFor = 'SALES') =>
    db.taxRate.create({ data: { name: `${name} ${tag}`, rate, countryCode, taxCategory, accountingTaxType, usedFor, active: true }, select: { id: true, name: true } })
  const general = await mkRate('Taxes & Duties', '0', null, 'STANDARD', 'NONE', 'BOTH')
  const gbStandard = await mkRate('GB Standard', '0.2', 'gb', 'STANDARD', 'OUTPUT2')
  const gbZero = await mkRate('Zero Rated (0%)', '0', 'gb', 'ZERO', 'ZERORATEDOUTPUT')
  const de = await mkRate('DE VAT', '0.19', 'de', 'STANDARD', 'OSSOUTPUT')
  // Countries IMS charges VAT in although they are outside the UK and the EU: only a standard rate each.
  const no = await mkRate('NO VAT', '0.25', 'no', 'STANDARD', 'OUTPUT')
  const mc = await mkRate('MC VAT', '0.2', 'mc', 'STANDARD', 'OUTPUT')
  const warehouse = await db.warehouse.create({ data: { code: `MX${tag.slice(0, 8)}`, name: `Export ${tag}`, active: true, availableForSale: true }, select: { id: true } })
  const mkProduct = (k: string, taxCategory: 'STANDARD' | 'EXEMPT' | 'REDUCED' | 'ZERO') => db.product.create({ data: { sku: `MX-${k}-${tag}`, name: k, type: 'SIMPLE', taxCategory }, select: { id: true, sku: true } })
  const products = { standard: await mkProduct('STD', 'STANDARD'), exempt: await mkProduct('EXM', 'EXEMPT'), reduced: await mkProduct('RED', 'REDUCED'), zero: await mkProduct('ZRO', 'ZERO') }
  for (const p of Object.values(products)) await db.stockLevel.create({ data: { productId: p.id, warehouseId: warehouse.id, quantity: 100 } })
  const orderIds: string[] = []
  const teardown = async () => {
    await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: orderIds } } })
    await db.activityLog.deleteMany({ where: { entityId: { in: orderIds } } })
    const refunds = (await db.salesOrderRefund.findMany({ where: { orderId: { in: orderIds } }, select: { id: true } })).map((r) => r.id)
    await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: refunds } } })
    await db.salesOrderRefundLine.deleteMany({ where: { refundId: { in: refunds } } })
    await db.salesOrderRefund.deleteMany({ where: { id: { in: refunds } } })
    await db.payment.deleteMany({ where: { orderId: { in: orderIds } } })
    await db.salesOrderLine.deleteMany({ where: { orderId: { in: orderIds } } })
    await db.salesOrder.deleteMany({ where: { id: { in: orderIds } } })
    await db.stockLevel.deleteMany({ where: { warehouseId: warehouse.id } })
    await db.product.deleteMany({ where: { id: { in: Object.values(products).map((p) => p.id) } } })
    await db.warehouse.deleteMany({ where: { id: warehouse.id } })
    await db.taxRate.deleteMany({ where: { id: { in: [general.id, gbStandard.id, gbZero.id, de.id, no.id, mc.id] } } })
    await db.taxRate.updateMany({ where: { id: { in: others.map((r) => r.id) } }, data: { active: true } })
    if (org) await db.organisation.update({ where: { id: org.id }, data: { country: org.country } })
    if (madeOrg) await db.organisation.delete({ where: { id: madeOrg.id } })
    await db.setting.deleteMany({ where: { key: { in: [...settings.map(([k]) => k), ...leftover.map((r) => r.key)] } } })
    for (const r of leftover) await db.setting.create({ data: { key: r.key, value: r.value } })
    await db.user.deleteMany({ where: { id: 'test-user' } })
  }
  return { db, tag, warehouseId: warehouse.id, products, rates: { general, gbStandard, gbZero, de, no, mc }, orderIds, teardown }
}

type World = Awaited<ReturnType<typeof seedWorld>>
type Payload = SalesDocumentTaxTypeInput & { lines: Array<{ taxType?: string; taxRateId?: string }>; shippingTaxType?: string; discountTaxType?: string }

async function order(w: World, country: string | null, extra: Record<string, unknown> = {}, product: keyof World['products'] = 'standard') {
  const { createSalesOrder } = await import('@/app/actions/sales')
  const address = country === null ? { line1: '1 Test St' } : { line1: '1 Test St', country }
  const created = await createSalesOrder({
    customerName: 'Export Customer', currency: 'GBP', shipFromWarehouseId: w.warehouseId, billingAddress: address, shippingAddress: address,
    pricesIncludeVat: false, shippingForeign: 5, isDraft: false,
    lines: [{ productId: w.products[product].id, sku: w.products[product].sku, description: 'Goods', qty: 1, unitPriceForeign: 10 }],
    ...extra,
  } as never)
  assert.equal(created.success, true, created.error)
  const id = created.order!.id
  w.orderIds.push(id)
  const row = await w.db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: id, type: 'SALES_INVOICE' } })
  const payload = row.payload as unknown as Payload
  const line = await w.db.salesOrderLine.findFirstOrThrow({ where: { orderId: id }, select: { taxRateId: true } })
  const choiceWarnings = await w.db.activityLog.findMany({ where: { entityId: id, action: { in: ['tax_rate_choice_warning', 'tax_rate_fallback'] } }, select: { action: true, description: true } })
  const rateName = line.taxRateId ? (await w.db.taxRate.findUniqueOrThrow({ where: { id: line.taxRateId }, select: { name: true } })).name.replace(` ${w.tag}`, '') : null
  return { id, payload, rateName, choiceWarnings, refusal: salesDocumentTaxTypeRefusal('Sales invoice', payload) }
}

async function assertShippingRefused(w: World, country: string, extra: Record<string, unknown>, product: keyof World['products']) {
  const { createSalesOrder } = await import('@/app/actions/sales')
  const address = { line1: '1 Test St', country }
  const refused = await createSalesOrder({
    customerName: 'Export Customer', currency: 'GBP', shipFromWarehouseId: w.warehouseId, billingAddress: address, shippingAddress: address,
    pricesIncludeVat: false, shippingForeign: 5, isDraft: false,
    lines: [{ productId: w.products[product].id, sku: w.products[product].sku, description: 'Goods', qty: 1, unitPriceForeign: 10 }],
    ...extra,
  } as never)
  assert.equal(refused.success, false, `${country} ${product}`)
  assert.match(refused.error!, /^Shipping has no VAT rate/)
}

test('a manual order to an export destination is zero-rated on goods and shipping and its invoice is accepted', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  const table: string[] = []
  for (const [label, country, product] of [['US', 'US', 'standard'], ['CH', 'CH', 'standard'], ['JE', 'JE', 'standard'], ['GB', 'GB', 'standard'], ['DE', 'DE', 'standard'], ['no country', null, 'standard'], ['EXEMPT US', 'US', 'exempt']] as const) {
    const r = await order(w, country, product === 'exempt' ? { shippingForeign: 0 } : {}, product)
    table.push(`${label} | ${r.rateName} | line ${r.payload.lines[0]!.taxType} | shipping ${r.payload.shippingTaxType} | ${r.refusal ? `REFUSED: ${r.refusal.slice(0, 160)}` : 'accepted'} | warnings ${r.choiceWarnings.length}`)
  }
  console.log(table.join('\n'))
  for (const country of ['US', 'CH', 'JE']) {
    const r = await order(w, country)
    assert.equal(r.refusal, null, `${country}: ${r.refusal}`)
    assert.equal(r.payload.lines[0]!.taxType, 'ZERORATEDOUTPUT', country)
    assert.equal(r.payload.shippingTaxType, 'ZERORATEDOUTPUT', country)
    assert.deepEqual(r.choiceWarnings, [], `${country}: a normal export writes no entry`)
  }
})

test('the order discount follows zero-rated goods, a header rate with a real code is left alone, and the home market is unchanged', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  const discounted = await order(w, 'US', { orderDiscountForeign: 1, orderDiscountStr: '1' })
  assert.equal(discounted.refusal, null, discounted.refusal ?? '')
  assert.equal(discounted.payload.discountTaxType, 'ZERORATEDOUTPUT')
  // A header "No VAT" rate would be refused on shipping: replaced. The GB zero-rated header is already right.
  const noVatHeader = await order(w, 'US', { taxRateName: w.rates.general.name, taxRateValue: 0 })
  assert.equal(noVatHeader.refusal, null, noVatHeader.refusal ?? '')
  assert.equal(noVatHeader.payload.shippingTaxType, 'ZERORATEDOUTPUT')
  const zeroHeader = await order(w, 'US', { taxRateName: w.rates.gbZero.name, taxRateValue: 0 })
  assert.equal(zeroHeader.payload.shippingTaxType, 'ZERORATEDOUTPUT')
  const gb = await order(w, 'GB', { taxRateName: w.rates.gbStandard.name, taxRateValue: 0.2 })
  assert.equal(gb.refusal, null, gb.refusal ?? '')
  assert.deepEqual([gb.payload.lines[0]!.taxType, gb.payload.shippingTaxType], ['OUTPUT2', 'OUTPUT2'])
})

test('an edit of a posted export invoice keeps shipping on the code it was posted with, even after the rate is remapped', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  const posted = await order(w, 'US')
  const invoiceId = `XERO-${w.tag}`
  await w.db.accountingSyncLog.updateMany({ where: { referenceId: posted.id, type: 'SALES_INVOICE' }, data: { status: 'SYNCED', externalTransactionId: invoiceId, syncedAt: new Date() } })
  await w.db.salesOrder.update({ where: { id: posted.id }, data: { accountingInvoiceId: invoiceId, accountingInvoiceConnector: 'xero', invoiceNumber: `INV-${w.tag}`, invoicedAt: new Date('2026-09-30T00:00:00Z') } })
  await w.db.taxRate.update({ where: { id: w.rates.gbZero.id }, data: { accountingTaxType: 'EXEMPTOUTPUT' } })
  await w.db.taxRate.create({ data: { name: `ZZ zero two ${w.tag}`, rate: '0', taxCategory: 'ZERO', accountingTaxType: 'ZERORATEDOUTPUT', usedFor: 'SALES', active: true } })
  t.after(() => w.db.taxRate.deleteMany({ where: { name: `ZZ zero two ${w.tag}` } }))
  const { updateSalesOrder } = await import('@/app/actions/sales')
  const current = await w.db.salesOrder.findUniqueOrThrow({ where: { id: posted.id }, select: { updatedAt: true, lines: { select: { id: true } } } })
  const address = { line1: '1 Test St', country: 'US' }
  const edited = await updateSalesOrder(posted.id, {
    customerName: 'Export Customer', currency: 'GBP', shipFromWarehouseId: w.warehouseId, billingAddress: address, shippingAddress: address,
    pricesIncludeVat: false, shippingForeign: 6,
    lines: [{ orderLineId: current.lines[0]!.id, productId: w.products.standard.id, sku: w.products.standard.sku, description: 'Goods', qty: 1, unitPriceForeign: 10, taxRateId: w.rates.gbZero.id }],
  } as never, current.updatedAt.toISOString())
  assert.equal(edited.success, true, edited.error)
  const update = await w.db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: posted.id, type: 'SALES_INVOICE_UPDATE' } })
  const payload = update.payload as unknown as Payload
  assert.equal(payload.lines[0]!.taxType, 'ZERORATEDOUTPUT')
  assert.equal(payload.shippingTaxType, 'ZERORATEDOUTPUT')
})

test('a manual order with an unreadable country warns on create and on edit, and saves', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  const { createSalesOrder, updateSalesOrder } = await import('@/app/actions/sales')
  const address = { line1: '1 Test St', country: 'Germny' }
  const input = {
    customerName: 'Export Customer', currency: 'GBP', shipFromWarehouseId: w.warehouseId, billingAddress: address, shippingAddress: { line1: '1 Test St', country: '' },
    pricesIncludeVat: false, isDraft: true,
    lines: [{ productId: w.products.standard.id, sku: w.products.standard.sku, description: 'Goods', qty: 1, unitPriceForeign: 10 }],
  }
  const created = await createSalesOrder(input as never)
  assert.equal(created.success, true, created.error)
  w.orderIds.push(created.order!.id)
  const warnings = () => w.db.activityLog.findMany({ where: { entityId: created.order!.id, action: 'tax_rate_choice_warning' }, select: { description: true } })
  const first = await warnings()
  assert.equal(first.length, 1)
  // The blank shipping country falls through to the billing one, and unreadable text never takes the export rate.
  assert.match(first[0]!.description, /Destination country "germny" is not a recognised country/)
  assert.equal((await w.db.salesOrderLine.findFirstOrThrow({ where: { orderId: created.order!.id }, select: { taxRateId: true } })).taxRateId, w.rates.general.id)
  const version = (await w.db.salesOrder.findUniqueOrThrow({ where: { id: created.order!.id }, select: { updatedAt: true } })).updatedAt.toISOString()
  const edited = await updateSalesOrder(created.order!.id, input as never, version)
  assert.equal(edited.success, true, edited.error)
  assert.equal((await warnings()).length, 2)
})

test('a shop line with no rate id: an export is zero-rated, a gift card stays on No VAT', SKIP, async (t) => {
  const w = await seedWorld()
  t.after(() => w.teardown())
  const { resolveWcOrderTaxResolution, resolveWcInvoiceTaxTypes } = await import('@/lib/connectors/woocommerce/sync/order-import')
  const wcOrder = { shipping: { country: 'US' }, billing: { country: 'US' }, tax_lines: [], shipping_lines: [] }
  const line = (extra: Record<string, unknown>) => ({ productId: null, sku: 'X', description: 'X', qty: 1, unitPriceForeign: 10, discountAmount: 0, discountStr: null, taxForeign: 0, ...extra })
  const mappedLines = [line({}), line({ giftCardNoTax: true }), line({ isFeeLine: true, forceNoTax: true }), line({ productId: w.products.exempt.id })] as never
  const resolution = await resolveWcOrderTaxResolution(wcOrder as never, mappedLines)
  const types = await resolveWcInvoiceTaxTypes({ wcOrder: wcOrder as never, mappedLines, resolution, reverseChargeSalesTaxType: undefined, shippingForeign: 0, currency: 'GBP' })
  assert.deepEqual(types.lines.map((l) => l.type), ['ZERORATEDOUTPUT', 'NONE', 'NONE', null])
})

const goods = (w: World, product: keyof World['products'], extra: Record<string, unknown> = {}) =>
  ({ productId: w.products[product].id, sku: w.products[product].sku, description: 'Goods', qty: 1, unitPriceForeign: 10, ...extra })

test('a destination with a sales rate of its own above 0% takes no export rate, on goods of any category or on shipping', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  for (const country of ['NO', 'MC', 'Norway']) {
    for (const product of ['standard', 'reduced', 'zero'] as const) {
      // NO and MC hold a standard rate only: the other categories have no rate, so shipping has none to take and the save is refused (such an order could never be invoiced).
      if (product !== 'standard') await assertShippingRefused(w, country, {}, product)
      const r = await order(w, country, product === 'standard' ? {} : { shippingForeign: 0 }, product)
      const where = `${country} ${product}`
      assert.notEqual(r.payload.lines[0]!.taxType, 'ZERORATEDOUTPUT', where)
      assert.notEqual(r.payload.shippingTaxType, 'ZERORATEDOUTPUT', `${where} shipping`)
    }
    const discounted = await order(w, country, { orderDiscountForeign: 1, orderDiscountStr: '1', shippingForeign: 0 }, 'reduced')
    assert.notEqual(discounted.payload.discountTaxType, 'ZERORATEDOUTPUT', `${country} discount`)
    assert.notEqual(discounted.refusal, null, `${country}: a line with no code is still refused, not posted at zero`)
  }
})

test('shipping and discount take the export rate only when every goods line is on it', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  const discount = { orderDiscountForeign: 1, orderDiscountStr: '1' }
  const cases: Array<[string, Record<string, unknown>]> = [
    ['a chosen 20% line', { lines: [goods(w, 'standard', { taxRateId: w.rates.gbStandard.id })] }],
    ['a zero-rated and a 20% line', { lines: [goods(w, 'standard'), goods(w, 'standard', { taxRateId: w.rates.gbStandard.id })] }],
    ['a zero-rated and an EXEMPT line', { lines: [goods(w, 'standard'), goods(w, 'exempt')] }],
    ['only an EXEMPT line', { lines: [goods(w, 'exempt')] }],
  ]
  for (const [label, extra] of cases) {
    // Lines on different rates, or with none, give shipping no rate: the save is refused (such an order could never be invoiced). The discount is checked without shipping.
    if (label !== 'a chosen 20% line') await assertShippingRefused(w, 'US', extra, 'standard')
    const r = await order(w, 'US', { ...extra, ...discount, ...(label === 'a chosen 20% line' ? {} : { shippingForeign: 0 }) })
    assert.notEqual(r.payload.shippingTaxType, 'ZERORATEDOUTPUT', `${label} shipping`)
    assert.notEqual(r.payload.discountTaxType, 'ZERORATEDOUTPUT', `${label} discount`)
  }
})

test('the addresses edit refuses to move a manual draft to another country, and nothing else', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  const { createSalesOrder, updateSalesOrderAddressesAndNotes } = await import('@/app/actions/sales')
  const address = (country: string) => ({ line1: '1 Test St', country })
  const draft = async (country: string) => {
    const created = await createSalesOrder({ customerName: 'Export Customer', currency: 'GBP', shipFromWarehouseId: w.warehouseId, billingAddress: address(country), shippingAddress: address(country), pricesIncludeVat: false, isDraft: true, lines: [goods(w, 'standard')] } as never)
    assert.equal(created.success, true, created.error)
    w.orderIds.push(created.order!.id)
    return created.order!.id
  }
  const edit = async (id: string, billing: string, shipping: string, options?: { acknowledgeShopDesync: boolean }) => {
    const { updatedAt } = await w.db.salesOrder.findUniqueOrThrow({ where: { id }, select: { updatedAt: true } })
    return updateSalesOrderAddressesAndNotes(id, { billingAddress: address(billing), shippingAddress: address(shipping) }, updatedAt.toISOString(), options)
  }
  for (const [from, to] of [['US', 'GB'], ['US', 'DE'], ['GB', 'US']] as const) {
    const id = await draft(from)
    const r = await edit(id, to, to)
    assert.equal(r.success, false, `${from} to ${to}`)
    assert.match(r.error!, /Change the country with Edit order, which chooses the rates again/)
    assert.equal(((await w.db.salesOrder.findUniqueOrThrow({ where: { id }, select: { shippingAddress: true } })).shippingAddress as { country: string }).country, from)
  }
  const same = await draft('US')
  for (const [billing, shipping] of [['US', 'United States'], ['GB', 'us']] as const) {
    const r = await edit(same, billing, shipping)
    assert.equal(r.success, true, `${billing}/${shipping}: ${r.error}`)
  }
  const shop = await draft('US')
  await w.db.shoppingOrderLink.create({ data: { orderId: shop, connector: 'woocommerce', externalOrderId: `MX-${w.tag}` } })
  const moved = await edit(shop, 'GB', 'GB', { acknowledgeShopDesync: true })
  assert.equal(moved.success, true, moved.error)
})

test('a refund raised before the invoice is sent credits shipping and discount on the invoice codes', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  for (const [key, value] of [['xero_sync_credit_note', 'submitted']] as const) await w.db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  t.after(() => w.db.setting.deleteMany({ where: { key: 'xero_sync_credit_note' } }))
  const { createRefund } = await import('@/app/actions/sales')
  const sold = await order(w, 'US', { orderDiscountForeign: 1, orderDiscountStr: '1' })
  const line = await w.db.salesOrderLine.findFirstOrThrow({ where: { orderId: sold.id }, select: { id: true } })
  const refunded = await createRefund(sold.id, [
    { lineId: line.id, productId: w.products.standard.id, description: 'Goods', qty: 1, totalBase: 10, lineKind: 'sale' },
    { productId: null, description: 'Shipping', qty: 0, totalBase: 5, lineKind: 'shipping' },
  ] as never, 'test')
  assert.equal(refunded.success, true, refunded.error)
  const note = await w.db.accountingSyncLog.findFirstOrThrow({ where: { type: 'CREDIT_NOTE', referenceId: { in: (await w.db.salesOrderRefund.findMany({ where: { orderId: sold.id }, select: { id: true } })).map((r) => r.id) } } })
  const payload = note.payload as unknown as { lines: Array<{ description?: string; taxType?: string }> }
  assert.deepEqual(payload.lines.map((l) => l.taxType), payload.lines.map(() => 'ZERORATEDOUTPUT'), JSON.stringify(payload.lines))
  assert.ok(payload.lines.length >= 2)
})

test('a gift card beside export goods leaves shipping and discount on the export rate, on the invoice and on a refund before it', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  const card = await w.db.product.create({ data: { sku: `MX-GC-${w.tag}`, name: 'Gift card', type: 'SIMPLE', giftCard: true }, select: { id: true, sku: true } })
  await w.db.stockLevel.create({ data: { productId: card.id, warehouseId: w.warehouseId, quantity: 100 } })
  const keys = ['xero_sync_credit_note', 'xero_store_credit_sold_account']
  t.after(async () => {
    await w.db.setting.deleteMany({ where: { key: { in: keys } } })
    await w.db.salesOrderLine.deleteMany({ where: { productId: card.id } })
    await w.db.stockLevel.deleteMany({ where: { productId: card.id } })
    await w.db.product.delete({ where: { id: card.id } })
  })
  for (const [key, value] of [[keys[0]!, 'submitted'], [keys[1]!, '816']] as const) await w.db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  const goods = { productId: w.products.standard.id, sku: w.products.standard.sku, description: 'Goods', qty: 1, unitPriceForeign: 10 }
  const sold = await order(w, 'US', { orderDiscountForeign: 1, orderDiscountStr: '1', lines: [goods, { productId: card.id, sku: card.sku, description: 'Gift card', qty: 1, unitPriceForeign: 25 }] })
  assert.equal(sold.refusal, null, String(sold.refusal))
  assert.equal(sold.payload.shippingTaxType, 'ZERORATEDOUTPUT')
  assert.equal(sold.payload.discountTaxType ?? 'ZERORATEDOUTPUT', 'ZERORATEDOUTPUT')
  assert.deepEqual(sold.payload.lines.map((l) => l.taxType).filter((type) => type === 'NONE').length, 1, JSON.stringify(sold.payload.lines))
  const { createRefund } = await import('@/app/actions/sales')
  const line = await w.db.salesOrderLine.findFirstOrThrow({ where: { orderId: sold.id, productId: w.products.standard.id }, select: { id: true } })
  const refunded = await createRefund(sold.id, [
    { lineId: line.id, productId: w.products.standard.id, description: 'Goods', qty: 1, totalBase: 10, lineKind: 'sale' },
    { productId: null, description: 'Shipping', qty: 0, totalBase: 5, lineKind: 'shipping' },
  ] as never, 'test')
  assert.equal(refunded.success, true, refunded.error)
  const note = await w.db.accountingSyncLog.findFirstOrThrow({ where: { type: 'CREDIT_NOTE', referenceId: { in: (await w.db.salesOrderRefund.findMany({ where: { orderId: sold.id }, select: { id: true } })).map((r) => r.id) } } })
  const payload = note.payload as unknown as { lines: Array<{ taxType?: string }> }
  assert.deepEqual(payload.lines.map((l) => l.taxType), payload.lines.map(() => 'ZERORATEDOUTPUT'), JSON.stringify(payload.lines))
})

const addr = (country: string) => ({ line1: '1 Test St', country })
async function draftOrder(w: World, country: string) {
  const { createSalesOrder } = await import('@/app/actions/sales')
  const created = await createSalesOrder({ customerName: 'Export Customer', currency: 'GBP', shipFromWarehouseId: w.warehouseId, billingAddress: addr(country), shippingAddress: addr(country), pricesIncludeVat: false, isDraft: true, lines: [goods(w, 'standard')] } as never)
  assert.equal(created.success, true, created.error)
  w.orderIds.push(created.order!.id)
  return created.order!.id
}
async function move(w: World, id: string, country: string, options?: { acknowledgeShopDesync: boolean }) {
  const { updateSalesOrderAddressesAndNotes } = await import('@/app/actions/sales')
  const { updatedAt } = await w.db.salesOrder.findUniqueOrThrow({ where: { id }, select: { updatedAt: true } })
  return updateSalesOrderAddressesAndNotes(id, { billingAddress: addr(country), shippingAddress: addr(country) }, updatedAt.toISOString(), options)
}
async function fullEditTo(w: World, id: string, country: string) {
  const { updateSalesOrder } = await import('@/app/actions/sales')
  const { updatedAt, lines } = await w.db.salesOrder.findUniqueOrThrow({ where: { id }, select: { updatedAt: true, lines: { select: { id: true } } } })
  const edited = await updateSalesOrder(id, { customerName: 'Export Customer', currency: 'GBP', shipFromWarehouseId: w.warehouseId, billingAddress: addr(country), shippingAddress: addr(country), pricesIncludeVat: false, lines: [goods(w, 'standard', { orderLineId: lines[0]!.id })] } as never, updatedAt.toISOString())
  assert.equal(edited.success, true, edited.error)
  return (await w.db.salesOrderLine.findFirstOrThrow({ where: { orderId: id }, select: { taxRateId: true } })).taxRateId
}

test('a manual draft blocked from the full edit cannot move country on the addresses edit, and the way out it names works', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  const { addPayment, deletePayment, generateInvoiceNumber, createSalesOrder } = await import('@/app/actions/sales')
  const paid = await draftOrder(w, 'US')
  const payment = await addPayment({ orderId: paid, amount: 10, currency: 'GBP' })
  assert.equal(payment.success, true, payment.error)
  const numbered = await draftOrder(w, 'US')
  const number = await generateInvoiceNumber(numbered)
  assert.equal(number.success, true, number.error)
  for (const country of ['GB', 'DE']) {
    for (const [id, way] of [[paid, /A payment is recorded.*Remove the payment \(Payments, on this page\), then use Edit order; or clone the order/], [numbered, /An invoice number.*Clone the order \(More actions\)/]] as const) {
      const r = await move(w, id, country)
      assert.equal(r.success, false, country)
      assert.match(r.error!, way)
    }
  }
  assert.doesNotMatch((await move(w, numbered, 'GB')).error!, /Remove the payment/)
  // The ways out: the payment removed, the full edit opens; a clone takes the full edit.
  const { id: paymentId } = await w.db.payment.findFirstOrThrow({ where: { orderId: paid }, select: { id: true } })
  const removed = await deletePayment(paymentId, paid)
  assert.equal(removed.success, true, removed.success ? '' : removed.error)
  assert.equal(await fullEditTo(w, paid, 'GB'), w.rates.gbStandard.id)
  // The clone: the New Order form pre-filled from the blocked order and saved as a draft.
  const clone = await createSalesOrder({ customerName: 'Export Customer', currency: 'GBP', shipFromWarehouseId: w.warehouseId, billingAddress: addr('US'), shippingAddress: addr('US'), pricesIncludeVat: false, isDraft: true, lines: [goods(w, 'standard')], clonedFromOrderId: numbered } as never)
  assert.equal(clone.success, true, clone.error)
  w.orderIds.push(clone.order!.id)
  assert.equal(await fullEditTo(w, clone.order!.id, 'GB'), w.rates.gbStandard.id)
  // A shop order's rates come from the shop: unchanged, blocked or not.
  const shop = await draftOrder(w, 'US')
  await generateInvoiceNumber(shop)
  await w.db.shoppingOrderLink.create({ data: { orderId: shop, connector: 'woocommerce', externalOrderId: `MXB-${w.tag}` } })
  const moved = await move(w, shop, 'GB', { acknowledgeShopDesync: true })
  assert.equal(moved.success, true, moved.error)
  assert.equal(moved.warning, undefined)
})

test('a confirmed manual order may move, with a warning only when zero-rated export goods would take another rate', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  const warnings = (id: string) => w.db.activityLog.findMany({ where: { entityId: id, action: 'order_destination_vat_warning', level: 'WARNING' }, select: { description: true } })
  for (const country of ['GB', 'DE', 'NO']) {
    const { id } = await order(w, 'US')
    const r = await move(w, id, country)
    assert.equal(r.success, true, r.error)
    assert.match(r.warning ?? '', new RegExp(`from US to ${country}, but its VAT rates were not chosen again.*invoice stays zero-rated`), country)
    assert.equal((await warnings(id)).length, 1, country)
  }
  for (const [label, product, to] of [['UK zero-rated goods', 'zero', 'GB'], ['another export', 'standard', 'CH']] as const) {
    const { id } = await order(w, 'US', {}, product)
    const r = await move(w, id, to)
    assert.equal(r.success, true, r.error)
    assert.equal(r.warning, undefined, label)
    assert.equal((await warnings(id)).length, 0, label)
  }
  const { id: shop } = await order(w, 'US')
  await w.db.shoppingOrderLink.create({ data: { orderId: shop, connector: 'woocommerce', externalOrderId: `MXC-${w.tag}` } })
  const moved = await move(w, shop, 'GB', { acknowledgeShopDesync: true })
  assert.equal(moved.success, true, moved.error)
  assert.equal(moved.warning, undefined)
})
