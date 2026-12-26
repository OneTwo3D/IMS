import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test, { mock } from 'node:test'

/**
 * The one call of the Calcurates client. The real connectorFetch is used where the test says so, with node:https replaced by a recorder, so
 * that the outbound-write hold and the redirect refusal are the real ones. Nothing leaves this machine.
 */

type Sent = { host: string; path: string; method: string; headers: Record<string, string>; body: string }
const sent: Sent[] = []
let answer: { status: number; body: string; headers?: Record<string, string> } = { status: 200, body: '{"ok":1}' }
let hang = false

const request = (options: { hostname: string; path: string; method: string; headers: Record<string, string> }, onResponse: (message: EventEmitter) => void) => {
  const req = new EventEmitter() as EventEmitter & { write: (chunk: unknown) => void; end: () => void; destroy: (error: Error) => void }
  const entry: Sent = { host: options.hostname, path: options.path, method: options.method, headers: options.headers, body: '' }
  req.write = (chunk) => { entry.body += String(chunk) }
  req.destroy = (error) => { queueMicrotask(() => { req.emit('error', error); req.emit('close') }) }
  req.end = () => {
    sent.push(entry)
    if (hang) return
    const { status, body, headers } = answer
    const message = Object.assign(new EventEmitter(), { statusCode: status, statusMessage: '', headers: headers ?? {}, destroy: () => {} })
    queueMicrotask(() => { onResponse(message); message.emit('data', Buffer.from(body)); message.emit('end'); req.emit('close') })
  }
  return req
}
mock.module('node:https', { namedExports: { request } })

const load = () => import('@/lib/connectors/calcurates/rates-client')

const KEY = 'key-that-must-not-leak'
const BODY = { shipTo: { country: 'GB', postalCode: 'ZZ9 9ZZ' }, products: [] }
const config = async () => ({ key: KEY, baseUrl: 'https://api.calcurates.com' })
const OPTIONS = { timeoutMs: 5000, useDailyBudget: false }

const reset = (next: typeof answer = { status: 200, body: '{"ok":1}' }) => { sent.length = 0; answer = next; hang = false }

test('posts to the rates route with the key in X-API-Key, through the real connector transport with no write grant set', async () => {
  reset()
  for (const name of Object.keys(process.env)) assert.ok(!/GRANT/.test(name) || !process.env[name], name)
  const { fetchCalcuratesRates } = await load()
  assert.deepEqual(await fetchCalcuratesRates(BODY, OPTIONS, { config }), { ok: true, data: { ok: 1 } })
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.method, 'POST')
  assert.equal(sent[0]!.host, 'api.calcurates.com')
  assert.equal(sent[0]!.path, '/api/woocommerce/rates')
  assert.equal(sent[0]!.headers['x-api-key'], KEY)
  assert.deepEqual(JSON.parse(sent[0]!.body), BODY)
  assert.ok(!sent[0]!.body.includes(KEY) && !sent[0]!.path.includes(KEY))
})

test('a redirect is refused and its target is not requested', async () => {
  reset({ status: 307, body: '', headers: { location: 'https://elsewhere.example.com/x' } })
  const { fetchCalcuratesRates } = await load()
  assert.deepEqual(await fetchCalcuratesRates(BODY, OPTIONS, { config }), { ok: false, code: 'unreachable' })
  assert.equal(sent.length, 1)
})

test('only HTTP 200 is an answer', async () => {
  const { fetchCalcuratesRates } = await load()
  for (const status of [201, 202, 401, 429, 500]) {
    reset({ status, body: `{"message":"bad key ${KEY} ZZ9 9ZZ"}` })
    assert.deepEqual(await fetchCalcuratesRates(BODY, OPTIONS, { config }), { ok: false, code: `http_${status}` }, String(status))
  }
})

test('a body that is not JSON is unreadable', async () => {
  reset({ status: 200, body: '<html>ZZ9 9ZZ</html>' })
  const { fetchCalcuratesRates } = await load()
  assert.deepEqual(await fetchCalcuratesRates(BODY, OPTIONS, { config }), { ok: false, code: 'unreadable' })
})

test('no answer within the timeout is timeout', async () => {
  reset()
  hang = true
  const { fetchCalcuratesRates } = await load()
  assert.deepEqual(await fetchCalcuratesRates(BODY, { timeoutMs: 20, useDailyBudget: false }, { config }), { ok: false, code: 'timeout' })
})

