import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * THE SALES VAT RATE CHOICE against a real Postgres: the company's stored home country ('GB') finds a rate stored in lower case ('gb') in both margin loaders; two rates for one country give the same answer
 * however the rows are stored; and a WooCommerce import whose line was resolved by IMS records the choice on the order, once. Gated on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/sales-vat-rate-choice.test.ts would have been skipped.')
}

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  return { db }
}

test("[db] the margin loaders find a 'gb' rate for a company stored as 'GB'", { skip }, async (t) => {
  const { db } = await load()
  const { loadListPriceFacts } = await import('@/lib/domain/purchasing/list-price-facts')
  const { loadForecastMoneyInputs } = await import('@/lib/domain/inventory/reorder-forecast-money-loader')
  const sfx = randomUUID().slice(0, 8)
  const before = await db.organisation.findFirst({ select: { id: true, country: true } })
  const org = before
    ? await db.organisation.update({ where: { id: before.id }, data: { country: 'GB' }, select: { id: true } })
    : await db.organisation.create({ data: { name: `VC ${sfx}`, country: 'GB' }, select: { id: true } })
  const gb = await db.taxRate.create({ data: { name: `VC GB ${sfx}`, rate: 0.2, usedFor: 'SALES', countryCode: 'gb', taxCategory: 'STANDARD' } })
  const general = await db.taxRate.create({ data: { name: `VC 0 Zero ${sfx}`, rate: 0, usedFor: 'SALES', countryCode: null, taxCategory: 'STANDARD' } })
  const product = await db.product.create({ data: { sku: `VC-${sfx}`, name: 'vat choice', type: 'SIMPLE', salesPriceBase: 12, salesPriceTaxInclusive: true } })
  t.after(async () => {
    await db.product.deleteMany({ where: { id: product.id } })
    await db.taxRate.deleteMany({ where: { id: { in: [gb.id, general.id] } } })
    if (before) await db.organisation.update({ where: { id: org.id }, data: { country: before.country } })
    else await db.organisation.deleteMany({ where: { id: org.id } })
  })
  assert.equal((await loadListPriceFacts([product.id])).get(product.id)?.salesVatRate, 0.2, 'list price facts')
  assert.equal(Number((await loadForecastMoneyInputs([product.id])).get(product.id)?.salesVatRate), 0.2, 'reorder forecast')
  // The company country stored as a name is the same country.
  await db.organisation.update({ where: { id: org.id }, data: { country: 'United Kingdom' } })
  assert.equal((await loadListPriceFacts([product.id])).get(product.id)?.salesVatRate, 0.2, 'list price facts, country name')
  assert.equal(Number((await loadForecastMoneyInputs([product.id])).get(product.id)?.salesVatRate), 0.2, 'reorder forecast, country name')
})

test('[db] two rates for a country: the higher one, the same after the rows move', { skip }, async (t) => {
  const { db } = await load()
  const { resolveLineTaxRateBatch } = await import('@/lib/tax/resolve-rate')
  const sfx = randomUUID().slice(0, 8)
  const azores = await db.taxRate.create({ data: { name: `VC PT-20 ${sfx}`, rate: 0.22, usedFor: 'SALES', accountingTaxType: 'VCAZ', countryCode: 'PT', taxCategory: 'STANDARD' } })
  const mainland = await db.taxRate.create({ data: { name: `VC PT ${sfx}`, rate: 0.23, usedFor: 'SALES', accountingTaxType: 'VCPT', countryCode: 'PT', taxCategory: 'STANDARD' } })
  t.after(async () => { await db.taxRate.deleteMany({ where: { id: { in: [azores.id, mainland.id] } } }) })
  const resolve = async () => (await resolveLineTaxRateBatch([{ id: 'l', productCategory: 'STANDARD' as const }], { destinationCountry: 'pt', usedFor: 'SALES', orderDefault: { id: null, name: null, rate: 0, accountingTaxType: null } })).get('l')!
  const first = await resolve()
  // An update writes a new row version, which changes the order an unordered read returns.
  await db.taxRate.update({ where: { id: mainland.id }, data: { reportingCategory: null } })
  await db.taxRate.update({ where: { id: azores.id }, data: { reportingCategory: null } })
  const second = await resolve()
  assert.equal(first.taxRateId, mainland.id)
  assert.equal(second.accountingTaxType, first.accountingTaxType)
  assert.equal(second.warning, first.warning)
  assert.match(first.warning!, new RegExp(`Several sales VAT rates match PT: VC PT ${sfx} 23% is used \\(also VC PT-20 ${sfx} 22%\\)`))
})

