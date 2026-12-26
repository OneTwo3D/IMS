import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { mock } from 'node:test'
import { format } from 'node:util'

import { CALL_LIMIT_MS, FAILURE_CODES, failureKind, ProviderGuard } from '../../../lib/domain/cart/providers/provider-guard'
import type { ProviderResult } from '../../../lib/domain/cart/quote/types'

/** The protection of the shop's baskets against a provider that fails: what is sent again, when it is left alone, what is kept of it. */

const lines: string[] = []
mock.method(console, 'warn', (...args: unknown[]) => void lines.push(format(...args)))
test.beforeEach(() => { lines.length = 0 })

// Every code the providers and their clients can answer (calcurates-shipping.ts, rates-client.ts, dutify-duty.ts, landed-cost-client.ts and the
// number checks of lib/connectors/vat-validation).
const VAT_CHECK_UNWELL = ['vies_service_unavailable', 'vies_global_busy', 'vies_ip_blocked']
const VAT_CHECK_REQUEST = ['vies_ms_unavailable', 'vies_ms_busy', 'vies_ms_timeout', 'vies_timeout', 'vies_fault', 'eos_fault']
const NOT_SENT = ['unconfigured', 'budget_spent', 'calcurates_no_address', 'calcurates_bad_line', 'calcurates_weight_missing', 'product_terms_unknown', 'dutify_bad_request', 'provider_paused']
const UNWELL = ['timeout', 'unreachable', 'dutify_network', 'dutify_rate_limited', 'dutify_auth', 'dutify_quota', 'http_401', 'http_402', 'http_403', 'dutify_http_401', 'dutify_http_402', 'dutify_http_403', 'http_429', 'http_500', 'http_502', 'http_503', 'dutify_http_500', 'dutify_http_504', ...VAT_CHECK_UNWELL]
const REQUEST = ['unreadable', 'calcurates_unreadable', 'dutify_unreadable', 'provider_threw', 'http_400', 'http_404', 'http_405', 'http_302', 'dutify_http_422', ...VAT_CHECK_REQUEST, 'something_new']

test('every code of both providers and their clients has its kind; an unknown one is a failure of one request', () => {
  for (const [kind, codes] of [['not_sent', NOT_SENT], ['unwell', UNWELL], ['request', REQUEST]] as const) {
    for (const code of codes) assert.equal(failureKind(code), kind, code)
  }
  const named = [...NOT_SENT, ...UNWELL, ...REQUEST].filter((code) => !/http_\d/.test(code) && code !== 'something_new')
  assert.deepEqual(Object.keys(FAILURE_CODES).sort(), named.sort())
  assert.equal(failureKind('toString'), 'request')
})

test('every failure code written in the providers and their clients has a place in the table', () => {
  const sources = [
    'lib/connectors/calcurates/rates-client.ts', 'lib/connectors/dutify/landed-cost-client.ts',
    'lib/domain/cart/providers/calcurates-shipping.ts', 'lib/domain/cart/providers/dutify-duty.ts',
    'lib/connectors/vat-validation/ask.ts', 'lib/connectors/vat-validation/vies-client.ts', 'lib/connectors/vat-validation/eos-client.ts',
  ].map((file) => readFileSync(file, 'utf8').replace(/^.*_SETTING = .*$/gm, '')).join('\n')
  const found = new Set<string>()
  // `code: 'x'`, `failed('x')`, `failed(reason, 'x')`, any literal under a provider's own name, and the members of a code type.
  for (const pattern of [/\bcode: '([a-z_]+)'/g, /\bfailed\((?:'[a-z_]+', )?'([a-z_]+)'\)/g, /'((?:dutify|calcurates|vies|eos)_[a-z_]+)'/g, /\bunavailable\('([a-z_]+)'\)/g]) {
    for (const match of sources.matchAll(pattern)) found.add(match[1]!)
  }
  for (const union of sources.matchAll(/type \w*FailureCode = (.*)$/gm)) {
    for (const match of union[1]!.matchAll(/'([a-z_]+)'/g)) found.add(match[1]!)
  }
  assert.ok(found.size >= 14, `the reading must find the codes: ${[...found].join(', ')}`)
  assert.deepEqual([...found].filter((code) => !Object.hasOwn(FAILURE_CODES, code)), [])
})

type Answer = ProviderResult<string>
const good: Answer = { ok: true, value: 'v' }
const bad = (code: string): Answer => ({ ok: false, reason: 'error', code })

function setup(name: 'shipping' | 'duty' | 'vies' = 'duty') {
  const guard = new ProviderGuard(name)
  const clock = { at: 0 }
  const sent: string[] = []
  /** A provider whose whole work is the client call. */
  const ask = (key: string, answer: Answer | Promise<Answer> = good) =>
    guard.ask<string>(key, () => clock.at, (send) => send(async () => { sent.push(key); return answer }) as Promise<Answer>)
  const code = async (key: string, answer?: Answer) => {
    const got = await ask(key, answer)
    return got.ok ? 'ok' : got.code
  }
  return { guard, clock, sent, ask, code }
}

function held<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

