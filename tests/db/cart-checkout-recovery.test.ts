import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { completionShop } from '../helpers/cart-completion-world'

/**
 * THE RECOVERY OF INTERRUPTED CHECKOUTS (lib/domain/cart/checkout/recovery) and the clean-up of spent stock holds, against a real database. GATED on
 * RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/cart-checkout-recovery.test.ts would have been skipped')
}
process.env.SETTINGS_ENCRYPTION_KEY ||= 'a'.repeat(64)

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })

test('the clean-up of spent stock holds', { skip }, async (t) => {
  const world = await completionShop()
  const { shop, item, paid } = world
  const { db } = shop
  const { completeCheckout } = await import('@/lib/domain/cart/checkout/complete')
  const { deleteSpentHolds } = await import('@/lib/domain/cart/checkout/holds')
  t.after(world.cleanUp)

  const later = new Date(Date.now() + 10 * 60_000)
  const passed = new Date(Date.now() - 60_000)
  const holdsOf = (checkoutId: string) => db.cartStockHold.count({ where: { checkoutId } })
  const hold = (checkoutId: string, productId: string, expiresAt: Date) => db.cartStockHold.create({ data: { checkoutId, productId, quantity: 1, expiresAt } })

  /** A completed checkout with a live hold left on it, as one whose release never committed. */
  async function completed(products: Awaited<ReturnType<typeof item>>[]) {
    const c = await paid({ products })
    const done = await completeCheckout(c.id, new Date(), { provider: world.provider() })
    assert.ok(done.ok)
    for (const p of products) await hold(c.id, p.id, later)
    return { id: c.id, orderId: done.orderId }
  }

  await t.test('a hold whose time has passed is deleted whatever its checkout is, and no other', async () => {
    const p = await item()
    const ids: string[] = []
    for (const status of ['STARTED', 'PAYMENT_PENDING', 'PAID', 'EXPIRED'] as const) {
      const c = await paid({ products: [p] }, { status })
      await db.cartStockHold.updateMany({ where: { checkoutId: c.id }, data: { expiresAt: passed } })
      await hold(c.id, p.id, later)
      ids.push(c.id)
    }
    await deleteSpentHolds(new Date())
    assert.deepEqual(await Promise.all(ids.map(holdsOf)), [1, 1, 1, 1])
  })

  await t.test('a completed checkout keeps its holds while its order has no reservation, and loses them once it has one', async () => {
    const [a, b] = [await item(), await item()]
    const reserved = await completed([a])
    const unreserved = await completed([a])
    await db.orderAllocation.deleteMany({ where: { orderId: unreserved.orderId } })
    // Reserved of one product only: the other's units are still to be found, so its hold stays.
    const partly = await completed([a, b])
    await db.orderAllocation.deleteMany({ where: { orderId: partly.orderId, productId: b.id } })
    await deleteSpentHolds(new Date())
    assert.deepEqual([await holdsOf(reserved.id), await holdsOf(unreserved.id)], [0, 1])
    assert.deepEqual((await db.cartStockHold.findMany({ where: { checkoutId: partly.id }, select: { productId: true } })).map((h) => h.productId), [b.id])
    // It lapses by itself.
    await deleteSpentHolds(new Date(later.getTime() + 1))
    assert.deepEqual([await holdsOf(unreserved.id), await holdsOf(partly.id)], [0, 0])
  })

  await t.test('one run deletes no more than its limit of either kind', async () => {
    const p = await item()
    const c = await paid({ products: [p] }, { status: 'PAYMENT_PENDING' })
    await db.cartStockHold.updateMany({ where: { checkoutId: c.id }, data: { expiresAt: passed } })
    for (let i = 0; i < 2; i++) await hold(c.id, p.id, passed)
    await deleteSpentHolds(new Date(), 2)
    assert.equal(await holdsOf(c.id), 1)
  })
})
