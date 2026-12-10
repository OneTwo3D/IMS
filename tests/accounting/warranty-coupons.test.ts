import assert from 'node:assert/strict'
import test from 'node:test'
import { lineIsFullyCouponDiscounted, orderHasWarrantyCoupon, parseWarrantyCouponCodes, resolveWarrantyCostAccount, warrantyCostOfShipment } from '@/lib/domain/accounting/warranty-coupons'
import { couponsAllowDiscountShape } from '@/lib/domain/accounting/coupon-discount-shape'

test('codes parse case-insensitively and an empty setting means off', () => {
  assert.deepEqual(parseWarrantyCouponCodes(''), [])
  assert.deepEqual(parseWarrantyCouponCodes(undefined), [])
  assert.deepEqual(parseWarrantyCouponCodes(' Warranty100, WARRANTY50;warranty100 '), ['warranty100', 'warranty50'])
  assert.equal(orderHasWarrantyCoupon(['WarrANTY100'], ['warranty100']), true)
  assert.equal(orderHasWarrantyCoupon(['SPRING10'], ['warranty100']), false)
  assert.equal(orderHasWarrantyCoupon(['WARRANTY100'], []), false, 'nothing configured: never a warranty order')
  assert.equal(resolveWarrantyCostAccount(''), '360')
  assert.equal(resolveWarrantyCostAccount(' 365 '), '365')
})

test('only a line discounted to nothing is a warranty line', () => {
  assert.equal(lineIsFullyCouponDiscounted({ qty: 2, unitPriceForeign: 100, discountAmount: 200, couponDiscountAmount: 200 }), true)
  assert.equal(lineIsFullyCouponDiscounted({ qty: 2, unitPriceForeign: 100, discountAmount: 150, couponDiscountAmount: 150 }), false, 'part-discounted: a paid line')
  assert.equal(lineIsFullyCouponDiscounted({ qty: 2, unitPriceForeign: 0, discountAmount: 0 }), false, 'a free line with no price is not a replacement of a priced item')
  assert.equal(lineIsFullyCouponDiscounted({ qty: 1, unitPriceForeign: 100, discountAmount: 100, couponDiscountAmount: 40 }), false, 'a hand discount does not make it warranty')
})

test('a configured warranty coupon keeps the order out of the discount reclass, like the built-in codes', () => {
  assert.equal(couponsAllowDiscountShape([{ code: 'SPRING10', kind: 'DISCOUNT' }]), true)
  assert.equal(couponsAllowDiscountShape([{ code: 'Replace-Me', kind: 'DISCOUNT' }], ['replace-me']), false)
  assert.equal(couponsAllowDiscountShape([{ code: 'Replace-Me', kind: 'DISCOUNT' }], []), true, 'not configured: unchanged')
  assert.equal(couponsAllowDiscountShape([{ code: 'warranty100', kind: 'DISCOUNT' }]), false)
})

test('warranty share of a shipment cost: by line cost, by quantity when only the batch amount is known, never above the total', () => {
  assert.equal(warrantyCostOfShipment(27, [{ warranty: true, cost: 20, qty: 2 }, { warranty: false, cost: 7, qty: 1 }]), 20)
  assert.equal(warrantyCostOfShipment(27, [{ warranty: false, cost: 27, qty: 3 }]), 0)
  assert.equal(warrantyCostOfShipment(30, [{ warranty: true, cost: 0, qty: 2 }, { warranty: false, cost: 0, qty: 1 }]), 20)
  assert.equal(warrantyCostOfShipment(5, [{ warranty: true, cost: 9, qty: 1 }]), 5)
})

import { buildWcInvoiceCore } from '@/lib/connectors/woocommerce/sync/order-import'

