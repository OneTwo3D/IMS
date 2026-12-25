import assert from 'node:assert/strict'
import test from 'node:test'
import { decideCurrencyDefault, missingRateBackstop, supplierCurrencyDefault, type CurrencyDefaultDecision } from '@/lib/domain/manufacturing/supplier-currency-default'

const currencies = [
  { code: 'EUR', usable: true },
  { code: 'USD', usable: false },
  { code: 'JPY', usable: false },
]

test('defaults to the supplier currency when it is base or the real lookup can rate it', () => {
  assert.equal(supplierCurrencyDefault({ supplierCurrency: 'EUR', baseCurrency: 'GBP', currencies }), 'EUR')
  assert.equal(supplierCurrencyDefault({ supplierCurrency: 'gbp', baseCurrency: 'GBP', currencies }), 'GBP')
})

test('does not default to an active currency the real lookup cannot rate (it would block Create)', () => {
  assert.equal(supplierCurrencyDefault({ supplierCurrency: 'USD', baseCurrency: 'GBP', currencies }), null)
})

test('does not default to an unknown / blank supplier currency or one whose rate came back missing', () => {
  assert.equal(supplierCurrencyDefault({ supplierCurrency: 'CHF', baseCurrency: 'GBP', currencies }), null)
  assert.equal(supplierCurrencyDefault({ supplierCurrency: '', baseCurrency: 'GBP', currencies }), null)
  assert.equal(supplierCurrencyDefault({ supplierCurrency: undefined, baseCurrency: 'GBP', currencies }), null)
  assert.equal(supplierCurrencyDefault({ supplierCurrency: 'EUR', baseCurrency: 'GBP', currencies, rejected: new Set(['EUR']) }), null)
})

const base = { touched: false, loading: false, baseCurrency: 'GBP', currencies, currency: 'GBP', currencySource: null as string | null }
const acme = { name: 'Acme', currency: 'EUR' }
const rows: { name: string; input: Parameters<typeof decideCurrencyDefault>[0]; expected: CurrencyDefaultDecision }[] = [
  { name: 'no manufacturer, nothing set from one', input: { ...base, supplier: undefined }, expected: { action: 'none' } },
  { name: 'manufacturer with a usable currency sets it', input: { ...base, supplier: acme }, expected: { action: 'set', currency: 'EUR', source: 'Acme' } },
  { name: 'already on that currency from that manufacturer', input: { ...base, supplier: acme, currency: 'EUR', currencySource: 'Acme' }, expected: { action: 'none' } },
  { name: 'A -> B sharing a currency updates the source name', input: { ...base, supplier: { name: 'Beta', currency: 'EUR' }, currency: 'EUR', currencySource: 'Acme' }, expected: { action: 'set', currency: 'EUR', source: 'Beta' } },
  { name: 'no usable currency after one was set from an earlier manufacturer goes back to base', input: { ...base, supplier: { name: 'Gamma', currency: 'USD' }, currency: 'EUR', currencySource: 'Acme' }, expected: { action: 'reset' } },
  { name: 'manufacturer cleared after a default goes back to base', input: { ...base, supplier: undefined, currency: 'EUR', currencySource: 'Acme' }, expected: { action: 'reset' } },
  { name: 'no usable currency and nothing set from a manufacturer leaves the currency alone', input: { ...base, supplier: { name: 'Gamma', currency: 'USD' } }, expected: { action: 'none' } },
  { name: 'a rejected (rate missing) currency is not defaulted again', input: { ...base, supplier: acme, rejected: new Set(['EUR']) }, expected: { action: 'none' } },
  { name: 'user picked a currency: never touched', input: { ...base, touched: true, supplier: acme }, expected: { action: 'none' } },
  { name: 'still loading: never touched', input: { ...base, loading: true, supplier: acme }, expected: { action: 'none' } },
]
for (const r of rows) test(`decideCurrencyDefault: ${r.name}`, () => assert.deepEqual(decideCurrencyDefault(r.input), r.expected))

const backstopBase = { touched: false, currencySource: 'Acme', fxCurrent: true, fx: { state: 'missing' }, currency: 'EUR', baseCurrency: 'GBP' }

test('backstop reverts a defaulted currency whose rate is missing and says so, naming manufacturer, currency and base', () => {
  const r = missingRateBackstop(backstopBase)
  assert.equal(r?.action, 'revert')
  assert.equal(r?.reject, 'EUR')
  assert.match(r?.note ?? '', /Acme's currency EUR has no exchange rate, so the order is left in GBP/)
})

test('backstop does nothing for a transient lookup failure, a user pick, a non-defaulted currency, a stale rate or a rate that is there', () => {
  assert.equal(missingRateBackstop({ ...backstopBase, fx: { state: 'missing', lookupFailed: true } }), null)
  assert.equal(missingRateBackstop({ ...backstopBase, touched: true }), null)
  assert.equal(missingRateBackstop({ ...backstopBase, currencySource: null }), null)
  assert.equal(missingRateBackstop({ ...backstopBase, fxCurrent: false }), null)
  assert.equal(missingRateBackstop({ ...backstopBase, fx: { state: 'ok' } }), null)
  assert.equal(missingRateBackstop({ ...backstopBase, fx: null }), null)
})
