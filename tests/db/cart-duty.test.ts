import assert from 'node:assert/strict'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * THE STORED PARTS OF THE DUTY PROVIDER against a real database: the day's budget and live counter, the notification of the administrators, and
 * the kept answers. Nothing is sent: the transport is a stand-in.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/cart-duty.test.ts would have been skipped')
}

const TITLE = 'Many duty quotes asked today'

test('the duty provider against the database', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  const { fetchDutifyQuote } = await import('@/lib/connectors/dutify/landed-cost-client')
  const { dutifyDutyProvider, storedDutyCache } = await import('@/lib/domain/cart/providers/dutify-duty')

  const body = JSON.stringify({ data: { type: 'landed_cost_result', attributes: {
    currency_code: 'EUR', duty_total: '1.00', sales_tax_total: '2.00', additional_tax_and_charges_total: '0.0', excise_total: '0.0', handling_fee_total: '0.0',
  } } })
  let fetched = 0
  const deps = { apiKey: async () => 'k', fetchImpl: (async () => (fetched += 1, new Response(body, { status: 200 }))) as never }
  const payload = { data: { input_currency_code: 'EUR' } }
  const clear = async () => {
    await db.setting.deleteMany({ where: { OR: [{ key: { startsWith: 'cart_duty' } }] } })
    await db.notification.deleteMany({ where: { title: TITLE } })
    fetched = 0
  }
  const run = `${Date.now()}`
  const admin = await db.user.create({ data: { email: `duty-${run}@example.test`, name: 'duty admin', passwordHash: 'x', role: 'ADMIN', active: true }, select: { id: true } })
  t.after(async () => {
    await clear()
    await db.user.delete({ where: { id: admin.id } })
  })

  await t.test('budgeted calls stop at the stored budget', async () => {
    await clear()
    await db.setting.create({ data: { key: 'cart_duty_daily_call_budget', value: '1' } })
    const ask = () => fetchDutifyQuote(payload, { timeoutMs: 5000, useDailyBudget: true }, deps)
    assert.equal((await ask()).ok, true)
    assert.deepEqual(await ask(), { ok: false, code: 'budget_spent' })
    assert.equal(fetched, 1)
  })

  await t.test('live calls go on, and the one past the stored alert level notifies each active admin once', async () => {
    await clear()
    await db.setting.create({ data: { key: 'cart_duty_live_alert_calls', value: '1' } })
    await db.setting.create({ data: { key: 'cart_duty_daily_call_budget', value: '0' } })
    for (let call = 0; call < 3; call++) assert.equal((await fetchDutifyQuote(payload, { timeoutMs: 5000, useDailyBudget: false }, deps)).ok, true)
    assert.equal(fetched, 3)
    const notices = await db.notification.findMany({ where: { title: TITLE, userId: admin.id } })
    assert.equal(notices.length, 1)
    assert.equal(notices[0]!.actionUrl, '/sales/cart-quote')
  })

  await t.test('an answer is kept a day, under its key, and a row that holds none is ignored', async () => {
    await clear()
    const quote = { state: 'usable' as const, duty: '1.00', salesTax: '2.00', additional: '0.00', excise: '0.00', handling: '0.00', currency: 'EUR', unionHandling: null }
    const at = new Date('2031-06-01T12:00:00Z')
    await storedDutyCache.write('h', quote, at)
    assert.deepEqual(await storedDutyCache.read('h', new Date('2031-06-02T11:59:59Z')), quote)
    assert.equal(await storedDutyCache.read('h', new Date('2031-06-02T12:00:00Z')), null)
    for (const value of ['', 'null', '{}', JSON.stringify({ at: at.toISOString(), quote: { ...quote, duty: -1 } })]) {
      await db.setting.update({ where: { key: 'cart_duty_cache:h' }, data: { value } })
      assert.equal(await storedDutyCache.read('h', at), null, value)
    }
  })

  await t.test('a second provider instance is answered from the database', async () => {
    await clear()
    const request = {
      exportCountry: 'GB', importCountry: 'DE', importState: null, currency: 'EUR', shippingNet: '0.00', importType: 'private' as const,
      transportMode: 'courier' as const, preferentialRates: false, lines: [],
    }
    const provider = () => dutifyDutyProvider({ useDailyBudget: true }, { quote: (p, o) => fetchDutifyQuote(p, o, deps), timeoutMs: async () => 5000 })
    const first = await provider().quote(request)
    assert.deepEqual(await provider().quote(request), first)
    assert.equal(first.ok, true)
    assert.equal(fetched, 1)
  })
})
