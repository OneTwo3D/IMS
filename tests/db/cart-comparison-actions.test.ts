import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * THE COMPARISON REPORT'S ACTIONS (app/actions/cart-comparison.ts) against a real database: who may ask, the switch, and what an answer holds. No
 * shop is connected. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/cart-comparison-actions.test.ts would have been skipped')
}

const SWITCH = 'cart_engine_enabled'
const STARTED = 'cart_comparison_started_at'
const HOUR = 3_600_000
/** Words that must never be in an answer. */
const PERSONAL = ['Quillfeather', 'quill@example.invalid', 'Secretive Lane', 'SECRETCOUPON', 'GB999999973']

test('cart comparison report actions', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  const { businessDateYmd } = await import('@/lib/business-date')
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')

  const { hasPermission } = await import('@/lib/permissions')
  const { PermissionDeniedError } = await import('@/lib/auth/session-gates')
  let role: import('@/lib/permissions').Role = 'MANAGER'
  const asked: string[] = []
  mock.module('@/lib/auth/server', {
    namedExports: {
      requirePermission: async (permission: import('@/lib/permissions').Permission) => {
        asked.push(permission)
        if (!hasPermission(role, permission)) throw new PermissionDeniedError(`Forbidden: missing permission ${permission}`, permission)
        return { user: { id: 'u', role } }
      },
    },
  })

  const { db } = await import('@/lib/db')
  const actions = await import('@/app/actions/cart-comparison')

  const RUN = `CCA-${process.pid}-${randomUUID().slice(0, 8)}`
  const made = { orders: [] as string[], products: [] as string[] }
  const previous = await db.setting.findMany({ where: { key: { in: [SWITCH, STARTED] } } })
  const setting = async (key: string, value: string | null) => {
    await db.setting.deleteMany({ where: { key } })
    if (value !== null) await db.setting.create({ data: { key, value } })
  }
  t.after(async () => {
    await db.salesOrderLine.deleteMany({ where: { orderId: { in: made.orders } } })
    await db.salesOrder.deleteMany({ where: { id: { in: made.orders } } })
    await db.product.deleteMany({ where: { id: { in: made.products } } })
    await db.setting.deleteMany({ where: { key: { in: [SWITCH, STARTED] } } })
    for (const { key, value } of previous) await db.setting.create({ data: { key, value } })
  })
  await setting(STARTED, null)

  const product = await db.product.create({ data: { sku: `${RUN}-A`, name: `${RUN} product`, type: 'SIMPLE', salesPriceBase: '10.0000' }, select: { id: true } })
  made.products.push(product.id)
  let n = 0
  const now = Date.now()
  const order = async (hoursAgo: number) => {
    const label = `${RUN}-${++n}`
    const row = await db.salesOrder.create({
      data: {
        orderNumber: label, status: 'COMPLETED', currency: 'GBP', subtotalForeign: 10, totalForeign: 12, subtotalBase: 10, totalBase: 12,
        customerName: 'Quillfeather', customerEmail: 'quill@example.invalid', customerVatNumber: 'GB999999973', notes: 'SECRETCOUPON',
        shippingAddress: { country: 'GB', line1: '1 Secretive Lane' }, billingAddress: { country: 'GB', line1: '1 Secretive Lane' },
        externalCreatedAt: new Date(now - hoursAgo * HOUR),
        lines: { create: { productId: product.id, sku: `${RUN}-A`, description: 'Quillfeather special', qty: 1, unitPriceForeign: 10, unitPriceBase: 10, totalForeign: 10, totalBase: 10 } },
        shoppingLinks: { create: { connector: 'woocommerce', externalOrderId: label } },
      },
      select: { id: true },
    })
    made.orders.push(row.id)
    return { id: row.id, number: label, createdAt: new Date(now - hoursAgo * HOUR) }
  }
  type Made = Awaited<ReturnType<typeof order>>
  const parts = [{ part: 'total', woo: '12.00', ims: '11.00', diff: '-1.00' }]
  const result = (of: Made, over: object = {}) => db.cartComparisonResult.create({
    data: {
      salesOrderId: of.id, kind: 'LIVE', status: 'MATCH', cause: null, skipReason: null, region: 'GB', tradeAccount: false, currency: 'GBP', orderCreatedAt: of.createdAt,
      parts, marks: ['limited_tax_rates'], recordedFxRate: null, imsFxRate: null, fxRateDiffers: false, surchargePercent: null, surchargeDiffers: false,
      wooScheme: 'domestic', imsScheme: 'domestic', trace: { status: 'complete', lines: [{ sku: `${RUN}-A` }], trace: [{ step: 1, code: 'converted', detail: { rate: '1.2' } }] },
      engineVersion: 1, comparedAt: new Date(of.createdAt.getTime() + HOUR), ...over,
    },
  })
  const isNotFound = (error: unknown) => String((error as { digest?: unknown }).digest).includes('404')
  const calls: (() => Promise<unknown>)[] = [() => actions.getCartComparisonSummary(), () => actions.getCartComparisonOrder('nobody'), () => actions.checkCartShopSettings()]

  await t.test('every action answers not found while cart_engine_enabled is off', async () => {
    for (const value of [null, 'false']) {
      await setting(SWITCH, value)
      for (const call of calls) await assert.rejects(call(), isNotFound)
    }
  })

  await t.test('every action refuses a user without the sales permission, before the switch is read', async () => {
    role = 'SUPPLIER'
    for (const value of [null, 'true']) {
      await setting(SWITCH, value)
      for (const call of calls) {
        asked.length = 0
        await assert.rejects(call(), (error: unknown) => error instanceof PermissionDeniedError)
        assert.deepEqual(asked, ['sales'])
      }
    }
    role = 'MANAGER'
  })

  await t.test('an argument that is no id is refused only after the permission and the switch', async () => {
    role = 'SUPPLIER'
    await setting(SWITCH, 'true')
    await assert.rejects(actions.getCartComparisonOrder(5 as never), (error: unknown) => error instanceof PermissionDeniedError)
    role = 'MANAGER'
    await setting(SWITCH, null)
    await assert.rejects(actions.getCartComparisonOrder(5 as never), isNotFound)
  })

  await setting(SWITCH, 'true')

  await t.test('an unknown order is not found, and an argument that is no id is refused', async () => {
    await assert.rejects(actions.getCartComparisonOrder(`${RUN}-nobody`), isNotFound)
    for (const bad of ['', 'x'.repeat(65), 5, null, { id: 1 }]) await assert.rejects(actions.getCartComparisonOrder(bad as never), /Invalid request/)
  })

  const daysSince = (at: Date) => Math.round((Date.parse(businessDateYmd(new Date())) - Date.parse(businessDateYmd(at))) / 86_400_000)
  let failing: Made
  await t.test('the summary gives match rate, counts by cause and by region, the failing orders and the gate report', async () => {
    const before = await actions.getCartComparisonSummary()
    const [matched, passed, failed, trade, skipped, replayed] = [await order(5), await order(6), await order(7), await order(8), await order(9), await order(10)]
    failing = failed
    await result(matched)
    await result(passed, { status: 'PASS_INPUT_CHANGED', cause: 'fixed_currency_price', currency: 'EUR', surchargePercent: '2.00', shopMarkup: '2%', fxRateDiffers: true })
    await result(failed, { status: 'FAIL', cause: 'unexplained', region: 'US' })
    await result(trade, { status: 'FAIL', cause: 'rounding', tradeAccount: true })
    await result(skipped, { status: 'SKIPPED', skipReason: 'not_comparable_provider' })
    await result(replayed, { kind: 'REPLAY', region: 'CH' })
    const view = await actions.getCartComparisonSummary()
    const delta = (read: (v: typeof view) => number) => read(view) - read(before)
    assert.deepEqual([delta((v) => v.matchRate.live.matched), delta((v) => v.matchRate.live.failed), delta((v) => v.matchRate.replay.matched)], [2, 1, 1])
    const cause = (v: typeof view, word: string) => v.causes.find((c) => c.cause === word)?.live ?? 0
    assert.deepEqual([delta((v) => cause(v, 'unexplained')), delta((v) => cause(v, 'fixed_currency_price')), delta((v) => cause(v, 'rounding'))], [1, 1, 0])
    const flags = view.causes.map((c) => c.failing)
    assert.deepEqual(flags, [...flags].sort((a, b) => Number(b) - Number(a)), 'failing causes first')
    const region = (v: typeof view, word: string) => v.regions.find((r) => r.region === word)!
    assert.deepEqual([delta((v) => region(v, 'US').failed), delta((v) => region(v, 'GB').matched), delta((v) => v.gate.counts.CH.replay), delta((v) => v.gate.counts.US.live)], [1, 2, 1, 1])
    assert.deepEqual([view.gate.ready, delta((v) => v.gate.tradeAccount.failed), delta((v) => v.gate.gaveUp), delta((v) => v.gate.fixedCurrencyPrice), delta((v) => v.fxRateDiffers)], [false, 1, 1, 1, 1])
    // The failing order was placed some hours ago: just after London midnight that was yesterday, and today is then a clean day.
    assert.equal(view.gate.cleanDays, daysSince(failed.createdAt))
    const mine = view.failing.filter((f) => f.orderNumber.startsWith(RUN))
    assert.deepEqual(mine.map((f) => [f.orderNumber, f.cause, f.tradeAccount]).sort(), [[failed.number, 'unexplained', false], [trade.number, 'rounding', true]])
    assert.deepEqual(view.surchargeUsed.find((s) => s.currency === 'EUR'), { currency: 'EUR', percent: '2', markup: '2%', differs: false })
    assert.ok(view.fixedPriceProducts.some((p) => p.sku === `${RUN}-A`))
    const answer = JSON.stringify(view)
    for (const word of PERSONAL) assert.ok(!answer.includes(word), word)
    assert.ok(!answer.includes('"trace"') && !answer.includes('"parts"'))
  })

  await t.test('a failure older than the window still sets the last failure day', async () => {
    const own = (await db.cartComparisonResult.findMany({ where: { status: 'FAIL', salesOrderId: { in: made.orders } }, select: { salesOrderId: true } })).map((r) => r.salesOrderId)
    await db.cartComparisonResult.updateMany({ where: { salesOrderId: { in: own } }, data: { status: 'MATCH', cause: null } })
    const old = await order(45 * 24)
    await result(old, { status: 'FAIL', cause: 'unexplained' })
    const view = await actions.getCartComparisonSummary()
    assert.ok(view.gate.cleanDays >= 44 && view.gate.cleanDays <= 46, String(view.gate.cleanDays))
    assert.ok(!view.failing.some((f) => f.salesOrderId === old.id))
  })

  const clear = () => db.cartComparisonResult.deleteMany({ where: { salesOrderId: { in: made.orders } } })

  await t.test('an order that was not compared does not count as the last comparison', async () => {
    await clear()
    const [compared, skipped] = [await order(80), await order(3)]
    await result(compared)
    await result(skipped, { status: 'SKIPPED', skipReason: 'not_comparable_provider' })
    assert.equal((await actions.getCartComparisonSummary()).latestComparison, businessDateYmd(new Date(compared.createdAt.getTime() + HOUR)))
  })

  await t.test('the last failure and the first new order are found however old they are', async () => {
    await clear()
    assert.equal(await db.cartComparisonResult.count(), 0, 'the scratch database holds no other comparison')
    const days = (n: number) => order(n * 24)
    const [first, second] = [await days(20), await days(10)]
    await result(await days(60), { status: 'SKIPPED', skipReason: 'cancelled' })
    await result(await days(50), { tradeAccount: true })
    await result(first)
    await result(second)
    assert.equal((await actions.getCartComparisonSummary()).gate.cleanDays, daysSince(first.createdAt) + 1)

    const [older, old, trade] = [await days(70), await days(40), await days(35)]
    await result(older, { status: 'FAIL', cause: 'unexplained' })
    await result(old, { status: 'FAIL', cause: 'unexplained' })
    await result(trade, { status: 'FAIL', cause: 'unexplained', tradeAccount: true })
    await result(await days(80))
    const live = await actions.getCartComparisonSummary()
    assert.deepEqual([live.gate.cleanDays, live.lastFailure], [daysSince(old.createdAt), { salesOrderId: old.id, orderNumber: old.number }])

    const replayed = await days(100)
    const comparedAt = new Date(now - 38 * 24 * HOUR)
    await result(replayed, { kind: 'REPLAY', status: 'FAIL', cause: 'unexplained', comparedAt })
    const both = await actions.getCartComparisonSummary()
    assert.deepEqual([both.gate.cleanDays, both.lastFailure?.salesOrderId], [daysSince(comparedAt), replayed.id])
    await clear()
  })

  await t.test('the days start at the oldest judged new order, and the last failure is the newest that counts', async () => {
    await clear()
    const days = (n: number) => order(n * 24)
    await result(await days(90), { status: 'SKIPPED', skipReason: 'cancelled' })
    const first = await days(80)
    await result(first)
    await result(await days(70))
    assert.equal((await actions.getCartComparisonSummary()).gate.cleanDays, daysSince(first.createdAt) + 1)
    const ago = (n: number) => new Date(now - n * 24 * HOUR)
    const [older, newest, trade] = [await days(120), await days(120), await days(120)]
    await result(older, { kind: 'REPLAY', status: 'FAIL', cause: 'unexplained', comparedAt: ago(60) })
    await result(newest, { kind: 'REPLAY', status: 'FAIL', cause: 'unexplained', comparedAt: ago(50) })
    await result(trade, { kind: 'REPLAY', status: 'FAIL', cause: 'unexplained', comparedAt: ago(40), tradeAccount: true })
    const view = await actions.getCartComparisonSummary()
    assert.deepEqual([view.lastFailure?.salesOrderId, view.gate.cleanDays], [newest.id, daysSince(ago(50))])
    await clear()
  })

  await t.test('rows that cannot be read are listed, and linked orders without a date are counted', async () => {
    await clear()
    const odd = await order(3)
    await result(odd, { status: 'ERROR_NEW' })
    await setting(STARTED, new Date(now - HOUR).toISOString())
    const before = await actions.getCartComparisonSummary()
    const undated = await order(2)
    await db.salesOrder.update({ where: { id: undated.id }, data: { externalCreatedAt: null } })
    const view = await actions.getCartComparisonSummary()
    assert.deepEqual(view.unreadable, [{ salesOrderId: odd.id, orderNumber: odd.number, kind: 'LIVE' }])
    assert.ok(view.gate.blockers.includes('1 result cannot be read'))
    assert.equal(view.undated, before.undated + 1)
    assert.ok(view.gate.blockers.some((blocker) => /no creation date/.test(blocker)), view.gate.blockers.join('; '))
    // Entered before the start: counted, not blocking.
    await setting(STARTED, new Date(Date.now() + 30_000).toISOString())
    const early = await actions.getCartComparisonSummary()
    assert.equal(early.undated, view.undated)
    assert.ok(!early.gate.blockers.some((blocker) => /no creation date/.test(blocker)))
    await db.salesOrder.update({ where: { id: undated.id }, data: { externalCreatedAt: undated.createdAt } })
    await setting(STARTED, null)
    assert.ok((await actions.getCartComparisonSummary()).gate.blockers.some((blocker) => /is not recorded/.test(blocker)))
    await clear()
  })

  await t.test('orders not yet compared: none without a start, those waiting two days with one, unknown where it cannot be read', async () => {
    const waiting = () => actions.getCartComparisonSummary().then((v) => v.gate.uncomparedOlderThanTwoDays)
    await order(72)
    await order(24)
    assert.equal(await waiting(), 0)
    await setting(STARTED, new Date(now - 100 * HOUR).toISOString())
    const found = await waiting()
    assert.ok(found !== null && found >= 1)
    await order(73)
    assert.equal(await waiting(), found + 1)
    for (const value of ['', 'yesterday', '2999-01-01']) {
      await setting(STARTED, value)
      assert.equal(await waiting(), null, value)
    }
    await setting(STARTED, null)
  })

  await t.test('the list of failing orders is capped and says how many there are', async () => {
    for (let i = 0; i < 201; i++) await result(await order(2), { status: 'FAIL', cause: 'unexplained' })
    const view = await actions.getCartComparisonSummary()
    assert.equal(view.failing.length, 200)
    assert.ok(view.failingTotal >= 201)
  })

  await t.test('the order view gives the shop parts beside the quote\'s and the trace, and no customer field', async () => {
    await db.cartComparisonResult.deleteMany({ where: { salesOrderId: failing.id } })
    await result(failing, { status: 'FAIL', cause: 'unexplained' })
    await result(failing, { kind: 'REPLAY' })
    const view = await actions.getCartComparisonOrder(failing.id)
    assert.deepEqual([view.orderNumber, view.salesOrderId, view.rows.map((r) => r.kind)], [failing.number, failing.id, ['LIVE', 'REPLAY']])
    const live = view.rows[0]!
    assert.deepEqual(live.parts, parts)
    assert.deepEqual(live.trace, [{ step: 1, code: 'converted', detail: { rate: '1.2' } }])
    assert.deepEqual([live.status, live.cause, live.marks], ['FAIL', 'unexplained', ['limited_tax_rates']])
    const answer = JSON.stringify(view)
    for (const word of PERSONAL) assert.ok(!answer.includes(word), word)
  })

  await t.test('with no shop connected the check says that it could not read', async () => {
    assert.deepEqual(await actions.checkCartShopSettings(), { surcharges: { ok: false }, freeShipping: { ok: false } })
  })
})
