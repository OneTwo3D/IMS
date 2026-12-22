/** A resumed freight PO is recorded as synced only when the existing IMS order matches the plan (supplier, currency, rate, cost lines, VAT, totals, landed-cost method). */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { freightOrderMismatch, type ExistingFreightOrder } from '../../lib/qoblex-delta/freight-verify.ts'

const plan = { costLines: [{ description: 'Sea freight', amount: 120.5 }, { description: 'Duty', amount: 40 }] }
const wanted = { supplierName: 'Acme Freight', currency: 'USD', fxRateToBase: 1.25 }
const line = (description: string, amountForeign: string, amountBase: string, sortOrder: number) => ({ description, amountForeign, amountBase, vatable: false, distributionMethod: 'BY_VALUE', kind: null, sortOrder })
const SEA = line('Sea freight', '120.5000', '96.4000', 0)
const DUTY = line('Duty', '40.0000', '32.0000', 1)
const existing = (over: Partial<ExistingFreightOrder> = {}): ExistingFreightOrder => ({
  supplierName: 'acme freight ',
  currency: 'USD',
  fxRateToBase: '1.25000000',
  landedCostMethod: 'BY_VALUE',
  pricesIncludeVat: false,
  taxRatePercent: null,
  subtotalForeign: '160.5000',
  subtotalBase: '128.4000',
  taxForeign: '0.0000',
  taxBase: '0.0000',
  totalForeign: '160.5000',
  totalBase: '128.4000',
  directFreightForeign: '160.5000',
  directFreightBase: '128.4000',
  costLines: [DUTY, SEA],
  linkMethods: ['BY_VALUE'],
  ...over,
})

test('a matching existing order is accepted (applied)', () => {
  assert.equal(freightOrderMismatch(existing(), plan, wanted), null)
})

test('a different supplier is reported, naming the supplier', () => {
  assert.match(freightOrderMismatch(existing({ supplierName: 'Someone Else' }), plan, wanted) ?? '', /^supplier is/)
})

test('a different currency is reported, naming the currency', () => {
  assert.match(freightOrderMismatch(existing({ currency: 'EUR' }), plan, wanted) ?? '', /^currency is EUR/)
})

test('a different line amount, description or line count is reported', () => {
  assert.match(freightOrderMismatch(existing({ costLines: [{ ...SEA, amountForeign: '99' }, DUTY] }), plan, wanted) ?? '', /cost line 1 amount/)
  assert.match(freightOrderMismatch(existing({ costLines: [SEA, { ...DUTY, description: 'Handling' }] }), plan, wanted) ?? '', /cost line 2 description/)
  assert.match(freightOrderMismatch(existing({ costLines: [SEA] }), plan, wanted) ?? '', /cost lines: IMS has 1/)
})

test('a different valuation field is reported, naming the field', () => {
  const cases: Array<[Partial<ExistingFreightOrder>, RegExp]> = [
    [{ fxRateToBase: '1.25000001' }, /^exchange rate is/],
    [{ costLines: [{ ...SEA, amountBase: '96.4100' }, DUTY] }, /cost line 1 base amount/],
    [{ costLines: [SEA, { ...DUTY, vatable: true }] }, /cost line 2 VAT flag/],
    [{ costLines: [{ ...SEA, distributionMethod: 'BY_WEIGHT' }, DUTY] }, /cost line 1 distribution method/],
    [{ costLines: [{ ...SEA, kind: 'SHIPPING' }, DUTY] }, /cost line 1 kind/],
    [{ landedCostMethod: 'EQUAL_SPLIT' }, /^landed-cost method/],
    [{ linkMethods: ['BY_VALUE', 'BY_QUANTITY'] }, /^landed-cost link distribution method is BY_QUANTITY/],
    [{ pricesIncludeVat: true }, /prices-include-VAT/],
    [{ taxRatePercent: '0.2000' }, /^VAT rate/],
    [{ subtotalForeign: '160' }, /^subtotal/],
    [{ subtotalBase: '128' }, /^base subtotal/],
    [{ taxForeign: '32.1' }, /^tax amount/],
    [{ taxBase: '25.68' }, /^base tax amount/],
    [{ totalForeign: '192.6' }, /^total/],
    [{ totalBase: '154.08' }, /^base total/],
    [{ directFreightForeign: '0' }, /^direct freight/],
    [{ directFreightBase: '0' }, /^base direct freight/],
  ]
  for (const [over, expected] of cases) assert.match(freightOrderMismatch(existing(over), plan, wanted) ?? '', expected)
})

test('PORT (source pin): a mismatch fails before the exactly-once rows are written', () => {
  const src = readFileSync(new URL('../../lib/qoblex-delta/apply-ims.ts', import.meta.url), 'utf8')
  const check = src.indexOf('freightOrderMismatch({')
  assert.ok(check > 0)
  assert.ok(check < src.indexOf("record(tx, 'freight-po'"))
  assert.match(src.slice(check, check + 500), /if \(mismatch\) return fail\(/)
})

test('amounts that differ past the precision of a double are reported', () => {
  const large = { costLines: [{ description: 'Sea freight', amount: 10_000_000_000_000 }] }
  const have = existing({ costLines: [line('Sea freight', '10000000000000.0001', '8000000000000.0000', 0)] })
  assert.match(freightOrderMismatch(have, large, wanted) ?? '', /^cost line 1 amount/)
})
