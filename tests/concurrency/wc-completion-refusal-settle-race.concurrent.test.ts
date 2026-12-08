import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { type TestContext } from 'node:test'
import { config } from 'dotenv'

import { backendPid, waitUntilParkedBehind } from '../helpers/lock-wait-observer'

/**
 * A NON-COMPLETED STORE EVENT MUST NOT SETTLE A NEWER REFUSAL, against a real PostgreSQL.
 *
 * Settlement reads the open refusal row's refusedEventAt, compares it with its own event time and closes the row. It does that under the order row lock
 * the raise path takes, so a newer refusing event that arrives in between either commits first (the settle then re-reads the refreshed time and refuses
 * to close) or waits for the settle (which closed a row the newer event then re-raises). The older event never drops a live refusal.
 */

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const skip = !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1'
const ROUNDS = 8
const T_OLD = new Date('2026-12-01T10:00:00Z')
const T_MID = new Date('2026-12-01T11:00:00Z')
const T_NEW = new Date('2026-12-01T12:00:00Z')

async function loadAll() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  const mod = await import('@/lib/connectors/woocommerce/sync/completion-refusal')
  return { db, ...mod }
}
type Ctx = Awaited<ReturnType<typeof loadAll>>

async function makeOrder(c: Ctx, t: TestContext) {
  const id = `WRS-${process.pid}-${randomUUID()}`
  t.after(async () => {
    await c.db.shoppingSyncLog.deleteMany({ where: { entityId: id } })
    await c.db.salesOrder.deleteMany({ where: { id } })
  })
  await c.db.salesOrder.create({ data: { id, status: 'PROCESSING', currency: 'GBP', subtotalForeign: 10, totalForeign: 10, subtotalBase: 10, totalBase: 10 } })
  return id
}

const raise = (c: Ctx, orderId: string, eventAt: Date) =>
  c.recordWcCompletionRefusal({ orderId, externalOrderId: 4242, wcStatus: 'completed', refusal: 'coverage_shortfall', error: 'WIDGET short', eventAt })

const statusOf = async (c: Ctx, orderId: string) => (await c.db.shoppingSyncLog.findFirstOrThrow({ where: { entityId: orderId } })).status

test('[settle race] an OLDER settling event racing a NEWER refusal leaves the refusal open (repeated)', { skip }, async (t) => {
  const c = await loadAll()
  for (let round = 0; round < ROUNDS; round++) {
    const orderId = await makeOrder(c, t)
    await raise(c, orderId, T_MID)
    // Hold the order lock; start the settle (older event, T_OLD < T_MID would be refused anyway, so use an event that is newer than the row as READ
    // before the refresh: T_MID < settle <= refresh). Settle at T_NEW-1ms, then the refusal refreshes to T_NEW.
    const settleAt = new Date(T_NEW.getTime() - 1000)
    let settle!: Promise<number>
    await c.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sales_orders WHERE id = ${orderId} FOR UPDATE`
      const holder = await backendPid(tx)
      settle = c.resolveWcCompletionRefusalIfNewer(orderId, settleAt)
      await waitUntilParkedBehind(c.db, { holderPid: holder, waitingOn: /FOR UPDATE/i, describe: 'settle parked behind the order lock' })
      // The newer refusal lands while the settle waits (same transaction as the holder, so the settle's later read sees it).
      await tx.shoppingSyncLog.updateMany({
        where: { entityId: orderId },
        data: { payload: { refusal: 'coverage_shortfall', refusedEventAt: T_NEW.toISOString(), occurrences: 2 } },
      })
    }, { timeout: 20_000 })
    assert.equal(await settle, 0, `round ${round}: the older settle must not close the refreshed refusal`)
    assert.equal(await statusOf(c, orderId), 'QUARANTINED', `round ${round}`)
  }
})

test('[settle race] real raise vs settle, run concurrently, never ends with a closed row under a newer refusal (repeated)', { skip }, async (t) => {
  const c = await loadAll()
  for (let round = 0; round < ROUNDS; round++) {
    const orderId = await makeOrder(c, t)
    await raise(c, orderId, T_OLD)
    await Promise.all([c.resolveWcCompletionRefusalIfNewer(orderId, T_MID), raise(c, orderId, T_NEW)])
    const rows = await c.db.shoppingSyncLog.findMany({ where: { entityId: orderId }, select: { status: true, payload: true } })
    const open = rows.filter((r) => r.status === 'QUARANTINED')
    assert.equal(open.length, 1, `round ${round}: the newer refusal must be open (rows: ${JSON.stringify(rows.map((r) => r.status))})`)
    assert.equal((open[0].payload as { refusedEventAt: string }).refusedEventAt, T_NEW.toISOString(), `round ${round}`)
  }
})

test('[settle race] a NEWER settling event closes the refusal', { skip }, async (t) => {
  const c = await loadAll()
  for (let round = 0; round < 3; round++) {
    const orderId = await makeOrder(c, t)
    await raise(c, orderId, T_OLD)
    assert.equal(await c.resolveWcCompletionRefusalIfNewer(orderId, T_NEW), 1)
    assert.equal(await statusOf(c, orderId), 'SYNCED')
    assert.equal(await c.resolveWcCompletionRefusalIfNewer(orderId, T_NEW), 0, 'idempotent')
  }
})

test('[settle race] an event not newer than the refusal does not close it', { skip }, async (t) => {
  const c = await loadAll()
  const orderId = await makeOrder(c, t)
  await raise(c, orderId, T_MID)
  assert.equal(await c.resolveWcCompletionRefusalIfNewer(orderId, T_OLD), 0)
  assert.equal(await c.resolveWcCompletionRefusalIfNewer(orderId, T_MID), 0)
  assert.equal(await statusOf(c, orderId), 'QUARANTINED')
})