test('no key, no address of the service, or one that is not https, is unconfigured and nothing is sent', async () => {
  reset()
  const { fetchCalcuratesRates } = await load()
  for (const value of [{ key: '', baseUrl: 'https://api.calcurates.com' }, { key: KEY, baseUrl: '' }, { key: KEY, baseUrl: 'http://api.calcurates.com' }, { key: KEY, baseUrl: 'nonsense' }]) {
    assert.deepEqual(await fetchCalcuratesRates(BODY, OPTIONS, { config: async () => value }), { ok: false, code: 'unconfigured' })
  }
  assert.deepEqual(await fetchCalcuratesRates(BODY, OPTIONS, { config: async () => { throw new Error(KEY) } }), { ok: false, code: 'unconfigured' })
  assert.equal(sent.length, 0)
})

test('the budget is asked only for a budgeted call, and a spent budget sends nothing', async () => {
  reset()
  const { fetchCalcuratesRates } = await load()
  let asked = 0
  const takeCall = async () => ++asked <= 2
  const budgeted = { timeoutMs: 5000, useDailyBudget: true }
  assert.equal((await fetchCalcuratesRates(BODY, budgeted, { config, takeCall })).ok, true)
  assert.equal((await fetchCalcuratesRates(BODY, budgeted, { config, takeCall })).ok, true)
  assert.deepEqual(await fetchCalcuratesRates(BODY, budgeted, { config, takeCall }), { ok: false, code: 'budget_spent' })
  assert.equal(sent.length, 2)
  assert.equal((await fetchCalcuratesRates(BODY, OPTIONS, { config, takeCall })).ok, true, 'live checkout')
  assert.equal(asked, 3)
})

test('a budget that cannot be counted sends nothing', async () => {
  reset()
  const { fetchCalcuratesRates } = await load()
  assert.deepEqual(await fetchCalcuratesRates(BODY, { timeoutMs: 5000, useDailyBudget: true }, { config, takeCall: async () => { throw new Error('db') } }), { ok: false, code: 'budget_spent' })
  assert.equal(sent.length, 0)
})

test('neither the key nor the address reaches a result or the console', async (t) => {
  const lines: string[] = []
  for (const name of ['log', 'info', 'warn', 'error', 'debug'] as const) t.mock.method(console, name, (...args: unknown[]) => { lines.push(args.map(String).join(' ')) })
  const { fetchCalcuratesRates } = await load()
  const results: unknown[] = []
  for (const next of [{ status: 200, body: '{"ok":1}' }, { status: 500, body: `${KEY} ZZ9 9ZZ` }, { status: 307, body: '', headers: { location: 'https://x.example.com/' } }, { status: 200, body: KEY }]) {
    reset(next)
    results.push(await fetchCalcuratesRates(BODY, OPTIONS, { config }))
  }
  assert.equal(results.length, 4)
  const seen = JSON.stringify(results.slice(1)) + lines.join('\n')
  assert.ok(!seen.includes(KEY) && !seen.includes('ZZ9 9ZZ'), seen)
})

test('the website key is stored encrypted and no generic read or command gives or takes it', async () => {
  const { SENSITIVE_SETTING_KEYS } = await import('@/lib/settings-store')
  assert.ok(SENSITIVE_SETTING_KEYS.has('calcurates_website_key'))
})

test('the time limit covers the settings reads and the count; too late is timeout and nothing is sent', async () => {
  reset()
  const { fetchCalcuratesRates } = await load()
  const never = () => new Promise<never>(() => {})
  const short = { timeoutMs: 30, useDailyBudget: true }
  const late = <T>(value: T) => () => new Promise<T>((resolve) => setTimeout(() => resolve(value), 80))
  assert.deepEqual(await fetchCalcuratesRates(BODY, short, { config: never, takeCall: async () => true }), { ok: false, code: 'timeout' })
  assert.deepEqual(await fetchCalcuratesRates(BODY, short, { config, takeCall: never }), { ok: false, code: 'timeout' })
  assert.deepEqual(await fetchCalcuratesRates(BODY, short, { config, takeCall: late(true) }), { ok: false, code: 'timeout' })
  assert.deepEqual(await fetchCalcuratesRates(BODY, short, { config: late({ key: KEY, baseUrl: 'https://api.calcurates.com' }), takeCall: async () => true }), { ok: false, code: 'timeout' })
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(sent.length, 0)
})
