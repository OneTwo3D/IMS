import assert from 'node:assert/strict'
import test from 'node:test'

import { computeQuote, emptyState, finishQuote } from '../../../lib/domain/cart/quote/compute-quote'
import { ENGINE_VERSION, type ProductFact, type QuoteFacts, type QuoteInput, type QuoteState } from '../../../lib/domain/cart/quote/types'
import { sumExact, sumMoney, toExact, toMoney, toMoneyHalfDown } from '../../../lib/domain/cart/quote/money'
import { failingDuty, failingShipping, fixedBalances, fixedBusinessId, fixedDuty, fixedShipping } from '../../../lib/domain/cart/providers/test-providers'
import type { DutyRequest, ShippingRequest } from '../../../lib/domain/cart/providers/types'

const input: QuoteInput = {
  lines: [{ productId: 'p1', quantity: 3 }],
  customer: { kind: 'guest' },
  customerType: 'private',
  vatNumber: null,
  eori: null,
  shipTo: { country: 'GB', postcode: 'CB1 1AA' },
  billTo: null,
  currency: 'GBP',
  codes: [],
  shippingOptionId: null,
  pricedAt: '2026-12-24T10:00:00.000Z',
}

const part: ProductFact = {
  productId: 'p1', sku: 'SKU-1', name: 'Part', type: 'SIMPLE', lifecycleStatus: 'ACTIVE', sellable: true,
  salesPriceBase: '12.49', salePriceBase: '9.99', salesPriceTaxInclusive: false, taxCategory: 'STANDARD',
  parentProductId: null, categoryIds: ['c1'], categoryIdsWithAncestors: ['c1'], brandIds: [], hsCodes: ['848590'], countryOfOrigin: 'GB', weightKg: '0.1', oversellAllowed: false,
  lengthCm: null, widthCm: null, heightCm: null, shippingClass: null, originCode: null, isBackorder: false,
}

function frozenCopy<T>(value: T): T {
  const freeze = (v: unknown): unknown => {
    if (v && typeof v === 'object') { Object.values(v).forEach(freeze); Object.freeze(v) }
    return v
  }
  return freeze(structuredClone(value)) as T
}

test('computeQuote with no lines is incomplete', () => {
  const quote = computeQuote({ ...input, lines: [] }, {})
  assert.equal(quote.status, 'incomplete')
  assert.ok(quote.status === 'incomplete')
  assert.deepEqual(quote.reasons, ['no_lines'])
  assert.equal('grandTotal' in quote.totals, false)
  assert.equal('amountDue' in quote, false)
  assert.equal(quote.engineVersion, ENGINE_VERSION)
  assert.equal(quote.currency, 'GBP')
  assert.equal(quote.pricedAt, input.pricedAt)
})

test('computeQuote with lines and no ship-to is incomplete with no_address', () => {
  const quote = computeQuote({ ...input, shipTo: null }, { baseCurrency: 'GBP', products: [part], rules: { ok: true, rules: [] } })
  assert.ok(quote.status === 'incomplete')
  assert.deepEqual(quote.reasons, ['no_address'])
})

test('computeQuote reports every reason at once, in a stable order', () => {
  const quote = computeQuote({ ...input, lines: [], shipTo: null }, {})
  assert.ok(quote.status === 'incomplete')
  assert.deepEqual(quote.reasons, ['no_lines', 'no_address'])
})

test('a basket whose lines no step priced is never complete', () => {
  const quote = computeQuote(input, {})
  assert.ok(quote.status === 'incomplete')
  assert.deepEqual(quote.reasons, ['product_unavailable'])
})

test('computeQuote is pure', () => {
  const facts: QuoteFacts = {
    customerRoles: ['customer'], shipping: { ok: false, reason: 'not_requested', code: 'x' },
    baseCurrency: 'GBP', fx: { ok: true, rate: '1.17300000', surchargePercent: '2', asOf: input.pricedAt },
    products: [part],
  }
  const eur: QuoteInput = { ...input, currency: 'EUR' }
  const first = computeQuote(eur, facts)
  assert.equal(first.lines.length, 1)
  assert.deepEqual(computeQuote(eur, facts), first)
  assert.deepEqual(computeQuote(frozenCopy(eur), frozenCopy(facts)), first)
})

test('a new state has both coupon flags off and nothing in it', () => {
  const state = emptyState()
  assert.equal(state.ordinaryCouponAccepted, false)
  assert.equal(state.freeShippingByCoupon, false)
  assert.deepEqual([state.lines, state.reasons, state.trace, state.totals], [[], [], [], {}])
})

const totals = {
  goodsSubtotal: '1.00', ruleDiscountTotal: '0.00', couponDiscountTotal: '0.00', goodsNet: '1.00',
  shippingNet: '0.00', feesNet: '0.00', taxByRate: [], taxTotal: '0.00', grandTotal: '1.00',
}
const pricedState = (over: Partial<QuoteState>): QuoteState => ({ ...emptyState(), totals, amountDue: '1.00', ...over })

