import assert from 'node:assert/strict'
import test from 'node:test'

import { inactiveMappedRateProblem, planMappedRateActivation, type MappedRateRow } from '@/e2e/full-chain/harness/mapped-tax-rates'
import { taggedInvoiceNumber, runTag } from '@/e2e/full-chain/harness/tag'
import { resolveWcAccountingInvoiceNumber } from '@/lib/connectors/woocommerce/sync/invoice-number'
import type { WcFullOrder } from '@/lib/connectors/woocommerce/sync/types'

const rate = (over: Partial<MappedRateRow> = {}): MappedRateRow => ({
  id: 'r1', name: 'Zero Rated VAT', active: false, accountingTaxType: 'ZERORATEDOUTPUT', ...over,
})

test('invoice number: tagged, unique per sequence, and accepted by the importer resolver', () => {
  const a = taggedInvoiceNumber('abc123', 1)
  const b = taggedInvoiceNumber('abc123', 2)
  assert.notEqual(a, b)
  assert.ok(a.startsWith(runTag('abc123')), 'carries the run tag')
  assert.match(a, /^E2E-FC-abc123-INV1$/)
  const order = { id: 1, number: '1', meta_data: [{ id: 1, key: '_wcpdf_invoice_number', value: a }] } as unknown as WcFullOrder
  assert.deepEqual(resolveWcAccountingInvoiceNumber(order), { ok: true, invoiceNumber: a, metaKey: '_wcpdf_invoice_number' })
})

test('invoice number: rejects a non-positive or fractional sequence', () => {
  assert.throws(() => taggedInvoiceNumber('x', 0))
  assert.throws(() => taggedInvoiceNumber('x', 1.5))
})

test('mapped rates: preflight problem names every inactive rate, none -> null', () => {
  assert.equal(inactiveMappedRateProblem([]), null)
  const msg = inactiveMappedRateProblem(['Zero Rated VAT', 'Other'])!
  assert.match(msg, /"Zero Rated VAT", "Other"/)
  assert.match(msg, /provision-xero-demo/)
})

test('mapped rates: activates only inactive rates whose type is live-ACTIVE', () => {
  const live = new Set(['ZERORATEDOUTPUT'])
  const plan = planMappedRateActivation(
    [
      rate(),
      rate({ id: 'r2', name: 'Already on', active: true }),
      rate({ id: 'r3', name: 'No type', accountingTaxType: null }),
      rate({ id: 'r4', name: 'Blank type', accountingTaxType: '  ' }),
      rate({ id: 'r5', name: 'Stale type', accountingTaxType: 'TAX099' }),
    ],
    live,
  )
  assert.deepEqual(plan.activate.map((r) => r.name), ['Zero Rated VAT'])
  assert.deepEqual(plan.blocked.map((b) => b.rate.name), ['No type', 'Blank type', 'Stale type'])
  assert.match(plan.blocked[2].reason, /TAX099/)
})
