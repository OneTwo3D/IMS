/**
 * The count of waits on the purchase exchange rate is written by runs that nothing serialises (sweeper, re-check, approval). Two
 * overlapping waits must both count, and a wait must not be written on an event that another run has finished or moved on.
 */

import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

import { WMS_INBOUND_EVENT_PROCESSING_STATUS as STATUS } from '@/lib/domain/wms/inbound-event-status'

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })
mock.module('@/lib/domain/wms/mutation-audit', { namedExports: { recordWmsMutationEvent: async () => {} } })
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })

const SEEN = { processingStatus: STATUS.pending, processingAttempts: 0 }

async function seed() {
  const { db } = await import('@/lib/db')
  const tag = `FXWAIT-${randomUUID().replace(/-/g, '').toUpperCase()}`
  const warehouse = await db.warehouse.create({ data: { code: tag, name: tag, type: 'STANDARD' }, select: { id: true } })
  // Mapped, so a run reads the warehouse: that read is where the test holds it.
  const asn = await db.wmsAsnMap.create({
    data: {
      connector: 'mintsoft', // wms-connector-boundary-ok: a test fixture row, not a core flow branch
      externalAsnId: tag,
      sourceType: 'STOCK_TRANSFER',
      sourceId: tag,
      warehouseId: warehouse.id,
      status: 'OPEN',
    },
    select: { id: true },
  })
  const event = await db.wmsInboundReceiptEvent.create({
    data: {
      connector: 'mintsoft', // wms-connector-boundary-ok: a test fixture row, not a core flow branch
      externalEventId: `${tag}-evt`,
      externalAsnId: tag,
      payload: { asnId: tag },
    },
    select: { id: true },
  })
  return {
    db,
    eventId: event.id,
    row: () => db.wmsInboundReceiptEvent.findUniqueOrThrow({ where: { id: event.id } }),
    cleanup: async () => {
      await db.wmsInboundReceiptEvent.delete({ where: { id: event.id } })
      await db.wmsAsnMap.delete({ where: { id: asn.id } })
      await db.warehouse.delete({ where: { id: warehouse.id } })
    },
  }
}

/** A run that has read the event and is now waiting on the warehouse; `refuse` makes that read a transient exchange-rate refusal. */
async function startRun(eventId: string) {
  const { processBookedInEvent } = await import('@/lib/connectors/mintsoft/sync/booked-in-service')
  const { PurchaseFxRefusalError } = await import('@/lib/domain/purchasing/purchase-receipt-fx')
  let entered!: () => void
  let release!: () => void
  const reading = new Promise<void>((resolve) => { entered = resolve })
  const released = new Promise<void>((resolve) => { release = resolve })
  const done = processBookedInEvent(eventId, {
    fetchRemoteAsn: async () => {
      entered()
      await released
      throw new PurchaseFxRefusalError('no rate yet', { transient: true })
    },
  })
  await reading
  return { refuse: async () => { release(); return done } }
}

test('the count of waits on the purchase exchange rate is fenced', { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { recordFxWait } = await import('@/lib/connectors/mintsoft/sync/booked-in-service')

  await t.test('overlapping waits are each counted', async () => {
    const seeded = await seed()
    try {
      let waits!: Promise<Array<Awaited<ReturnType<typeof recordFxWait>>>>
      // The row lock holds every write back while each call has already read the same count.
      await seeded.db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM wms_inbound_receipt_events WHERE id = ${seeded.eventId} FOR UPDATE`
        waits = Promise.all([recordFxWait(seeded.eventId, SEEN), recordFxWait(seeded.eventId, SEEN), recordFxWait(seeded.eventId, SEEN)])
        for (let i = 0; ; i += 1) {
          const [{ blocked }] = await seeded.db.$queryRaw<Array<{ blocked: number }>>`
            SELECT count(*)::int AS blocked FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
          if (blocked >= 3) break
          assert.ok(i < 200, 'the three writes queue on the row lock')
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
      })
      assert.deepEqual((await waits).map((wait) => wait?.waits).sort(), [1, 2, 3])
      assert.equal((await seeded.row()).fxWaitCount, 3)
    } finally {
      await seeded.cleanup()
    }
  })

  await t.test('two runs that wait side by side are both counted and spend no attempt', async () => {
    const seeded = await seed()
    try {
      const first = await startRun(seeded.eventId)
      const second = await startRun(seeded.eventId)
      await first.refuse()
      await second.refuse()
      const row = await seeded.row()
      assert.equal(row.fxWaitCount, 2)
      assert.equal(row.processingAttempts, 0)
      assert.equal(row.processingStatus, STATUS.failedRetry)
    } finally {
      await seeded.cleanup()
    }
  })

  const moves = [
    { name: 'processed', data: { processedAt: new Date(), processingStatus: STATUS.processed } },
    { name: 'held for review', data: { processingStatus: STATUS.requiresReview, lastError: 'review' } },
    { name: 'counted as a failure', data: { processingStatus: STATUS.failedRetry, processingAttempts: 1 } },
    { name: 'dead-lettered', data: { processingStatus: STATUS.dead, processingAttempts: 8, deadLetteredAt: new Date() } },
    { name: 'discarded', data: { processingStatus: STATUS.discarded } },
  ]
  for (const move of moves) {
    await t.test(`a run that waits late writes nothing on an event ${move.name} meanwhile`, async () => {
      const seeded = await seed()
      try {
        const run = await startRun(seeded.eventId)
        await seeded.db.wmsInboundReceiptEvent.update({ where: { id: seeded.eventId }, data: move.data })
        const before = await seeded.row()
        assert.equal((await run.refuse()).status, 'failed')
        assert.deepEqual(await seeded.row(), before)
      } finally {
        await seeded.cleanup()
      }
    })
  }
})
