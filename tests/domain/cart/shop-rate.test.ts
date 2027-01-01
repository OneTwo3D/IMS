import assert from 'node:assert/strict'
import test from 'node:test'

import { CART_CURRENCY_SURCHARGES_KEY as KEY_FROM_SETTINGS } from '../../../lib/domain/cart/settings'
import { CART_CURRENCY_SURCHARGES_KEY, MAX_SURCHARGE_PERCENT, parseSurcharges, shopRate, toQuoteCurrency } from '../../../lib/domain/cart/quote/shop-rate'

const fx = (rate: string, surchargePercent: string) => ({ ok: true as const, rate, surchargePercent, asOf: '2026-12-24T00:00:00.000Z' })

test('the setting key and the cap', () => {
  assert.equal(CART_CURRENCY_SURCHARGES_KEY, 'cart_currency_surcharges')
  assert.equal(KEY_FROM_SETTINGS, CART_CURRENCY_SURCHARGES_KEY)
  assert.equal(MAX_SURCHARGE_PERCENT, '20')
})

test('parseSurcharges reads a percentage per currency', () => {
  assert.deepEqual(parseSurcharges('{"EUR":"2","USD":"2","NOK":"2"}', 'GBP'), { ok: true, byCurrency: { EUR: '2', USD: '2', NOK: '2' } })
  assert.deepEqual(parseSurcharges('{"EUR":"0","USD":"20","NOK":"1.67"}', 'GBP'), { ok: true, byCurrency: { EUR: '0', USD: '20', NOK: '1.67' } })
})

test('parseSurcharges: nothing stored and an empty object name no currency', () => {
  assert.deepEqual(parseSurcharges(null, 'GBP'), { ok: true, byCurrency: {} })
  assert.deepEqual(parseSurcharges('{}', 'GBP'), { ok: true, byCurrency: {} })
})

test('parseSurcharges refuses anything else, never reading it as no surcharge', () => {
  const refused = [
    '', 'two percent', '"2"', '2', 'null', '[]', '["2"]',
    '{"EUR":"21"}', '{"EUR":"20.01"}', '{"EUR":"-1"}', '{"EUR":"2.125"}', '{"EUR":""}', '{"EUR":" 2"}', '{"EUR":"2%"}', '{"EUR":"1e1"}',
    '{"EUR":2}', '{"EUR":null}', '{"eur":"2"}', '{"EURO":"2"}', '{"GBP":"2"}', '{"EUR":"2","USD":"x"}',
  ]
  for (const raw of refused) assert.deepEqual(parseSurcharges(raw, 'GBP'), { ok: false }, raw)
})

test('shopRate adds the surcharge to the rate without rounding', () => {
  assert.equal(shopRate(fx('1.173', '2')), '1.19646')
  assert.equal(shopRate(fx('1.173', '0')), '1.173')
  assert.equal(shopRate(fx('1.19604300', '1.67')), '1.2160169181')
})

test('toQuoteCurrency converts and rounds once, half away from zero', () => {
  assert.equal(toQuoteCurrency('5.00', fx('1.173', '2')), '5.98') // 5.9823
  assert.equal(toQuoteCurrency('1.00', fx('1.005', '0')), '1.01')
})

test('a blank amount, rate or surcharge is an error, not zero', () => {
  assert.throws(() => toQuoteCurrency('', fx('1.173', '2')), TypeError)
  assert.throws(() => shopRate(fx(' ', '2')), TypeError)
  assert.throws(() => shopRate(fx('1.173', '')), TypeError)
})
