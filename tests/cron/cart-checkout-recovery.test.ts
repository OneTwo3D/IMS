import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

process.env.CRON_SECRET = 'test-cron-secret-0123456789abcdef0123456789abcdef'

const state = { enabled: true, runs: [] as Date[], failed: 0, throws: false }
const COUNTS = { completed: 1, retried: 2, flagged: 3, expired: 4, pendingResolved: 5 }

mock.module('@/lib/cron-rate-limit', { namedExports: { enforceCronRateLimit: async () => null } })
mock.module('@/lib/maintenance-mode', { namedExports: { getMaintenanceModeResponse: async () => null } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {} } })
mock.module('@/lib/domain/cart/settings', { namedExports: { isCartEngineEnabled: async () => state.enabled } })
mock.module('@/lib/domain/cart/checkout/recovery', {
  namedExports: {
    recoverCheckouts: async (now: Date) => {
      if (state.throws) throw new Error('Quillfeather at 1 Secretive Lane')
      state.runs.push(now)
      return { ...COUNTS, failed: state.failed }
    },
  },
})

const load = async () => (await import('@/app/api/cron/cart-checkout-recovery/route')).GET
const request = (auth = `Bearer ${process.env.CRON_SECRET}`) => new Request('http://ims.example.invalid/api/cron/cart-checkout-recovery', { headers: { authorization: auth } })
const reset = () => Object.assign(state, { enabled: true, runs: [], failed: 0, throws: false })
const call = async () => {
  const response = await (await load())(request())
  return { status: response.status, body: await response.json() }
}

test('the route refuses without the cron secret', async () => {
  reset()
  assert.equal((await (await load())(request('Bearer nope'))).status, 401)
  assert.equal(state.runs.length, 0)
})

test("with the engine switched off it answers { skipped: 'switch_off' } and touches no checkout", async () => {
  reset()
  state.enabled = false
  assert.deepEqual(await call(), { status: 200, body: { skipped: 'switch_off' } })
  assert.equal(state.runs.length, 0)
})

test('switched on it recovers as of now and answers the counts', async () => {
  reset()
  assert.deepEqual(await call(), { status: 200, body: { ...COUNTS, failed: 0 } })
  assert.ok(Math.abs(state.runs[0]!.getTime() - Date.now()) < 60_000)
})

test('a step that threw, or a run that threw, is a failed run, and what was thrown is not answered', async () => {
  reset()
  state.failed = 1
  assert.equal((await call()).status, 500)
  state.throws = true
  const answer = await call()
  assert.equal(answer.status, 500)
  assert.deepEqual(answer.body, { aborted: 'run_failed' })
})

test('the job is registered every five minutes and off', async () => {
  await import('@/lib/cron-jobs/cart')
  const { getAllCronJobs } = await import('@/lib/cron-registry')
  const job = getAllCronJobs().find((entry) => entry.slug === 'cart-checkout-recovery')
  assert.deepEqual(job && [job.settingKey, job.module, job.defaultSchedule, job.defaultEnabled], ['cart_checkout_recovery', 'cart', '*/5 * * * *', false])
})
