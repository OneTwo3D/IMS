import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import type { PaymentProvider } from '@/lib/domain/cart/providers/payment'
import { completionShop } from '../helpers/cart-completion-world'

/**
 * "BUILD AGAIN" AT ONCE (lib/domain/sales/invoice-rebuild), against a real database. Every overlap is certain, not timed: the other side is started while the first
 * holds the lock it needs, and is seen waiting on it in pg_stat_activity before the first is let go.
 *  1. two people press on one failed row: one new invoice row, the other is told the row changed;
 *  2. Retry and the poster go for a row while it is being replaced: they wait and then find nothing to send;
 *  3. Retry and the poster take the row first: the build waits for the order, then refuses, and nothing changes.
 */
const SKIP = { skip: process.env.RUN_DB_CONCURRENCY_TESTS !== '1' && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const
process.env.SETTINGS_ENCRYPTION_KEY ||= 'a'.repeat(64)

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })

/** Held open inside the next build, after it has taken its locks and retired the old row, before it queues the new one. */
const gate: { wait: Promise<void> | null; reached: (() => void) | null } = { wait: null, reached: null }
const ROUNDS = 3

test('building a webshop invoice again, at once', SKIP, async (t) => {
  const auth = await import('@/lib/auth/server')
  const session = async () => ({ user: { id: null, role: 'ADMIN' } })
  mock.module('@/lib/auth/server', { namedExports: { ...auth, requirePermission: session, requireInternalUser: session } })
  const queue = await import('@/lib/domain/sales/sales-invoice-queue')
  mock.module('@/lib/domain/sales/sales-invoice-queue', {
    namedExports: {
      ...queue,
      queueSalesInvoiceForOrder: async (...args: Parameters<typeof queue.queueSalesInvoiceForOrder>) => {
        if (args[1]?.rebuild && gate.wait) { const wait = gate.wait; gate.wait = null; gate.reached?.(); await wait }
        return queue.queueSalesInvoiceForOrder(...args)
      },
    },
  })
  const world = await completionShop()
  const { shop, item, paid } = world
  const { db } = shop
  const { completeCheckout } = await import('@/lib/domain/cart/checkout/complete')
  const { rebuildOrderInvoice } = await import('@/lib/domain/sales/invoice-rebuild')
  const { claimAccountingSyncLog } = await import('@/lib/connectors/xero/sync-processor')
  const { retryFailedAccountingSync } = await import('@/app/actions/accounting-sync')
  t.after(world.cleanUp)
  const p = await item('10.00', 1000)

  async function ordered() {
    const c = await paid({ products: [p] })
    const done = await completeCheckout(c.id, new Date(), { provider: world.provider() as PaymentProvider })
    assert.ok(done.ok, JSON.stringify(done))
    const row = await db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: done.orderId, type: 'SALES_INVOICE' } })
    return { orderId: done.orderId, row }
  }
  const states = async (orderId: string) => (await db.accountingSyncLog.findMany({ where: { referenceId: orderId, type: 'SALES_INVOICE' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { status: true } })).map((r) => r.status)
  async function waiting(atLeast: number, what: string) {
    for (let tries = 0; ; tries++) {
      const [row] = await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS "n" FROM pg_stat_activity WHERE "datname" = current_database() AND "wait_event_type" = 'Lock'`
      if (row!.n >= atLeast) return
      assert.ok(tries < 400, what)
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }
  /** The row as staff see it after its last try failed, and the two things that could send it: Retry, then the poster's claim of the row Retry made PENDING. */
  const failedRow = (id: string) => db.accountingSyncLog.update({ where: { id }, data: { status: 'FAILED', attemptRevision: 1, retryCount: 5 } })
  const build = (orderId: string, syncLogId: string) => rebuildOrderInvoice({ orderId, clicked: { syncLogId, attemptRevision: 1 }, userId: null })
  const claim = (row: { id: string; type: string; referenceType: string; referenceId: string; attemptRevision: number }) =>
    claimAccountingSyncLog(row, new Date(), new Date(Date.now() - 15 * 60_000), { id: row.id, attemptRevision: row.attemptRevision + 1 })

  await t.test('two presses on one failed row', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const { orderId, row } = await ordered()
      await failedRow(row.id)
      const press = () => build(orderId, row.id)
      let both: Promise<Awaited<ReturnType<typeof press>>[]> | undefined
      await db.$transaction(async (holder) => {
        await holder.$queryRaw`SELECT "id" FROM "sales_orders" WHERE "id" = ${orderId} FOR UPDATE`
        both = Promise.all([press(), press()])
        await waiting(2, 'both presses waited for the order')
      }, { timeout: 30_000 })
      const results = await both!
      assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results))
      assert.match((results.find((r) => !r.ok) as { error: string }).error, /changed since/)
      assert.deepEqual(await states(orderId), ['CANCELLED', 'PENDING'], `round ${round}`)
    }
  })

  await t.test('Retry and the poster go for the row while it is being replaced: nothing is left to send from it', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const { orderId, row } = await ordered()
      await failedRow(row.id)
      let release!: () => void
      let reached!: () => void
      const inside = new Promise<void>((resolve) => { reached = resolve })
      gate.reached = reached
      gate.wait = new Promise<void>((resolve) => { release = resolve })
      const building = build(orderId, row.id)
      await inside
      const retrying = retryFailedAccountingSync(row.id, 1)
      await waiting(1, 'Retry waited for the build')
      release()
      assert.equal((await building).ok, true)
      assert.equal((await retrying).reset, 0)
      assert.deepEqual(await claim({ ...row, attemptRevision: 1 }), { outcome: 'not-claimable' })
      assert.deepEqual(await states(orderId), ['CANCELLED', 'PENDING'], `round ${round}`)
    }
  })

  await t.test('Retry and the poster took the row first: the build refuses and changes nothing', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const { orderId, row } = await ordered()
      await failedRow(row.id)
      let building: ReturnType<typeof build> | undefined
      await db.$transaction(async (holder) => {
        await holder.$queryRaw`SELECT "id" FROM "sales_orders" WHERE "id" = ${orderId} FOR UPDATE`
        building = build(orderId, row.id)
        await waiting(1, 'the build waited for the order')
        // As Retry leaves the row (without the order lock the holder has).
        await db.accountingSyncLog.update({ where: { id: row.id }, data: { status: 'PENDING', retryCount: 0 } })
        assert.deepEqual(await claim({ ...row, attemptRevision: 1 }), { outcome: 'claimed' })
      }, { timeout: 30_000 })
      const result = await building!
      assert.equal(result.ok, false)
      assert.match((result as { error: string }).error, /changed since/)
      assert.deepEqual(await states(orderId), ['PROCESSING'], `round ${round}`)
    }
  })
})