test('[db] a WooCommerce import whose line IMS resolved records the choice on the order, once', { skip }, async (t) => {
  const { db } = await load()
  const actual = await import('@/lib/accounting')
  mock.module('@/lib/accounting', {
    namedExports: {
      ...actual,
      getAccountingSettings: async () => ({ connector: 'xero', salesAccount: '200', shippingAccount: '260', discountAccount: '270', roundingDifferenceAccount: '860' }),
      isAccountingSyncTypeEnabledFor: async () => false,
      queueAccountingSyncTxWithOutcome: async () => ({ queued: false, reason: 'not-configured' }),
    },
  })
  const { importWcOrder } = await import('@/lib/connectors/woocommerce/sync/order-import')
  const sfx = randomUUID().slice(0, 8)
  const externalId = 1_000_000 + Math.floor(Math.random() * 1_000_000_000)
  const azores = await db.taxRate.create({ data: { name: `VC PT-20 ${sfx}`, rate: 0.22, usedFor: 'SALES', accountingTaxType: 'VCAZ', countryCode: 'PT', taxCategory: 'STANDARD' } })
  const mainland = await db.taxRate.create({ data: { name: `VC PT ${sfx}`, rate: 0.23, usedFor: 'SALES', accountingTaxType: 'VCPT', countryCode: 'PT', taxCategory: 'STANDARD' } })
  const warehouse = await db.warehouse.create({ data: { code: `VC-${sfx}`, name: 'VAT choice warehouse', syncToStore: true, availableForSale: true } })
  t.after(async () => {
    const orderId = (await db.shoppingOrderLink.findFirst({ where: { connector: 'woocommerce', externalOrderId: String(externalId) }, select: { orderId: true } }))?.orderId
    if (orderId) {
      await db.accountingSyncLog.deleteMany({ where: { referenceId: orderId } })
      await db.activityLog.deleteMany({ where: { entityId: orderId } })
      await db.payment.deleteMany({ where: { orderId } })
      await db.salesOrderLine.deleteMany({ where: { orderId } })
      await db.salesOrder.deleteMany({ where: { id: orderId } })
    }
    await db.shoppingSyncLog.deleteMany({ where: { externalId: String(externalId) } })
    await db.shoppingOrderLink.deleteMany({ where: { connector: 'woocommerce', externalOrderId: String(externalId) } })
    await db.warehouse.deleteMany({ where: { id: warehouse.id } })
    await db.taxRate.deleteMany({ where: { id: { in: [azores.id, mainland.id] } } })
  })
  const address = { first_name: 'A', last_name: 'B', company: '', address_1: '1 Rua', address_2: '', city: 'Lisboa', state: '', postcode: '1000-001', country: 'PT', email: `vc-${sfx}@example.test`, phone: '' }
  const result = await importWcOrder({
    id: externalId, number: String(externalId), order_key: `wc_order_${externalId}`, status: 'processing', currency: 'GBP',
    prices_include_tax: false, customer_note: '', customer_id: 0, payment_method: 'bacs', payment_method_title: 'Bank', transaction_id: '',
    date_paid_gmt: '2026-11-02T09:05:00', date_created: '2026-11-02T09:00:00', date_created_gmt: '2026-11-02T09:00:00', date_modified: '2026-11-02T09:00:00', date_modified_gmt: '2026-11-02T09:00:00',
    billing: address, shipping: address, meta_data: [],
    // Two lines on a WooCommerce rate id IMS has no mapping for, so IMS resolves both.
    line_items: [1, 2].map((id) => ({ id, name: 'Widget', product_id: id, variation_id: 0, quantity: 1, tax_class: '', subtotal: '100.00', subtotal_tax: '23.00', total: '100.00', total_tax: '23.00', sku: `VC-WC-${sfx}-${id}`, price: 100, taxes: [{ id: 999_999, total: '23.00', subtotal: '23.00' }], meta_data: [] })),
    fee_lines: [], coupon_lines: [], refunds: [],
    tax_lines: [{ id: 21, rate_code: 'PT-VAT-1', rate_id: 999_999, label: 'VAT', compound: false, tax_total: '46.00', shipping_tax_total: '0.00', meta_data: [] }],
    shipping_lines: [],
    total: '246.00', total_tax: '46.00', discount_total: '0.00', discount_tax: '0.00', shipping_total: '0.00', shipping_tax: '0.00',
  } as never)
  assert.equal(result.success, true, JSON.stringify(result))
  const link = await db.shoppingOrderLink.findFirst({ where: { connector: 'woocommerce', externalOrderId: String(externalId) }, select: { orderId: true } })
  assert.ok(link, 'the order was imported, not held or refused')
  const entries = await db.activityLog.findMany({ where: { entityId: link.orderId, action: 'tax_rate_choice_warning' } })
  assert.equal(entries.length, 1)
  assert.equal(entries[0]!.level, 'WARNING')
  assert.match(entries[0]!.description, new RegExp(`Several sales VAT rates match PT: VC PT ${sfx} 23% is used`))
  const lines = await db.salesOrderLine.findMany({ where: { orderId: link.orderId }, select: { taxRateId: true } })
  assert.deepEqual(lines.map((l) => l.taxRateId), [mainland.id, mainland.id])
})