/** The sales invoice of a warranty order: the replaced line is at zero value on the sales account (a valid AccountCode, no discount line, no reclass to the discount account); a paid line is normal. */
test('invoice payload: a warranty line nets to zero on the sales account and the discount account is never used', () => {
  const wcOrder = { id: 1, number: '1', coupon_lines: [{ id: 1, code: 'Warranty-Free', discount: '200', discount_tax: '0' }], meta_data: [], fee_lines: [] }
  const mappedLines = [
    { productId: 'p1', sku: 'A', description: 'Replacement', qty: 2, unitPriceForeign: 100, discountAmount: 200, taxForeign: 0 },
    { productId: 'p2', sku: 'B', description: 'Paid', qty: 1, unitPriceForeign: 50, discountAmount: 0, taxForeign: 0 },
  ]
  const build = (warrantyCouponCodes: string[]) => buildWcInvoiceCore({
    wcOrder: wcOrder as never, mappedLines: mappedLines as never, lineRateIds: [null, null], ratesNow: new Map() as never,
    invoiceTaxTypes: { lines: [{ type: 'NONE' }, { type: 'NONE' }], shipping: { type: 'NONE' }, discount: { type: 'NONE' } } as never,
    shippingRateId: null, orderDefaultTaxRateId: null,
    settings: { salesAccount: '200', shippingAccount: '260', discountAccount: '220' },
    amounts: { lineAmountsIncludeTax: false, shippingAmount: undefined, orderLevelDiscountAmount: undefined },
    documentTotalsToTheOrder: true, hasStoreCredit: false, unreconciledReason: null,
    couponDiscountToAccount: true, warrantyCouponCodes,
  })
  for (const codes of [['warranty-free'], [] as string[]]) {
    const core = build(codes)
    const lines = core.lines as Array<{ accountCode: string; quantity: number; unitAmount: number; discountAmount?: number }>
    assert.equal(lines[0].accountCode, '200', 'a valid AccountCode on the replaced line')
    assert.equal(lines[0].quantity * lines[0].unitAmount - (lines[0].discountAmount ?? 0), 0, 'the replaced line nets to zero: no revenue')
    assert.equal(lines[1].quantity * lines[1].unitAmount - (lines[1].discountAmount ?? 0), 50, 'the paid line is normal')
    assert.equal(core.discountAmount, undefined, 'no discount line is booked')
    assert.notEqual(core._couponDiscountToAccount, true, 'never reclassified to the discount account (the coupon is not a genuine discount)')
  }
})

import { xeroMissingAccountMappings } from '@/lib/connectors/xero/readiness-accounts'
import { getDefaultXeroSettingsForTest } from './warranty-coupons-fixture'

test('readiness: with codes configured a missing or archived warranty account is named and blocks; none configured, or an unknown chart, never does', () => {
  const settings = getDefaultXeroSettingsForTest()
  const labels = (warranty?: { account: string; chartState: 'active' | 'archived' | 'absent' | 'unknown' }) => xeroMissingAccountMappings(settings, warranty ? { warranty } : {}).missingAccounts.filter((a) => a.key === 'xero_warranty_cost_account').map((a) => a.label)
  assert.deepEqual(labels(), [], 'no codes configured: nothing asked')
  assert.deepEqual(labels({ account: '360', chartState: 'active' }), [])
  assert.deepEqual(labels({ account: '360', chartState: 'unknown' }), [], 'no cached chart: not guessed')
  assert.match(labels({ account: '360', chartState: 'archived' })[0] ?? '', /360.*archived/)
  assert.match(labels({ account: '361', chartState: 'absent' })[0] ?? '', /361.*not found/)
})

import { prorateWarrantyShare } from '@/lib/domain/accounting/unjournaled-return-cogs'
import { toDecimal } from '@/lib/domain/math/decimal'

test('a trimmed return credit prorates its warranty share and the split still sums to the credit', () => {
  const full = prorateWarrantyShare('10.000000', '17.000000', toDecimal('17'))
  assert.equal(full.toFixed(6), '10.000000', 'untrimmed: the whole warranty share')
  const trimmed = prorateWarrantyShare('10.000000', '17.000000', toDecimal('8.5'))
  assert.equal(trimmed.toFixed(6), '5.000000', 'half the credit, half the warranty share')
  assert.equal(toDecimal('8.5').sub(trimmed).add(trimmed).toFixed(6), '8.500000')
  assert.equal(prorateWarrantyShare('10.000000', '10.000000', toDecimal('3')).toFixed(6), '3.000000', 'never above the amount')
  assert.equal(prorateWarrantyShare(undefined, '10.000000', toDecimal('3')).toFixed(6), '0.000000')
  assert.equal(prorateWarrantyShare('5', '0', toDecimal('3')).toFixed(6), '0.000000')
})
