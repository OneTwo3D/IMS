import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import type { WcFullOrder } from '@/lib/connectors/woocommerce/sync/types'
import { completionShop } from '../helpers/cart-completion-world'
import type { QuoteSpec } from '../helpers/cart-order-fixtures'
import { purge } from '../helpers/purge-rows'

/**
 * THE ORDER AND FIRST SALES INVOICE OF A WEBSHOP CHECKOUT (lib/domain/cart/checkout/complete, lib/domain/sales/sales-invoice-queue) beside those of an
 * IMPORTED shop order of the same amounts, against a real database: the coupon columns, the coupon-discount shape and the invoice date. An export,
 * which has no VAT, so that the two need no tax mapping. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/cart-checkout-invoice.test.ts would have been skipped')
}
process.env.SETTINGS_ENCRYPTION_KEY ||= 'a'.repeat(64)

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })

const DDU_DUTY = { ddpCountries: [], includeHandling: true, transportMode: 'courier' as const, preferentialRates: false, exportCountry: 'GB' }
const SHAPE_SETTINGS = ['xero_coupon_discount_account_enabled', 'xero_coupon_discount_account_enabled_at', 'xero_warranty_coupon_codes']
// Paid a minute before midnight in London (summer time) at the end of a month, made into an order after it.
const PAID_AT = new Date('2026-09-30T22:59:00.000Z')
const COMPLETED_AT = new Date('2026-09-30T23:10:00.000Z')

test('the order and invoice of a webshop checkout with a coupon are those of an imported order', { skip }, async (t) => {
  const world = await completionShop()
  const { shop, item, paid, email } = world
  const { db } = shop
  const { completeCheckout } = await import('@/lib/domain/cart/checkout/complete')
  const { importWcOrder } = await import('@/lib/connectors/woocommerce/sync/order-import')
  const { queueSalesInvoiceForOrder } = await import('@/lib/domain/sales/sales-invoice-queue')
  const before = await db.setting.findMany({ where: { key: { in: SHAPE_SETTINGS } } })
  const imported: string[] = []
  t.after(async () => {
    await db.shoppingSyncLog.deleteMany({ where: { entityId: { in: imported } } })
    await db.shoppingOrderLink.deleteMany({ where: { orderId: { in: imported } } })
    await world.cleanUp()
    await db.setting.deleteMany({ where: { key: { in: SHAPE_SETTINGS } } })
    if (before.length > 0) await db.setting.createMany({ data: before.map(({ key, value }) => ({ key, value })) })
  })
  async function settings(on: boolean, warranty = '') {
    await db.setting.deleteMany({ where: { key: { in: SHAPE_SETTINGS } } })
    const rows = [...(on ? [[SHAPE_SETTINGS[0]!, 'true'], [SHAPE_SETTINGS[1]!, '2026-01-01T00:00:00Z']] : []), ...(warranty ? [[SHAPE_SETTINGS[2]!, warranty]] : [])]
    await db.setting.createMany({ data: rows.map(([key, value]) => ({ key: key!, value: value! })) })
  }

  const orderColumns = async (orderId: string) => {
    const order = await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, include: { lines: true } })
    return [order.discountStr, order.totalForeign.toFixed(2), order.lines.map((l) => [l.discountStr, l.discountAmount.toFixed(2), l.couponDiscountAmount?.toFixed(2), l.warrantyReplacement])]
  }
  type Payload = { date: string; discountAccountCode?: string; _couponDiscountToAccount?: boolean; lines: Record<string, unknown>[] }
  const invoices = async (orderId: string) => (await db.accountingSyncLog.findMany({ where: { referenceId: orderId, type: 'SALES_INVOICE' } })).map((row) => row.payload as unknown as Payload)
  const invoiceColumns = async (orderId: string) => {
    const [payload, ...more] = await invoices(orderId)
    assert.equal(more.length, 0)
    return [payload!.date, payload!._couponDiscountToAccount ?? false, payload!.discountAccountCode,
      payload!.lines.map((l) => [l.quantity, l.unitAmount, l.discountAmount, l.taxType, l.accountCode])]
  }

  /** The same goods bought both ways: two of one product at 20.00 with a 10% coupon, or one that the coupon makes free. */
  async function both(percent: '10' | '100') {
    const p = await item('20.00')
    const { sku } = await db.product.findUniqueOrThrow({ where: { id: p.id }, select: { sku: true } })
    const net = percent === '10' ? '36.00' : '0.00'
    const spec: QuoteSpec = {
      products: [{ ...p, quantity: 2 }], coupon: true, shippingNet: '0.00', country: 'US',
      input: { shipTo: { country: 'US', state: 'NY', postcode: '10001' } }, facts: { dutyConfig: DDU_DUTY },
    }
    if (percent === '100') spec.facts = { ...spec.facts, coupons: [{ ...world.coupon, amount: '100' }] }
    const address = email()
    const c = await paid(spec, { address, paidAt: PAID_AT, ...(percent === '100' ? { paymentProvider: null, paymentReference: null } : {}) })
    const result = await completeCheckout(c.id, COMPLETED_AT, { provider: null })
    assert.ok(result.ok, JSON.stringify(result))

    const wcId = 700_000_000 + Math.floor(Math.random() * 90_000_000)
    const at = PAID_AT.toISOString().slice(0, 19)
    const answer = await importWcOrder({
      id: wcId, number: String(wcId), status: 'processing', currency: 'GBP', total: net, total_tax: '0', discount_total: percent === '10' ? '4.00' : '40.00', discount_tax: '0',
      shipping_total: '0', shipping_tax: '0', cart_tax: '0', prices_include_tax: false, date_created_gmt: at, date_modified_gmt: at, date_paid_gmt: at, customer_id: 0,
      billing: { first_name: 'Ada', last_name: 'Test', email: address, country: 'US', state: 'NY', postcode: '10001' }, shipping: { country: 'US', state: 'NY', postcode: '10001' },
      payment_method: 'x', payment_method_title: 'X',
      // Already numbered by the shop, so that its invoice is queued at once, not held.
      meta_data: [{ key: '_wcpdf_invoice_number', value: `T-${wcId}` }], tax_lines: [], shipping_lines: [], fee_lines: [], refunds: [],
      coupon_lines: [{ id: wcId + 2, code: 'x', discount: percent === '10' ? '4.00' : '40.00', discount_tax: '0', meta_data: [{ id: 1, key: 'coupon_info', value: JSON.stringify([1, 'x', 'percent', Number(percent)]) }] }],
      line_items: [{ id: wcId + 1, name: 'Item', product_id: 1, variation_id: 0, quantity: 2, subtotal: '40.00', subtotal_tax: '0', total: net, total_tax: '0', sku, price: percent === '10' ? 18 : 0, taxes: [], meta_data: [] }],
    } as unknown as WcFullOrder, { createAdmission: 'preauthorised-by-status-query' } as never)
    assert.equal(answer.success, true, JSON.stringify(answer))
    const link = await db.shoppingOrderLink.findFirstOrThrow({ where: { externalOrderId: String(wcId) }, select: { orderId: true } })
    imported.push(link.orderId)
    return { webshop: result.orderId, shopOrder: link.orderId }
  }

  for (const on of [true, false]) {
    await t.test(`the coupon-discount switch ${on ? 'on' : 'off'}`, async () => {
      await settings(on)
      const { webshop, shopOrder } = await both('10')
      assert.deepEqual(await orderColumns(webshop), await orderColumns(shopOrder))
      assert.deepEqual(await orderColumns(webshop), ['x', '36.00', [['4.00', '4.00', '4.00', false]]])
      assert.deepEqual(await invoiceColumns(webshop), await invoiceColumns(shopOrder))
      assert.deepEqual((await invoiceColumns(webshop)).slice(0, 2), ['2026-09-30', on])
      assert.equal((await invoices(webshop))[0]!.lines[0]!.couponDiscountAmount, on ? 4 : undefined)
      // The shape was decided when the invoice was first queued: asking again, with the switch turned since, builds the same document.
      await settings(!on)
      await queueSalesInvoiceForOrder(webshop)
      assert.equal((await invoices(webshop)).length, 1)
    })
  }

  await t.test('a warranty coupon marks the line it makes free and keeps the invoice netted', async () => {
    await settings(true, 'x')
    for (const percent of ['100', '10'] as const) {
      const { webshop, shopOrder } = await both(percent)
      assert.deepEqual(await orderColumns(webshop), await orderColumns(shopOrder), percent)
      assert.equal((await invoiceColumns(webshop))[1], false, percent)
      const lines = await db.salesOrderLine.findMany({ where: { orderId: webshop } })
      assert.deepEqual(lines.map((l) => l.warrantyReplacement), [percent === '100'])
    }
  })
})
