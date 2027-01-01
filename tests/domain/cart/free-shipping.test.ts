import assert from 'node:assert/strict'
import test from 'node:test'

import { CART_FREE_SHIPPING_METHODS_KEY, freeShippingOption, parseFreeShippingMethods, type FreeShippingMethod } from '../../../lib/domain/cart/quote/free-shipping'

// The labels in the other languages are stand-ins: the shop's translations are entered by staff.
const labels = { en: 'Free shipping - 2 to 3 business days', de: 'DE stand-in', fr: 'FR stand-in', es: 'ES stand-in' }
const uk: FreeShippingMethod = { id: 'free_shipping:127', labels, courierKey: null, countries: ['GB'], requires: 'either', minAmount: '30.00', ignoreDiscounts: true }
const world: FreeShippingMethod = { ...uk, id: 'free_shipping:153', countries: ['*'], requires: 'coupon', minAmount: null, ignoreDiscounts: false }

const basket = { country: 'GB', locale: 'en' as const, subtotalBeforeDiscounts: '30.00', subtotalAfterDiscounts: '30.00', couponGrants: false, minAmountInQuoteCurrency: (gbp: string) => gbp }
const offered = (methods: FreeShippingMethod[], over: Partial<typeof basket> = {}) => freeShippingOption({ ok: true, methods }, { ...basket, ...over })

test('the key', () => {
  assert.equal(CART_FREE_SHIPPING_METHODS_KEY, 'cart_free_shipping_methods')
})

test('no row and an empty list are no methods', () => {
  assert.deepEqual(parseFreeShippingMethods(null), { ok: true, methods: [] })
  assert.deepEqual(parseFreeShippingMethods('[]'), { ok: true, methods: [] })
})

test('a valid setting is read as it is', () => {
  const methods = [uk, world, { ...uk, id: 'free_shipping:152', countries: ['GG', 'IM', 'JE'], requires: 'none' as const, minAmount: '50', courierKey: 'stand-in' }]
  assert.deepEqual(parseFreeShippingMethods(JSON.stringify(methods)), { ok: true, methods })
})

test('a setting that does not follow the rules is refused as a whole', () => {
  const one = (over: Record<string, unknown>) => JSON.stringify([{ ...uk, ...over }])
  const without = (key: keyof FreeShippingMethod) => JSON.stringify([Object.fromEntries(Object.entries(uk).filter(([name]) => name !== key))])
  const bad: [string, string][] = [
    ['not JSON', 'nonsense'], ['blank', ''], ['an object', '{}'], ['text', '"free"'], ['null', 'null'], ['an entry that is no object', '[1]'], ['an entry that is a list', '[[]]'],
    ['unknown requires', one({ requires: 'sometimes' })], ['no requires', without('requires')],
    ['an empty label', one({ labels: { ...labels, fr: ' ' } })], ['a missing language', one({ labels: { en: 'a', de: 'b', fr: 'c' } })], ['no labels', without('labels')], ['another language', one({ labels: { ...labels, it: 'x' } })],
    ['either without a minimum', one({ minAmount: null })], ['min_amount without a minimum', one({ requires: 'min_amount', minAmount: null })], ['both without a minimum', one({ requires: 'both', minAmount: null })],
    ['a missing minimum key', without('minAmount')], ['a number as the minimum', one({ minAmount: 30 })], ['a negative minimum', one({ minAmount: '-1' })], ['a comma', one({ minAmount: '30,00' })], ['three decimals', one({ minAmount: '30.001' })], ['a blank minimum', one({ requires: 'coupon', minAmount: '' })],
    ['no courier key', without('courierKey')], ['an empty courier key', one({ courierKey: '' })], ['no ignoreDiscounts', without('ignoreDiscounts')], ['ignoreDiscounts as text', one({ ignoreDiscounts: 'yes' })],
    ['an id that is not the shop\'s', one({ id: 'flat_rate:1' })], ['no id', without('id')],
    ['no countries', one({ countries: [] })], ['countries as text', one({ countries: 'GB' })], ['a lower-case country', one({ countries: ['gb'] })], ['UK', one({ countries: ['UK'] })], ['a country twice', one({ countries: ['GB', 'GB'] })], ['a star beside a country', one({ countries: ['*', 'GB'] })],
    ['an unknown field', one({ ignoreDiscount: true })],
    ['two methods with one id', JSON.stringify([uk, { ...world, id: uk.id }])],
    ['two methods for one country', JSON.stringify([uk, { ...world, countries: ['FR', 'GB'] }])],
    ['two methods for every other country', JSON.stringify([world, { ...world, id: 'free_shipping:156' }])],
  ]
  for (const [name, raw] of bad) assert.deepEqual(parseFreeShippingMethods(raw), { ok: false }, name)
})

