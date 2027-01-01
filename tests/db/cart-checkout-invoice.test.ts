import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import type { WcFullOrder } from '@/lib/connectors/woocommerce/sync/types'
import { completionShop } from '../helpers/cart-completion-world'
import type { QuoteSpec } from '../helpers/cart-order-fixtures'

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
const WC_RATE = 812_000 + Math.floor(Math.random() * 1000)

test('the order and invoice of a webshop checkout with a coupon are those of an imported order', { skip }, async (t) => {
  const world = await completionShop()
  const { shop, item, paid, email } = world
  const { db } = shop
  const { completeCheckout } = await import('@/lib/domain/cart/checkout/complete')
  const { importWcOrder } = await import('@/lib/connectors/woocommerce/sync/order-import')
  const { queueSalesInvoiceForOrder } = await import('@/lib/domain/sales/sales-invoice-queue')
  const { buildSalesInvoicePayload } = await import('@/lib/connectors/xero/invoices')
  const { predictXeroDocumentTotal } = await import('@/lib/connectors/xero/write-path')
  const { loadStoredXeroRateOf } = await import('@/lib/connectors/xero/tax-rate-lookup')
  const before = await db.setting.findMany({ where: { key: { in: SHAPE_SETTINGS } } })
  const imported: string[] = []
  t.after(async () => {
    await db.shoppingSyncLog.deleteMany({ where: { entityId: { in: imported } } })
    await db.shoppingOrderLink.deleteMany({ where: { orderId: { in: imported } } })
    await db.shoppingTaxRateMapping.deleteMany({ where: { externalTaxRateId: String(WC_RATE) } })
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

  await t.test('an invoice row that was abandoned does not decide the shape', async () => {
    await settings(true)
    const { webshop } = await both('10')
    assert.equal((await invoiceColumns(webshop))[1], true)
    // Cancelled and naming no document: the invoice is made anew, under the rules as they are now.
    await db.accountingSyncLog.updateMany({ where: { referenceId: webshop, type: 'SALES_INVOICE' }, data: { status: 'CANCELLED' } })
    await settings(false)
    await queueSalesInvoiceForOrder(webshop)
    const rows = await db.accountingSyncLog.findMany({ where: { referenceId: webshop, type: 'SALES_INVOICE' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })
    assert.deepEqual(rows.map((r) => (r.payload as unknown as Payload)._couponDiscountToAccount ?? false), [true, false])
  })

  /** Two lines with VAT at 20% and shipping with VAT, delivered in Britain, bought both ways. */
  async function domestic() {
    const [a, b] = [await item('20.00'), await item('10.00')]
    const skus = (await db.product.findMany({ where: { id: { in: [a.id, b.id] } }, select: { id: true, sku: true } })).reduce((map, p) => map.set(p.id, p.sku), new Map<string, string>())
    const address = email()
    const c = await paid({ products: [{ ...a, quantity: 1 }, { ...b, quantity: 2 }], coupon: true, shippingNet: '5.00' }, { address, paidAt: PAID_AT })
    const result = await completeCheckout(c.id, COMPLETED_AT, { provider: null })
    assert.ok(result.ok, JSON.stringify(result))

    const wcId = 700_000_000 + Math.floor(Math.random() * 90_000_000)
    const at = PAID_AT.toISOString().slice(0, 19)
    const address_ = { first_name: 'Ada', last_name: 'Test', email: address, country: 'GB', postcode: 'CB1 1AA' }
    const taxed = (total: string, subtotal: string) => [{ id: WC_RATE, total, subtotal }]
    const goods = (id: number, sku: string, quantity: number) => ({
      id, name: 'Item', product_id: 1, variation_id: 0, quantity, subtotal: '20.00', subtotal_tax: '4.00', total: '18.00', total_tax: '3.60', sku, price: 18 / quantity, taxes: taxed('3.6', '4'), meta_data: [],
    })
    const answer = await importWcOrder({
      id: wcId, number: String(wcId), status: 'processing', currency: 'GBP', total: '49.20', total_tax: '8.20', discount_total: '4.00', discount_tax: '0.80',
      shipping_total: '5.00', shipping_tax: '1.00', cart_tax: '7.20', prices_include_tax: false, date_created_gmt: at, date_modified_gmt: at, date_paid_gmt: at, customer_id: 0,
      billing: address_, shipping: address_, payment_method: 'x', payment_method_title: 'X',
      meta_data: [{ key: '_wcpdf_invoice_number', value: `T-${wcId}` }], fee_lines: [], refunds: [],
      tax_lines: [{ id: 1, rate_id: WC_RATE, rate_code: 'GB-VAT-1', label: 'VAT', compound: false, tax_total: '7.20', shipping_tax_total: '1.00', rate_percent: 20 }],
      shipping_lines: [{ id: wcId + 3, method_title: 'Standard delivery', method_id: 'flat_rate', total: '5.00', total_tax: '1.00', taxes: taxed('1', '1') }],
      coupon_lines: [{ id: wcId + 4, code: 'x', discount: '4.00', discount_tax: '0.80', meta_data: [{ id: 1, key: 'coupon_info', value: JSON.stringify([1, 'x', 'percent', 10]) }] }],
      line_items: [goods(wcId + 1, skus.get(a.id)!, 1), goods(wcId + 2, skus.get(b.id)!, 2)],
    } as unknown as WcFullOrder, { createAdmission: 'preauthorised-by-status-query' } as never)
    assert.equal(answer.success, true, JSON.stringify(answer))
    const link = await db.shoppingOrderLink.findFirstOrThrow({ where: { externalOrderId: String(wcId) }, select: { orderId: true } })
    imported.push(link.orderId)
    return { webshop: result.orderId, shopOrder: link.orderId }
  }

  const vatColumns = async (orderId: string) => {
    const order = await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, include: { lines: { orderBy: { totalForeign: 'asc' } } } })
    return [order.taxForeign.toFixed(2), order.shippingForeign.toFixed(2), order.totalForeign.toFixed(2), order.lines.map((l) => [l.totalForeign.toFixed(2), l.taxForeign.toFixed(2), l.discountAmount.toFixed(2), l.taxRateId])]
  }

  await t.test('a domestic order with VAT and two lines: the same amounts and the same invoice, with the split leaving the VAT as it was', async () => {
    const rateId = shop.made.rates[0]!
    await db.taxRate.update({ where: { id: rateId }, data: { accountingTaxType: 'OUTPUT2' } })
    await db.shoppingTaxRateMapping.create({ data: { connector: 'woocommerce', externalTaxRateId: String(WC_RATE), externalName: 'GB VAT', externalCountry: 'GB', externalRatePct: 20, taxRateId: rateId } })
    const made: unknown[] = []
    for (const on of [true, false]) {
      await settings(on)
      const { webshop, shopOrder } = await domestic()
      assert.deepEqual(await vatColumns(webshop), await vatColumns(shopOrder), `switch ${on}`)
      assert.deepEqual((await vatColumns(webshop)).slice(0, 3), ['8.20', '5.00', '49.20'])
      const [web, shopInvoice] = [await invoiceColumns(webshop), await invoiceColumns(shopOrder)]
      assert.deepEqual(web, shopInvoice, `switch ${on}`)
      assert.equal(web[1], on)
      const [payload] = await invoices(webshop)
      made.push([payload!.lines.map((l) => [l.quantity, l.unitAmount, l.discountAmount, l.taxAmount, l.taxType]), (payload as unknown as Record<string, unknown>).shippingAmount, (payload as unknown as Record<string, unknown>).shippingTaxType])
    }
    // With the discount on its own account the lines and the shipping are what they are netted: the same VAT codes and amounts.
    assert.deepEqual(made[0], made[1])
  })

  /** The first invoice made again, after `discountStr` was rewritten: as where staff edit the order before its invoice is queued. */
  async function invoiceAfterRewrite(orderId: string, discountStr: string | null) {
    await db.accountingSyncLog.deleteMany({ where: { referenceId: orderId, type: 'SALES_INVOICE' } })
    await db.salesOrder.update({ where: { id: orderId }, data: { discountStr } })
    await queueSalesInvoiceForOrder(orderId)
    return (await invoiceColumns(orderId))[1]
  }
  const storedCodes = async (orderId: string) => (await db.cartCheckout.findUniqueOrThrow({ where: { salesOrderId: orderId } })).couponCodes

  await t.test('the first invoice takes the codes the checkout stored, not the order field staff can edit: a discount code', async () => {
    await settings(true)
    const { webshop } = await both('10')
    assert.deepEqual(await storedCodes(webshop), ['x'])
    assert.equal(await invoiceAfterRewrite(webshop, null), true)
    assert.equal(await invoiceAfterRewrite(webshop, 'free_parts'), true)
  })

  await t.test('the first invoice takes the codes the checkout stored: a warranty code stays one', async () => {
    // Not free, so no line carries the warranty stamp: only the code says it.
    await settings(true, 'x')
    const { webshop } = await both('10')
    assert.equal((await invoiceColumns(webshop))[1], false)
    assert.equal(await invoiceAfterRewrite(webshop, 'summer10'), false)
  })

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

  /** What Xero would total the queued invoice as: the builder's document (the rounding line with it), each line's tax rounded on its own. */
  async function xeroTotal(payload: unknown) {
    const rates = await loadStoredXeroRateOf()
    assert.ok(rates.ok, JSON.stringify(rates))
    const sent = buildSalesInvoicePayload(payload as never, 'AUTHORISED', 'contact', new Set(), 'GBP', '860', rates.rateOf) as { LineItems: Array<{ Description: string; Quantity: number; UnitAmount: number; DiscountAmount?: number; TaxType: string }>; LineAmountTypes: string }
    const total = predictXeroDocumentTotal(sent.LineItems.map((l) => ({ quantity: l.Quantity, unitAmount: l.UnitAmount, discountAmount: l.DiscountAmount, taxType: l.TaxType })), sent.LineAmountTypes === 'Inclusive', rates.rateOf)
    assert.ok(total.ok, JSON.stringify(total))
    return { total: total.total.toFixed(2), rounding: sent.LineItems.filter((l) => l.Description === 'Rounding adjustment').map((l) => l.UnitAmount) }
  }
  type Pinned = Payload & { orderTotal?: number; orderTotalRequired?: boolean }
  const queuedInvoice = async (orderId: string) => (await invoices(orderId))[0] as Pinned

  await t.test('two lines of 0.03 with 20% VAT: paid 0.07, and the invoice totals 0.07 whatever the rounding setting says', async () => {
    await db.taxRate.update({ where: { id: shop.made.rates[0]! }, data: { accountingTaxType: 'OUTPUT2' } })
    assert.equal(await db.setting.findUnique({ where: { key: 'xero_round_to_order_total_enabled' } }), null)
    const [a, b] = [await item('0.03', 0), await item('0.03', 0)]
    const c = await paid({ products: [{ ...a, quantity: 1, virtual: true }, { ...b, quantity: 1, virtual: true }] }, { paidAt: PAID_AT })
    const result = await completeCheckout(c.id, COMPLETED_AT, { provider: null })
    assert.ok(result.ok, JSON.stringify(result))
    const order = await db.salesOrder.findUniqueOrThrow({ where: { id: result.orderId } })
    assert.deepEqual([order.totalForeign.toFixed(2), order.taxForeign.toFixed(2), order.ledgerTotalPinned], ['0.07', '0.01', true])
    const payload = await queuedInvoice(order.id)
    assert.deepEqual([payload.orderTotal, payload.orderTotalRequired], [0.07, true])
    assert.deepEqual(await xeroTotal(payload), { total: '0.07', rounding: [-0.01] })
  })

  await t.test('an ordinary UK order is pinned too and needs no rounding line', async () => {
    await db.taxRate.update({ where: { id: shop.made.rates[0]! }, data: { accountingTaxType: 'OUTPUT2' } })
    const p = await item('10.00')
    const c = await paid({ products: [{ ...p, quantity: 1 }] }, { paidAt: PAID_AT })
    const result = await completeCheckout(c.id, COMPLETED_AT, { provider: null })
    assert.ok(result.ok, JSON.stringify(result))
    const order = await db.salesOrder.findUniqueOrThrow({ where: { id: result.orderId } })
    const payload = await queuedInvoice(order.id)
    assert.deepEqual([order.ledgerTotalPinned, payload.orderTotal, payload.orderTotalRequired], [true, Number(order.totalForeign), true])
    assert.deepEqual(await xeroTotal(payload), { total: order.totalForeign.toFixed(2), rounding: [] })
  })

  await t.test('an order with store credit: the invoice is held to the full goods value, pinned or not', async () => {
    await db.taxRate.update({ where: { id: shop.made.rates[0]! }, data: { accountingTaxType: 'OUTPUT2' } })
    const p = await item('50.00')
    const c = await paid({ products: [{ ...p, quantity: 1 }] }, { paidAt: PAID_AT })
    const result = await completeCheckout(c.id, COMPLETED_AT, { provider: null })
    assert.ok(result.ok, JSON.stringify(result))
    const order = await db.salesOrder.findUniqueOrThrow({ where: { id: result.orderId } })
    const full = Number(order.totalForeign)
    // As an order with 10.00 of store credit on it is stored (checkout refuses credit today).
    await db.salesOrder.update({ where: { id: order.id }, data: { totalForeign: order.totalForeign.minus(10), storeCreditForeign: 10 } })
    const again = async () => {
      await db.accountingSyncLog.deleteMany({ where: { referenceId: order.id, type: 'SALES_INVOICE' } })
      await queueSalesInvoiceForOrder(order.id)
      return queuedInvoice(order.id)
    }
    const pinned = await again()
    assert.deepEqual([pinned.orderTotal, pinned.orderTotalRequired], [full, true])
    await db.salesOrder.update({ where: { id: order.id }, data: { ledgerTotalPinned: false } })
    await db.setting.create({ data: { key: 'xero_round_to_order_total_enabled', value: 'true' } })
    try {
      const unpinned = await again()
      assert.deepEqual([unpinned.orderTotal, unpinned.orderTotalRequired], [full, undefined])
    } finally {
      await db.setting.deleteMany({ where: { key: 'xero_round_to_order_total_enabled' } })
    }
  })
})
