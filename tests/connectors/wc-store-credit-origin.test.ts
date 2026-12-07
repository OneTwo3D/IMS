import assert from 'node:assert/strict'
import test from 'node:test'

import { buildWcInvoiceCore } from '@/lib/connectors/woocommerce/sync/order-import'
import { buildWcStoreCreditSettlementPlan, couponIdOfLine, wcCouponPostReader, type CouponPostReader } from '@/lib/connectors/woocommerce/sync/store-credit-origin'
import type { WcCouponLine } from '@/lib/connectors/woocommerce/sync/types'

/**
 * The importer's half of store-credit settlement: the origin of each store-credit coupon, read from the order (and the coupon while it still exists), and the one
 * decision the importer takes about the customer's payment. With the switch off none of this runs (the plan is never built, `storeCreditSettled` is never passed).
 */

const info = (id: number, code: string, type: string, amount: number) => ({ id: 1, key: 'coupon_info', value: JSON.stringify([id, code, type, String(amount)]) })
const stamp = (key: string, value: string) => ({ id: 2, key, value })
const line = (over: Partial<WcCouponLine> & { code: string; discount: string; discount_tax: string }): WcCouponLine => ({ id: 1, meta_data: [], ...over })

function reader(posts: Record<number, ReturnType<CouponPostReader> extends Promise<infer R> ? R : never>) {
  const asked: number[] = []
  const read: CouponPostReader = async (id) => { asked.push(id); return posts[id] ?? { kind: 'gone' } }
  return { read, asked }
}

test('one case per origin: refund (item stamp, no read), refund (coupon post), issued, sold; a genuine coupon beside them is not credit and is not in the plan', async () => {
  const { read, asked } = reader({
    201: { kind: 'found', meta: [{ key: '_o3d_origin_refund_id', value: '177656' }, { key: '_o3d_origin_order_id', value: '165952' }] },
    202: { kind: 'found', meta: [{ key: 'auto_generate_coupon', value: 'yes' }] },
    203: { kind: 'found', meta: [{ key: 'generated_from_order_id', value: '160561' }] },
  })
  const plan = await buildWcStoreCreditSettlementPlan({
    coupon_lines: [
      line({ code: 'refund-by-stamp', discount: '52.06', discount_tax: '10.41', meta_data: [info(200, 'refund-by-stamp', 'smart_coupon', 62.47), stamp('_o3d_credit_refund', '181546')] }),
      line({ code: 'refund-by-post', discount: '31.34', discount_tax: '1.70', meta_data: [info(201, 'refund-by-post', 'smart_coupon', 33.04)] }),
      line({ code: 'goodwill', discount: '10', discount_tax: '0', meta_data: [info(202, 'goodwill', 'smart_coupon', 10)] }),
      line({ code: 'giftcard', discount: '8.83', discount_tax: '1.77', meta_data: [info(203, 'giftcard', 'smart_coupon', 10.6)] }),
      line({ code: 'tenoff', discount: '8.49', discount_tax: '1.70', meta_data: [info(300, 'tenoff', 'percent', 10.19)] }),
    ],
    meta_data: [],
  }, read)
  assert.ok(plan)
  assert.deepEqual(plan!.credits, [
    { code: 'refund-by-stamp', gross: '62.47', origin: 'refund', refundId: 181546 },
    { code: 'refund-by-post', gross: '33.04', origin: 'refund', refundId: 177656 },
    { code: 'goodwill', gross: '10', origin: 'issued' },
    { code: 'giftcard', gross: '10.6', origin: 'sold' },
  ])
  assert.deepEqual(asked, [201, 202, 203], 'the order item that carries a stamp needs no WooCommerce read, and a genuine coupon is never read')
})

test('an origin that cannot be established is UNKNOWN, never issued: the coupon is gone, unreadable, or carries no marker', async () => {
  const { read } = reader({ 401: { kind: 'unreadable' }, 402: { kind: 'found', meta: [] } })
  const plan = await buildWcStoreCreditSettlementPlan({
    coupon_lines: [
      line({ code: 'consumed', discount: '5', discount_tax: '0', meta_data: [info(400, 'consumed', 'smart_coupon', 5)] }),
      line({ code: 'flaky', discount: '5', discount_tax: '0', meta_data: [info(401, 'flaky', 'smart_coupon', 5)] }),
      line({ code: 'bare', discount: '5', discount_tax: '0', meta_data: [info(402, 'bare', 'smart_coupon', 5)] }),
    ],
    meta_data: [],
  }, read)
  assert.deepEqual(plan!.credits.map((c) => [c.code, c.origin]), [['consumed', 'unknown'], ['flaky', 'unknown'], ['bare', 'unknown']])
  assert.match(plan!.credits[0].why ?? '', /no longer exists/)
})