test('equal requests at the same moment share one call; a success is not kept', async () => {
  const s = setup()
  const call = held<Answer>()
  const asked = [s.ask('a', call.promise), s.ask('a'), s.ask('a')]
  call.resolve(good)
  assert.deepEqual(await Promise.all(asked), [good, good, good])
  assert.deepEqual(s.sent, ['a'])
  await s.ask('a')
  assert.deepEqual(s.sent, ['a', 'a'])
})

test('the call is shared until the provider that sent it is done with the answer, as it stores it then', async () => {
  const s = setup()
  const storing = held<void>()
  const first = s.guard.ask<string>('a', () => 0, async (send) => {
    const answer = await send(async () => { s.sent.push('first'); return good })
    await storing.promise
    return answer as Answer
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(await s.ask('a'), good)
  storing.resolve()
  await first
  assert.deepEqual(s.sent, ['first'])
})

test('a request that was sent and failed is not sent again for 120 seconds: the same failure is answered', async () => {
  const s = setup()
  assert.equal(await s.code('a', bad('http_400')), 'http_400')
  s.clock.at = 119_999
  assert.equal(await s.code('a'), 'http_400')
  assert.deepEqual(s.sent, ['a'])
  assert.equal(await s.code('b'), 'ok', 'another request is not held back')
  s.clock.at = 120_000
  assert.equal(await s.code('a'), 'ok')
})

test('at most 500 failed requests are kept and the oldest goes first', async () => {
  const s = setup()
  for (let i = 0; i <= 500; i++) await s.code(`k${i}`, bad('http_400'))
  s.sent.length = 0
  assert.equal(await s.code('k1'), 'http_400')
  assert.equal(await s.code('k500'), 'http_400')
  assert.deepEqual(s.sent, [])
  assert.equal(await s.code('k0'), 'ok')
})

test('a refusal decided before anything was sent is neither kept nor counted', async () => {
  const s = setup()
  for (const code of NOT_SENT.filter((c) => c !== 'provider_paused')) {
    for (let i = 0; i < 4; i++) assert.equal(await s.code(code, bad(code)), code)
    assert.equal(await s.code(code), 'ok', code)
  }
  assert.deepEqual(lines, [])
})

test('three unwell failures in a row leave the provider alone for 60 seconds; then one request is let through', async () => {
  const s = setup('shipping')
  await s.code('a', bad('timeout'))
  await s.code('b', bad('http_503'))
  assert.deepEqual(lines, [])
  await s.code('c', bad('unreachable'))
  assert.deepEqual(lines, ['[cart] shipping provider paused: unreachable'])
  s.sent.length = 0
  assert.deepEqual(await s.ask('d'), { ok: false, code: 'provider_paused' })
  assert.equal(await s.code('a'), 'timeout', 'an answered request keeps its answer')
  s.clock.at = 59_999
  assert.equal(await s.code('d'), 'provider_paused')
  assert.deepEqual(s.sent, [])

  s.clock.at = 60_000
  const probe = held<Answer>()
  const probing = s.ask('d', probe.promise)
  const same = s.ask('d')
  assert.equal(await s.code('e'), 'provider_paused', 'one at a time')
  probe.resolve(good)
  assert.deepEqual([await probing, await same], [good, good])
  assert.deepEqual(s.sent, ['d'])
  assert.deepEqual(lines, ['[cart] shipping provider paused: unreachable', '[cart] shipping provider pause ended: unreachable'])
  assert.equal(await s.code('e'), 'ok')
  // The count is 0 again.
  await s.code('f', bad('timeout'))
  await s.code('g', bad('timeout'))
  assert.equal(await s.code('h'), 'ok')
})

test('a probe that fails as unwell starts the 60 seconds again, without another line', async () => {
  const s = setup()
  for (const key of ['a', 'b', 'c']) await s.code(key, bad('dutify_network'))
  s.clock.at = 60_000
  assert.equal(await s.code('d', bad('timeout')), 'timeout')
  s.clock.at = 119_999
  assert.equal(await s.code('e'), 'provider_paused')
  s.clock.at = 120_000
  assert.equal(await s.code('e'), 'ok')
  assert.deepEqual(lines, ['[cart] duty provider paused: dutify_network', '[cart] duty provider pause ended: dutify_network'])
})

test('a probe that fails for its own request, or sends nothing, decides nothing: the next request is the probe', async () => {
  const s = setup()
  for (const key of ['a', 'b', 'c']) await s.code(key, bad('timeout'))
  s.clock.at = 60_000
  assert.equal(await s.code('d', bad('http_404')), 'http_404')
  assert.equal(await s.code('e', bad('unconfigured')), 'unconfigured')
  assert.equal(await s.code('f', bad('timeout')), 'timeout')
  assert.equal(await s.code('g'), 'provider_paused')
})

test('a refused key or a used-up quota hits every request: three in a row pause the provider', async () => {
  for (const codes of [['dutify_auth', 'dutify_quota', 'dutify_auth'], ['http_401', 'http_402', 'http_403']]) {
    const s = setup()
    for (const [i, code] of codes.entries()) assert.equal(await s.code(`k${i}`, bad(code)), code)
    assert.equal(await s.code('other'), 'provider_paused', codes.join())
    assert.equal(await s.code('k0'), codes[0])
  }
})

test('a failure of one request does not count towards a pause, and a success breaks the row', async () => {
  const s = setup()
  for (let i = 0; i < 10; i++) await s.code(`bad${i}`, bad('http_400'))
  assert.equal(await s.code('x'), 'ok')
  await s.code('a', bad('timeout'))
  await s.code('b', bad('timeout'))
  await s.code('c')
  await s.code('d', bad('timeout'))
  await s.code('e', bad('timeout'))
  assert.equal(await s.code('f'), 'ok')
  assert.deepEqual(lines, [])
})

test('calls already under way when the pause begins neither lengthen it nor log again', async () => {
  const s = setup()
  const calls = ['a', 'b', 'c', 'd'].map((key) => ({ key, call: held<Answer>() }))
  const asked = calls.map(({ key, call }) => s.ask(key, call.promise))
  for (const { call } of calls.slice(0, 3)) call.resolve(bad('timeout'))
  await Promise.all(asked.slice(0, 3))
  s.clock.at = 30_000
  calls[3]!.call.resolve(bad('timeout'))
  await asked[3]
  s.clock.at = 60_000
  assert.equal(await s.code('e'), 'ok')
  assert.equal(lines.length, 2)
})

test('a sent call that throws is one failed request; a provider that fails before sending keeps nothing', async () => {
  const s = setup('shipping')
  const threw = await s.guard.ask<string>('a', () => 0, (send) => send(async () => { throw new Error('with an address') }) as Promise<Answer>)
  assert.deepEqual(threw, bad('provider_threw'))
  assert.equal(await s.code('a'), 'provider_threw')
  const before = await s.guard.ask<string>('b', () => 0, async () => { throw new Error('settings') })
  assert.deepEqual(before, bad('provider_threw'))
  assert.equal(await s.code('b'), 'ok')
})

const tick = () => new Promise((resolve) => setImmediate(resolve))
const never = () => new Promise<Answer>(() => {})

test('a call that never settles is given up at the limit, as a timeout of the service', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  assert.ok(CALL_LIMIT_MS > 60_000, 'above the longest time limit a client can have (cart_shipping_timeout_ms)')
  const s = setup()
  const asked = [s.ask('a', never()), s.ask('a')]
  await tick()
  t.mock.timers.tick(CALL_LIMIT_MS)
  assert.deepEqual(await Promise.all(asked), [{ ok: false, code: 'timeout' }, { ok: false, code: 'timeout' }])
  assert.equal(await s.code('a'), 'timeout', 'remembered like any failure')
  assert.deepEqual(s.sent, ['a'])
  s.clock.at = 120_000
  assert.equal(await s.code('a'), 'ok', 'the key was let go')
})

test('the limit gives a VIES call up with the code that is not counted', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const s = setup('vies')
  const asked = ['a', 'b', 'c'].map((key) => s.ask(key, never()))
  await tick()
  t.mock.timers.tick(CALL_LIMIT_MS)
  assert.deepEqual(await Promise.all(asked), Array.from({ length: 3 }, () => ({ ok: false, code: 'vies_timeout' })))
  assert.equal(await s.code('d'), 'ok', 'not paused')
  assert.deepEqual(lines, [])
})

