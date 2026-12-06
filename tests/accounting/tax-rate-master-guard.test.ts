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

test('STRUCTURAL: the operator action is gone and the queue processor carries the guard and never call the Xero writer', () => {
  const settings = readFileSync('app/actions/settings.ts', 'utf8')
  assert.doesNotMatch(settings, /generateMissingXeroTaxRates/, 'the retired create-missing-rates action is gone, not left as a refusing stub')
  assert.doesNotMatch(settings, /putXeroTaxRate/)

  const processor = readFileSync('lib/connectors/xero/sync-processor.ts', 'utf8')
  assert.doesNotMatch(processor, /putXeroTaxRate/, 'the processor has no tax-rate writer left')
  const guard = processor.indexOf("if (type === 'TAX_RATE_SYNC') return retireTaxRateSyncRow(")
  const hold = processor.indexOf('const held = xeroProducerSeamVerdict(')
  assert.ok(guard > 0 && hold > guard, 'a queued TAX_RATE_SYNC row is retired BEFORE the producer hold can shadow and dead-letter it')
  const fn = processor.slice(processor.indexOf('async function retireTaxRateSyncRow'), processor.indexOf('export async function processClaimedEntry('))
  assert.match(fn, /await db\.\$transaction\(\(tx\) => retireOverSettlingInvoicePayment\(tx, \{ entryId: params\.entryId, claim: params\.lease, reason \}\)\)/, 'the row is retired through the claim-fenced primitive, not by a bare status write')
  assert.match(fn, /return \{ success: true, skipped: true \}\s*\}\s*$/, 'the outbox job completes, so no FAILED row or alarm is left')
  assert.doesNotMatch(fn, /success: false/, 'the retirement never hands the row back as a failure')
  assert.match(fn, /retryCount/, 'an earlier attempt shown by the retry count is treated as possibly sent')
  const capacity = readFileSync('lib/domain/accounting/invoice-payment-capacity.ts', 'utf8')
  const retireFn = capacity.slice(capacity.indexOf('export async function retireOverSettlingInvoicePayment'))
  assert.match(retireFn, /status: 'CANCELLED', errorMessage: params\.reason/, 'and the primitive closes the row CANCELLED with the reason on it')
})

test('the accounting facade refuses a TAX_RATE_SYNC enqueue and writes nothing', async () => {
  const { queueAccountingSync, queueAccountingSyncTxWithOutcome } = await import('@/lib/accounting')
  const params = {
    type: 'TAX_RATE_SYNC' as const, referenceType: 'TaxRate', referenceId: 'r1', payload: { name: 'X' }, chartConnector: 'xero' as const,
  }
  const answer = await queueAccountingSync(params)
  assert.equal(answer.queued, false)
  assert.equal(answer.reason, 'refused')
  assert.equal(answer.refusalRecorded, undefined, 'no refusal is recorded: no posting is owed, because no write can ever be made')
  const touched: string[] = []
  const tx = new Proxy({}, { get: (_t, prop) => { touched.push(String(prop)); throw new Error(`the transaction must not be touched (${String(prop)})`) } })
  const inTx = await queueAccountingSyncTxWithOutcome(tx as never, params)
  assert.equal(inTx.queued, false)
  assert.equal(inTx.reason, 'refused')
  assert.deepEqual(touched, [])
})
