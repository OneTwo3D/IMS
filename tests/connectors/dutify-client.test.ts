import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test, { mock } from 'node:test'

/**
 * The one call of the Dutify client. Every real request is billed: the real connectorFetch is used with node:https replaced by a recorder, so that
 * the outbound-write hold and the redirect refusal are the real ones and nothing leaves this machine.
 */

type Sent = { host: string; path: string; method: string; headers: Record<string, string>; body: string }
const sent: Sent[] = []
type Answer = { status: number; body: string; headers?: Record<string, string> }
const ANSWER = JSON.stringify({ data: { type: 'landed_cost_result', attributes: { duty_total: '1.00' } }, included: [{ type: 'x' }] })
let answer: Answer = { status: 200, body: ANSWER }
let mode: 'answer' | 'hang' | 'break' = 'answer'

const request = (options: { hostname: string; path: string; method: string; headers: Record<string, string> }, onResponse: (message: EventEmitter) => void) => {
  const req = new EventEmitter() as EventEmitter & { write: (chunk: unknown) => void; end: () => void; destroy: (error: Error) => void }
  const entry: Sent = { host: options.hostname, path: options.path, method: options.method, headers: options.headers, body: '' }
  req.write = (chunk) => { entry.body += String(chunk) }
  req.destroy = (error) => { queueMicrotask(() => { req.emit('error', error); req.emit('close') }) }
  req.end = () => {
    sent.push(entry)
    if (mode === 'hang') return
    if (mode === 'break') return req.destroy(new Error(`connect failed for ${KEY}`))
    const { status, body, headers } = answer
    const message = Object.assign(new EventEmitter(), { statusCode: status, statusMessage: '', headers: headers ?? {}, destroy: () => {} })
    queueMicrotask(() => { onResponse(message); message.emit('data', Buffer.from(body)); message.emit('end'); req.emit('close') })
  }
  return req
}
mock.module('node:https', { namedExports: { request } })

const load = () => import('@/lib/connectors/dutify/landed-cost-client')

const KEY = 'duty-key-that-must-not-leak'
const PAYLOAD = { data: { input_currency_code: 'EUR', import_country_code: 'DE', line_items: [] } }
const OPTIONS = { timeoutMs: 5000, useDailyBudget: false }

const logged: string[] = []
for (const name of ['log', 'warn', 'error', 'info', 'debug'] as const) console[name] = (...args: unknown[]) => { logged.push(args.map(String).join(' ')) }

function setup(next: Answer = { status: 200, body: ANSWER }) {
  sent.length = 0
  logged.length = 0
  answer = next
  mode = 'answer'
  const counts = new Map<string, number>()
  const notices: { title: string; message: string }[] = []
  const state = { day: '2031-05-01', budget: 2, level: 2, budgeted: 0 }
  const deps = {
    apiKey: async () => KEY,
    takeCall: async () => (state.budgeted < state.budget ? (state.budgeted += 1, true) : false),
    countLive: async () => {
      counts.set(state.day, (counts.get(state.day) ?? 0) + 1)
      return { count: counts.get(state.day)!, level: state.level }
    },
    notify: async (title: string, message: string) => { notices.push({ title, message }) },
  }
  return { deps, state, counts, notices }
}

test('posts to the landed cost route in the currency of the payload, with the key in X-API-KEY and no write grant set', async () => {
  const { deps } = setup()
  for (const name of Object.keys(process.env)) assert.ok(!/GRANT/.test(name) || !process.env[name], name)
  const { fetchDutifyQuote } = await load()
  assert.deepEqual(await fetchDutifyQuote(PAYLOAD, OPTIONS, deps), { ok: true, attributes: { duty_total: '1.00' }, included: [{ type: 'x' }] })
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.method, 'POST')
  assert.equal(sent[0]!.host, 'dutify.com')
  assert.equal(sent[0]!.path, '/api/v1/landed_cost_calculator?output_currency_code=EUR')
  assert.equal(sent[0]!.headers['x-api-key'], KEY)
  assert.equal(sent[0]!.headers['content-type'], 'application/json')
  assert.equal(sent[0]!.headers.accept, 'application/json')
  assert.equal(sent[0]!.headers['user-agent'], 'cart-engine/1.0')
  assert.deepEqual(JSON.parse(sent[0]!.body), PAYLOAD)
})

test('the outbound-write hold does not judge Dutify', async () => {
  const { outboundWriteRefusal } = await import('@/lib/security/outbound-write-grant')
  assert.equal(outboundWriteRefusal({ connectorName: 'Dutify', method: 'POST', url: 'https://dutify.com/api/v1/landed_cost_calculator', env: { ...process.env } }), null)
})