test('an order with no store credit has no plan', async () => {
  const { read, asked } = reader({})
  assert.equal(await buildWcStoreCreditSettlementPlan({ coupon_lines: [line({ code: 'x', discount: '1', discount_tax: '0.2', meta_data: [info(1, 'x', 'fixed_cart', 1.2)] })], meta_data: [] }, read), null)
  assert.equal(await buildWcStoreCreditSettlementPlan({ coupon_lines: [], meta_data: [] }, read), null)
  assert.deepEqual(asked, [])
})

test('the coupon id comes from coupon_info; the coupon reader says gone on a 404, unreadable on any other failure', async () => {
  assert.equal(couponIdOfLine({ meta_data: [info(77, 'a', 'smart_coupon', 1)] }), 77)
  assert.equal(couponIdOfLine({ meta_data: [] }), null)
  assert.equal(couponIdOfLine({ meta_data: [{ id: 1, key: 'coupon_info', value: 'not json' }] }), null)
  const paths: string[] = []
  const make = (result: { data: unknown; error?: string }) => wcCouponPostReader(async (path) => { paths.push(path); return result })
  assert.deepEqual(await make({ data: null, error: 'WC API error: 404 {"code":"woocommerce_rest_shop_coupon_invalid_id"}' })(5), { kind: 'gone' })
  assert.deepEqual(await make({ data: null, error: 'WC API error: 500 oops' })(5), { kind: 'unreadable' })
  assert.deepEqual(await make({ data: { id: 5 } })(5), { kind: 'unreadable' }, 'no meta_data is not an answer')
  assert.deepEqual(await make({ data: { meta_data: [{ key: 'a', value: 1 }] } })(5), { kind: 'found', meta: [{ key: 'a', value: 1 }] })
  assert.equal(paths[0], '/coupons/5')
})

/* --------------------------------------------------------------------------------------------- the customer's payment */

function core(over: { storeCreditSettled?: boolean; hasStoreCredit: boolean; paid?: boolean }) {
  return buildWcInvoiceCore({
    wcOrder: { total: '28.09', date_paid_gmt: over.paid === false ? '' : '2026-11-24T10:00:00', coupon_lines: [], meta_data: [], fee_lines: [] } as never,
    mappedLines: [{ productId: null, sku: 'A', qty: 1, unitPriceForeign: '31.34', description: 'Goods', discountAmount: 0, isFeeLine: false }] as never,
    lineRateIds: [null], ratesNow: new Map() as never,
    invoiceTaxTypes: { lines: [{ rateId: null, source: 'mapped', type: 'OUTPUT2' }], shipping: { rateId: null, type: 'OUTPUT2' }, discount: { rateId: null, source: 'default', type: 'OUTPUT2' } } as never,
    shippingRateId: null, orderDefaultTaxRateId: null, settings: { salesAccount: '200', shippingAccount: '260', discountAccount: '270' },
    amounts: { lineAmountsIncludeTax: false, shippingAmount: 14.18, orderLevelDiscountAmount: undefined },
    documentTotalsToTheOrder: true, hasStoreCredit: over.hasStoreCredit, unreconciledReason: null,
    ...(over.storeCreditSettled === undefined ? {} : { storeCreditSettled: over.storeCreditSettled }),
  })
}

test('PARITY, switch off: a credit order registers no payment (as ever); a no-credit order is untouched whichever way the new flag is passed', () => {
  const off = core({ hasStoreCredit: true })
  assert.equal(off._registerPayment, false)
  assert.equal(off._paymentAmount, undefined)
  assert.deepEqual(core({ hasStoreCredit: true, storeCreditSettled: false }), off)
  const cash = core({ hasStoreCredit: false })
  assert.equal(cash._registerPayment, true)
  assert.equal(cash._paymentAmount, 28.09)
  assert.deepEqual(core({ hasStoreCredit: false, storeCreditSettled: true }), cash, 'the flag changes nothing for an order with no credit')
})

