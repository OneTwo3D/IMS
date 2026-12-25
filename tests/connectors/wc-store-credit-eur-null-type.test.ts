import assert from 'node:assert/strict'
import test from 'node:test'

import {
  checkWcStoreCreditReconciles,
  classifyWcCouponLines,
  planWcOrderCoupons,
  type WcCouponPlan,
} from '@/lib/connectors/woocommerce/sync/coupon-classification'
import { resolveWcOrderLevelDiscount } from '@/lib/connectors/woocommerce/sync/field-mapping'
import type { WcCouponLine, WcMeta } from '@/lib/connectors/woocommerce/sync/types'
import { toDecimal } from '@/lib/domain/math/decimal'

/**
 * Two real-payload shapes that used to refuse a whole order, and the one ruling that must NOT change:
 *
 *   1. A multi-currency (Aelia) order records `smart_coupons_contribution` in the BASE currency while the coupon lines and the
 *      total are in the order currency. The AMOUNT RULE compared the two as if they were one currency.
 *   2. A `coupon_info` record whose type slot is null (a loyalty-points voucher, say) is "no type recorded", not an unreadable
 *      record, so it must not refuse an order that carries no credit evidence at all.
 *   3. The store-credit reconcile stays EXACT: an order 0.015 out is still refused (owner ruling).
 *
 * The figures are the PII-free projection of live Smart Coupons orders (credit gross 62.47 EUR, contribution 45.57 in GBP).
 */

let metaId = 1
const meta = (key: string, value: unknown): WcMeta => ({ id: metaId++, key, value } as WcMeta)

function plan(couponLines: WcCouponLine[], orderMeta: WcMeta[], lineDiscountTotal = 0, currency = 'EUR'): WcCouponPlan {
  return planWcOrderCoupons({
    couponLines,
    orderMeta,
    lineDiscountTotalForeign: toDecimal(lineDiscountTotal),
    currency,
    baseCurrency: 'GBP',
    resolveResidual: (args) => resolveWcOrderLevelDiscount(args),
  })
}

function eurCredit(baseNet?: string, baseTax?: string): WcCouponLine {
  const m = [meta('coupon_info', '[11,"sc-eur","smart_coupon","62.47"]')]
  if (baseNet !== undefined) m.push(meta('discount_amount_base_currency', baseNet))
  if (baseTax !== undefined) m.push(meta('discount_amount_tax_base_currency', baseTax))
  return { id: metaId++, code: 'sc-eur', discount: '52.06', discount_tax: '10.41', meta_data: m } as WcCouponLine
}
const GBP_CONTRIBUTION = [meta('smart_coupons_contribution', { 'sc-eur': 45.57 })]

// --- 1. the contribution is in the base currency ------------------------------------------------------

test('EUR credit order: a base-currency contribution matches the coupon line base-currency figures and imports', () => {
  const p = plan([eurCredit('37.98', '7.59')], GBP_CONTRIBUTION)
  assert.equal(p.refusal, null, JSON.stringify(p.refusal))
  assert.equal(p.storeCreditForeign.toString(), '62.47', 'the credit is the order-currency gross, never the base-currency figure')
  assert.deepEqual(p.storeCreditCodes, ['sc-eur'])
})

test('EUR credit order: a base-currency contribution that matches nothing is still refused', () => {
  const p = plan([eurCredit('40.00', '7.59')], GBP_CONTRIBUTION)
  assert.equal(p.refusal?.kind, 'CREDIT_SIGNAL_CONFLICT')
})

test('EUR credit order: without the base-currency figures on the line the disagreement is still refused (fail closed)', () => {
  assert.equal(plan([eurCredit()], GBP_CONTRIBUTION).refusal?.kind, 'CREDIT_SIGNAL_CONFLICT')
  assert.equal(plan([eurCredit('37.98')], GBP_CONTRIBUTION).refusal?.kind, 'CREDIT_SIGNAL_CONFLICT', 'only one of the two figures')
  assert.equal(plan([eurCredit('abc', '7.59')], GBP_CONTRIBUTION).refusal?.kind, 'CREDIT_SIGNAL_CONFLICT', 'unreadable figure')
})

