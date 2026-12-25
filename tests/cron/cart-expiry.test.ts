import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

process.env.CRON_SECRET = 'test-cron-secret-0123456789abcdef0123456789abcdef'

const state = { enabled: true, runs: [] as Date[], failed: 0, throws: false }

mock.module('@/lib/cron-rate-limit', { namedExports: { enforceCronRateLimit: async () => null } })
mock.module('@/lib/maintenance-mode', { namedExports: { getMaintenanceModeResponse: async () => null } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {} } })
mock.module('@/lib/domain/cart/settings', { namedExports: { isCartEngineEnabled: async () => state.enabled } })
mock.module('@/lib/domain/cart/basket/expiry', {
  namedExports: {
    expireCarts: async (now: Date) => {
      if (state.throws) throw new Error('Quillfeather at 1 Secretive Lane')
      state.runs.push(now)
      return { expired: 2, deleted: 1, failed: state.failed, more: false }
    },
  },
})

const load = async () => (await import('@/app/api/cron/cart-expiry/route')).GET
const request = (auth = `Bearer ${process.env.CRON_SECRET}`) => new Request('http://ims.example.invalid/api/cron/cart-expiry', { headers: { authorization: auth } })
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

test("with the engine switched off it answers { skipped: 'switch_off' } and touches no basket", async () => {
  reset()
  state.enabled = false
  assert.deepEqual(await call(), { status: 200, body: { skipped: 'switch_off' } })
  assert.equal(state.runs.length, 0)
})

test('switched on it expires as of now and answers the counts', async () => {
  reset()
  assert.deepEqual(await call(), { status: 200, body: { expired: 2, deleted: 1, failed: 0, more: false } })
  assert.ok(Math.abs(state.runs[0]!.getTime() - Date.now()) < 60_000)
})

test('a basket that failed, or a run that threw, is a failed run, and what was thrown is not answered', async () => {
  reset()
  state.failed = 1
  assert.equal((await call()).status, 500)
  state.throws = true
  const answer = await call()
  assert.equal(answer.status, 500)
  assert.deepEqual(answer.body, { aborted: 'run_failed' })
})

test('the job is registered daily and off', async () => {
  await import('@/lib/cron-jobs/cart')
  const { getAllCronJobs } = await import('@/lib/cron-registry')
  const job = getAllCronJobs().find((entry) => entry.slug === 'cart-expiry')
  assert.deepEqual(job && [job.settingKey, job.module, job.defaultSchedule, job.defaultEnabled], ['cart_expiry', 'cart', '23 3 * * *', false])
})
