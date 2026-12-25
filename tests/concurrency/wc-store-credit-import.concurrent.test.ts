import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * WooCommerce import of an order paid in part with Smart Coupons STORE CREDIT, end to end through the real
 * `importWcOrder` against a real PostgreSQL (scratch database). The pure planner, the poster guards and the
 * source wiring are covered elsewhere; nothing else runs the whole importer on these orders.
 *
 *   1. CREDIT COLUMN: a `smart_coupon` coupon whose amount is NOT on any line is kept apart as a payment: the order's
 *      `discountAmount` stays 0, `storeCreditForeign` is discount + discount_tax, and the queued SALES_INVOICE is
 *      the full-value document with no payment registered against it.
 *   2. UNKNOWN COUPON TYPE: a coupon of a type IMS does not recognise that left money off the lines is never guessed
 *      at: the import is recorded and acknowledged as skipped 'coupon_refused', writes the wc_coupon_import_refused ERROR entry and creates no order.
 *   3. RECONCILIATION REFUSAL: a store-credit coupon whose amount is ALSO inside the lines (Smart Coupons "apply
 *      before tax") would be taken off twice, so the order is refused the same way and nothing is created.
 */

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const skip = !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1'

// The accounting facade, partially mocked: the settings the import reads and a capture of what it enqueues. Nothing is sent anywhere.
let accountingMocked = false
async function mockAccounting() {
  if (accountingMocked) return
  const actual = await import('@/lib/accounting')
  mock.module('@/lib/accounting', {
    namedExports: {
      ...actual,
      getAccountingSettings: async () => ({ connector: 'xero', salesAccount: '200', shippingAccount: '260', discountAccount: '270', reverseChargeSalesTaxType: '' }),
      // The EU VAT invoice treatment is gated on the real Sales Invoices switch, which other tests in the shared CI database may leave on: pinned off here.
      isAccountingSyncTypeEnabledFor: async () => false,
      // The importer enqueues its invoice INSIDE the order-locked transaction: the double writes the real accounting_sync_logs row there.
      queueAccountingSyncTxWithOutcome: async (tx: { accountingSyncLog: { create(args: unknown): Promise<unknown> } }, params: { type: string; referenceType: string; referenceId: string; payload: Record<string, unknown>; idempotencyKey?: string }) => {
        await tx.accountingSyncLog.create({ data: { type: params.type, status: 'PENDING', referenceType: params.referenceType, referenceId: params.referenceId, payload: { ...params.payload, _idempotencyKey: params.idempotencyKey } } })
        return { queued: true, connector: 'xero' }
      },
    },
  })
  accountingMocked = true
}

async function loadDb() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  return db
}
type Db = Awaited<ReturnType<typeof loadDb>>

const ADDRESS = { first_name: 'A', last_name: 'B', company: '', address_1: '1 St', address_2: '', city: 'Leeds', state: '', postcode: 'LS1 1AA', country: 'GB', email: 'a@b.c', phone: '' }

type CouponOpts = { type: string; discount: string; discountTax: string }
type OrderOpts = { lineTotal: string; lineTotalTax: string; total: string; coupon: CouponOpts }

/** One 100.00 line at 21% (tax 21.00) and one coupon; the caller decides whether the coupon also reduced the line. */
function payload(externalId: number, wcRateId: number, o: OrderOpts) {
  const couponTotal = (Number(o.coupon.discount) + Number(o.coupon.discountTax)).toFixed(2)
  return {
    id: externalId, number: String(externalId), order_key: `wc_order_${externalId}`, status: 'processing', currency: 'GBP',
    prices_include_tax: false, customer_note: '', customer_id: 0, payment_method: 'bacs', payment_method_title: 'Bank', transaction_id: '',
    date_paid_gmt: null, date_created: '2026-11-02T09:00:00', date_created_gmt: '2026-11-02T09:00:00',
    date_modified: '2026-11-02T09:00:00', date_modified_gmt: '2026-11-02T09:00:00',
    billing: ADDRESS, shipping: ADDRESS,
    meta_data: [{ id: 4, key: '_wcpdf_invoice_number', value: `INV-${externalId}` }, ...(o.coupon.type === 'smart_coupon' ? [{ id: 5, key: 'smart_coupons_contribution', value: JSON.stringify({ sc: couponTotal }) }] : [])],
    line_items: [{ id: 1, name: 'Widget', product_id: 1, variation_id: 0, quantity: 1, tax_class: '', subtotal: '100.00', subtotal_tax: '21.00', total: o.lineTotal, total_tax: o.lineTotalTax, sku: `NOSKU-${externalId}`, price: 100, taxes: [{ id: wcRateId, total: o.lineTotalTax }], meta_data: [] }],
    coupon_lines: [{ id: 41, code: 'sc', discount: o.coupon.discount, discount_tax: o.coupon.discountTax, meta_data: [{ id: 9, key: 'coupon_info', value: JSON.stringify([1, 'sc', o.coupon.type, '50']) }] }],
    fee_lines: [], shipping_lines: [], refunds: [],
    tax_lines: [{ id: 21, rate_code: 'GB-VAT-1', rate_id: wcRateId, label: 'VAT', compound: false, tax_total: o.lineTotalTax, shipping_tax_total: '0.00', meta_data: [] }],
    total: o.total, total_tax: o.lineTotalTax, discount_total: o.coupon.discount, discount_tax: o.coupon.discountTax, shipping_total: '0.00', shipping_tax: '0.00',
  }
}