test('a probe that never settles frees its slot at the limit and the 60 seconds start again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const s = setup()
  for (const key of ['a', 'b', 'c']) await s.code(key, bad('timeout'))
  s.clock.at = 60_000
  const probe = s.ask('d', never())
  await tick()
  assert.equal(await s.code('e'), 'provider_paused')
  s.clock.at = 135_000
  t.mock.timers.tick(CALL_LIMIT_MS)
  assert.equal((await probe).ok, false)
  assert.equal(await s.code('e'), 'provider_paused')
  s.clock.at = 195_000
  assert.equal(await s.code('e'), 'ok')
})

test('an answer found in the shared call, with nothing sent, is not judged as the service’s', async () => {
  const s = setup()
  for (const key of ['a', 'b', 'c']) await s.code(key, bad('timeout'))
  s.clock.at = 60_000
  lines.length = 0
  const found = await s.guard.ask<string>('d', () => s.clock.at, (send) => send(async () => { s.sent.push('sent'); return good }, async () => good) as Promise<Answer>)
  assert.deepEqual(found, good)
  assert.ok(!s.sent.includes('sent'))
  assert.deepEqual(lines, [], 'the pause has not ended')
  assert.equal(await s.code('e', bad('timeout')), 'timeout', 'the next request is the probe')
  assert.equal(await s.code('f'), 'provider_paused')
})

test('a negative age counts as expired: a remembered failure and a pause do not outlast a clock set back', async () => {
  const s = setup()
  s.clock.at = 1_000_000
  await s.code('a', bad('http_400'))
  s.clock.at = 999_999
  assert.equal(await s.code('a'), 'ok')
  for (const key of ['x', 'y', 'z']) await s.code(key, bad('timeout'))
  s.clock.at = 0
  assert.equal(await s.code('other'), 'ok')
})
