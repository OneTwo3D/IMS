import assert from 'node:assert/strict'
import test from 'node:test'

import { FILTERED, scrubString } from '@/lib/observability/scrub'
import { describeUpstreamBody } from '@/lib/observability/upstream-body'

const HEX = '0123456789abcdef0123456789abcdef01234567'
const KEY = `ck_${HEX}`
const SECRET = `cs_${HEX.split('').reverse().join('')}`

const CASES: Array<[string, string]> = [
  ['in prose', `Consumer key ${KEY} is invalid, secret ${SECRET}.`],
  ['inside JSON', JSON.stringify({ code: 'x', message: `bad ${KEY}`, data: [SECRET] })],
  ['inside JSON nested in a string', JSON.stringify(JSON.stringify({ sent: KEY, other: SECRET }))],
  ['after a JSON escaped newline', JSON.stringify(`keys:\n${KEY}\n${SECRET}`)],
  ['after unicode-escaped quotes', `\\u0022${KEY}\\u0022 ${SECRET}`],
  ['percent-encoded before', `q%3D${KEY}%26${SECRET}`],
  ['after an underscore', `woo_${KEY} x_${SECRET}`],
  ['a shorter alphanumeric run', 'ck_AbCdEfGh1234567890XY and cs_ZyXwVuTs0987654321ab'],
]

for (const [label, input] of CASES) {
  test(`scrubString removes WooCommerce keys ${label}`, () => {
    const out = scrubString(input)
    assert.doesNotMatch(out, /c[ks]_[A-Za-z0-9]{8}/)
    assert.ok(out.includes(FILTERED))
  })
}

test('scrubString leaves ordinary words, SKUs, masks and order ids alone', () => {
  const ordinary = 'SKU ck_1234 cs_red_large_2026 Stock_abcdefghij1234567890 ck_9f8e**** wc_order_AbCdEf1234567 docs_and_specifications_for_the_warehouse truck_loading_bay_number_seventeen'
  assert.equal(scrubString(ordinary), ordinary)
})

test('the upstream body excerpt carries no WooCommerce key, even one that the length cut would split', () => {
  const out = describeUpstreamBody(`${'x '.repeat(90)}${KEY}`, { max: 200 })
  assert.doesNotMatch(out, /ck_[0-9a-f]/)
})
