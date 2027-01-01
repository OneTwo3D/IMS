import assert from 'node:assert/strict'
import test, { mock, type TestContext } from 'node:test'

import { Prisma } from '@/app/generated/prisma/client'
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
  const { allocateNewOrder } = await import('@/lib/domain/sales/order-creation')
  const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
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

  await t.test('a completed kit order that is allocated afterwards loses the holds of its components', async () => {
    const parts = [await item('1.00', 0), await item('1.00', 0)]
    const kit = await shop.kit('kit-spent', [[parts[0]!.id, '2'], [parts[1]!.id, '1']], { salesPriceBase: '10.00' })
    const c = await paid({ products: [{ id: kit, price: '10.00' }] })
    const done = await completeCheckout(c.id, new Date(), { provider: world.provider() })
    assert.ok(done.ok)
    // Nothing to reserve at completion. The holds are on the components, as a checkout takes them.
    assert.equal(await db.orderAllocation.count({ where: { orderId: done.orderId } }), 0)
    await db.cartStockHold.deleteMany({ where: { checkoutId: c.id } })
    for (const p of parts) await hold(c.id, p.id, later)
    await deleteSpentHolds(new Date())
    assert.equal(await holdsOf(c.id), 2)

    for (const p of parts) await shop.stock(p.id, 10)
    await allocateNewOrder({ id: done.orderId, reference: c.id }, { internalBypassToken: INTERNAL_ACTION_BYPASS })
    assert.deepEqual((await db.orderAllocation.findMany({ where: { orderId: done.orderId }, select: { productId: true } })).map((a) => a.productId).sort(), parts.map((p) => p.id).sort())
    await deleteSpentHolds(new Date())
    assert.equal(await holdsOf(c.id), 0)
  })

  await t.test('a reservation of fewer units than are held leaves the hold', async () => {
    const a = await item()
    const c = await completed([a])
    await db.cartStockHold.updateMany({ where: { checkoutId: c.id }, data: { quantity: 2 } })
    await db.orderAllocation.updateMany({ where: { orderId: c.orderId }, data: { qty: 1 } })
    await deleteSpentHolds(new Date())
    assert.equal(await holdsOf(c.id), 1)
    await db.orderAllocation.updateMany({ where: { orderId: c.orderId }, data: { qty: 2 } })
    await deleteSpentHolds(new Date())
    assert.equal(await holdsOf(c.id), 0)
  })

  await t.test('a reservation given back while the products are waited for leaves the hold', async () => {
    const a = await item()
    const c = await completed([a])
    const { lockHeldProducts } = await import('@/lib/domain/cart/checkout/holds')
    await behindLock(
      db,
      async (tx) => {
        await lockHeldProducts(tx, [a.id])
        await tx.orderAllocation.deleteMany({ where: { orderId: c.orderId } })
      },
      () => deleteSpentHolds(new Date()),
    )
    assert.equal(await holdsOf(c.id), 1)
    await db.cartStockHold.deleteMany({ where: { checkoutId: c.id } })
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

type Db = Awaited<ReturnType<typeof completionShop>>['shop']['db']

/** Until some statement of this database waits for a lock. */
async function untilBlocked(db: Db) {
  for (let i = 0; i < 200; i++) {
    const [found] = await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS "n" FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
    if (found!.n > 0) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.fail('nothing waited for a lock')
}

/** Holds what `hold` locks or writes, starts `behind`, and commits once it waits. */
async function behindLock<T>(db: Db, hold: (tx: Prisma.TransactionClient) => Promise<unknown>, behind: () => Promise<T>): Promise<T> {
  let started!: Promise<T>
  await db.$transaction(async (tx) => {
    await hold(tx)
    started = behind()
    await untilBlocked(db)
  }, { maxWait: 10_000, timeout: 20_000 })
  return started
}

/** A notification as the fake provider signs it. */
const notice = (body: object, signature = 'good') => ({ headers: new Headers({ 'x-fake-signature': signature }), rawBody: new TextEncoder().encode(JSON.stringify(body)) })

test('the recovery of interrupted checkouts', { skip }, async (t) => {
  const world = await completionShop()
  const { shop, item, paid } = world
  const { db } = shop
  const { completeCheckout } = await import('@/lib/domain/cart/checkout/complete')
  const { applyPaymentNotification, payCheckout, resumePayment } = await import('@/lib/domain/cart/checkout/pay')
  const { recoverCheckouts, RECOVERY_MAX_ATTEMPTS, PENDING_PAYMENT_ATTENTION_HOURS } = await import('@/lib/domain/cart/checkout/recovery')
  const { runCartCheckoutRecoveryJob } = await import('@/lib/domain/cart/checkout/recovery-job')

  const RUN = shop.RUN.toLowerCase()
  const user = (name: string, data: object) => db.user.create({ data: { email: `${name}-${RUN}@example.test`, name, passwordHash: 'x', ...data }, select: { id: true } })
  const admins = [await user('a1', { role: 'ADMIN' }), await user('a2', { role: 'ADMIN' })]
  const others = [await user('gone', { role: 'ADMIN', active: false }), await user('clerk', { role: 'WAREHOUSE' })]
  const users = [...admins, ...others].map((u) => u.id)
  const switchBefore = await db.setting.findUnique({ where: { key: 'cart_engine_enabled' } })
  const unknown = { entityType: 'SYSTEM' as const, entityId: { startsWith: `fake:ref-${RUN}` } }
  t.after(async () => {
    await db.notification.deleteMany({ where: { OR: [{ userId: { in: users } }, { title: { startsWith: 'Webshop ' } }] } })
    await db.user.deleteMany({ where: { id: { in: users } } })
    await db.activityLog.deleteMany({ where: { OR: [unknown, { entityType: 'SYSTEM', action: { startsWith: 'cart_payment_' } }] } })
    await db.setting.deleteMany({ where: { key: 'cart_engine_enabled' } })
    if (switchBefore) await db.setting.create({ data: { key: switchBefore.key, value: switchBefore.value } })
    await world.cleanUp()
  })
  // What an earlier case left is staff's: the job does not touch it again.
  t.beforeEach(async () => {
    // The job tells of every unknown payment in the database, also of those other files noted.
    await db.activityLog.deleteMany({ where: { entityType: 'SYSTEM', action: { startsWith: 'cart_payment_unknown_reference' } } })
    await db.cartCheckout.updateMany({ where: { OR: [{ cartId: { in: shop.made.carts } }, { salesOrderId: { in: await world.orderIds() } }] }, data: { settledByHandAt: new Date() } })
    await db.notification.deleteMany({ where: { userId: { in: users } } })
  })

  const row = (id: string) => db.cartCheckout.findUniqueOrThrow({ where: { id } })
  const notices = () => db.notification.findMany({ where: { userId: { in: users } }, orderBy: { createdAt: 'asc' } })
  const after = (minutes: number, from = new Date()) => new Date(from.getTime() + minutes * 60_000)
  const fake = world.provider()
  // The clock stands still, so that the times written are exact; the run moving its clock on is a case of its own.
  const run = (now: Date, provider = fake) => recoverCheckouts(now, 50, { providerById: (id) => (id === provider.id ? provider : null), clock: () => now })
  const quiet = (tt: TestContext) => tt.mock.method(console, 'error', () => {})
  const nothing = { completed: 0, retried: 0, flagged: 0, expired: 0, pendingResolved: 0, failed: 0 }

  /** A checkout whose payment was interrupted: PAYMENT_PENDING, with a reference of `provider` or none. */
  async function pending(over: { reference?: boolean; createdAt?: Date } & object = {}) {
    const { reference = true, ...data } = over
    const c = await paid({ products: [await item()] }, { status: 'PAYMENT_PENDING', paidAt: null, ...data })
    if (!reference) await db.cartCheckout.update({ where: { id: c.id }, data: { paymentReference: null } })
    else {
      const { amountDue, currency } = await row(c.id)
      await fake.start({ checkoutId: c.id, amount: amountDue.toFixed(2), currency, returnUrl: null })
    }
    return c
  }

  await t.test('with the switch off the job does nothing', async () => {
    const c = await paid({ products: [await item()] })
    await db.setting.upsert({ where: { key: 'cart_engine_enabled' }, create: { key: 'cart_engine_enabled', value: 'false' }, update: { value: 'false' } })
    assert.deepEqual(await runCartCheckoutRecoveryJob(after(60)), { skipped: 'switch_off' })
    assert.deepEqual([(await row(c.id)).status, (await row(c.id)).nextAttemptAt], ['PAID', null])
    await db.setting.update({ where: { key: 'cart_engine_enabled' }, data: { value: 'true' } })
    assert.ok('completed' in (await runCartCheckoutRecoveryJob(after(3))))
    // The fake provider is not one the job knows by id: the order is made, its capture waits.
    assert.equal((await row(c.id)).status, 'COMPLETED')
  })

  await t.test('a paid checkout older than two minutes is completed, a younger one is left', async () => {
    const old = await paid({ products: [await item()] })
    const young = await paid({ products: [await item()] }, { paidAt: after(2) })
    assert.deepEqual(await run(after(3)), { ...nothing, completed: 1 })
    assert.deepEqual([(await row(old.id)).status, (await row(young.id)).status], ['COMPLETED', 'PAID'])
    // The capture was made by the completion.
    assert.equal((await row(old.id)).captureState, 'captured')
  })

  await t.test('a completion that fails is tried after 5, 10, 20, 40 and 80 minutes, then flagged, and each active admin is told once', async (tt) => {
    quiet(tt)
    const c = await paid({ products: [await item()] })
    await db.cartCheckout.update({ where: { id: c.id }, data: { frozenQuote: { ...c.quote, amountDue: '999.00' } as never } })
    let now = after(3)
    for (const [attempt, minutes] of [[1, 5], [2, 10], [3, 20], [4, 40], [5, 80]] as const) {
      // Not before its time.
      if (attempt > 1) assert.deepEqual(await run(after(-1, now)), nothing, `attempt ${attempt}`)
      const flagged = attempt === RECOVERY_MAX_ATTEMPTS
      assert.deepEqual(await run(now), { ...nothing, retried: flagged ? 0 : 1, flagged: flagged ? 1 : 0 }, `attempt ${attempt}`)
      const made = await row(c.id)
      assert.deepEqual([made.completeAttempts, made.nextAttemptAt!.getTime() - now.getTime(), made.needsAttentionAt !== null], [attempt, minutes * 60_000, flagged])
      assert.equal((await notices()).length, flagged ? admins.length : 0)
      now = made.nextAttemptAt!
    }
    const made = await row(c.id)
    assert.deepEqual([made.status, made.lastErrorCode, made.attentionToldAt !== null], ['PAID', 'invoice_not_queued', true])
    const told = await notices()
    assert.deepEqual(told.map((n) => n.userId).sort(), admins.map((a) => a.id).sort())
    assert.deepEqual([...new Set(told.map((n) => n.actionUrl))], ['/sync/exceptions#cart-checkouts'])
    for (const n of told) {
      assert.ok(n.message.includes(c.id))
      assert.ok(!n.message.includes(c.address) && !n.message.includes('Ada'), n.message)
    }
    assert.deepEqual(await run(after(200, now)), nothing)
    assert.equal((await row(c.id)).completeAttempts, RECOVERY_MAX_ATTEMPTS)
    assert.equal((await notices()).length, admins.length)
  })

  await t.test('staff are told of a flag the job did not set, and again when its code changes, not when it is reported again', async () => {
    const c = await paid({ products: [await item()] })
    await completeCheckout(c.id, new Date(), { provider: fake })
    const { amountDue, currency, paymentReference } = await row(c.id)
    const report = (state: 'failed') => {
      fake.set(paymentReference!, state, { amount: amountDue.toFixed(2), currency }) // what it answers when asked
      return applyPaymentNotification(fake, notice({ reference: paymentReference, state, amount: amountDue.toFixed(2), currency }), new Date())
    }
    await report('failed')
    assert.deepEqual(await run(after(3)), nothing)
    assert.equal((await notices()).length, 2)
    const told = (await row(c.id)).attentionToldAt
    assert.ok(told)
    await report('failed')
    assert.deepEqual((await row(c.id)).attentionToldAt, told)
    await run(after(3))
    assert.equal((await notices()).length, 2)
    await applyPaymentNotification(fake, notice({ reference: paymentReference, state: 'authorised', amount: '1.00', currency }), new Date())
    assert.deepEqual([(await row(c.id)).lastErrorCode, (await row(c.id)).attentionToldAt], ['payment_mismatch', null])
    await run(after(3))
    assert.equal((await notices()).length, 4)
  })

  await t.test('a STARTED checkout past its hold is expired with its holds; an expired hold of a pending one is deleted and it stays pending', async () => {
    const passed = after(-1)
    const started = await paid({ products: [await item()] }, { status: 'STARTED', paidAt: null, paymentReference: null, holdExpiresAt: passed })
    const held = await paid({ products: [await item()] }, { status: 'STARTED', paidAt: null, paymentReference: null })
    const waiting = await pending({ createdAt: new Date() })
    fake.set(`fake_${waiting.id}`, 'pending')
    await db.cartStockHold.updateMany({ where: { checkoutId: { in: [started.id, waiting.id] } }, data: { expiresAt: passed } })
    assert.deepEqual(await run(after(3)), { ...nothing, expired: 1 })
    const made = await row(started.id)
    assert.deepEqual([made.status, made.frozenInput, await db.cartStockHold.count({ where: { checkoutId: started.id } })], ['EXPIRED', null, 0])
    assert.deepEqual([(await row(held.id)).status, await db.cartStockHold.count({ where: { checkoutId: held.id } })], ['STARTED', 1])
    assert.deepEqual([(await row(waiting.id)).status, await db.cartStockHold.count({ where: { checkoutId: waiting.id } })], ['PAYMENT_PENDING', 0])
    await db.cartCheckout.update({ where: { id: held.id }, data: { settledByHandAt: new Date() } })
  })

  await t.test('a pending payment with no reference is started again, once it is two minutes old', async () => {
    const c = await pending({ reference: false })
    const starts = fake.starts.length
    assert.deepEqual(await run(new Date()), nothing)
    assert.equal(fake.starts.length, starts)
    assert.deepEqual(await run(after(3)), { ...nothing, pendingResolved: 1, completed: 1 })
    assert.equal(fake.starts.length, starts + 1)
    assert.equal((await row(c.id)).status, 'COMPLETED')
  })

  await t.test('a pending payment is asked of its provider: authorised is completed in the same run, failed ends, pending is flagged after 24 hours', async () => {
    const authorised = await pending()
    const failed = await pending()
    const waiting = await pending()
    fake.set(`fake_${failed.id}`, 'failed')
    fake.set(`fake_${waiting.id}`, 'pending')
    assert.deepEqual(await run(after(3)), { ...nothing, pendingResolved: 2, completed: 1 })
    assert.deepEqual([(await row(authorised.id)).status, (await row(failed.id)).status, (await row(waiting.id)).status], ['COMPLETED', 'FAILED', 'PAYMENT_PENDING'])
    assert.equal((await row(waiting.id)).needsAttentionAt, null)

    const late = after(PENDING_PAYMENT_ATTENTION_HOURS * 60 + 1)
    assert.deepEqual(await run(late), { ...nothing, flagged: 1 })
    const made = await row(waiting.id)
    assert.deepEqual([made.status, made.lastErrorCode, made.needsAttentionAt !== null], ['PAYMENT_PENDING', 'payment_overdue', true])
    assert.equal((await notices()).length, 2)
    const asked = fake.asked.length
    assert.deepEqual(await run(after(10, late)), nothing)
    assert.equal(fake.asked.length, asked)

    // The answer that comes after all takes the flag off, and the job completes the checkout.
    const { amountDue, currency } = await row(waiting.id)
    await applyPaymentNotification(fake, notice({ reference: `fake_${waiting.id}`, state: 'authorised', amount: amountDue.toFixed(2), currency }), new Date())
    assert.deepEqual([(await row(waiting.id)).status, (await row(waiting.id)).needsAttentionAt, (await row(waiting.id)).lastErrorCode], ['PAID', null, null])
    assert.deepEqual(await run(after(20, late)), { ...nothing, completed: 1 })
  })

  await t.test('a checkout of a provider that is not there is left, and flagged after 24 hours', async () => {
    const c = await pending()
    await db.cartCheckout.update({ where: { id: c.id }, data: { paymentProvider: 'gone' } })
    const asked = fake.asked.length
    assert.deepEqual(await run(after(3)), nothing)
    assert.equal(fake.asked.length, asked)
    assert.deepEqual(await run(after(PENDING_PAYMENT_ATTENTION_HOURS * 60 + 1)), { ...nothing, flagged: 1 })
    assert.equal((await row(c.id)).lastErrorCode, 'payment_overdue')
  })

  await t.test('a capture that is not answered is counted and logged, and flagged after the fifth try', async (tt) => {
    const logged = quiet(tt)
    const c = await paid({ products: [await item()] })
    await completeCheckout(c.id, new Date(), { provider: null })
    await db.cartCheckout.update({ where: { id: c.id }, data: { completeAttempts: 0 } })
    const silent = world.provider()
    silent.capture = async () => { throw new Error('nothing to say') }
    // Not within two minutes of the completion.
    assert.deepEqual(await run(new Date(), silent), nothing)
    let now = after(3)
    for (const [attempt, minutes] of [[1, 5], [2, 10], [3, 20], [4, 40], [5, 80]] as const) {
      if (attempt > 1) assert.deepEqual(await run(after(-1, now), silent), nothing)
      const flagged = attempt === RECOVERY_MAX_ATTEMPTS
      assert.deepEqual(await run(now, silent), { ...nothing, retried: flagged ? 0 : 1, flagged: flagged ? 1 : 0 }, `attempt ${attempt}`)
      const made = await row(c.id)
      assert.deepEqual([made.completeAttempts, made.nextAttemptAt!.getTime() - now.getTime()], [attempt, minutes * 60_000])
      now = made.nextAttemptAt!
    }
    const made = await row(c.id)
    assert.deepEqual([made.captureState, made.lastErrorCode, made.needsAttentionAt !== null], ['pending', 'capture_unanswered', true])
    assert.equal((await notices()).length, 2)
    assert.equal(logged.mock.calls.filter((call) => String(call.arguments[0]) === `[cart] checkout ${c.id}: capture not answered (provider_error)`).length, 5)
    assert.deepEqual(await run(after(200, now), silent), nothing)
  })

  await t.test('a capture the job repeats after no answer: confirmed it ends normally, refused it keeps saying that it is not known', async (tt) => {
    quiet(tt)
    for (const second of ['confirmed', 'refused', 'order cancelled'] as const) {
      const c = await paid({ products: [await item()] })
      await completeCheckout(c.id, new Date(), { provider: null })
      const silent = world.provider()
      silent.capture = async () => { throw new Error('nothing to say') }
      const before = (await notices()).length
      assert.deepEqual(await run(after(3), silent), { ...nothing, retried: 1 }, second)
      let made = await row(c.id)
      assert.deepEqual([made.completeAttempts, made.lastErrorCode, made.needsAttentionAt], [1, 'capture_unanswered', null], second)
      assert.equal((await notices()).length, before, second)
      if (second === 'order cancelled') await db.salesOrder.update({ where: { id: made.salesOrderId! }, data: { status: 'CANCELLED' } })
      const answering = world.provider()
      if (second !== 'confirmed') answering.capture = (async () => ({ ok: false, code: 'declined' })) as never
      const result = await run(made.nextAttemptAt!, answering)
      made = await row(c.id)
      if (second === 'confirmed') {
        assert.deepEqual(result, { ...nothing, completed: 1 })
        assert.deepEqual([made.captureState, made.lastErrorCode, made.needsAttentionAt], ['captured', null, null])
        assert.equal((await notices()).length, before)
        continue
      }
      assert.deepEqual(result, { ...nothing, flagged: 1 }, second)
      assert.deepEqual([made.captureState, made.lastErrorCode, made.needsAttentionAt !== null], [second === 'refused' ? 'failed' : 'pending', 'capture_unanswered', true], second)
      const told = (await notices()).length
      assert.ok(told > before, second)
      assert.deepEqual(await run(after(500), answering), nothing, second)
      assert.equal((await notices()).length, told, second)
    }
  })

  await t.test('a capture whose provider is gone is flagged in the same way, and one that answers is made', async (tt) => {
    const logged = quiet(tt)
    const gone = await paid({ products: [await item()] })
    const answered = await paid({ products: [await item()] })
    for (const c of [gone, answered]) await completeCheckout(c.id, new Date(), { provider: null })
    await db.cartCheckout.update({ where: { id: gone.id }, data: { paymentProvider: 'gone', completeAttempts: 4 } })
    assert.deepEqual(await run(after(3)), { ...nothing, completed: 1, flagged: 1 })
    assert.equal((await row(gone.id)).lastErrorCode, 'capture_unanswered')
    assert.equal((await row(answered.id)).captureState, 'captured')
    assert.ok(logged.mock.calls.some((call) => String(call.arguments[0]) === `[cart] checkout ${gone.id}: capture not answered (no_provider)`))
  })

  await t.test('a completion starts its count anew for the capture', async (tt) => {
    quiet(tt)
    const c = await paid({ products: [await item()] }, { completeAttempts: 4, nextAttemptAt: new Date(), lastErrorCode: 'completion_failed' })
    await completeCheckout(c.id, new Date(), { provider: null })
    const made = await row(c.id)
    assert.deepEqual([made.completeAttempts, made.nextAttemptAt, made.lastErrorCode], [0, null, null])
  })

  await t.test('one checkout that breaks does not stop the others', async (tt) => {
    const logged = quiet(tt)
    const broken = await pending({ reference: false })
    const first = await paid({ products: [await item()] })
    const second = await pending({ reference: false })
    const provider = world.provider()
    const { start } = provider
    // A reference the database cannot store: what is thrown is not the provider's silence.
    provider.start = async (request) => {
      const said = await start(request)
      return request.checkoutId === broken.id ? { ...said, reference: 'a\u0000b' } : said
    }
    const result = await run(after(3), provider)
    assert.deepEqual(result, { ...nothing, failed: 1, pendingResolved: 1, completed: 2 })
    assert.deepEqual([(await row(broken.id)).status, (await row(first.id)).status, (await row(second.id)).status], ['PAYMENT_PENDING', 'COMPLETED', 'COMPLETED'])
    assert.ok(logged.mock.calls.every((call) => !String(call.arguments[0]).includes(broken.address)))
  })

  await t.test('one run takes no more than its limit of each kind, the longest waiting first', async () => {
    const older = await paid({ products: [await item()] }, { paidAt: after(-60) })
    const newer = await paid({ products: [await item()] }, { paidAt: after(-30) })
    assert.deepEqual(await recoverCheckouts(after(3), 1, { providerById: () => null }), { ...nothing, completed: 1 })
    assert.deepEqual([(await row(older.id)).status, (await row(newer.id)).status], ['COMPLETED', 'PAID'])
  })

  await t.test('staff settle a checkout while its provider is asked: no payment page address', async () => {
    const c = await pending()
    fake.set(`fake_${c.id}`, 'pending')
    const slow = { ...fake, status: async (reference: string) => {
      await db.cartCheckout.update({ where: { id: c.id }, data: { settledByHandAt: new Date() } })
      return { ...(await fake.status(reference)), redirectUrl: 'https://pay.example.invalid/again' }
    } }
    const answered = await payCheckout({ checkoutId: c.id, owner: c.cart.owner, returnUrl: null, now: new Date(), provider: slow })
    assert.deepEqual(answered, { ok: true, status: 'PAYMENT_PENDING', redirectUrl: null, pending: 'under_review' })
  })

  await t.test('a checkout that staff settled by hand is changed by nothing', async () => {
    const waiting = await pending()
    const startedAt = await pending({ reference: false })
    const done = await paid({ products: [await item()] })
    await completeCheckout(done.id, new Date(), { provider: null })
    const flaggedPaid = await paid({ products: [await item()] }, { completeAttempts: RECOVERY_MAX_ATTEMPTS })
    const ended = await pending()
    await db.cartCheckout.update({ where: { id: ended.id }, data: { status: 'FAILED', frozenInput: Prisma.DbNull } })
    const ids = [waiting.id, startedAt.id, done.id, flaggedPaid.id, ended.id]
    await db.cartCheckout.updateMany({ where: { id: { in: ids } }, data: { settledByHandAt: new Date() } })
    const state = async () => db.cartCheckout.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' } })
    const before = await state()
    const calls = fake.calls()
    assert.deepEqual(await run(after(PENDING_PAYMENT_ATTENTION_HOURS * 60 + 1)), nothing)
    assert.equal((await resumePayment({ checkoutId: waiting.id, provider: fake, now: new Date() })).ok, true)
    assert.equal(fake.calls(), calls)
    const written = (id: string) => db.activityLog.findMany({ where: { entityType: 'SYSTEM', entityId: id, action: 'cart_payment_after_dealt_with' } })
    const send = async (c: { id: string }, state_: string, amount?: string) => {
      const { amountDue, currency } = await row(c.id)
      return applyPaymentNotification(fake, notice({ reference: `fake_${c.id}`, state: state_, amount: amount ?? amountDue.toFixed(2), currency }), new Date())
    }
    // The same payment staff dealt with, said again: nothing, and `failed` or `pending` never write.
    assert.deepEqual(await send(done, 'authorised'), { status: 200 })
    await send(done, 'failed')
    await send(waiting, 'pending')
    assert.equal((await written(done.id)).length + (await written(waiting.id)).length, 0)
    // Another amount, or a payment nobody knew of: one entry for each state and amount.
    for (let i = 0; i < 2; i++) await send(done, 'authorised', '1.00')
    await send(done, 'authorised', '2.00')
    for (let i = 0; i < 2; i++) await send(ended, 'authorised')
    assert.deepEqual([(await written(done.id)).length, (await written(ended.id)).length], [2, 1])
    assert.deepEqual((await written(ended.id)).map((e) => e.level), ['WARNING'])
    assert.deepEqual(await state(), before)
    assert.equal((await notices()).length, 0)

    // Nor by the shopper's own call to pay: under review, no address, nobody asked.
    {
      const calls = () => fake.calls()
      for (const reference of [true, false]) {
        for (const flagged of [false, true]) {
          for (const other of [false, true]) {
            const name = `reference ${reference}, flagged ${flagged}, another provider ${other}`
            const c = await pending({ reference, ...(flagged ? { needsAttentionAt: new Date(), lastErrorCode: 'payment_overdue' } : {}) })
            await db.cartCheckout.update({ where: { id: c.id }, data: { settledByHandAt: new Date() } })
            const before = await row(c.id)
            const asked = calls()
            const chosen = other ? { ...world.provider(), id: 'another' } : fake
            const answered = await payCheckout({ checkoutId: c.id, owner: c.cart.owner, returnUrl: 'https://shop.example.invalid/back', now: new Date(), provider: chosen })
            assert.deepEqual(answered, { ok: true, status: 'PAYMENT_PENDING', redirectUrl: null, pending: 'under_review' }, name)
            assert.equal(calls(), asked, name)
            assert.equal(chosen.calls(), other ? 0 : asked, name)
            assert.deepEqual(await row(c.id), before, name)
          }
        }
      }
      // Whatever state it was settled in.
      for (const status of ['STARTED', 'PAID', 'FAILED', 'EXPIRED', 'CANCELLED'] as const) {
        const c = await paid({ products: [await item()] }, { status, settledByHandAt: new Date() })
        const before = await row(c.id)
        const asked = calls()
        const answered = await payCheckout({ checkoutId: c.id, owner: c.cart.owner, returnUrl: null, now: new Date(), provider: fake })
        assert.deepEqual([answered.ok, !answered.ok && answered.code], [false, 'payment_under_review'], status)
        assert.equal(calls(), asked, status)
        assert.deepEqual(await row(c.id), before, status)
      }
    }
  })

  await t.test('a payment of a reference nobody holds: an entry at once, the staff told ten minutes later, once', async () => {
    const reference = `ref-${RUN}-1`
    const at = new Date()
    const send = (now: Date, state = 'authorised', signature = 'good', ref = reference) => applyPaymentNotification(fake, notice({ reference: ref, state, amount: '12.00', currency: 'GBP' }, signature), now)
    const entries = async (action: string, ref = reference) => (await db.activityLog.findMany({ where: { entityType: 'SYSTEM', entityId: `fake:${ref}`, action } }))
    const FIRST = 'cart_payment_unknown_reference'
    const TOLD = 'cart_payment_unknown_reference_told'

    assert.deepEqual(await send(at, 'authorised', 'bad'), { status: 400 })
    assert.deepEqual(await send(at, 'failed'), { status: 404 })
    assert.equal((await entries(FIRST)).length, 0)
    assert.deepEqual(await send(at), { status: 404 })
    const [entry] = await entries(FIRST)
    assert.deepEqual([entry!.level, entry!.metadata], ['INFO', { provider: 'fake', reference, amount: '12.00', currency: 'GBP' }])
    assert.deepEqual(await send(after(5, at)), { status: 404 })
    assert.deepEqual([(await entries(FIRST)).length, (await entries(TOLD)).length, (await notices()).length], [1, 0, 0])
    assert.deepEqual(await run(after(5, at)), nothing)
    assert.equal((await notices()).length, 0)
    const together = await Promise.all([send(after(11, at)), send(after(11, at)), send(after(11, at))])
    assert.deepEqual(together.map((a) => a.status), [404, 404, 404])
    assert.equal((await entries(TOLD)).length, 1)
    const told = await notices()
    assert.equal(told.length, 2)
    assert.ok(told[0]!.message.includes(reference) && told[0]!.message.includes('12.00 GBP'))
    await send(after(30, at))
    await run(after(30, at))
    assert.equal((await notices()).length, 2)

    // Not repeated: the job tells, within seven days.
    const second = `ref-${RUN}-2`
    const stale = `ref-${RUN}-3`
    const found = `ref-${RUN}-4`
    for (const ref of [second, stale, found]) await send(at, 'authorised', 'good', ref)
    await db.activityLog.updateMany({ where: { entityType: 'SYSTEM', entityId: `fake:${stale}` }, data: { createdAt: after(-8 * 24 * 60, at) } })
    const c = await pending()
    await db.cartCheckout.update({ where: { id: c.id }, data: { paymentReference: found, settledByHandAt: new Date() } })
    await run(after(11, at))
    assert.deepEqual([(await entries(TOLD, second)).length, (await entries(TOLD, stale)).length, (await entries(TOLD, found)).length], [1, 0, 0])
    assert.equal((await notices()).length, 4)
  })

  /** Every insert of a notification for `of` fails: an administrator's, or (`containing`) one whose message names it. */
  async function failingNotices(of: { userId: string } | { containing: string } | 'all', during: () => Promise<void>) {
    const when = of === 'all' ? '' : 'userId' in of ? `WHEN (NEW."userId" = '${of.userId}')` : `WHEN (position('${of.containing}' in NEW."message") > 0)`
    await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION cart_test_notice_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'cart_test_notice_fail'; END $$`)
    await db.$executeRawUnsafe(`CREATE TRIGGER cart_test_notice_fail BEFORE INSERT ON "notifications" FOR EACH ROW ${when} EXECUTE FUNCTION cart_test_notice_fail()`)
    try {
      await during()
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER cart_test_notice_fail ON "notifications"`)
      await db.$executeRawUnsafe(`DROP FUNCTION cart_test_notice_fail()`)
    }
  }
  const activeAdmins = async () => (await db.user.findMany({ where: { role: 'ADMIN', active: true }, select: { id: true } })).map((u) => u.id).sort()
  async function withoutAdmins(during: () => Promise<void>) {
    const ids = await activeAdmins()
    await db.user.updateMany({ where: { id: { in: ids } }, data: { active: false } })
    try {
      await during()
    } finally {
      await db.user.updateMany({ where: { id: { in: ids } }, data: { active: true } })
    }
  }
  const noticesAbout = async (subject: string) => (await db.notification.findMany({ where: { message: { contains: subject } }, select: { userId: true } })).map((n) => n.userId).sort()

  /** Something staff are to be told of: its name in the notice, the mark that they were, and how the job comes to it. */
  async function flaggedCheckout() {
    const c = await paid({ products: [await item()] }, { needsAttentionAt: new Date(), lastErrorCode: 'completion_failed' })
    return { subject: c.id, told: async () => (await row(c.id)).attentionToldAt !== null }
  }
  let unknowns = 0
  async function unknownPayment() {
    const reference = `ref-${RUN}-n${unknowns++}`
    const key = `fake:${reference}`
    const send = (now: Date) => applyPaymentNotification(fake, notice({ reference, state: 'authorised', amount: '12.00', currency: 'GBP' }), now)
    assert.deepEqual(await send(new Date()), { status: 404 })
    const entries = (action: string) => db.activityLog.count({ where: { entityType: 'SYSTEM', entityId: key, action } })
    return { subject: reference, send, entries, told: async () => (await entries('cart_payment_unknown_reference_told')) > 0 }
  }

  for (const [kind, make] of [['a flagged checkout', flaggedCheckout], ['a payment of an unknown reference', unknownPayment]] as const) {
    for (const fault of ['there is no active administrator', 'no notification can be written', 'only the first administrator can be written to'] as const) {
      await t.test(`${kind} while ${fault}: no notice and no mark, then each administrator is told once`, async (tt) => {
        quiet(tt)
        const it = await make()
        const admins = await activeAdmins()
        const later = after(11)
        const during = async () => {
          await run(later)
          assert.deepEqual([await it.told(), await noticesAbout(it.subject)], [false, []])
        }
        if (fault === 'there is no active administrator') await withoutAdmins(during)
        else await failingNotices(fault === 'no notification can be written' ? 'all' : { userId: admins.at(-1)! }, during)
        await run(later)
        assert.deepEqual([await it.told(), await noticesAbout(it.subject)], [true, admins])
        await run(later)
        assert.deepEqual(await noticesAbout(it.subject), admins)
      })
    }
  }

  await t.test('a notice that cannot be written leaves the answer of an unknown payment and its first entry as they are', async (tt) => {
    const logged = quiet(tt)
    const it = await unknownPayment()
    await failingNotices('all', async () => {
      assert.deepEqual(await it.send(after(11)), { status: 404 })
    })
    assert.deepEqual([await it.entries('cart_payment_unknown_reference'), await it.told(), await noticesAbout(it.subject)], [1, false, []])
    assert.ok(logged.mock.calls.some((call) => String(call.arguments[0]).startsWith('[cart] notice of an unknown payment failed: ')))
    assert.deepEqual(await it.send(after(12)), { status: 404 })
    assert.deepEqual([await it.told(), await noticesAbout(it.subject)], [true, await activeAdmins()])
  })

  await t.test('a notice that cannot be written does not stop the notices of the others', async (tt) => {
    quiet(tt)
    const admins = await activeAdmins()
    for (const make of [flaggedCheckout, unknownPayment]) {
      const [first, second] = [await make(), await make()]
      await failingNotices({ containing: first.subject }, async () => {
        assert.equal((await run(after(11))).failed, 1)
      })
      assert.deepEqual([await first.told(), await noticesAbout(first.subject)], [false, []])
      assert.deepEqual([await second.told(), await noticesAbout(second.subject)], [true, admins])
    }
  })

  await t.test('after four minutes a run begins no further checkout, and paid ones come before pending ones', async () => {
    const waiting = await pending({ createdAt: after(-10) })
    const first = await paid({ products: [await item()] }, { paidAt: after(-60) })
    const second = await paid({ products: [await item()] }, { paidAt: after(-30) })
    const start = after(3)
    let at = start
    // Each answer of the provider takes five minutes of the run's time.
    const slow = {
      ...fake,
      capture: async (reference: string, amount: string) => { at = after(5, at); return fake.capture(reference, amount) },
      status: async (reference: string) => { at = after(5, at); return fake.status(reference) },
    }
    const asked = fake.asked.length
    assert.deepEqual(await recoverCheckouts(start, 50, { providerById: () => slow, clock: () => at }), { ...nothing, completed: 1 })
    assert.deepEqual([(await row(first.id)).status, (await row(second.id)).status, (await row(waiting.id)).status], ['COMPLETED', 'PAID', 'PAYMENT_PENDING'])
    assert.deepEqual([fake.asked.length, (await row(waiting.id)).nextAttemptAt, (await row(second.id)).nextAttemptAt], [asked, null, null])
    // What waited is taken up by the next run.
    assert.deepEqual(await run(after(3)), { ...nothing, completed: 2, pendingResolved: 1 })
  })

  await t.test('each checkout of a run is handled with the time it is begun at', async (tt) => {
    quiet(tt)
    const [first, second] = [await paid({ products: [await item()] }), await paid({ products: [await item()] })]
    for (const c of [first, second]) await completeCheckout(c.id, new Date(), { provider: null })
    const start = after(3)
    let at = start
    const silent = { ...world.provider(), capture: async () => { at = after(1, at); throw new Error('nothing to say') } }
    await recoverCheckouts(start, 50, { providerById: () => silent, clock: () => at })
    const next = async (id: string) => ((await row(id)).nextAttemptAt!.getTime() - start.getTime()) / 60_000
    assert.deepEqual([await next(first.id), await next(second.id)].sort((a, b) => a - b), [5, 6])
  })

  await t.test('a checkout flagged by the capture of the run that completed it is counted', async () => {
    const c = await paid({ products: [await item()] })
    const refusing = { ...world.provider(), capture: async () => ({ ok: false as const, code: 'declined' }) }
    assert.deepEqual(await run(after(3), refusing as never), { ...nothing, completed: 1, flagged: 1 })
    assert.equal((await row(c.id)).lastErrorCode, 'capture_failed')
  })

  await t.test('a capture with no order or no payment reference is flagged, and staff are told', async () => {
    const orderless = await paid({ products: [await item()] })
    const nameless = await paid({ products: [await item()] })
    for (const c of [orderless, nameless]) await completeCheckout(c.id, new Date(), { provider: null })
    await db.cartCheckout.update({ where: { id: orderless.id }, data: { salesOrderId: null } })
    await db.cartCheckout.update({ where: { id: nameless.id }, data: { paymentReference: null } })
    assert.deepEqual(await run(new Date()), nothing)
    assert.deepEqual(await run(after(3)), { ...nothing, flagged: 2 })
    for (const c of [orderless, nameless]) {
      const made = await row(c.id)
      assert.deepEqual([made.lastErrorCode, made.needsAttentionAt !== null, made.captureState], ['capture_not_possible', true, 'pending'])
    }
    assert.equal((await notices()).length, 4)
    assert.deepEqual(await run(after(4)), nothing)
  })

  await t.test('money taken that cannot be written down keeps a code of its own, not that of a silent provider', async (tt) => {
    quiet(tt)
    const c = await paid({ products: [await item()] })
    await completeCheckout(c.id, new Date(), { provider: null })
    await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION cart_test_receipt_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'cart_test_receipt_fail'; END $$`)
    await db.$executeRawUnsafe(`CREATE TRIGGER cart_test_receipt_fail BEFORE INSERT ON "payments" FOR EACH ROW EXECUTE FUNCTION cart_test_receipt_fail()`)
    try {
      let now = after(3)
      for (let attempt = 1; attempt <= RECOVERY_MAX_ATTEMPTS; attempt++) {
        assert.equal((await run(now)).failed, 1, `attempt ${attempt}`)
        const made = await row(c.id)
        assert.deepEqual([made.completeAttempts, made.lastErrorCode, made.captureState], [attempt, 'capture_not_recorded', 'pending'])
        now = made.nextAttemptAt!
      }
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER cart_test_receipt_fail ON "payments"`)
      await db.$executeRawUnsafe(`DROP FUNCTION cart_test_receipt_fail()`)
    }
    assert.equal((await row(c.id)).needsAttentionAt !== null, true)
    assert.equal((await notices()).length, 2)
  })

  await t.test('whom to ask is chosen by when it was last tried, not by when the row changed', async () => {
    const c = await pending({ createdAt: after(-10) })
    // As after the shopper's own page asked a moment ago.
    await db.cartCheckout.update({ where: { id: c.id }, data: { updatedAt: after(2), lastErrorCode: 'provider_unreachable' } })
    assert.deepEqual(await run(after(3)), { ...nothing, pendingResolved: 1, completed: 1 })
  })

  await t.test('a payment that has just begun is left to the shopper for two minutes, whenever its checkout was started', async () => {
    const c = await paid({ products: [await item()] }, { status: 'STARTED', paidAt: null, paymentReference: null, paymentProvider: null, createdAt: after(-10) })
    const provider = world.provider()
    provider.start = async (request) => ({ reference: `fake_${request.checkoutId}`, state: 'pending' as const, amount: request.amount, currency: request.currency, redirectUrl: null })
    let asked = 0
    provider.status = async () => {
      asked++
      const { amountDue, currency } = await row(c.id)
      return { state: 'pending' as const, amount: amountDue.toFixed(2), currency, redirectUrl: null }
    }
    const paying = await payCheckout({ checkoutId: c.id, owner: c.cart.owner, returnUrl: null, now: new Date(), provider })
    assert.equal(paying.ok && paying.status, 'PAYMENT_PENDING')
    await run(after(1), provider)
    assert.equal(asked, 0)
    await run(after(3), provider)
    assert.equal(asked, 1)
  })

  await t.test('paid checkouts are taken by when they were paid, the oldest first, and more than the limit in the runs after', async () => {
    const newest = await paid({ products: [await item()] }, { paidAt: after(-10) })
    const oldest = await paid({ products: [await item()] }, { paidAt: after(-90) })
    const middle = await paid({ products: [await item()] }, { paidAt: after(-50) })
    const state = async () => Promise.all([newest, oldest, middle].map(async (c) => (await row(c.id)).status))
    await recoverCheckouts(after(3), 2, { providerById: () => null })
    assert.deepEqual(await state(), ['PAID', 'COMPLETED', 'COMPLETED'])
    await recoverCheckouts(after(4), 2, { providerById: () => null })
    assert.deepEqual(await state(), ['COMPLETED', 'COMPLETED', 'COMPLETED'])
  })

  await t.test('more pending payments than the limit are all asked over the runs', async () => {
    const waiting = [await pending({ createdAt: after(-10) }), await pending({ createdAt: after(-9) }), await pending({ createdAt: after(-8) })]
    for (const c of waiting) fake.set(`fake_${c.id}`, 'pending')
    const from = fake.asked.length
    const askedOf = () => fake.asked.slice(from).map((reference) => reference.slice('fake_'.length))
    const providerById = () => fake
    await recoverCheckouts(after(3), 2, { providerById })
    assert.deepEqual(askedOf(), [waiting[0]!.id, waiting[1]!.id])
    await recoverCheckouts(after(6), 2, { providerById })
    assert.deepEqual(askedOf().slice(2, 3), [waiting[2]!.id])
  })

  await t.test('a passed checkout that cannot be ended does not keep the others from being ended', async (tt) => {
    quiet(tt)
    const passedCheckout = async (minutes: number) =>
      paid({ products: [await item()] }, { status: 'STARTED', paidAt: null, paymentReference: null, holdExpiresAt: after(-minutes) })
    const broken = await passedCheckout(30)
    const sound = await passedCheckout(10)
    await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION cart_test_expiry_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'cart_test_expiry_fail'; END $$`)
    await db.$executeRawUnsafe(`CREATE TRIGGER cart_test_expiry_fail BEFORE UPDATE ON "cart_checkouts" FOR EACH ROW WHEN (NEW."id" = '${broken.id}' AND NEW."status" = 'EXPIRED') EXECUTE FUNCTION cart_test_expiry_fail()`)
    try {
      assert.deepEqual(await recoverCheckouts(after(1), 1), { ...nothing, failed: 1 })
      assert.deepEqual(await recoverCheckouts(after(1), 1), { ...nothing, expired: 1 })
      assert.deepEqual([(await row(broken.id)).status, (await row(sound.id)).status], ['STARTED', 'EXPIRED'])
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER cart_test_expiry_fail ON "cart_checkouts"`)
      await db.$executeRawUnsafe(`DROP FUNCTION cart_test_expiry_fail()`)
    }
  })

  await t.test('a checkout staff settle while the run waits for its basket is not expired', async () => {
    const c = await paid({ products: [await item()] }, { status: 'STARTED', paidAt: null, paymentReference: null, holdExpiresAt: after(-1) })
    const result = await behindLock(
      db,
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "carts" WHERE "id" = ${c.cart.id} FOR UPDATE`
        await tx.cartCheckout.update({ where: { id: c.id }, data: { settledByHandAt: new Date() } })
      },
      () => run(new Date()),
    )
    assert.deepEqual([result, (await row(c.id)).status], [nothing, 'STARTED'])
  })

  await t.test('a checkout staff settle between the query and the mark gets no notice', async () => {
    const { tellOfFlaggedCheckouts } = await import('@/lib/domain/cart/checkout/staff-notices')
    const it = await flaggedCheckout()
    await behindLock(
      db,
      (tx) => tx.cartCheckout.update({ where: { id: it.subject }, data: { settledByHandAt: new Date() } }),
      () => tellOfFlaggedCheckouts(new Date(), 50, async (rows, handle) => { for (const item of rows) await handle(item) }),
    )
    assert.deepEqual([await it.told(), await noticesAbout(it.subject)], [false, []])
  })

  await t.test('something to tell and no active administrator: the run fails, and says so once', async (tt) => {
    const logged = quiet(tt)
    await flaggedCheckout()
    await flaggedCheckout()
    await unknownPayment()
    await withoutAdmins(async () => {
      assert.deepEqual(await run(after(11)), { ...nothing, failed: 1 })
    })
    assert.deepEqual(logged.mock.calls.map((call) => call.arguments), [['[cart] recovery: nobody was told, there is no active administrator']])
  })

  await t.test('after staff dealt with a payment: the same money said again writes nothing, new money one entry that names the payment', async () => {
    const c = await pending()
    const { amountDue, currency } = await row(c.id)
    const say = (amount: string, reference = `fake_${c.id}`) => applyPaymentNotification(fake, notice({ reference, state: 'authorised', amount, currency }), new Date())
    await say('1.00')
    assert.equal((await row(c.id)).lastErrorCode, 'payment_mismatch')
    await db.cartCheckout.update({ where: { id: c.id }, data: { settledByHandAt: new Date(), needsAttentionAt: null, lastErrorCode: null } })
    const after_ = () => db.activityLog.findMany({ where: { entityType: 'SYSTEM', entityId: c.id, action: 'cart_payment_after_dealt_with' } })
    for (const amount of ['1.00', '1', '1.000']) assert.deepEqual(await say(amount), { status: 200 })
    assert.equal((await after_()).length, 0)
    for (const amount of ['2.00', '2', '2.0']) await say(amount)
    const written = await after_()
    assert.equal(written.length, 1)
    assert.deepEqual(written[0]!.metadata, { checkoutId: c.id, provider: 'fake', reference: `fake_${c.id}`, state: 'authorised', amount: '2.00', currency })
    assert.ok(written[0]!.description.includes('fake') && written[0]!.description.includes(`fake_${c.id}`))
    assert.ok(amountDue.gt(2))
  })

  await t.test('a reference learnt after staff dealt with the checkout is kept, and its notification is not an unknown payment', async () => {
    const c = await pending({ reference: false })
    const provider = world.provider()
    const { start } = provider
    provider.start = async (request) => {
      await db.cartCheckout.update({ where: { id: c.id }, data: { settledByHandAt: new Date() } })
      return start(request)
    }
    await resumePayment({ checkoutId: c.id, provider, now: new Date() })
    const made = await row(c.id)
    assert.deepEqual([made.paymentReference, made.status], [`fake_${c.id}`, 'PAYMENT_PENDING'])
    const answered = await applyPaymentNotification(fake, notice({ reference: `fake_${c.id}`, state: 'authorised', amount: made.amountDue.toFixed(2), currency: made.currency }), new Date())
    assert.deepEqual(answered, { status: 200 })
    assert.equal(await db.activityLog.count({ where: { entityType: 'SYSTEM', action: 'cart_payment_unknown_reference' } }), 0)
  })
})
