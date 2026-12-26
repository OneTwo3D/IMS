import assert from 'node:assert/strict'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * THE DAILY CALL COUNTERS OF THE CART ENGINE (lib/connectors/daily-call-counter.ts) against a real database: a budgeted and an unbudgeted counter,
 * and the removal of the engine's old rows, which must touch no other setting.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/cart-daily-calls.test.ts would have been skipped')
}

test('the daily call counters of the cart engine', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  const { CART_ROWS, countCall, pruneCartRows, takeBudgetedCall } = await import('@/lib/connectors/daily-call-counter')

  const NOW = new Date('2031-04-20T12:00:00Z')
  const BUDGET = 'cart_duty_daily_call_budget'
  const mine = { OR: ['cart_duty', 'cart_shipping', 'cartXduty', 'zz_cart_'].map((startsWith) => ({ key: { startsWith } })) }
  const clear = () => db.setting.deleteMany({ where: mine })
  const count = async (key: string) => (await db.setting.findUnique({ where: { key } }))?.value ?? null
  t.after(clear)

  await t.test('a counter without a budget counts on and returns the new count', async () => {
    await clear()
    const options = { prefix: CART_ROWS.dutyLiveCalls, now: NOW }
    assert.deepEqual([await countCall(options), await countCall(options), await countCall(options)], [1, 2, 3])
    assert.equal(await count('cart_duty_live_calls:2031-04-20'), '3')
    assert.equal(await countCall({ ...options, now: new Date('2031-04-21T00:00:00Z') }), 1)
  })

  await t.test('concurrent calls are each given their own count', async () => {
    await clear()
    const counts = await Promise.all(Array.from({ length: 8 }, () => countCall({ prefix: CART_ROWS.dutyLiveCalls, now: NOW })))
    assert.deepEqual(counts.sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8])
  })

  await t.test('each budgeted counter is its own', async () => {
    await clear()
    await db.setting.create({ data: { key: BUDGET, value: '1' } })
    const duty = { prefix: CART_ROWS.dutyCalls, budgetSetting: BUDGET, defaultBudget: 25, now: NOW }
    assert.deepEqual([await takeBudgetedCall(duty), await takeBudgetedCall(duty)], [true, false])
    assert.equal(await takeBudgetedCall({ ...duty, prefix: CART_ROWS.shippingCalls, budgetSetting: 'cart_shipping_daily_call_budget', defaultBudget: 50 }), true)
    assert.equal(await count('cart_duty_calls:2031-04-20'), '1')
  })

  await t.test('counters older than 7 days and kept answers older than 2 days go, and no other row does', async () => {
    await clear()
    const gone = ['cart_duty_cache:old', 'cart_duty_cache:threedays', 'cart_duty_calls:2031-04-12', 'cart_duty_live_calls:2031-04-12', 'cart_shipping_calls:2031-04-12']
    const kept = [
      'cart_duty_cache:recent', 'cart_duty_calls:2031-04-13', 'cart_duty_live_calls:2031-04-13', 'cart_shipping_calls:2031-04-13',
      'cart_duty_daily_call_budget', 'cart_duty_cacheXold', 'cartXduty_cache:old', 'zz_cart_duty_cache:old',
    ]
    const ageDays = (key: string) => (key.endsWith(':recent') ? 1 : key.endsWith(':threedays') ? 3 : 8)
    for (const key of [...gone, ...kept]) await db.setting.create({ data: { key, value: '1', updatedAt: new Date(NOW.getTime() - ageDays(key) * 86_400_000) } })
    await db.$transaction((tx) => pruneCartRows(tx, NOW))
    const left = (await db.setting.findMany({ where: mine, select: { key: true } })).map((row) => row.key)
    assert.deepEqual(left.sort(), [...kept].sort())
  })

  await t.test('counting a call removes the old rows too', async () => {
    await clear()
    await db.setting.create({ data: { key: 'cart_duty_cache:old', value: '1', updatedAt: new Date(NOW.getTime() - 8 * 86_400_000) } })
    await countCall({ prefix: CART_ROWS.dutyLiveCalls, now: NOW })
    assert.equal(await count('cart_duty_cache:old'), null)
  })
})