test('SETTLEMENT ON: the customer payment is registered for the WooCommerce order total only (the cash part), never for the invoice total', () => {
  const on = core({ hasStoreCredit: true, storeCreditSettled: true })
  assert.equal(on._registerPayment, true)
  assert.equal(on._paymentAmount, 28.09, 'the order total, which already excludes the credit')
  // An unpaid order registers nothing, as ever.
  assert.equal(core({ hasStoreCredit: true, storeCreditSettled: true, paid: false })._registerPayment, false)
  // The document itself is the cash order's: the goods, shipping and tax codes are the same with and without credit.
  const withoutPayment = (c: Record<string, unknown>) => Object.fromEntries(Object.entries(c).filter(([k]) => k !== '_registerPayment' && k !== '_paymentAmount'))
  const onBody = withoutPayment(on)
  const cashBody = withoutPayment(core({ hasStoreCredit: false }))
  assert.deepEqual(onBody, cashBody, 'full goods value, normal tax: store credit never reduces a line or adds a discount')
})

/* --------------------------------------------------------------------------------------------- the EU VAT treatment of a credit order */

test('the EU VAT treatment: a credit order is skipped as ever while settlement is off; with it on it is treated and checked against the order total PLUS the credit', async () => {
  const { documentTotalOf } = await import('@/lib/connectors/woocommerce/sync/eu-vat-invoice-treatment')
  const { toDecimal } = await import('@/lib/domain/math/decimal')
  assert.equal(documentTotalOf({ wcOrder: { total: '28.09' } as never }), '28.09', 'no settled credit: the order total, unchanged')
  assert.equal(documentTotalOf({ wcOrder: { total: '28.09' } as never, settledCreditForeign: toDecimal('33.04') }), '61.13', 'the invoice states the full goods value')
  assert.equal(documentTotalOf({ wcOrder: { total: '' } as never }), '')
  const { readFileSync } = await import('node:fs')
  const src = readFileSync('lib/connectors/woocommerce/sync/eu-vat-invoice-treatment.ts', 'utf8')
  assert.match(src, /params\.storeCreditForeign\.gt\(0\) && params\.settledCreditForeign === undefined\) return \{ kind: 'skipped', why: 'store_credit' \}/, 'the import skip is lifted only for settled credit')
  assert.match(src, /previewTreatedSalesInvoice[\s\S]*if \(params\.storeCreditForeign\.gt\(0\)\) return \{ kind: 'skipped', why: 'store_credit' \}/, 'the held-invoice preview still skips a credit order')
})

test('an order paid ENTIRELY by credit (a zero total) registers no payment at all, even though WooCommerce stamps it paid', () => {
  const free = buildWcInvoiceCore({
    wcOrder: { total: '0.00', date_paid_gmt: '2026-11-24T10:00:00', coupon_lines: [], meta_data: [], fee_lines: [] } as never,
    mappedLines: [{ productId: null, sku: 'A', qty: 1, unitPriceForeign: '31.34', description: 'Goods', discountAmount: 0, isFeeLine: false }] as never,
    lineRateIds: [null], ratesNow: new Map() as never,
    invoiceTaxTypes: { lines: [{ rateId: null, source: 'mapped', type: 'OUTPUT2' }], shipping: { rateId: null, type: 'OUTPUT2' }, discount: { rateId: null, source: 'default', type: 'OUTPUT2' } } as never,
    shippingRateId: null, orderDefaultTaxRateId: null, settings: { salesAccount: '200' },
    amounts: { lineAmountsIncludeTax: false, shippingAmount: undefined, orderLevelDiscountAmount: undefined },
    documentTotalsToTheOrder: true, hasStoreCredit: true, storeCreditSettled: true, unreconciledReason: null,
  })
  assert.equal(free._registerPayment, false)
  assert.equal(free._paymentAmount, undefined)
})

test('a credit order that would be parked for a missing invoice number is not settled: it is withheld, with an Exceptions row and the real remedy', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync('lib/connectors/woocommerce/sync/order-import.ts', 'utf8')
  assert.match(src, /settlementSwitchOn && heldReason === null\s*\?\s*await buildWcStoreCreditSettlementPlan/, 'no plan (and so no settled payment) for a parked invoice')
  assert.match(src, /gate: 'SC_HELD_INVOICE_NOT_RELEASABLE'/)
  assert.match(src, /Post this invoice by hand in Xero once the number exists/)
})