test('[db] a WooCommerce US order with no tax lines takes the lowest general rate and reconciles', { skip }, async (t) => {
  const { db } = await load()
  // The accounting mock of the test above stays in force for this one.
  const { importWcOrder } = await import('@/lib/connectors/woocommerce/sync/order-import')
  const sfx = randomUUID().slice(0, 8)
  const externalId = 1_000_000 + Math.floor(Math.random() * 1_000_000_000)
  const zero = await db.taxRate.create({ data: { name: `VC Zero ${sfx}`, rate: 0, usedFor: 'BOTH', countryCode: null, taxCategory: 'STANDARD' } })
  const eu = await db.taxRate.create({ data: { name: `VC EU ${sfx}`, rate: 0.2, usedFor: 'BOTH', countryCode: null, taxCategory: 'STANDARD' } })
  const warehouse = await db.warehouse.create({ data: { code: `VU-${sfx}`, name: 'VAT export warehouse', syncToStore: true, availableForSale: true } })
  t.after(async () => {
    const orderId = (await db.shoppingOrderLink.findFirst({ where: { connector: 'woocommerce', externalOrderId: String(externalId) }, select: { orderId: true } }))?.orderId
    if (orderId) {
      await db.accountingSyncLog.deleteMany({ where: { referenceId: orderId } })
      await db.activityLog.deleteMany({ where: { entityId: orderId } })
      await db.payment.deleteMany({ where: { orderId } })
      await db.salesOrderLine.deleteMany({ where: { orderId } })
      await db.salesOrder.deleteMany({ where: { id: orderId } })
    }
    await db.shoppingSyncLog.deleteMany({ where: { externalId: String(externalId) } })
    await db.shoppingOrderLink.deleteMany({ where: { connector: 'woocommerce', externalOrderId: String(externalId) } })
    await db.warehouse.deleteMany({ where: { id: warehouse.id } })
    await db.taxRate.deleteMany({ where: { id: { in: [zero.id, eu.id] } } })
  })
  const address = { first_name: 'A', last_name: 'B', company: '', address_1: '1 Main St', address_2: '', city: 'Boston', state: 'MA', postcode: '02108', country: 'US', email: `vu-${sfx}@example.test`, phone: '' }
  const result = await importWcOrder({
    id: externalId, number: String(externalId), order_key: `wc_order_${externalId}`, status: 'processing', currency: 'GBP',
    prices_include_tax: false, customer_note: '', customer_id: 0, payment_method: 'bacs', payment_method_title: 'Bank', transaction_id: '',
    date_paid_gmt: '2026-11-02T09:05:00', date_created: '2026-11-02T09:00:00', date_created_gmt: '2026-11-02T09:00:00', date_modified: '2026-11-02T09:00:00', date_modified_gmt: '2026-11-02T09:00:00',
    billing: address, shipping: address, meta_data: [],
    line_items: [{ id: 1, name: 'Widget', product_id: 1, variation_id: 0, quantity: 1, tax_class: '', subtotal: '100.00', subtotal_tax: '0.00', total: '100.00', total_tax: '0.00', sku: `VU-WC-${sfx}`, price: 100, taxes: [], meta_data: [] }],
    fee_lines: [], coupon_lines: [], refunds: [], tax_lines: [], shipping_lines: [],
    total: '100.00', total_tax: '0.00', discount_total: '0.00', discount_tax: '0.00', shipping_total: '0.00', shipping_tax: '0.00',
  } as never)
  assert.equal(result.success, true, JSON.stringify(result))
  const link = await db.shoppingOrderLink.findFirst({ where: { connector: 'woocommerce', externalOrderId: String(externalId) }, select: { orderId: true } })
  assert.ok(link, 'the order was imported')
  const actions = (await db.activityLog.findMany({ where: { entityId: link.orderId }, select: { action: true } })).map((a) => a.action)
  assert.ok(!actions.includes('wc_invoice_tax_does_not_reconcile'), actions.join(', '))
  assert.ok(!actions.includes('tax_rate_choice_warning'), actions.join(', '))
  const lines = await db.salesOrderLine.findMany({ where: { orderId: link.orderId }, select: { taxRateId: true } })
  assert.deepEqual(lines.map((l) => l.taxRateId), [zero.id])
})

