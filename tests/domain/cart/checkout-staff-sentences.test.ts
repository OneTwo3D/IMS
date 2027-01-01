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

/** Every source file of the program: what could write a column. */
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const at = path.join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'node_modules' || entry.name === 'generated' || entry.name.startsWith('.') ? [] : sources(at)
    return /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(entry.name) ? [at] : []
  })
}
/** A write of a checkout: through the client, nested under its basket, or in SQL. */
const WRITES_A_CHECKOUT = /\bcartCheckout\s*\.\s*(create|createMany|createManyAndReturn|update|updateMany|updateManyAndReturn|upsert)\b|\bcheckouts\s*:\s*\{\s*(create|createMany|update|updateMany|upsert)\b|(UPDATE|INSERT\s+INTO)\s+"?cart_checkouts\b/i

test('no writer of the column, anywhere in the repository, takes a code that is not in the list', () => {
  const root = process.cwd()
  const files = ['app', 'lib', 'components', 'scripts', 'prisma', 'types'].flatMap((dir) => sources(path.join(root, dir)))
  files.push(...['instrumentation.ts', 'proxy.ts'].map((name) => path.join(root, name)))
  assert.ok(files.length > 500, String(files.length))
  const checkoutDir = path.join(root, 'lib/domain/cart/checkout') + path.sep
  const writers = files.filter((file) => WRITES_A_CHECKOUT.test(readFileSync(file, 'utf8')))
  assert.ok(writers.filter((file) => file.startsWith(checkoutDir)).length >= 5, writers.join())
  const written = new Set<string>()
  const elsewhere: string[] = []
  for (const file of writers) {
    const text = readFileSync(file, 'utf8')
    if (file.startsWith(checkoutDir)) {
      for (const match of text.matchAll(/(?:lastErrorCode: |flag\(tx, \w+, |flagged\(\w+, )'([a-z_]+)'/g)) written.add(match[1]!)
    } else if (/last_error_code|\blastErrorCode\b(?!\s*:\s*\{\s*(in|notIn)\b)/.test(text)) {
      // Outside the checkout's own code the column is only filtered by: a writer there takes its code from no typed list.
      elsewhere.push(path.relative(root, file))
    }
  }
  assert.deepEqual(elsewhere, [])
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
    const healable = ['provider_unreachable', 'capture_failed', 'capture_unanswered', 'capture_not_recorded', 'capture_unknown_after_check', 'invoice_not_queued', 'completion_failed', 'regime_disagrees', 'payment_overdue',
      'invoice_vat_account_missing', 'invoice_fee_account_missing', 'invoice_rounding_account_missing', 'invoice_tax_type_unproven',
      'invoice_shipping_account_missing', 'invoice_discount_account_missing', 'invoice_reverse_charge_type_missing', 'invoice_rate_scheme_incomplete', 'invoice_connector_unsupported', 'invoice_tax_code_missing', 'invoice_gift_card_account_missing'].includes(code)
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
    const again = ['capture_failed', 'capture_unanswered', 'capture_not_recorded', 'capture_unknown_after_check'].includes(code)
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

test('after "Checked": money taken is not asked for again, money of unknown fate may be, from the closed capture', () => {
  assert.deepEqual(offered(completed('captured_after_check', { captureState: 'captured' })), ['checked'])
  assert.deepEqual(offered(completed('capture_unknown_after_check', { captureState: 'closed' })), ['checked', 'retry'])
  assert.match(staffSentence(completed('captured_after_check', { captureState: 'captured' })), /money was taken after .* marked as checked/)
  assert.match(staffSentence(completed('capture_unknown_after_check', { captureState: 'closed' })), /not known whether the money was taken.*takes the money if it has not been taken/)
})

test('a paid checkout without an order whose money is in question: make the order by hand, or refund both payments', () => {
  for (const code of ['duplicate_payment', 'payment_mismatch']) {
    assert.match(staffSentence(flagged(code)), /make the order by hand.*or refund both payments/i, code)
    assert.doesNotMatch(staffSentence(completed(code)), /by hand/, code)
    assert.doesNotMatch(staffSentence(flagged(code, { status: 'CANCELLED' })), /by hand/, code)
  }
})

test('a payment still open is to be cancelled at the provider before it is recorded as dealt with', () => {
  for (const code of CHECKOUT_CODES) {
    assert.match(staffSentence(flagged(code, { status: 'PAYMENT_PENDING', paidAt: null })), /cancel it at the payment provider before using Payment dealt with/, code)
    assert.doesNotMatch(staffSentence(flagged(code)), /before using Payment dealt with/, code)
  }
})

test('an overdue payment without a reference does not say that trying again asks the provider', () => {
  const sentence = staffSentence(flagged('payment_overdue', { status: 'PAYMENT_PENDING', paymentReference: null }))
  assert.doesNotMatch(sentence, /Trying again/)
  assert.match(sentence, /open for more than a day.*IMS cannot ask about it/)
  assert.match(staffSentence(flagged('payment_overdue', { status: 'PAYMENT_PENDING' })), /Trying again asks the payment provider/)
})

// The job writes this code also after tries that asked nobody, because the provider of the checkout was not there.
test('the sentence of an unanswered capture is true also where there was no provider to ask', () => {
  const text = STAFF_SENTENCES.capture_unanswered.text
  assert.doesNotMatch(text, /^A request to take the money was not answered/)
  assert.match(text, /did not answer, or was not available to be asked/)
  assert.match(text, /not known whether it was taken/)
})

test('a setting an invoice was refused for is named to staff, and none hides behind a general code', () => {
  const named: Array<[string, RegExp]> = [
    ['invoice_vat_account_missing', /EU IOSS\/VOEC VAT collected.*Integrations, Xero, Accounts/],
    ['invoice_fee_account_missing', /EU landed-cost fees.*Integrations, Xero, Accounts/],
    ['invoice_rounding_account_missing', /Rounding Difference.*Integrations, Xero, Accounts/],
    ['invoice_shipping_account_missing', /shipping account.*Integrations, Xero, Accounts/],
    ['invoice_discount_account_missing', /discount account.*Integrations, Xero, Accounts/],
    ['invoice_reverse_charge_type_missing', /reverse-charge sales tax type.*Integrations, Xero, Accounts/],
    // No screen has a field for the scheme posting type, and the rate form offers no IOSS or VOEC category: the EU VAT rate set-up command writes both.
    ['invoice_rate_scheme_incomplete', /scheme posting type.*No screen sets these.*administrator.*npm run eu-vat:seed/],
    ['invoice_connector_unsupported', /Xero.*under Settings, System, Plugins/],
    ['invoice_fee_taxed_outside_scheme', /fee carries VAT/],
    ['invoice_tax_code_missing', /retired tax code or none.*Integrations, Xero, Tax/],
    ['invoice_gift_card_account_missing', /Gift Card Sales \(gift cards sold\).*Integrations, Xero, Accounts/],
    ['invoice_gift_card_taxed', /gift card line carries VAT.*Refund/],
  ]
  for (const [code, pattern] of named) assert.match(staffSentence(flagged(code)), pattern, code)
  assert.doesNotMatch(staffSentence(flagged('regime_disagrees')), /account/)
  // Every missing setting has a code of its own, so the general sentence does not speak of one.
  assert.doesNotMatch(staffSentence(flagged('invoice_not_queued')), /setting/)
})
