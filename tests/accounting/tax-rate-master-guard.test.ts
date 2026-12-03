import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { TAX_RATE_MASTER_REFUSAL, refuseTaxRateWrite } from '@/lib/accounting/tax-rate-master'
import { maybeQueueTaxRateSync } from '@/lib/accounting/tax-rate-sync-trigger'
import { putXeroTaxRate } from '@/lib/connectors/xero/tax-rates'

test('the guard is one named reason: the accounting system is the tax-rate master', () => {
  assert.match(TAX_RATE_MASTER_REFUSAL, /mastered in the accounting system/)
  assert.deepEqual(refuseTaxRateWrite(), { refused: true, message: TAX_RATE_MASTER_REFUSAL })
})

test('the enqueue site refuses and queues nothing', async () => {
  const answer = await maybeQueueTaxRateSync({
    id: 'r1', name: 'GST+PST', accountingTaxType: null,
    components: [{ name: 'GST', rate: 0.05, compoundOnPrevious: false, accountingTaxType: null, active: true }],
  })
  assert.deepEqual(answer, { refused: true, message: TAX_RATE_MASTER_REFUSAL })
})

test('the Xero transport refuses without any request', async () => {
  const realFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async () => { calls++; throw new Error('must not be called') }) as typeof fetch
  try {
    const res = await putXeroTaxRate({ name: 'X', components: [{ name: 'c', rate: 0.1, compoundOnPrevious: false }] })
    assert.deepEqual(res, { success: false, error: TAX_RATE_MASTER_REFUSAL })
    assert.equal(calls, 0)
  } finally { globalThis.fetch = realFetch }
})

test('STRUCTURAL: the operator action and the queue processor carry the guard and never call the Xero writer', () => {
  const settings = readFileSync('app/actions/settings.ts', 'utf8')
  const start = settings.indexOf('export async function generateMissingXeroTaxRates')
  const body = settings.slice(start, settings.indexOf('\n}\n', start))
  assert.match(body, /TAX_RATE_MASTER_REFUSAL/)
  assert.doesNotMatch(body, /putXeroTaxRate|xeroPost/)

  const processor = readFileSync('lib/connectors/xero/sync-processor.ts', 'utf8')
  assert.doesNotMatch(processor, /putXeroTaxRate/, 'the processor has no tax-rate writer left')
  const guard = processor.indexOf("if (type === 'TAX_RATE_SYNC') return retireTaxRateSyncRow(")
  const hold = processor.indexOf('const held = xeroProducerSeamVerdict(')
  assert.ok(guard > 0 && hold > guard, 'a queued TAX_RATE_SYNC row is retired BEFORE the producer hold can shadow and dead-letter it')
  const fn = processor.slice(processor.indexOf('async function retireTaxRateSyncRow'), processor.indexOf('export async function processClaimedEntry('))
  assert.match(fn, /status|retireOverSettlingInvoicePayment/)
  assert.match(fn, /skipped: true/, 'the outbox job completes, so no FAILED row or alarm is left')
})
