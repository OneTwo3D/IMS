import assert from 'node:assert/strict'
import test from 'node:test'

import { armPaymentAccountMap, buildPaymentAccountMap, paymentMapRestoreAction } from '@/e2e/full-chain/harness/payment-map'
import { lookupPaymentAccount } from '@/lib/accounting'

test('payment map: wildcard-currency entry per method, resolvable by the product lookup', () => {
  const json = buildPaymentAccountMap(['bacs', 'Bank Transfer'], '090')
  assert.deepEqual(JSON.parse(json), { 'bacs:*': '090', 'Bank Transfer:*': '090' })
  assert.equal(lookupPaymentAccount(json, 'bacs', 'GBP'), '090')
  assert.equal(lookupPaymentAccount(json, 'bacs', 'EUR'), '090')
  assert.equal(lookupPaymentAccount(json, 'paypal', 'GBP'), null)
})

test('payment map: a blank method is refused', () => {
  assert.throws(() => buildPaymentAccountMap(['  ']))
})

test('payment map: restore deletes a key that did not exist and rewrites one that did', () => {
  assert.deepEqual(paymentMapRestoreAction(null), { kind: 'delete' })
  assert.deepEqual(paymentMapRestoreAction('{"a:*":"1"}'), { kind: 'write', value: '{"a:*":"1"}' })
  assert.deepEqual(paymentMapRestoreAction('{}'), { kind: 'write', value: '{}' })
})

test('payment map: arming refuses any database but the e2e one (stage, production, missing)', async () => {
  const saved = process.env.DATABASE_URL
  try {
    for (const url of ['postgres://u:p@h/onetwo3d_ims_dev', 'postgres://u:p@h/onetwo3d_ims', 'postgres://u:p@h/onetwo3d_ims_e2e_backup', undefined]) {
      if (url === undefined) delete process.env.DATABASE_URL
      else process.env.DATABASE_URL = url
      await assert.rejects(armPaymentAccountMap('{}'), /ABORT/, String(url))
    }
  } finally {
    if (saved === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = saved
  }
})
