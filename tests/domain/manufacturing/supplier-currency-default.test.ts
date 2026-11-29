import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { supplierCurrencyDefault } from '@/lib/domain/manufacturing/supplier-currency-default'

const currencies = [
  { code: 'EUR', latestRate: 1.17 },
  { code: 'USD', latestRate: null },
  { code: 'JPY', latestRate: 0 },
]

test('defaults to the supplier currency when it is base or has a usable rate', () => {
  assert.equal(supplierCurrencyDefault({ supplierCurrency: 'EUR', baseCurrency: 'GBP', currencies }), 'EUR')
  assert.equal(supplierCurrencyDefault({ supplierCurrency: 'gbp', baseCurrency: 'GBP', currencies }), 'GBP')
})

test('does not default to an active currency with no usable rate (it would block Create)', () => {
  assert.equal(supplierCurrencyDefault({ supplierCurrency: 'USD', baseCurrency: 'GBP', currencies }), null)
  assert.equal(supplierCurrencyDefault({ supplierCurrency: 'JPY', baseCurrency: 'GBP', currencies }), null)
})

test('does not default to an unknown / inactive / blank supplier currency', () => {
  assert.equal(supplierCurrencyDefault({ supplierCurrency: 'CHF', baseCurrency: 'GBP', currencies }), null)
  assert.equal(supplierCurrencyDefault({ supplierCurrency: '', baseCurrency: 'GBP', currencies }), null)
  assert.equal(supplierCurrencyDefault({ supplierCurrency: undefined, baseCurrency: 'GBP', currencies }), null)
})

test('the create dialog follows the manufacturer only while the user has not picked a currency, and the pre-fill goes through the same path (render-time default off manufacturerId)', async () => {
  const src = await readFile(path.join(process.cwd(), 'app/(dashboard)/manufacturing/manufacturing-client.tsx'), 'utf8')
  assert.match(src, /supplierCurrencyDefault\(/)
  assert.match(src, /currencyTouched/)
  assert.match(src, /Currency set from /)
  // the pre-fill must not bypass the default: it sets the manufacturer, and the default reads manufacturerId
  assert.match(src, /if \(!currencyTouched && !loading\)/)
})