async function rig(db: Db, t: test.TestContext) {
  const wcRateId = 900_000 + Math.floor(Math.random() * 90_000)
  const externalId = Math.floor(Math.random() * 2_000_000_000)
  const rate = await db.taxRate.create({ data: { name: `GB Standard ${randomUUID()}`, rate: 0.21, usedFor: 'SALES', accountingTaxType: 'OUTPUT2', countryCode: 'GB', taxCategory: 'STANDARD', active: true } })
  await db.shoppingTaxRateMapping.create({ data: { connector: 'woocommerce', externalTaxRateId: String(wcRateId), externalName: 'GB VAT', externalCountry: 'GB', externalRatePct: 21, taxRateId: rate.id } })
  const warehouse = await db.warehouse.create({ data: { code: `WSC-${randomUUID().slice(0, 8)}`, name: 'Store-credit import test warehouse', syncToStore: true, availableForSale: true } })
  t.after(async () => {
    const orderIds = (await db.shoppingOrderLink.findMany({ where: { connector: 'woocommerce', externalOrderId: String(externalId) }, select: { orderId: true } })).map((l) => l.orderId)
    for (const orderId of orderIds) {
      await db.accountingSyncLog.deleteMany({ where: { referenceId: orderId } })
      await db.activityLog.deleteMany({ where: { entityId: orderId } })
      await db.payment.deleteMany({ where: { orderId } })
      await db.salesOrderLine.deleteMany({ where: { orderId } })
      await db.salesOrder.deleteMany({ where: { id: orderId } })
    }
    await db.activityLog.deleteMany({ where: { action: 'wc_coupon_import_refused', metadata: { path: ['externalOrderId'], equals: String(externalId) } } })
    await db.shoppingSyncLog.deleteMany({ where: { externalId: String(externalId) } })
    await db.shoppingOrderLink.deleteMany({ where: { connector: 'woocommerce', externalOrderId: String(externalId) } })
    await db.shoppingTaxRateMapping.deleteMany({ where: { taxRateId: rate.id } })
    await db.warehouse.deleteMany({ where: { id: warehouse.id } })
    await db.taxRate.deleteMany({ where: { id: rate.id } })
  })
  return { wcRateId, externalId }
}

/** A refusal is RECORDED and acknowledged (so WooCommerce stops redelivering it), not reported as a failure: success with the skip reason. */
function assertAcknowledgedRefusal(result: unknown) {
  assert.deepEqual({ success: (result as { success?: boolean }).success, skipped: (result as { skipped?: string }).skipped }, { success: true, skipped: 'coupon_refused' }, `the import was refused: ${JSON.stringify(result)}`)
}

/** What a refused import must leave behind: no order, no link, no invoice, and the ERROR entry naming the refusal. */
async function assertRefused(db: Db, externalId: number, refusal: string) {
  assert.equal(await db.shoppingOrderLink.count({ where: { connector: 'woocommerce', externalOrderId: String(externalId) } }), 0, 'no order link was created')
  assert.equal(await db.salesOrder.count({ where: { shoppingLinks: { some: { connector: 'woocommerce', externalOrderId: String(externalId) } } } }), 0, 'no order was created')
  const entries = await db.activityLog.findMany({ where: { action: 'wc_coupon_import_refused', metadata: { path: ['externalOrderId'], equals: String(externalId) } } })
  assert.equal(entries.length, 1, 'exactly one wc_coupon_import_refused entry')
  assert.equal(entries[0]!.level, 'ERROR')
  assert.equal((entries[0]!.metadata as { refusal?: string }).refusal, refusal)
}

