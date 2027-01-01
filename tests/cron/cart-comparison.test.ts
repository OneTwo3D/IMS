import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

process.env.CRON_SECRET = 'test-cron-secret-0123456789abcdef0123456789abcdef'

const state = { enabled: true, locked: false, released: 0, ports: 0, runs: [] as unknown[], stored: null as string | null, throws: false, maintenance: false, lost: false, lockAsked: 0 }
const SUMMARY = { compared: 1, matched: 1, passed: 0, failed: 0, skipped: 0, notCompared: 0, errors: 0, errorsBy: { read: 0, catalogue: 0, quote: 0, save: 0 }, gaveUp: 0, outOfRegion: 0, more: false, stopped: null }

mock.module('@/lib/cron-rate-limit', { namedExports: { enforceCronRateLimit: async () => null } })
mock.module('@/lib/maintenance-mode', { namedExports: { getMaintenanceModeResponse: async () => (state.maintenance ? new Response('{}', { status: 503 }) : null) } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {} } })
mock.module('@/lib/domain/cart/settings', { namedExports: { isCartComparisonEnabled: async () => state.enabled } })
mock.module('@/lib/settings-store', { namedExports: { getSettingValue: async () => state.stored } })
mock.module('@/lib/db/pinned-advisory-lock', {
  namedExports: {
    acquirePinnedAdvisoryLockOrNull: async () => {
      state.lockAsked++
      return state.locked ? null : { release: async () => { state.released++ }, get lost() { return state.lost } }
    },
  },
})
mock.module('@/lib/domain/cart/comparison/live-ports', { namedExports: { comparisonLivePorts: () => { state.ports++; return { id: 'ports' } } } })
mock.module('@/lib/domain/cart/comparison/run', {
  namedExports: {
    runCartComparison: async (ports: unknown, options: unknown) => {
      if (state.throws) throw new Error('Quillfeather at 1 Secretive Lane')
      state.runs.push({ ports, options })
      return SUMMARY
    },
  },
})

const load = async () => (await import('@/app/api/cron/cart-comparison/route')).GET
const request = (auth = `Bearer ${process.env.CRON_SECRET}`) => new Request('http://ims.example.invalid/api/cron/cart-comparison', { headers: { authorization: auth } })
const reset = () => Object.assign(state, { enabled: true, locked: false, released: 0, ports: 0, runs: [], stored: null, throws: false, maintenance: false, lost: false, lockAsked: 0 })
const call = async () => {
  const response = await (await load())(request())
  return { status: response.status, body: await response.json() }
}

test('the route refuses without the cron secret', async () => {
  reset()
  assert.equal((await (await load())(request('Bearer nope'))).status, 401)
  assert.deepEqual([state.ports, state.runs.length], [0, 0])
})

test("with either switch off it answers { skipped: 'switch_off' } and calls no port", async () => {
  reset()
  state.enabled = false
  assert.deepEqual(await call(), { status: 200, body: { skipped: 'switch_off' } })
  assert.deepEqual([state.ports, state.runs.length, state.released], [0, 0, 0])
})

test('with both on it runs a LIVE comparison under the lock, with the stored cap', async () => {
  reset()
  assert.deepEqual(await call(), { status: 200, body: SUMMARY })
  const { options, ports } = state.runs[0] as { options: { kind: string; maxOrders: number; now: Date }; ports: unknown }
  assert.deepEqual([options.kind, options.maxOrders, options.now instanceof Date, ports], ['LIVE', 25, true, { id: 'ports' }])
  assert.equal(state.released, 1)
  state.stored = '7'
  await call()
  assert.equal((state.runs[1] as { options: { maxOrders: number } }).options.maxOrders, 7)
})

test('a run already going answers skipped and calls no port', async () => {
  reset()
  state.locked = true
  assert.deepEqual(await call(), { status: 200, body: { skipped: 'already_running' } })
  assert.deepEqual([state.ports, state.runs.length], [0, 0])
})

test('a run that throws is a failed run whose answer holds no error text, and the lock is let go', async () => {
  reset()
  state.throws = true
  assert.deepEqual(await call(), { status: 500, body: { aborted: 'run_failed' } })
  assert.equal(state.released, 1)
})

test('the outcome: stopped, unconfigured and errors fail; a skip is skipped; the rest is ok', async () => {
  const { cronOutcome } = await import('@/lib/ops/cron-outcomes')
  const of = (result: object) => cronOutcome('cart-comparison', result as never)
  assert.equal(of(SUMMARY), 'ok')
  assert.equal(of({ ...SUMMARY, failed: 3, notCompared: 2 }), 'ok', 'an order judged a failure is data, not a failed run')
  assert.equal(of({ ...SUMMARY, errors: 1 }), 'failed')
  assert.equal(of({ ...SUMMARY, stopped: 'budget_spent' }), 'failed')
  assert.equal(of({ ...SUMMARY, stopped: 'unconfigured', missing: 'dutify_api_key' }), 'failed')
  assert.equal(of({ aborted: 'run_failed' }), 'failed')
  assert.equal(of({ skipped: 'switch_off' }), 'skipped')
  assert.equal(of({ skipped: 'already_running' }), 'skipped')
})

test('the job is registered off, hourly at :17', async () => {
  await import('@/lib/cron-jobs')
  const { getAllCronJobs } = await import('@/lib/cron-registry')
  const job = getAllCronJobs().find((entry) => entry.slug === 'cart-comparison')
  assert.deepEqual(job && [job.settingKey, job.module, job.moduleLabel, job.defaultSchedule, job.defaultEnabled], ['cart_comparison', 'cart', 'Cart engine', '17 * * * *', false])
})

test('in maintenance mode the route runs nothing', async () => {
  reset()
  state.maintenance = true
  assert.equal((await (await load())(request())).status, 503)
  assert.deepEqual([state.lockAsked, state.ports, state.runs.length], [0, 0, 0])
})

test('what a run threw is not logged', async () => {
  reset()
  state.throws = true
  const written: unknown[][] = []
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) => mock.method(console, name, (...args: unknown[]) => { written.push(args) }))
  try {
    await call()
  } finally {
    for (const spy of spies) spy.mock.restore()
  }
  assert.ok(!written.flat().map((part) => (part instanceof Error ? part.message : JSON.stringify(part))).join(' ').includes('Quillfeather'))
})

test('the lock is asked only after the switches', async () => {
  reset()
  state.enabled = false
  await call()
  assert.equal(state.lockAsked, 0)
  state.enabled = true
  await call()
  assert.equal(state.lockAsked, 1)
})

test('the run can ask whether the lock is still held', async () => {
  reset()
  await call()
  const { options } = state.runs[0] as { options: { lockLost: () => boolean } }
  assert.equal(options.lockLost(), false)
  state.lost = true
  assert.equal(options.lockLost(), true)
})