test('an order-currency contribution still passes with no base-currency figures (the Nov 2026 EUR shape)', () => {
  const p = plan([eurCredit()], [meta('smart_coupons_contribution', { 'sc-eur': 62.47 })])
  assert.equal(p.refusal, null)
  assert.equal(p.storeCreditForeign.toString(), '62.47')
})

test('two credit lines for one code need the base-currency figures on BOTH to be compared', () => {
  const a = eurCredit('20.00', '4.00')
  const b = { ...eurCredit(), meta_data: [meta('coupon_info', '[11,"sc-eur","smart_coupon","1"]')] } as WcCouponLine
  const p = plan([a, b], [meta('smart_coupons_contribution', { 'sc-eur': 24 })])
  assert.equal(p.refusal?.kind, 'CREDIT_SIGNAL_CONFLICT')
})

test('a base-currency (GBP) order keeps the 0.0025 rule: base figures equal to the line do not add the 0.01 allowance', () => {
  const gbp = { id: metaId++, code: 'sc-gbp', discount: '52.06', discount_tax: '10.41', meta_data: [meta('coupon_info', '[11,"sc-gbp","smart_coupon","62.47"]'), meta('discount_amount_base_currency', '52.06'), meta('discount_amount_tax_base_currency', '10.41')] } as WcCouponLine
  assert.equal(plan([gbp], [meta('smart_coupons_contribution', { 'sc-gbp': 62.46 })], 0, 'GBP').refusal?.kind, 'CREDIT_SIGNAL_CONFLICT', '0.01 off is refused')
  assert.equal(plan([gbp], [meta('smart_coupons_contribution', { 'sc-gbp': 62.47 })], 0, 'GBP').refusal, null)
})

test('a base-currency (GBP) order with STALE or per-component-rounded base figures is still held to 0.0025 (decided by currency, not by the size of the difference)', () => {
  // Base figures 0.006 away from the line (stale Aelia meta): the old size heuristic took them for a conversion and widened the allowance to 0.01.
  const gbp = { id: metaId++, code: 'sc-gbp', discount: '52.06', discount_tax: '10.41', meta_data: [meta('coupon_info', '[11,"sc-gbp","smart_coupon","62.47"]'), meta('discount_amount_base_currency', '52.06'), meta('discount_amount_tax_base_currency', '10.416')] } as WcCouponLine
  assert.equal(plan([gbp], [meta('smart_coupons_contribution', { 'sc-gbp': 62.476 })], 0, 'GBP').refusal?.kind, 'CREDIT_SIGNAL_CONFLICT')
  // A GBP order on a GBP shop whose contribution is 0.01 off its line is refused, base figures or none.
  assert.equal(plan([{ ...gbp, meta_data: [meta('coupon_info', '[11,"sc-gbp","smart_coupon","62.47"]')] } as WcCouponLine], [meta('smart_coupons_contribution', { 'sc-gbp': 62.46 })], 0, 'GBP').refusal?.kind, 'CREDIT_SIGNAL_CONFLICT')
})

test('without the base currency the fallback never applies (fail closed)', () => {
  const p = planWcOrderCoupons({ couponLines: [eurCredit('37.98', '7.59')], orderMeta: GBP_CONTRIBUTION, lineDiscountTotalForeign: toDecimal(0), currency: 'EUR', resolveResidual: (args) => resolveWcOrderLevelDiscount(args) })
  assert.equal(p.refusal?.kind, 'CREDIT_SIGNAL_CONFLICT')
})

// --- 3. the reconcile tolerance is unchanged ----------------------------------------------------------

