import assert from 'node:assert/strict'
import test from 'node:test'

import { inactiveMappedRateProblem, planMappedRateActivation, type MappedRateRow } from '@/e2e/full-chain/harness/mapped-tax-rates'
import { newInvoiceNonce, taggedInvoiceNumber, runTag } from '@/e2e/full-chain/harness/tag'
import { resolveWcAccountingInvoiceNumber } from '@/lib/connectors/woocommerce/sync/invoice-number'
import type { WcFullOrder } from '@/lib/connectors/woocommerce/sync/types'

const rate = (over: Partial<MappedRateRow> = {}): MappedRateRow => ({
  id: 'r1', name: 'Zero Rated VAT', active: false, accountingTaxType: 'ZERORATEDOUTPUT', ...over,
})

test('invoice number: tagged, unique, and accepted by the importer resolver', () => {
  const a = taggedInvoiceNumber('abc123', 'aaaaaa1')
  const b = taggedInvoiceNumber('abc123', 'aaaaaa2')
  assert.notEqual(a, b)
  assert.ok(a.startsWith(runTag('abc123')), 'carries the run tag')
  assert.equal(a, 'E2E-FC-abc123-INVaaaaaa1')
  assert.ok(taggedInvoiceNumber('abc123').length < 80)
  const order = { id: 1, number: '1', meta_data: [{ id: 1, key: '_wcpdf_invoice_number', value: a }] } as unknown as WcFullOrder
  assert.deepEqual(resolveWcAccountingInvoiceNumber(order), { ok: true, invoiceNumber: a, metaKey: '_wcpdf_invoice_number' })
})

test('invoice number: rejects a malformed nonce', () => {
  assert.throws(() => taggedInvoiceNumber('x', ''))
  assert.throws(() => taggedInvoiceNumber('x', 'a b c d e f'))
})

test('invoice number: two fresh processes (module re-import) with the same runId never collide', async () => {
  const nums = new Set<string>()
  for (let i = 0; i < 3; i++) {
    const mod = (await import(`@/e2e/full-chain/harness/tag?fresh=${i}`)) as typeof import('@/e2e/full-chain/harness/tag')
    for (let j = 0; j < 200; j++) nums.add(mod.taggedInvoiceNumber('same-run'))
  }
  assert.equal(nums.size, 600)
  assert.notEqual(newInvoiceNonce(), newInvoiceNonce())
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
      rate({ id: 'r6', name: 'Replaced', replacedById: 'r7' }),
    ],
    live,
  )
  assert.deepEqual(plan.activate.map((r) => r.name), ['Zero Rated VAT'])
  assert.deepEqual(plan.blocked.map((b) => b.rate.name), ['No type', 'Blank type', 'Stale type', 'Replaced'])
  assert.match(plan.blocked[2].reason, /TAX099/)
  assert.match(plan.blocked[3].reason, /replaced by r7/)
})
