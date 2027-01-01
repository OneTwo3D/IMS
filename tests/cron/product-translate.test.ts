import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

process.env.CRON_SECRET = 'test-cron-secret-0123456789abcdef0123456789abcdef'

const state = { on: true, locked: false, lockAsked: 0, released: 0, masters: 0, throws: false, maintenance: false, master: 'woo' }

mock.module('@/lib/cron-rate-limit', { namedExports: { enforceCronRateLimit: async () => null } })
mock.module('@/lib/maintenance-mode', { namedExports: { getMaintenanceModeResponse: async () => (state.maintenance ? new Response('{}', { status: 503 }) : null) } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {} } })
mock.module('@/lib/db', { namedExports: { db: {} } })
mock.module('@/lib/settings-store', { namedExports: { getSettingValue: async () => null } })
mock.module('@/lib/domain/product-master/translate/settings', { namedExports: { translationSwitchesOn: async () => state.on, getTranslationConfig: async () => ({ ok: false, missing: [], unreadable: true }) } })
mock.module('@/lib/domain/product-master/translate/draft', { namedExports: { MIN_CALL_MS: 5000, draftTranslation: async () => { throw new Error('not expected') } } })
mock.module('@/lib/domain/product-master/settings', {
  namedExports: {
    getProductMasterMap: async () => {
      state.masters++
      if (state.throws) throw new Error('Quillfeather key sk-secret')
      return { translations: state.master }
    },
  },
})
mock.module('@/lib/db/pinned-advisory-lock', {
  namedExports: {
    acquirePinnedAdvisoryLockOrNull: async () => {
      state.lockAsked++
      return state.locked ? null : { release: async () => { state.released++ }, lost: false }
    },
  },
})

const load = async () => (await import('@/app/api/cron/product-translate/route')).GET
const request = (auth = `Bearer ${process.env.CRON_SECRET}`) => new Request('http://ims.example.invalid/api/cron/product-translate', { headers: { authorization: auth } })
const reset = () => Object.assign(state, { on: true, locked: false, lockAsked: 0, released: 0, masters: 0, throws: false, maintenance: false, master: 'woo' })
const call = async () => {
  const response = await (await load())(request())
  return { status: response.status, body: await response.json() }
}

test('the route refuses without the cron secret', async () => {
  reset()
  assert.equal((await (await load())(request('Bearer nope'))).status, 401)
  assert.deepEqual([state.lockAsked, state.masters], [0, 0])
})

test("switched off it answers { skipped: 'switch_off' } and asks for no lock", async () => {
  reset()
  state.on = false
  assert.deepEqual(await call(), { status: 200, body: { skipped: 'switch_off' } })
  assert.deepEqual([state.lockAsked, state.masters], [0, 0])
})

test('a run already going is skipped; the lock is let go after a run', async () => {
  reset()
  state.locked = true
  assert.deepEqual(await call(), { status: 200, body: { skipped: 'already_running' } })
  assert.equal(state.masters, 0)
  state.locked = false
  assert.deepEqual(await call(), { status: 200, body: { skipped: 'not_master' } })
  assert.equal(state.released, 1)
})

test('settings that cannot be read are a stop of their own and a failed run', async () => {
  reset()
  state.master = 'ims'
  const answer = await call()
  assert.deepEqual([answer.status, answer.body.stopped, answer.body.drafted], [500, 'settings_unreadable', 0])
})

test('a run that throws is a failed run whose answer and log hold no error text', async () => {
  reset()
  state.throws = true
  const written: unknown[][] = []
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) => mock.method(console, name, (...args: unknown[]) => { written.push(args) }))
  try {
    assert.deepEqual(await call(), { status: 500, body: { aborted: 'run_failed' } })
  } finally {
    for (const spy of spies) spy.mock.restore()
  }
  assert.ok(!written.flat().map((part) => (part instanceof Error ? part.message : JSON.stringify(part))).join(' ').includes('Quillfeather'))
  assert.equal(state.released, 1)
})

test('in maintenance mode the route runs nothing', async () => {
  reset()
  state.maintenance = true
  assert.equal((await (await load())(request())).status, 503)
  assert.equal(state.lockAsked, 0)
})

test('the outcome: an aborted run, no setup and errors fail; a skip is skipped; a spent budget is ok', async () => {
  const { cronOutcome } = await import('@/lib/ops/cron-outcomes')
  const of = (result: object) => cronOutcome('product-translate', result as never)
  const summary = { drafted: 1, unchanged: 0, locked: 0, conflicts: 0, tooLarge: 0, modelErrors: 0, errors: 0, unfinished: 0, gone: 0, waiting: 0, unbooked: 0, more: false, stopped: null }
  assert.equal(of(summary), 'ok')
  assert.equal(of({ ...summary, stopped: 'budget_spent' }), 'ok')
  assert.equal(of({ ...summary, stopped: 'not_configured' }), 'failed')
  assert.equal(of({ ...summary, stopped: 'settings_unreadable' }), 'failed')
  assert.equal(of({ ...summary, unbooked: 1 }), 'ok')
  assert.equal(of({ ...summary, stopped: 'model_error', modelErrors: 3 }), 'failed')
  assert.equal(of({ ...summary, modelErrors: 1 }), 'failed')
  assert.equal(of({ ...summary, errors: 1 }), 'failed')
  assert.equal(of({ ...summary, tooLarge: 1 }), 'failed', 'a product that can never be translated is not silent')
  assert.equal(of({ ...summary, stopped: 'time', unfinished: 1 }), 'ok')
  assert.equal(of({ ...summary, stopped: 'not_master' }), 'ok')
  assert.equal(of({ aborted: 'run_failed' }), 'failed')
  assert.equal(of({ skipped: 'switch_off' }), 'skipped')
})

test('the job is registered off, hourly at :41', async () => {
  await import('@/lib/cron-jobs')
  const { getAllCronJobs } = await import('@/lib/cron-registry')
  const job = getAllCronJobs().find((entry) => entry.slug === 'product-translate')
  assert.deepEqual(job && [job.settingKey, job.defaultSchedule, job.defaultEnabled], ['product_translate', '41 * * * *', false])
})
