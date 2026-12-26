import assert from 'node:assert/strict'
import test from 'node:test'

import { checkoutShop } from '../helpers/cart-checkout-fixtures'

/** EXPIRING AND DELETING OLD BASKETS (lib/domain/cart/basket/expiry) against a real database. GATED on RUN_DB_RETENTION_TESTS (npm run test:db). */
const TOTALS = { subtotalForeign: 1, subtotalBase: 1, shippingForeign: 0, shippingBase: 0, taxForeign: 0, taxBase: 0, totalForeign: 1, totalBase: 1 }
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/cart-expiry.test.ts would have been skipped')
}

// The job is run "in 2001", so that no basket of another test is old enough to be touched.
const NOW = new Date('2001-06-01T12:00:00.000Z')
const DAY = 86_400_000
const ago = (days: number) => new Date(NOW.getTime() - days * DAY)
const ahead = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000)

test('basket expiry', { skip }, async (t) => {
  const shop = await checkoutShop()
  const { db, basket, checkouts, product } = shop
  const { expireCarts, EXPIRED_CART_KEPT_DAYS } = await import('@/lib/domain/cart/basket/expiry')
  const { runCartExpiryJob } = await import('@/lib/domain/cart/basket/expiry-job')

  const orders: string[] = []
  const made: string[] = [] // checkouts whose basket may go
  t.after(async () => {
    await db.cartCheckout.deleteMany({ where: { id: { in: made } } })
    await db.salesOrder.deleteMany({ where: { id: { in: orders } } })
    await shop.cleanUp()
  })

  const item = await product('expiry', { salesPriceBase: '13.73' })
  const PERSONAL = {
    vatNumber: 'GB123456789', eori: 'GB123456789000', contactName: 'Ada Lovelace', contactEmail: 'ada@example.test', contactPhone: '01234',
    shipTo: { country: 'GB', postcode: 'CB1 1AA' }, billTo: { country: 'GB', postcode: 'CB1 1AA' }, codes: ['SAVE10'],
  }
  /** A basket whose expiry is `days` before the run. */
  async function old(days: number, data: object = {}) {
    const made = await basket([{ productId: item, quantity: 2 }])
    await db.cart.update({ where: { id: made.id }, data: { ...PERSONAL, expiresAt: ago(days), ...data } })
    return made.id
  }
  async function checkout(cartId: string, status: string, data: object = {}) {
    const row = await db.cartCheckout.create({
      data: { cartId, cartVersion: 1, status: status as never, frozenInput: { contact: 'Ada Lovelace' }, frozenQuote: {}, quoteHash: 'h', amountDue: '1.00', currency: 'GBP', holdExpiresAt: ago(1), ...data },
      select: { id: true },
    })
    made.push(row.id)
    return row.id
  }
  async function order() {
    const row = await db.salesOrder.create({ data: { orderNumber: `${shop.RUN}-O${orders.length}`, customerName: 'x', currency: 'GBP', ...TOTALS } as never, select: { id: true } })
    orders.push(row.id)
    return row.id
  }
  const read = (id: string) => db.cart.findUnique({ where: { id }, include: { lines: true } })
  const blanked = (row: Awaited<ReturnType<typeof read>>) => [row!.vatNumber, row!.eori, row!.contactName, row!.contactEmail, row!.contactPhone, row!.shipTo, row!.billTo, row!.codes]
  const BLANK = [null, null, null, null, null, null, null, []]

  await t.test('a basket past its expiry is EXPIRED and loses what names its owner; its lines stay', async () => {
    const id = await old(1)
    const fresh = await old(-1)
    const result = await expireCarts(NOW)
    assert.deepEqual(result, { expired: 1, deleted: 0, failed: 0, more: false })
    const row = await read(id)
    assert.equal(row!.status, 'EXPIRED')
    assert.deepEqual(blanked(row), BLANK)
    assert.equal(row!.lines.length, 1)
    assert.equal((await read(fresh))!.status, 'ACTIVE')
    assert.equal((await read(fresh))!.contactEmail, 'ada@example.test')
  })

  await t.test(`an EXPIRED basket is deleted with its lines ${30} days later, not before, and not in the run that expired it`, async () => {
    assert.equal(EXPIRED_CART_KEPT_DAYS, 30)
    const kept = await old(29, { status: 'EXPIRED' })
    const gone = await old(31, { status: 'EXPIRED' })
    const longAgo = await old(90) // still ACTIVE: expired now, deleted by the next run
    const result = await expireCarts(NOW)
    assert.deepEqual(result, { expired: 1, deleted: 1, failed: 0, more: false })
    assert.equal(await read(gone), null)
    assert.equal(await db.cartLine.count({ where: { cartId: gone } }), 0)
    assert.equal((await read(kept))!.status, 'EXPIRED')
    assert.equal((await read(longAgo))!.status, 'EXPIRED')
    assert.deepEqual(await expireCarts(NOW), { expired: 0, deleted: 1, failed: 0, more: false })
    assert.equal(await read(longAgo), null)
  })

  await t.test('a CONVERTED basket is never expired or deleted', async () => {
    const id = await old(400, { status: 'CONVERTED' })
    assert.deepEqual(await expireCarts(NOW), { expired: 0, deleted: 0, failed: 0, more: false })
    const row = await read(id)
    assert.equal(row!.status, 'CONVERTED')
    assert.equal(row!.contactEmail, 'ada@example.test')
  })

  for (const [name, status, data] of [
    ['a STARTED checkout with a live hold', 'STARTED', { holdExpiresAt: ahead(5) }],
    ['a PAYMENT_PENDING checkout', 'PAYMENT_PENDING', {}],
    ['a PAID checkout', 'PAID', {}],
    ['a checkout that needs attention and has no order', 'FAILED', { needsAttentionAt: ago(2) }],
  ] as const) {
    await t.test(`a basket with ${name} is neither expired nor deleted`, async () => {
      const active = await old(40)
      const expired = await old(40, { status: 'EXPIRED' })
      const held = [await checkout(active, status, data), await checkout(expired, status, data)]
      assert.deepEqual(await expireCarts(NOW), { expired: 0, deleted: 0, failed: 0, more: false })
      assert.equal((await read(active))!.status, 'ACTIVE')
      assert.equal((await read(active))!.contactEmail, 'ada@example.test')
      assert.equal((await read(expired))!.status, 'EXPIRED')
      for (const row of await db.cartCheckout.findMany({ where: { id: { in: held } } })) assert.deepEqual([row.status, row.frozenInput], [status, { contact: 'Ada Lovelace' }])
      await db.cartCheckout.deleteMany({ where: { id: { in: held } } })
      await db.cart.deleteMany({ where: { id: { in: [active, expired] } } })
    })
  }

  await t.test('expiring ends an outdated STARTED checkout, frees its hold and empties the frozen input of every checkout', async () => {
    const id = await old(1)
    const started = await checkout(id, 'STARTED')
    await db.cartStockHold.create({ data: { checkoutId: started, productId: item, quantity: '2', expiresAt: ago(1) } })
    const failed = await checkout(id, 'FAILED')
    assert.deepEqual(await expireCarts(NOW), { expired: 1, deleted: 0, failed: 0, more: false })
    const rows = await checkouts(id)
    assert.deepEqual(rows.map((row) => [row.id, row.status, row.frozenInput, row.holds.length]).sort(), [[started, 'EXPIRED', null, 0], [failed, 'FAILED', null, 0]].sort())
    await db.cartCheckout.deleteMany({ where: { id: { in: [started, failed] } } })
    await db.cart.delete({ where: { id } })
  })

  await t.test('deleting a basket deletes its checkouts without an order and keeps those with one, detached', async () => {
    const id = await old(40, { status: 'EXPIRED' })
    const without = await checkout(id, 'CANCELLED')
    await db.cartStockHold.create({ data: { checkoutId: without, productId: item, quantity: '1', expiresAt: ago(1) } })
    const withOrder = await checkout(id, 'COMPLETED', { salesOrderId: await order() })
    assert.deepEqual(await expireCarts(NOW), { expired: 0, deleted: 1, failed: 0, more: false })
    assert.equal(await db.cartCheckout.findUnique({ where: { id: without } }), null)
    assert.equal(await db.cartStockHold.count({ where: { checkoutId: without } }), 0)
    const kept = await db.cartCheckout.findUniqueOrThrow({ where: { id: withOrder } })
    assert.deepEqual([kept.cartId, kept.frozenInput], [null, null])
  })

  await t.test('one run is bounded by its limit, half of it kept for deletion, and says that more is waiting', async () => {
    const ids = [await old(1), await old(2), await old(3), await old(4), await old(40, { status: 'EXPIRED' }), await old(41, { status: 'EXPIRED' })]
    assert.deepEqual(await expireCarts(NOW, 4), { expired: 2, deleted: 2, failed: 0, more: true })
    assert.deepEqual(await expireCarts(NOW, 4), { expired: 2, deleted: 0, failed: 0, more: false })
    await db.cart.deleteMany({ where: { id: { in: ids } } })
  })

  await t.test('what one side does not use of the limit goes to the other', async () => {
    const ids = [await old(1), await old(40, { status: 'EXPIRED' }), await old(41, { status: 'EXPIRED' }), await old(42, { status: 'EXPIRED' })]
    assert.deepEqual(await expireCarts(NOW, 4), { expired: 1, deleted: 3, failed: 0, more: false })
    await db.cart.deleteMany({ where: { id: { in: ids } } })
    const due = [await old(1), await old(2), await old(3)]
    assert.deepEqual(await expireCarts(NOW, 2), { expired: 2, deleted: 0, failed: 0, more: true })
    await db.cart.deleteMany({ where: { id: { in: due } } })
  })

  await t.test('a basket that fails is counted and logged by id and error class, and does not stop the others', async (t2) => {
    const logged: string[] = []
    t2.mock.method(console, 'error', (...args: unknown[]) => { logged.push(args.map(String).join(' ')) })
    const bad = await old(3)
    const good = await old(2)
    await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION cart_expiry_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$`)
    await db.$executeRawUnsafe(`CREATE TRIGGER cart_expiry_test_fail BEFORE UPDATE ON "carts" FOR EACH ROW WHEN (OLD."id" = '${bad.replace(/[^A-Za-z0-9-]/g, '')}') EXECUTE FUNCTION cart_expiry_test_fail()`)
    try {
      assert.deepEqual(await expireCarts(NOW), { expired: 1, deleted: 0, failed: 1, more: false })
      assert.equal((await read(bad))!.status, 'ACTIVE')
      assert.equal((await read(good))!.status, 'EXPIRED')
      assert.equal(logged.length, 1, logged.join('\n'))
      assert.ok(logged[0]!.includes(bad) && /PrismaClient\w*Error/.test(logged[0]!), logged[0])
      assert.ok(!/refused by the test|Lovelace|example\.test|CB1/.test(logged[0]!), logged[0])
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER cart_expiry_test_fail ON "carts"`)
      await db.$executeRawUnsafe(`DROP FUNCTION cart_expiry_test_fail()`)
      await db.cart.deleteMany({ where: { id: { in: [bad, good] } } })
    }
  })

  await t.test("with the engine switched off the job changes nothing and answers { skipped: 'switch_off' }", async () => {
    const id = await old(1)
    const before = await read(id)
    assert.equal(await db.setting.count({ where: { key: 'cart_engine_enabled', value: 'true' } }), 0)
    assert.deepEqual(await runCartExpiryJob(NOW), { skipped: 'switch_off' })
    assert.deepEqual(await read(id), before)
    await db.cart.delete({ where: { id } })
  })
})