test('[store credit import] a Smart Coupons credit coupon on unreduced lines lands in the credit column, not the discount, and the invoice registers no payment', { skip }, async (t) => {
  const db = await loadDb()
  await mockAccounting()
  const { importWcOrder } = await import('@/lib/connectors/woocommerce/sync/order-import')
  const { wcRateId, externalId } = await rig(db, t)
  // 100.00 + 21.00 VAT, of which 12.10 (10.00 + 2.10 tax) was paid with store credit; the line is NOT reduced.
  const wc = payload(externalId, wcRateId, { lineTotal: '100.00', lineTotalTax: '21.00', total: '108.90', coupon: { type: 'smart_coupon', discount: '10.00', discountTax: '2.10' } })
  const result = await importWcOrder(wc as never)
  assert.equal(result.success, true, `import succeeded: ${JSON.stringify(result)}`)
  const orderId = (await db.shoppingOrderLink.findFirstOrThrow({ where: { connector: 'woocommerce', externalOrderId: String(externalId) }, select: { orderId: true } })).orderId
  const order = await db.salesOrder.findUniqueOrThrow({ where: { id: orderId } })
  assert.equal(order.discountAmount.toString(), '0', 'the credit is not an order-level discount')
  assert.equal(order.storeCreditForeign.toString(), '12.1', 'the credit column is discount + discount_tax')
  assert.equal(order.totalForeign.toString(), '108.9', 'the order total is what WooCommerce charged')
  const invoice = await db.accountingSyncLog.findFirst({ where: { type: 'SALES_INVOICE', referenceId: orderId } })
  assert.ok(invoice, 'the sales invoice was queued')
  const body = invoice.payload as Record<string, unknown>
  assert.equal(body._registerPayment, false, 'no payment is registered: the credit is not cash and the order is not paid')
  assert.equal('_taxUnreconciled' in body, false, 'the document is not stamped')
  const lines = body.lines as Array<{ quantity: number; unitAmount: number }>
  assert.equal(lines.reduce((s, l) => s + l.quantity * l.unitAmount, 0), 100, 'the invoice carries the full goods value, not a credit-reduced one')
  assert.ok(!body.discountAmount, 'no order-level discount on the invoice')
  assert.equal(await db.activityLog.count({ where: { action: 'wc_coupon_import_refused', metadata: { path: ['externalOrderId'], equals: String(externalId) } } }), 0)
})

test('[store credit import] an unknown-type coupon that left money off the lines refuses the order: acknowledged as coupon_refused, the ERROR entry, no order', { skip }, async (t) => {
  const db = await loadDb()
  await mockAccounting()
  const { importWcOrder } = await import('@/lib/connectors/woocommerce/sync/order-import')
  const { wcRateId, externalId } = await rig(db, t)
  const wc = payload(externalId, wcRateId, { lineTotal: '100.00', lineTotalTax: '21.00', total: '108.90', coupon: { type: 'mystery_type', discount: '10.00', discountTax: '2.10' } })
  const result = await importWcOrder(wc as never)
  assertAcknowledgedRefusal(result)
  await assertRefused(db, externalId, 'UNKNOWN_COUPON_TYPE')
})

test('[store credit import] store credit that is ALSO inside the lines does not reconcile: refused, no order', { skip }, async (t) => {
  const db = await loadDb()
  await mockAccounting()
  const { importWcOrder } = await import('@/lib/connectors/woocommerce/sync/order-import')
  const { wcRateId, externalId } = await rig(db, t)
  // "Apply before tax": the line WAS reduced by the credit (total 90.00, tax 18.90) so WooCommerce's total is 108.90, with the credit already
  // inside it. Counted again as a payment (108.90 - 12.10) it would go off twice, so the arithmetic refuses.
  const wc = payload(externalId, wcRateId, { lineTotal: '90.00', lineTotalTax: '18.90', total: '108.90', coupon: { type: 'smart_coupon', discount: '10.00', discountTax: '2.10' } })
  const result = await importWcOrder(wc as never)
  assertAcknowledgedRefusal(result)
  await assertRefused(db, externalId, 'CREDIT_NOT_RECONCILED')
})