test('the strict reconcile still refuses an EUR order that is 0.015 out (owner ruling: not widened)', () => {
  const base = {
    subtotalForeign: toDecimal('200.00'), taxForeign: toDecimal('40.005'), shippingForeign: toDecimal('0'),
    orderLevelDiscountForeign: toDecimal('0'), storeCreditForeign: toDecimal('100.29'), currency: 'EUR',
  }
  const refused = checkWcStoreCreditReconciles({ ...base, orderTotalForeign: toDecimal('139.70') })
  assert.equal(refused.ok, false)
  if (!refused.ok) {
    assert.equal(refused.difference.toString(), '0.015')
    assert.equal(refused.tolerance.toString(), '0.005')
  }
  assert.equal(checkWcStoreCreditReconciles({ ...base, orderTotalForeign: toDecimal('139.71') }).ok, true, 'half a minor unit with unrounded tax is still allowed')
})

// --- 2. a null coupon_info type is "no type recorded" -------------------------------------------------

const nullTyped = (code = 'wlr-abc', value = `[5,"${code}",null,"10"]`): WcCouponLine =>
  ({ id: metaId++, code, discount: '10.00', discount_tax: '0.00', meta_data: [meta('coupon_info', value)] }) as WcCouponLine

test('a null-type coupon whose money is on the lines imports as a carried discount (no credit evidence)', () => {
  const p = plan([nullTyped()], [], 10, 'GBP')
  assert.equal(p.refusal, null, JSON.stringify(p.refusal))
  assert.equal(p.storeCreditForeign.toString(), '0')
  assert.equal(p.genuineCouponNet.toString(), '10')
  const classified = classifyWcCouponLines([nullTyped()], [])
  assert.equal(classified.lines[0].kind, 'UNKNOWN')
  assert.equal(classified.lines[0].creditConflict, false)
  assert.equal(classified.signalProblems.length, 0)
})

test('a blank-string type slot is the same as null', () => {
  assert.equal(plan([nullTyped('wlr-x', '[5,"wlr-x","","10"]')], [], 10, 'GBP').refusal, null)
})

test('a null-type coupon whose money is NOT on the lines is refused by the allocation path, not as a credit conflict', () => {
  const p = plan([nullTyped()], [], 0, 'GBP')
  assert.equal(p.refusal?.kind, 'UNKNOWN_COUPON_TYPE')
})

test('a null-type coupon that the contribution record lists is the clean credit shape', () => {
  const line = { ...nullTyped('sc-x', '[5,"sc-x",null,"10"]'), discount: '8.00', discount_tax: '2.00' } as WcCouponLine
  const p = plan([line], [meta('smart_coupons_contribution', { 'sc-x': 10 })], 0, 'GBP')
  assert.equal(p.refusal, null)
  assert.equal(p.storeCreditForeign.toString(), '10')
})

test('a null-type coupon whose code says store credit is still refused', () => {
  const p = plan([nullTyped('store-credit-1')], [], 10, 'GBP')
  assert.equal(p.refusal?.kind, 'CREDIT_SIGNAL_CONFLICT')
})

test('a genuinely malformed coupon_info still refuses the order', () => {
  for (const value of ['not json', '"abc"', '[]', '[1,"x"]', '[1,"x",5,"3"]', '{"a":1}', null, '']) {
    const p = plan([nullTyped('wlr-m', value as string)], [], 10, 'GBP')
    assert.equal(p.refusal?.kind, 'CREDIT_SIGNAL_CONFLICT', `coupon_info ${JSON.stringify(value)}`)
  }
})

test('two coupon_info records that disagree (one null, one typed) are unreadable and refuse the order', () => {
  const line = { ...nullTyped(), meta_data: [meta('coupon_info', '[5,"wlr-abc",null,"10"]'), meta('coupon_info', '[5,"wlr-abc","fixed_cart","10"]')] } as WcCouponLine
  assert.equal(plan([line], [], 10, 'GBP').refusal?.kind, 'CREDIT_SIGNAL_CONFLICT')
})

test('a coupon with no type record at all (absent coupon_info and coupon_data) is still refused', () => {
  const line = { id: metaId++, code: 'plain', discount: '10.00', discount_tax: '0.00', meta_data: [] } as WcCouponLine
  assert.equal(plan([line], [], 10, 'GBP').refusal?.kind, 'CREDIT_SIGNAL_CONFLICT')
})
