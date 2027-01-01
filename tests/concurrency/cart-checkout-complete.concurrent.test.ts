import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import type { PaymentProvider } from '@/lib/domain/cart/providers/payment'
import { completionShop } from '../helpers/cart-completion-world'

/**
 * COMPLETING A CHECKOUT, many at once (lib/domain/cart/checkout/complete), against a real database. No session is mocked: completion runs without one.
 *  1. five completions of one checkout make one order, one receipt and one queued invoice;
 *  2. five captures of one completed checkout make one receipt;
 *  3. completion and erasure of the person at once never leave a paid checkout that has neither an order nor the person's data;
 *  4. a capture takes the order's and the basket's rows before the checkout's, as the erasure does, so the two cannot deadlock;
 *  5. a completion takes the customer's row before the basket's and the checkout's.
 */

const SKIP = { skip: process.env.RUN_DB_CONCURRENCY_TESTS !== '1' && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const
process.env.SETTINGS_ENCRYPTION_KEY ||= 'a'.repeat(64)

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })

const ROUNDS = 10
/** When the erasure starts, one for each round: ms after the completion started, or surely `before` it or `after` it has ended. */
const ERASURE_STARTS = ['before', 0, 5, 10, 20, 30, 50, 80, 150, 'after'] as const

test('completing checkouts at once', SKIP, async (t) => {
  const world = await completionShop()
  const { shop, item, paid, email, customers } = world
  const { db } = shop
  const { completeCheckout, captureCheckoutPayment } = await import('@/lib/domain/cart/checkout/complete')
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  t.after(world.cleanUp)

  const provider = () => world.provider() as PaymentProvider
  const counts = async (orderId: string) => [
    await db.payment.count({ where: { orderId } }),
    await db.accountingSyncLog.count({ where: { referenceId: orderId, type: 'SALES_INVOICE' } }),
    await db.salesOrderPaidEvent.count({ where: { orderId } }),
  ]
  const p = await item('10.00', 1000)

  await t.test('double completion: five calls, one order', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const c = await paid({ products: [p] })
      const before = (await world.orderIds()).length
      const results = await Promise.all(Array.from({ length: 5 }, () => completeCheckout(c.id, new Date(), { provider: provider() })))
      assert.ok(results.every((result) => result.ok), JSON.stringify(results))
      const ids = new Set(results.map((result) => result.ok && result.orderId))
      assert.equal(ids.size, 1, `round ${round}`)
      assert.equal(results.filter((result) => result.ok && !result.replayed).length, 1)
      assert.equal((await world.orderIds()).length, before + 1)
      assert.deepEqual(await counts([...ids][0] as string), [1, 1, 1], `round ${round}`)
    }
  })

  await t.test('double capture: five calls, one receipt', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const c = await paid({ products: [p] })
      const result = await completeCheckout(c.id, new Date(), { provider: null })
      assert.ok(result.ok)
      await Promise.all(Array.from({ length: 5 }, () => captureCheckoutPayment(c.id, new Date(), { provider: provider() })))
      assert.deepEqual(await counts(result.orderId), [1, 1, 1], `round ${round}`)
    }
  })

  await t.test('a capture waits for a holder of the order or the basket without holding the checkout', async () => {
    // The holder takes its rows in the erasure's order: order, basket, checkout. Without a rate the capture writes the checkout twice, and the
    // second write checks the reference to the basket.
    for (const held of ['order', 'basket'] as const) {
      const rateless = held === 'basket' ? { currency: 'EUR', fxRate: '1.17' } : {}
      const c = await paid({ ...rateless, products: [p] }, held === 'basket' ? { paidAt: new Date('2000-01-01T00:00:00Z') } : {})
      const result = await completeCheckout(c.id, new Date(), { provider: null })
      assert.ok(result.ok)
      let capturing: Promise<unknown> | undefined
      await db.$transaction(async (holder) => {
        if (held === 'order') await holder.$queryRaw`SELECT "id" FROM "sales_orders" WHERE "id" = ${result.orderId} FOR UPDATE`
        else await holder.$queryRaw`SELECT "id" FROM "carts" WHERE "id" = ${c.cart.id} FOR UPDATE`
        capturing = captureCheckoutPayment(c.id, new Date(), { provider: provider() })
        for (let tries = 0; ; tries++) {
          const [row] = await db.$queryRaw<{ waiting: number }[]>`SELECT count(*)::int AS "waiting" FROM pg_stat_activity WHERE "datname" = current_database() AND "wait_event_type" = 'Lock'`
          if (row!.waiting > 0) break
          assert.ok(tries < 200, `the capture never waited for the ${held}`)
          await new Promise((resolve) => setTimeout(resolve, 25))
        }
        await holder.$queryRaw`SELECT "id" FROM "cart_checkouts" WHERE "id" = ${c.id} FOR UPDATE NOWAIT`
      }, { timeout: 20_000 })
      await capturing
      assert.equal((await db.cartCheckout.findUniqueOrThrow({ where: { id: c.id } })).captureState, 'captured')
      assert.equal(await db.payment.count({ where: { orderId: result.orderId } }), held === 'order' ? 1 : 0)
    }
  })

  await t.test('a completion waits for a holder of the customer before it takes the basket or the checkout', async () => {
    // The holder is an erasure: customer, basket, checkout. A completion that took either row first could deadlock with it.
    const customer = await db.customer.create({ data: { firstName: 'Zebediah', lastName: 'Quillfeather', email: email() }, select: { id: true } })
    customers.push(customer.id)
    const c = await paid({ products: [p], input: { customer: { kind: 'customer', customerId: customer.id } } })
    let completing: ReturnType<typeof completeCheckout> | undefined
    await db.$transaction(async (holder) => {
      await holder.$queryRaw`SELECT "id" FROM "customers" WHERE "id" = ${customer.id} FOR UPDATE`
      completing = completeCheckout(c.id, new Date(), { provider: provider() })
      for (let tries = 0; ; tries++) {
        const [row] = await db.$queryRaw<{ waiting: number }[]>`SELECT count(*)::int AS "waiting" FROM pg_stat_activity WHERE "datname" = current_database() AND "wait_event_type" = 'Lock'`
        if (row!.waiting > 0) break
        assert.ok(tries < 200, 'the completion never waited for the customer')
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      await holder.$queryRaw`SELECT "id" FROM "carts" WHERE "id" = ${c.cart.id} FOR UPDATE NOWAIT`
      await holder.$queryRaw`SELECT "id" FROM "cart_checkouts" WHERE "id" = ${c.id} FOR UPDATE NOWAIT`
    }, { timeout: 20_000 })
    const completed = await completing!
    assert.ok(completed.ok, JSON.stringify(completed))
  })

  await t.test('erasure and completion at once: an order, or a refused erasure with everything kept', async () => {
    const seen = new Set<string>()
    for (let round = 0; round < ROUNDS; round++) {
      const address = email()
      const customer = await db.customer.create({ data: { firstName: 'Zebediah', lastName: 'Quillfeather', email: address }, select: { id: true } })
      customers.push(customer.id)
      const signedIn = round % 2 === 0
      const c = await paid({ products: [p], ...(signedIn ? { input: { customer: { kind: 'customer' as const, customerId: customer.id } } } : {}) }, { address })
      // The erasure starts before, with and, by ever more, after the completion. The first and last rounds are in turn, so that both outcomes occur
      // on any machine.
      const completing = () => completeCheckout(c.id, new Date(), { provider: provider() })
      const erasing = () => eraseCustomerPersonalData(customer.id, { trigger: 'ON_REQUEST', userId: null })
      const start = ERASURE_STARTS[round]!
      let completed: Awaited<ReturnType<typeof completing>>
      let erased: Awaited<ReturnType<typeof erasing>>
      if (start === 'before') {
        erased = await erasing()
        completed = await completing()
      } else if (start === 'after') {
        completed = await completing()
        erased = await erasing()
      } else {
        [completed, erased] = await Promise.all([completing(), new Promise((resolve) => setTimeout(resolve, start)).then(erasing)])
      }
      const checkout = await db.cartCheckout.findUniqueOrThrow({ where: { id: c.id } })
      // Never a deadlock or a failure: the completion always ends in an order.
      assert.ok(completed.ok, `round ${round}: ${JSON.stringify([completed, checkout.lastErrorCode, erased])}`)
      assert.deepEqual([checkout.status, checkout.salesOrderId], ['COMPLETED', completed.orderId])
      assert.ok(erased.success || erased.code === 'webshop_payment_open', JSON.stringify(erased))
      const order = await db.salesOrder.findUniqueOrThrow({ where: { id: completed.orderId }, select: { customerEmail: true, erasedAt: true } })
      // An erasure that ran came after the order and took it too; a refused one changed nothing.
      assert.deepEqual([order.customerEmail === address, order.erasedAt !== null], erased.success ? [false, true] : [true, false], `round ${round}`)
      seen.add(erased.success ? 'erased' : 'refused')
    }
    assert.deepEqual([...seen].sort(), ['erased', 'refused'])
  })
})