test('the option of a method', () => {
  assert.deepEqual(offered([uk, world]), { id: 'free_shipping:127', label: labels.en, courierKey: null, net: '0.00', dutiesIncluded: false, source: 'free_shipping' })
  assert.equal(offered([{ ...uk, courierKey: 'stand-in' }])!.courierKey, 'stand-in')
  assert.equal(offered([uk], { locale: 'fr' as never })!.label, labels.fr)
})

test('a country named by a method gets that method, every other country the star method', () => {
  assert.equal(offered([world, uk], { couponGrants: true })!.id, uk.id)
  assert.equal(offered([uk, world], { couponGrants: true, country: 'US' })!.id, world.id)
  assert.equal(offered([uk], { couponGrants: true, country: 'US' }), null)
  // The named method that is not met does not fall back to the star method.
  assert.equal(offered([uk, { ...world, requires: 'none' }], { subtotalBeforeDiscounts: '1.00' }), null)
  for (const country of ['', 'ZZ', 'XI', 'DEU']) assert.equal(offered([{ ...world, requires: 'none' }], { country }), null, country)
})

test('what each requirement needs', () => {
  // offered for: 29.99, 30.00, 29.99 with a coupon, 30.00 with a coupon
  const table: [FreeShippingMethod['requires'], boolean[]][] = [
    ['none', [true, true, true, true]], ['coupon', [false, false, true, true]], ['min_amount', [false, true, false, true]],
    ['either', [false, true, true, true]], ['both', [false, false, false, true]],
  ]
  for (const [requires, expected] of table) {
    const is = (subtotal: string, couponGrants: boolean) => offered([{ ...uk, requires }], { subtotalBeforeDiscounts: subtotal, couponGrants }) !== null
    assert.deepEqual([is('29.99', false), is('30.00', false), is('29.99', true), is('30.00', true)], expected, requires)
  }
})

test('which subtotal is compared, and in which currency', () => {
  const subtotals = { subtotalBeforeDiscounts: '40.00', subtotalAfterDiscounts: '20.00' }
  assert.notEqual(offered([uk], subtotals), null)
  assert.equal(offered([{ ...uk, ignoreDiscounts: false }], subtotals), null)
  assert.equal(offered([uk], { minAmountInQuoteCurrency: () => '30.01' }), null)
})

test('an unreadable setting offers nothing: the caller must look at it', () => {
  assert.equal(freeShippingOption({ ok: false }, { ...basket, couponGrants: true }), null)
})

test('a country that is no known code refuses the setting', () => {
  const method = { id: 'free_shipping:1', labels: { en: 'a', de: 'b', fr: 'c', es: 'd' }, courierKey: null, countries: ['ZZ'], requires: 'none', minAmount: null, ignoreDiscounts: true }
  assert.deepEqual(parseFreeShippingMethods(JSON.stringify([method])), { ok: false })
  assert.equal(parseFreeShippingMethods(JSON.stringify([{ ...method, countries: ['XK'] }])).ok, true)
})