test('finishQuote lists each reason once, in the declared order, and drops the grand total', () => {
  const state = frozenCopy(pricedState({ reasons: ['duty_unavailable', 'no_exchange_rate', 'duty_unavailable', 'no_address'] }))
  const quote = finishQuote(input, state)
  assert.ok(quote.status === 'incomplete')
  assert.deepEqual(quote.reasons, ['no_address', 'no_exchange_rate', 'duty_unavailable'])
  assert.equal('grandTotal' in quote.totals, false)
  assert.equal(quote.totals.goodsNet, '1.00')
  assert.equal('amountDue' in quote, false)
  assert.equal('credit' in quote, false)
})

test('finishQuote is complete only with no reason, a grand total and an amount due', () => {
  const line = { productId: 'p1' } as QuoteState['lines'][number]
  const complete = finishQuote(input, pricedState({ lines: [line] }))
  assert.ok(complete.status === 'complete')
  assert.equal(complete.totals.grandTotal, '1.00')
  assert.equal(complete.amountDue, '1.00')
  assert.deepEqual(complete.credit, { applied: [], total: '0.00' })
  assert.equal('reasons' in complete, false)
  assert.equal(finishQuote(input, pricedState({ lines: [line], totals: {} })).status, 'incomplete')
  assert.equal(finishQuote(input, pricedState({ lines: [line], amountDue: null })).status, 'incomplete')
})

test('toMoney rounds half up', () => {
  assert.equal(toMoney('1.005'), '1.01')
  assert.equal(toMoney('2.675'), '2.68')
  assert.equal(toMoney('-1.005'), '-1.01')
  assert.equal(toMoney(0), '0.00')
  assert.equal(toMoney('-0.001'), '0.00')
})

test('toMoneyHalfDown sends an exact half down', () => {
  assert.equal(toMoneyHalfDown('0.125'), '0.12')
  assert.equal(toMoneyHalfDown('0.1251'), '0.13')
  assert.equal(toMoneyHalfDown('0.126'), '0.13')
})

test('toExact keeps fractions', () => {
  assert.equal(toExact('13.473'), '13.473')
  assert.equal(toExact('13.4'), '13.40')
  assert.equal(toExact('13.470'), '13.47')
  assert.equal(toExact('0.00000001'), '0.00000001')
})

test('a missing amount never becomes zero', () => {
  for (const bad of [null, undefined, '', '  ', 'abc', Number.NaN, Number.POSITIVE_INFINITY]) {
    const value = bad as unknown as string
    for (const call of [() => toMoney(value), () => toMoneyHalfDown(value), () => toExact(value), () => sumMoney(['1.00', value]), () => sumExact([value])]) {
      assert.throws(call, Error, String(bad))
    }
  }
})

test('sums are exact decimals', () => {
  assert.equal(sumMoney(['0.10', '0.20', '0.03']), '0.33')
  assert.equal(sumMoney([]), '0.00')
  assert.equal(sumExact(['13.473', '0.10']), '13.573')
  assert.equal(sumExact([]), '0.00')
})

test('the test providers return what they were given and record their calls', async () => {
  const shippingRequest = { currency: 'GBP' } as ShippingRequest
  const dutyRequest = { currency: 'USD' } as DutyRequest
  const options = [{ id: 'A', label: 'A', courierKey: null, net: '3.95', dutiesIncluded: false, source: 'provider' as const }]
  const dutyQuote = { state: 'none' as const, duty: '0.00', salesTax: '0.00', additional: '0.00', excise: '0.00', handling: '0.00', unionHandling: '0.00', currency: 'USD' }

  const shipping = fixedShipping(options)
  assert.deepEqual(await shipping.options(shippingRequest), { ok: true, value: options })
  assert.deepEqual(shipping.calls, [shippingRequest])
  const duty = fixedDuty(dutyQuote)
  assert.deepEqual(await duty.quote(dutyRequest), { ok: true, value: dutyQuote })
  assert.deepEqual(duty.calls, [dutyRequest])
  const noShipping = failingShipping('timeout')
  assert.deepEqual(await noShipping.options(shippingRequest), { ok: false, reason: 'timeout', code: 'test_timeout' })
  assert.equal(noShipping.calls.length, 1)
  const noDuty = failingDuty('error')
  assert.deepEqual(await noDuty.quote(dutyRequest), { ok: false, reason: 'error', code: 'test_error' })
  assert.equal(noDuty.calls.length, 1)
  const balances = fixedBalances([{ index: 0, balance: '10.00', currency: 'GBP' }])
  assert.deepEqual(await balances.balances(['CODE'], 'EUR'), { ok: true, value: [{ index: 0, balance: '10.00', currency: 'GBP' }] })
  assert.deepEqual(balances.calls, [{ codes: ['CODE'], currency: 'EUR' }])
  const businessId = fixedBusinessId({ state: 'invalid' })
  const check = { vatNumber: 'FR1', eori: null, country: 'FR' }
  assert.deepEqual(await businessId.check(check), { state: 'invalid' })
  assert.deepEqual(businessId.calls, [check])
})
