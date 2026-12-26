import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { CHECKOUT_CODES } from '@/lib/domain/cart/checkout/codes'
import { STAFF_SENTENCES, staffOffer, staffSentence, whyNoRetry, type StaffCheckout } from '@/lib/domain/cart/checkout/staff-sentences'

/** WHAT STAFF ARE TOLD ABOUT A CHECKOUT AND OFFERED FOR IT (lib/domain/cart/checkout/staff-sentences). */

const NOW = new Date('2026-12-10T12:00:00Z')
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000)
const row = (over: Partial<StaffCheckout> = {}): StaffCheckout => ({
  status: 'PAID', lastErrorCode: null, needsAttentionAt: null, settledByHandAt: null, paidAt: minutesAgo(120), paymentProvider: 'fake', paymentReference: 'ref-1',
  captureState: null, salesOrderId: null, ...over,
})
const flagged = (code: string | null, over: Partial<StaffCheckout> = {}) => row({ needsAttentionAt: minutesAgo(5), lastErrorCode: code, ...over })
const completed = (code: string, over: Partial<StaffCheckout> = {}) => flagged(code, { status: 'COMPLETED', salesOrderId: 'so-1', captureState: 'pending', ...over })
const offered = (checkout: StaffCheckout) => Object.entries(staffOffer(checkout, NOW)).filter(([, on]) => on).map(([name]) => name).sort()

test('every code a checkout can carry has a sentence in plain words', () => {
  assert.deepEqual(Object.keys(STAFF_SENTENCES).sort(), [...CHECKOUT_CODES].sort())
  for (const code of CHECKOUT_CODES) {
    const sentence = staffSentence(flagged(code))
    assert.ok(sentence.length > 20 && sentence.endsWith('.'), `${code}: ${sentence}`)
    // No code and no internal term reaches the page.
    assert.ok(!sentence.includes('_') && !/PAID|PENDING|captureState|flag|null/.test(sentence), `${code}: ${sentence}`)
  }
})

test('no writer of the column takes a code that is not in the list', () => {
  const dir = path.join(process.cwd(), 'lib/domain/cart/checkout')
  const written = new Set<string>()
  for (const file of readdirSync(dir)) {
    for (const match of readFileSync(path.join(dir, file), 'utf8').matchAll(/(?:lastErrorCode: |flag\(tx, \w+, |flagged\(\w+, )'([a-z_]+)'/g)) written.add(match[1]!)
  }
  assert.ok(written.size > 8, [...written].join())
  assert.deepEqual([...written].filter((code) => !(CHECKOUT_CODES as readonly string[]).includes(code)), [])
})

test('an unknown code gets the general sentence and may be tried again', () => {
  for (const code of [null, 'something_new', 'toString']) {
    assert.match(staffSentence(flagged(code)), /^This checkout needs a check by staff\./)
    assert.deepEqual(offered(flagged(code)), ['dealtWith', 'retry'])
  }
})

test('no order yet and flagged: payment dealt with for every code, try again only where it can help', () => {
  for (const code of CHECKOUT_CODES) {
    const healable = ['provider_unreachable', 'capture_failed', 'capture_unanswered', 'capture_not_recorded', 'invoice_not_queued', 'completion_failed', 'payment_overdue'].includes(code)
    assert.deepEqual(offered(flagged(code)), healable ? ['dealtWith', 'retry'] : ['dealtWith'], code)
    for (const status of ['STARTED', 'FAILED', 'EXPIRED', 'CANCELLED'] as const) assert.deepEqual(offered(flagged(code, { status })), ['dealtWith'], `${code} ${status}`)
  }
  assert.deepEqual(offered(flagged('payment_overdue', { status: 'PAYMENT_PENDING' })), ['dealtWith', 'retry'])
  assert.deepEqual(offered(flagged('payment_overdue', { status: 'PAYMENT_PENDING', paymentReference: null })), ['dealtWith'])
  assert.match(staffSentence(flagged('payment_overdue', { status: 'PAYMENT_PENDING', paymentReference: null })), /Look for it at the payment provider\./)
})

test('no order yet and not flagged: try again, once it was paid an hour ago', () => {
  assert.deepEqual(offered(row({ paidAt: minutesAgo(60) })), ['retry'])
  assert.deepEqual(offered(row({ paidAt: minutesAgo(59) })), [])
  assert.deepEqual(offered(row({ status: 'PAYMENT_PENDING', paidAt: null })), [])
  assert.match(whyNoRetry(row({ paidAt: minutesAgo(5) }), NOW), /less than an hour ago/)
})

test('with an order: checked, and try again for a capture that can be asked again', () => {
  for (const code of CHECKOUT_CODES) {
    const again = ['capture_failed', 'capture_unanswered', 'capture_not_recorded'].includes(code)
    assert.deepEqual(offered(completed(code)), again ? ['checked', 'retry'] : ['checked'], code)
  }
  assert.deepEqual(offered(completed('capture_failed', { captureState: 'failed' })), ['checked', 'retry'])
  // Nothing to ask with: no order any more, no reference, or the money taken or given up.
  for (const over of [{ salesOrderId: null }, { paymentReference: null }, { captureState: 'captured' }, { captureState: 'closed' }]) {
    assert.deepEqual(offered(completed('capture_unanswered', over)), ['checked'], JSON.stringify(over))
  }
  assert.deepEqual(offered(completed('order_cancelled', { needsAttentionAt: null })), [])
})

test('a checkout dealt with by hand is offered nothing', () => {
  for (const checkout of [flagged('payment_overdue'), completed('capture_failed'), row()]) {
    assert.deepEqual(offered({ ...checkout, settledByHandAt: NOW }), [])
  }
})

test('only the test provider is said to forget its payments', () => {
  for (const code of ['payment_overdue', 'capture_unanswered']) {
    assert.match(staffSentence(flagged(code, { paymentProvider: 'dummy' })), /forgets its payments when the program restarts/)
    assert.doesNotMatch(staffSentence(flagged(code, { paymentProvider: 'fake' })), /forgets/)
  }
  assert.doesNotMatch(staffSentence(flagged('completion_failed', { paymentProvider: 'dummy' })), /forgets/)
})
