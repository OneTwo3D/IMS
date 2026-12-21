/** A resumed freight PO is recorded as synced only when the existing IMS order matches the plan (supplier, currency, cost lines). */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { freightOrderMismatch, type ExistingFreightOrder } from '../../lib/qoblex-delta/freight-verify.ts'

const plan = { costLines: [{ description: 'Sea freight', amount: 120.5 }, { description: 'Duty', amount: 40 }] }
const wanted = { supplierName: 'Acme Freight', currency: 'USD' }
const existing = (over: Partial<ExistingFreightOrder> = {}): ExistingFreightOrder => ({
  supplierName: 'acme freight ',
  currency: 'USD',
  costLines: [{ description: 'Duty', amountForeign: '40.0000', sortOrder: 1 }, { description: 'Sea freight', amountForeign: '120.5000', sortOrder: 0 }],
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
  assert.match(freightOrderMismatch(existing({ costLines: [{ description: 'Sea freight', amountForeign: '99', sortOrder: 0 }, { description: 'Duty', amountForeign: '40', sortOrder: 1 }] }), plan, wanted) ?? '', /cost line 1 amount/)
  assert.match(freightOrderMismatch(existing({ costLines: [{ description: 'Sea freight', amountForeign: '120.5', sortOrder: 0 }, { description: 'Handling', amountForeign: '40', sortOrder: 1 }] }), plan, wanted) ?? '', /cost line 2 description/)
  assert.match(freightOrderMismatch(existing({ costLines: [{ description: 'Sea freight', amountForeign: '120.5', sortOrder: 0 }] }), plan, wanted) ?? '', /cost lines: IMS has 1/)
})

test('PORT (source pin): a mismatch fails before the exactly-once rows are written', () => {
  const src = readFileSync(new URL('../../lib/qoblex-delta/apply-ims.ts', import.meta.url), 'utf8')
  const check = src.indexOf('freightOrderMismatch({')
  assert.ok(check > 0)
  assert.ok(check < src.indexOf("record(tx, 'freight-po'"))
  assert.match(src.slice(check, check + 500), /if \(mismatch\) return fail\(/)
})