test('a payload without a currency of three capitals is not sent and not counted', async () => {
  const { deps, state, counts } = setup()
  const { fetchDutifyQuote } = await load()
  for (const code of [undefined, '', 'eur', 'EURO', 'E&=', 5]) {
    for (const useDailyBudget of [true, false]) {
      assert.deepEqual(await fetchDutifyQuote({ data: { input_currency_code: code } }, { ...OPTIONS, useDailyBudget }, deps), { ok: false, code: 'dutify_bad_request' }, String(code))
    }
  }
  assert.deepEqual([sent.length, state.budgeted, counts.size], [0, 0, 0])
})

test('an answer that is no landed cost result is unreadable; without a list, nothing is included', async () => {
  const { fetchDutifyQuote } = await load()
  const bodies = ['<html/>', 'null', '{}', '{"data":{"type":"other","attributes":{}}}', '{"data":{"type":"landed_cost_result"}}', '{"data":{"type":"landed_cost_result","attributes":[]}}']
  for (const body of bodies) {
    const { deps } = setup({ status: 200, body })
    assert.deepEqual(await fetchDutifyQuote(PAYLOAD, OPTIONS, deps), { ok: false, code: 'dutify_unreadable' }, body)
  }
  const { deps } = setup({ status: 201, body: '{"data":{"type":"landed_cost_result","attributes":{}},"included":{"a":1}}' })
  assert.deepEqual(await fetchDutifyQuote(PAYLOAD, OPTIONS, deps), { ok: true, attributes: {}, included: [] })
})

test('a timeout, HTTP 500 and no key are timeout, error and unconfigured', async () => {
  const { fetchDutifyQuote } = await load()
  const hung = setup()
  mode = 'hang'
  assert.deepEqual(await fetchDutifyQuote(PAYLOAD, { ...OPTIONS, timeoutMs: 40 }, hung.deps), { ok: false, code: 'timeout' })
  assert.equal(sent.length, 1, 'one attempt')
  const broken = setup({ status: 500, body: `{"error":"${KEY}"}` })
  assert.deepEqual(await fetchDutifyQuote(PAYLOAD, OPTIONS, broken.deps), { ok: false, code: 'dutify_http_500' })
  assert.equal(sent.length, 1, 'one attempt')
  const bare = setup()
  assert.deepEqual(await fetchDutifyQuote(PAYLOAD, OPTIONS, { ...bare.deps, apiKey: async () => '' }), { ok: false, code: 'unconfigured' })
  assert.deepEqual(await fetchDutifyQuote(PAYLOAD, OPTIONS, { ...bare.deps, apiKey: async () => { throw new Error(KEY) } }), { ok: false, code: 'unconfigured' })
  assert.deepEqual([sent.length, bare.counts.size], [0, 0])
})

test('each refusal has its own code', async () => {
  const { fetchDutifyQuote } = await load()
  for (const [status, code] of [[401, 'dutify_auth'], [403, 'dutify_auth'], [402, 'dutify_quota'], [429, 'dutify_rate_limited'], [422, 'dutify_http_422']] as const) {
    const { deps } = setup({ status, body: '{}' })
    assert.deepEqual(await fetchDutifyQuote(PAYLOAD, OPTIONS, deps), { ok: false, code }, String(status))
  }
  const redirected = setup({ status: 307, body: '', headers: { location: 'https://elsewhere.example.com/x' } })
  assert.deepEqual(await fetchDutifyQuote(PAYLOAD, OPTIONS, redirected.deps), { ok: false, code: 'dutify_network' })
  assert.equal(sent.length, 1)
  const broken = setup()
  mode = 'break'
  assert.deepEqual(await fetchDutifyQuote(PAYLOAD, OPTIONS, broken.deps), { ok: false, code: 'dutify_network' })
})

test('the key appears in no error, log line or result', async () => {
  const { fetchDutifyQuote } = await load()
  const results: unknown[] = []
  const seen: string[] = []
  for (const run of ['500', 'break', 'alert'] as const) {
    const { deps, state } = setup(run === '500' ? { status: 500, body: KEY } : { status: 200, body: ANSWER })
    if (run === 'break') mode = 'break'
    state.level = 0
    const notify = async () => { throw new Error(KEY) }
    results.push(await fetchDutifyQuote(PAYLOAD, OPTIONS, { ...deps, notify }))
    seen.push(...logged)
  }
  assert.ok(seen.length > 0)
  assert.ok(!JSON.stringify([results, seen]).includes(KEY), seen.join('\n'))
})

