import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { loadEnv } from './po-landed-fixtures'

/**
 * HELD AMEND LINKS DO NOT STARVE THE 25-LINK AMEND BATCH (real Postgres, the real updatableLinks query).
 *
 * A link whose amendment was applied header-only (a kit that is not a bundle in the warehouse yet: header digest recorded, pushedAt not stamped) stays due, so on
 * the old `ORDER BY updatedAt` it sat at the head of the batch and cost warehouse reads every sweep. Now it queues behind every non-held amendment and is not
 * re-selected until its backoff expires (unless the order changed since or the scope was marked dirty); once the backoff expires it is retried, which is how a
 * bundle that now exists is picked up.
 */

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const

test('30 held links + 1 normal due amendment: the normal one is in the first 25; held links back off, and a held link past its backoff or whose order changed is selected again', SKIP, async (t) => {
  loadEnv()
  const { db } = await import('@/lib/db')
  const { createPrismaWmsOrderPushPort, HELD_AMEND_BACKOFF_MS } = await import('@/lib/domain/wms/order-push-sweep')
  const tag = `ha${randomUUID().slice(0, 8)}`
  const connector = `test-held-amend-${tag}`
  const ids: string[] = []
  t.after(async () => { await db.salesOrder.deleteMany({ where: { id: { in: ids } } }) })
  const longAgo = new Date(Date.now() - 24 * 3600_000)
  const seed = async (suffix: string, opts: { updatedAt: Date; held: boolean; lastAttemptAt?: Date }) => {
    const id = `${tag}${suffix}`
    ids.push(id)
    await db.salesOrder.create({ data: { id, orderNumber: `IMSTEST-${id}`, status: 'PROCESSING', currency: 'GBP', subtotalForeign: 100, totalForeign: 100, subtotalBase: 100, totalBase: 100 } })
    // updatedAt is @updatedAt: pin it with a raw write after the create.
    await db.$executeRaw`UPDATE sales_orders SET "updatedAt" = ${opts.updatedAt} WHERE id = ${id}`
    const link = await db.wmsOrderPushLink.create({
      data: { orderId: id, connector, state: 'SYNCED', externalOrderId: `ext-${id}`, externalOrderNumber: 'MS-1', pushedAt: longAgo, lastAttemptAt: opts.lastAttemptAt ?? null, headerAppliedDigest: opts.held ? 'digest-1' : null },
    })
    return { id, linkId: link.id }
  }
  const port = createPrismaWmsOrderPushPort()
  // The held links' orders are OLDER than the normal one, so on the old ordering they filled the whole batch.
  const held: Array<{ id: string; linkId: string }> = []
  for (let i = 0; i < 30; i++) held.push(await seed(`h${i}`, { updatedAt: new Date(Date.now() - 3 * 3600_000 - i * 1000), held: true }))
  const normal = await seed('n', { updatedAt: new Date(Date.now() - 3600_000), held: false })

  const first = (await port.updatableLinks(connector, 25)).map((l) => l.id)
  assert.equal(first.length, 25)
  assert.ok(first.includes(normal.linkId), 'the normal amendment is in the first batch, ahead of the held links')
  assert.deepEqual((await port.updatableLinks(connector, 1)).map((l) => l.id), [normal.linkId], 'and it is selected first')

  // The sweep attempts each held link (it stamps lastAttemptAt; here as the sweep does) and the normal one advances (pushedAt past updatedAt).
  const attemptedAt = new Date()
  for (const h of held) await db.wmsOrderPushLink.update({ where: { id: h.linkId }, data: { lastAttemptAt: attemptedAt } })
  await db.wmsOrderPushLink.update({ where: { id: normal.linkId }, data: { pushedAt: new Date(), lastAttemptAt: attemptedAt } })
  assert.deepEqual(await port.updatableLinks(connector, 25), [], 'a held link is not re-read before its backoff expires')

  // Backoff expired: the held link is selected again (a bundle that now exists is picked up by this retry).
  await db.wmsOrderPushLink.update({ where: { id: held[3]!.linkId }, data: { lastAttemptAt: new Date(Date.now() - HELD_AMEND_BACKOFF_MS - 60_000) } })
  assert.deepEqual((await port.updatableLinks(connector, 25)).map((l) => l.id), [held[3]!.linkId])

  // An order change after the last attempt bypasses the backoff.
  await db.$executeRaw`UPDATE sales_orders SET "updatedAt" = ${new Date(Date.now() + 1000)} WHERE id = ${held[5]!.id}`
  assert.deepEqual((await port.updatableLinks(connector, 25)).map((l) => l.id).sort(), [held[3]!.linkId, held[5]!.linkId].sort())

  // Among held links the least recently attempted comes first.
  await db.wmsOrderPushLink.update({ where: { id: held[7]!.linkId }, data: { lastAttemptAt: new Date(Date.now() - HELD_AMEND_BACKOFF_MS - 3600_000) } })
  assert.deepEqual((await port.updatableLinks(connector, 1)).map((l) => l.id), [held[7]!.linkId])
})