test('[db] a WooCommerce GB order that charged no VAT resolves the GB rate and is held as not reconciling', { skip }, async (t) => {
  const { db } = await load()
  // The accounting mock of the test above stays in force for this one.
  const { importWcOrder } = await import('@/lib/connectors/woocommerce/sync/order-import')
  const sfx = randomUUID().slice(0, 8)
  const externalId = 1_000_000 + Math.floor(Math.random() * 1_000_000_000)
  const gb = await db.taxRate.create({ data: { name: `VC GB home ${sfx}`, rate: 0.2, usedFor: 'SALES', accountingTaxType: 'OUTPUT2', countryCode: 'gb', taxCategory: 'STANDARD' } })
  const warehouse = await db.warehouse.create({ data: { code: `VG-${sfx}`, name: 'VAT home warehouse', syncToStore: true, availableForSale: true } })
  t.after(async () => {
    const orderId = (await db.shoppingOrderLink.findFirst({ where: { connector: 'woocommerce', externalOrderId: String(externalId) }, select: { orderId: true } }))?.orderId
    if (orderId) {
      await db.accountingSyncLog.deleteMany({ where: { referenceId: orderId } })
      await db.activityLog.deleteMany({ where: { entityId: orderId } })
      await db.payment.deleteMany({ where: { orderId } })
      await db.salesOrderLine.deleteMany({ where: { orderId } })
      await db.salesOrder.deleteMany({ where: { id: orderId } })
    }
    await db.shoppingSyncLog.deleteMany({ where: { externalId: String(externalId) } })
    await db.shoppingOrderLink.deleteMany({ where: { connector: 'woocommerce', externalOrderId: String(externalId) } })
    await db.warehouse.deleteMany({ where: { id: warehouse.id } })
    await db.taxRate.deleteMany({ where: { id: { in: [gb.id] } } })
  })
  const address = { first_name: 'A', last_name: 'B', company: '', address_1: '1 Main St', address_2: '', city: 'Leeds', state: '', postcode: 'LS1 1AA', country: 'GB', email: `vg-${sfx}@example.test`, phone: '' }
  const result = await importWcOrder({
    id: externalId, number: String(externalId), order_key: `wc_order_${externalId}`, status: 'processing', currency: 'GBP',
    prices_include_tax: false, customer_note: '', customer_id: 0, payment_method: 'bacs', payment_method_title: 'Bank', transaction_id: '',
    date_paid_gmt: '2026-11-02T09:05:00', date_created: '2026-11-02T09:00:00', date_created_gmt: '2026-11-02T09:00:00', date_modified: '2026-11-02T09:00:00', date_modified_gmt: '2026-11-02T09:00:00',
    billing: address, shipping: address, meta_data: [],
    line_items: [{ id: 1, name: 'Widget', product_id: 1, variation_id: 0, quantity: 1, tax_class: '', subtotal: '100.00', subtotal_tax: '0.00', total: '100.00', total_tax: '0.00', sku: `VG-WC-${sfx}`, price: 100, taxes: [], meta_data: [] }],
    fee_lines: [], coupon_lines: [], refunds: [], tax_lines: [], shipping_lines: [],
    total: '100.00', total_tax: '0.00', discount_total: '0.00', discount_tax: '0.00', shipping_total: '0.00', shipping_tax: '0.00',
  } as never)
  assert.equal(result.success, true, JSON.stringify(result))
  const link = await db.shoppingOrderLink.findFirst({ where: { connector: 'woocommerce', externalOrderId: String(externalId) }, select: { orderId: true } })
  assert.ok(link, 'the order was imported')
  const actions = (await db.activityLog.findMany({ where: { entityId: link.orderId }, select: { action: true } })).map((a) => a.action)
  assert.ok(actions.includes('wc_invoice_tax_does_not_reconcile'), actions.join(', '))
  const lines = await db.salesOrderLine.findMany({ where: { orderId: link.orderId }, select: { taxRateId: true } })
  assert.deepEqual(lines.map((l) => l.taxRateId), [gb.id])
})
