import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import type { PaymentProvider } from '@/lib/domain/cart/providers/payment'
import { completionShop } from '../helpers/cart-completion-world'

/**
 * THE RECOVERY JOB beside itself and beside a shopper (lib/domain/cart/checkout/recovery), against a real database:
 *  1. a run and two completions of one paid checkout make one order, one receipt and one queued invoice;
 *  2. two runs at once complete each checkout once, and tell staff of each flag once;
 *  3. a run and a payment of a pending checkout make one order;
 *  4. a run that expires a checkout and a payment of it, in each of their two orders: expired and not paid, or paid and not expired.
 */

const SKIP = { skip: process.env.RUN_DB_CONCURRENCY_TESTS !== '1' && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const
process.env.SETTINGS_ENCRYPTION_KEY ||= 'a'.repeat(64)

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })

const ROUNDS = 10

test('recovering checkouts at once', SKIP, async (t) => {
  const world = await completionShop()
  const { shop, item, paid } = world
  const { db } = shop
  const { completeCheckout } = await import('@/lib/domain/cart/checkout/complete')
  const { payCheckout } = await import('@/lib/domain/cart/checkout/pay')
  const { recoverCheckouts } = await import('@/lib/domain/cart/checkout/recovery')
  const admin = await db.user.create({ data: { email: `rc-${shop.RUN.toLowerCase()}@example.test`, name: 'rc', passwordHash: 'x', role: 'ADMIN' }, select: { id: true } })
  t.after(async () => {
    await db.notification.deleteMany({ where: { OR: [{ userId: admin.id }, { title: { startsWith: 'Webshop ' } }] } })
    await db.user.delete({ where: { id: admin.id } })
    await world.cleanUp()
  })
  t.beforeEach(async () => {
    await db.cartCheckout.updateMany({ where: { OR: [{ cartId: { in: shop.made.carts } }, { salesOrderId: { in: await world.orderIds() } }] }, data: { settledByHandAt: new Date() } })
  })

  const fake = world.provider() as PaymentProvider
  const later = (minutes = 3) => new Date(Date.now() + minutes * 60_000)
  const run = (now = later()) => recoverCheckouts(now, 50, { providerById: (id) => (id === 'fake' ? fake : null) })
  const row = (id: string) => db.cartCheckout.findUniqueOrThrow({ where: { id } })
  const counts = async (id: string) => {
    const { salesOrderId: orderId } = await row(id)
    return [
      await db.payment.count({ where: { orderId: orderId! } }),
      await db.accountingSyncLog.count({ where: { referenceId: orderId!, type: 'SALES_INVOICE' } }),
      await db.salesOrderPaidEvent.count({ where: { orderId: orderId! } }),
    ]
  }
  const p = await item('10.00', 1000)
  const start = async (id: string) => {
    const { amountDue, currency } = await row(id)
    await fake.start({ checkoutId: id, amount: amountDue.toFixed(2), currency, returnUrl: null })
  }

  await t.test('a run beside two completions: one order, one receipt, one invoice', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const c = await paid({ products: [p] })
      const before = (await world.orderIds()).length
      const [result] = await Promise.all([run(), completeCheckout(c.id, new Date(), { provider: fake }), completeCheckout(c.id, new Date(), { provider: fake })])
      assert.equal(result.failed, 0)
      assert.equal((await world.orderIds()).length, before + 1, `round ${round}`)
      assert.deepEqual(await counts(c.id), [1, 1, 1], `round ${round}`)
      assert.equal((await row(c.id)).captureState, 'captured')
    }
  })

  await t.test('two runs at once: each checkout completed once, each flag told once', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const waiting = [await paid({ products: [p] }), await paid({ products: [p] })]
      const pending = await paid({ products: [p] }, { status: 'PAYMENT_PENDING', paidAt: null })
      await start(pending.id)
      const flagged = await paid({ products: [p] }, { needsAttentionAt: new Date(), lastErrorCode: 'completion_failed' })
      const before = (await world.orderIds()).length
      const now = later()
      const results = await Promise.all([run(now), run(now)])
      assert.deepEqual(results.map((result) => result.failed), [0, 0])
      assert.equal(results[0]!.completed + results[1]!.completed, 3, `round ${round}`)
      assert.equal((await world.orderIds()).length, before + 3, `round ${round}`)
      for (const c of [...waiting, pending]) assert.deepEqual(await counts(c.id), [1, 1, 1], `round ${round}`)
      assert.equal(await db.notification.count({ where: { userId: admin.id, message: { contains: flagged.id } } }), 1, `round ${round}`)
    }
  })

  await t.test('runs with nothing to do but the notices tell of each flag once', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      await db.cartCheckout.updateMany({ where: { cartId: { in: shop.made.carts } }, data: { settledByHandAt: new Date() } })
      const flagged = []
      for (let i = 0; i < 3; i++) flagged.push(await paid({ products: [p] }, { needsAttentionAt: new Date(), lastErrorCode: 'completion_failed' }))
      const now = later()
      await Promise.all([run(now), run(now), run(now)])
      for (const c of flagged) assert.equal(await db.notification.count({ where: { userId: admin.id, message: { contains: c.id } } }), 1, `round ${round}`)
    }
  })

  await t.test('a run beside a payment of a pending checkout: one order', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const c = await paid({ products: [p] }, { status: 'PAYMENT_PENDING', paidAt: null })
      await start(c.id)
      const before = (await world.orderIds()).length
      const now = later()
      const [result, answer] = await Promise.all([run(now), payCheckout({ checkoutId: c.id, owner: c.cart.owner, returnUrl: null, now: new Date(), provider: fake })])
      assert.equal(result.failed, 0)
      assert.ok(answer.ok ? answer.status === 'PAID' : answer.code === 'already_paid', JSON.stringify(answer))
      // A payment that answered after the run left the checkout PAID: the next run completes it.
      await run(later(10))
      assert.equal((await world.orderIds()).length, before + 1, `round ${round}`)
      assert.deepEqual(await counts(c.id), [1, 1, 1], `round ${round}`)
    }
  })

  /** Resolves once `count` sessions of this database wait for a lock. */
  async function waiting(count: number) {
    for (let tries = 0; ; tries++) {
      const [row] = await db.$queryRaw<{ waiting: number }[]>`SELECT count(*)::int AS "waiting" FROM pg_stat_activity WHERE "datname" = current_database() AND "wait_event_type" = 'Lock'`
      if (row!.waiting >= count) return
      assert.ok(tries < 400, `never ${count} sessions waiting`)
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }

  /** A run past the hold and a payment just before it, made to queue for the basket's row in the order given. */
  async function inOrder(first: 'run' | 'payment') {
    const c = await paid({ products: [p] }, { status: 'STARTED', paidAt: null, paymentReference: null, paymentProvider: null, holdExpiresAt: later(1) })
    const calls = {
      run: () => run(later(2)),
      payment: () => payCheckout({ checkoutId: c.id, owner: c.cart.owner, returnUrl: null, now: new Date(), provider: fake }),
    }
    const made: { run?: ReturnType<typeof calls.run>; payment?: ReturnType<typeof calls.payment> } = {}
    await db.$transaction(async (holder) => {
      await holder.$queryRaw`SELECT "id" FROM "carts" WHERE "id" = ${c.cart.id} FOR UPDATE`
      for (const [index, who] of (first === 'run' ? ['run', 'payment'] as const : ['payment', 'run'] as const).entries()) {
        if (who === 'run') made.run = calls.run()
        else made.payment = calls.payment()
        await waiting(index + 1)
      }
    }, { timeout: 30_000 })
    const [result, answer] = await Promise.all([made.run!, made.payment!])
    assert.equal(result.failed, 0)
    return { result, answer, checkout: await row(c.id), holds: await db.cartStockHold.count({ where: { checkoutId: c.id } }) }
  }

  await t.test('a run that reaches a passed checkout first expires it, and the payment behind it is refused', async () => {
    for (let round = 0; round < 3; round++) {
      const { result, answer, checkout, holds } = await inOrder('run')
      assert.deepEqual([result.expired, checkout.status, checkout.paymentReference, holds], [1, 'EXPIRED', null, 0], `round ${round}`)
      assert.ok(!answer.ok && answer.code === 'expired', JSON.stringify(answer))
    }
  })

  await t.test('a payment that reaches the basket first is made, and the run behind it does not expire the checkout', async () => {
    for (let round = 0; round < 3; round++) {
      const { result, answer, checkout } = await inOrder('payment')
      assert.deepEqual([result.expired, checkout.status === 'EXPIRED'], [0, false], `round ${round}`)
      assert.ok(answer.ok && answer.status === 'PAID', JSON.stringify(answer))
      assert.ok(checkout.paymentReference !== null)
    }
  })
})
