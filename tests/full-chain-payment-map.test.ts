import assert from 'node:assert/strict'
import test from 'node:test'

import { armPaymentAccountMap, buildPaymentAccountMap, LIVE_INVOICE_STATUSES, paymentMapRestoreAction, paymentMapRestoreDecision, paymentsOnTrackedInvoices, cancelPendingInvoicePayments, clearPaymentAccountMap } from '@/e2e/full-chain/harness/payment-map'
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

test('payment map: restore is compare-and-set (a late finally cannot re-arm a cleaned-up row)', () => {
  assert.deepEqual(paymentMapRestoreDecision('{"a":"1"}', '{"a":"1"}', null), { kind: 'delete' })
  assert.deepEqual(paymentMapRestoreDecision('{"a":"1"}', '{"a":"1"}', '{"b":"2"}'), { kind: 'write', value: '{"b":"2"}' })
  assert.deepEqual(paymentMapRestoreDecision(null, '{"a":"1"}', '{"b":"2"}'), { kind: 'skip' })
  assert.deepEqual(paymentMapRestoreDecision('{"c":"3"}', '{"a":"1"}', null), { kind: 'skip' })
})

test('payment map: teardown backstop only returns untracked payments on TRACKED invoices', () => {
  const found = paymentsOnTrackedInvoices(
    [
      { InvoiceID: 'INV-A', Payments: [{ PaymentID: 'P1' }, { PaymentID: 'P2' }] },
      { InvoiceID: 'INV-STRANGER', Payments: [{ PaymentID: 'P9' }] },
      { Payments: [{ PaymentID: 'P8' }] },
    ],
    new Set(['inv-a']),
    new Set(['p2']),
  )
  assert.deepEqual(found, [{ paymentId: 'p1', invoiceId: 'inv-a' }])
})

test('payment map: a paid order may read AUTHORISED or PAID but never DRAFT or VOIDED', () => {
  assert.deepEqual([...LIVE_INVOICE_STATUSES], ['AUTHORISED', 'PAID'])
})

test('payment map: every DB helper refuses a non-e2e database', async () => {
  const saved = process.env.DATABASE_URL
  try {
    process.env.DATABASE_URL = 'postgres://u:p@h/onetwo3d_ims_dev'
    await assert.rejects(cancelPendingInvoicePayments('2026-01-01T00:00:00Z'), /ABORT/)
    await assert.rejects(clearPaymentAccountMap(), /ABORT/)
  } finally {
    if (saved === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = saved
  }
})
