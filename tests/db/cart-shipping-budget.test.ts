import assert from 'node:assert/strict'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * THE DAILY ALLOWANCE OF CALCURATES CALLS (lib/connectors/calcurates/rates-client.ts) against a real database: the counter of a UTC day, the
 * lock that lets one of two concurrent callers through, and the removal of old days.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/cart-shipping-budget.test.ts would have been skipped')
}

const BUDGET = 'cart_shipping_daily_call_budget'
const PREFIX = 'cart_shipping_calls:'

test('the daily allowance of Calcurates calls', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  const { takeDailyCall } = await import('@/lib/connectors/calcurates/rates-client')

  const DAY = new Date('2031-03-10T23:59:59Z')
  const NEXT = new Date('2031-03-11T00:00:00Z')
  const clear = () => db.setting.deleteMany({ where: { OR: [{ key: BUDGET }, { key: { startsWith: PREFIX } }] } })
  const budget = async (value: string | null) => {
    await clear()
    if (value !== null) await db.setting.create({ data: { key: BUDGET, value } })
  }
  const count = async (day: string) => (await db.setting.findUnique({ where: { key: `${PREFIX}${day}` } }))?.value ?? null
  t.after(clear)

  await t.test('counts up to the budget of the UTC day and starts again the next', async () => {
    await budget('2')
    assert.deepEqual([await takeDailyCall(DAY), await takeDailyCall(DAY), await takeDailyCall(DAY)], [true, true, false])
    assert.equal(await count('2031-03-10'), '2')
    assert.equal(await takeDailyCall(NEXT), true)
    assert.equal(await count('2031-03-11'), '1')
  })

  await t.test('without a setting the budget is 50; 0 and anything unreadable stop every call', async () => {
    await budget(null)
    await db.setting.create({ data: { key: `${PREFIX}2031-03-10`, value: '49' } })
    assert.deepEqual([await takeDailyCall(DAY), await takeDailyCall(DAY)], [true, false])
    for (const value of ['0', '', 'ten', '-1', '1.5', ' 5']) {
      await budget(value)
      assert.equal(await takeDailyCall(DAY), false, JSON.stringify(value))
      assert.equal(await count('2031-03-10'), null)
    }
  })

  await t.test('a counter that cannot be read is spent', async () => {
    await budget('5')
    await db.setting.create({ data: { key: `${PREFIX}2031-03-10`, value: 'many' } })
    assert.equal(await takeDailyCall(DAY), false)
  })

  await t.test('of two concurrent calls at one below the budget one goes', async () => {
    for (let round = 0; round < 20; round++) {
      await budget('3')
      await db.setting.create({ data: { key: `${PREFIX}2031-03-10`, value: '2' } })
      const taken = await Promise.all([takeDailyCall(DAY), takeDailyCall(DAY)])
      assert.deepEqual(taken.sort(), [false, true], `round ${round}`)
      assert.equal(await count('2031-03-10'), '3')
    }
    await budget('1') // the first row of the day, by two at once
    assert.deepEqual((await Promise.all([takeDailyCall(DAY), takeDailyCall(DAY)])).sort(), [false, true])
  })

  await t.test('counters older than 7 days are deleted, no others', async () => {
    await budget('5')
    for (const day of ['2031-03-01', '2031-03-02', '2031-03-03', '2031-03-09']) await db.setting.create({ data: { key: `${PREFIX}${day}`, value: '1' } })
    await takeDailyCall(DAY)
    const kept = (await db.setting.findMany({ where: { key: { startsWith: PREFIX } }, orderBy: { key: 'asc' } })).map((row) => row.key.slice(PREFIX.length))
    assert.deepEqual(kept, ['2031-03-03', '2031-03-09', '2031-03-10'])
  })
})

test('a held count is waited for no longer than the time limit of the call', { skip }, async () => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  const { fetchCalcuratesRates, takeDailyCall } = await import('@/lib/connectors/calcurates/rates-client')
  let release = () => {}
  let held = () => {}
  const locked = new Promise<void>((resolve) => { held = resolve })
  const holder = db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${PREFIX}))`
    held()
    await new Promise<void>((resolve) => { release = resolve })
  }, { timeout: 20_000 })
  await locked
  const started = Date.now()
  let sends = 0
  const result = await fetchCalcuratesRates({}, { timeoutMs: 300, useDailyBudget: true }, {
    config: async () => ({ key: 'k', baseUrl: 'https://api.calcurates.com' }),
    fetchImpl: async () => { sends += 1; return new Response('{}') },
  })
  assert.deepEqual(result, { ok: false, code: 'timeout' })
  assert.equal(sends, 0)
  assert.ok(Date.now() - started < 3000)
  await assert.rejects(takeDailyCall(new Date('2031-03-10T00:00:00Z'), 100), 'the lock is given up, not waited for')
  release()
  await holder
  await db.setting.deleteMany({ where: { key: { startsWith: PREFIX } } })
})