test('the daily budget stops calls', async () => {
  const { deps, counts } = setup()
  const { fetchDutifyQuote } = await load()
  const budgeted = { ...OPTIONS, useDailyBudget: true }
  const results = [await fetchDutifyQuote(PAYLOAD, budgeted, deps), await fetchDutifyQuote(PAYLOAD, budgeted, deps), await fetchDutifyQuote(PAYLOAD, budgeted, deps)]
  assert.deepEqual(results.map((r) => (r.ok ? 'ok' : r.code)), ['ok', 'ok', 'budget_spent'])
  assert.deepEqual([sent.length, counts.size], [2, 0])
  assert.deepEqual(await fetchDutifyQuote(PAYLOAD, budgeted, { ...deps, takeCall: async () => { throw new Error('no database') } }), { ok: false, code: 'budget_spent' })
  assert.equal(sent.length, 2, 'uncounted is not sent')
})

test('live checkout ignores the budget, and is sent even where it cannot be counted', async () => {
  const { deps, state, counts } = setup()
  state.budget = 0
  const { fetchDutifyQuote } = await load()
  assert.equal((await fetchDutifyQuote(PAYLOAD, OPTIONS, deps)).ok, true)
  assert.deepEqual([state.budgeted, counts.get('2031-05-01')], [0, 1])
  assert.equal((await fetchDutifyQuote(PAYLOAD, OPTIONS, { ...deps, countLive: async () => { throw new Error('no database') } })).ok, true)
  assert.equal(sent.length, 2)
})

test('high live use alerts admins once a day', async () => {
  const { deps, state, notices } = setup()
  const { fetchDutifyQuote } = await load()
  const call = async () => assert.equal((await fetchDutifyQuote(PAYLOAD, OPTIONS, deps)).ok, true)
  await call(); await call()
  assert.equal(notices.length, 0)
  await call()
  assert.equal(notices.length, 1)
  await call()
  assert.equal(notices.length, 1)
  assert.doesNotMatch(`${notices[0]!.title} ${notices[0]!.message}`, /[€£$]|EUR|GBP/)
  state.day = '2031-05-02'
  await call(); await call()
  assert.equal(notices.length, 1)
  await call()
  assert.equal(notices.length, 2)
  assert.equal(sent.length, 7)
})

test('a failed notification does not fail the quote, and a hanging one does not lose the answer', async () => {
  const { deps, state } = setup()
  state.level = 0
  const { fetchDutifyQuote } = await load()
  assert.equal((await fetchDutifyQuote(PAYLOAD, OPTIONS, { ...deps, notify: async () => { throw new Error('no admins') } })).ok, true)
  assert.ok(logged.some((line) => /alert/.test(line)), logged.join('\n'))
  state.day = '2031-05-02'
  assert.equal((await fetchDutifyQuote(PAYLOAD, { ...OPTIONS, timeoutMs: 60 }, { ...deps, notify: () => new Promise<void>(() => {}) })).ok, true)
  assert.equal(sent.length, 2)
})

test('a slow live counter does not use up the time limit: the request is still sent', async () => {
  const { fetchDutifyQuote } = await load()
  for (const timeoutMs of [5000, 1000]) {
    const { deps } = setup()
    let lockTimeout = 0
    const countLive = (ms: number) => { lockTimeout = ms; return new Promise<never>(() => {}) }
    const started = Date.now()
    const result = await fetchDutifyQuote(PAYLOAD, { ...OPTIONS, timeoutMs }, { ...deps, countLive })
    assert.equal(result.ok, true, `${timeoutMs}: ${JSON.stringify(result)}`)
    assert.equal(sent.length, 1)
    assert.ok(Date.now() - started < 2000)
    assert.ok(lockTimeout > 0 && lockTimeout <= 1000, `lock timeout ${lockTimeout}`)
    assert.ok(logged.some((line) => /count_failed/.test(line)), logged.join('\n'))
  }
})

test('a live count that fails after its limit raises nothing', async () => {
  const { fetchDutifyQuote } = await load()
  const { deps } = setup()
  let failLate: (error: Error) => void = () => {}
  const countLive = () => new Promise<never>((_, reject) => { failLate = reject })
  assert.equal((await fetchDutifyQuote(PAYLOAD, { ...OPTIONS, timeoutMs: 1000 }, { ...deps, countLive })).ok, true)
  failLate(new Error(KEY))
  await new Promise((resolve) => setTimeout(resolve, 20))
})

test('a hanging budgeted count sends nothing', async () => {
  const { fetchDutifyQuote } = await load()
  const { deps } = setup()
  const takeCall = () => new Promise<never>(() => {})
  assert.deepEqual(await fetchDutifyQuote(PAYLOAD, { timeoutMs: 60, useDailyBudget: true }, { ...deps, takeCall }), { ok: false, code: 'timeout' })
  assert.equal(sent.length, 0)
})
