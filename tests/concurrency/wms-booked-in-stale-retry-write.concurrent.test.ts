/**
 * Nothing claims a booked-in event, so two runs can work one at once (sweeper, re-check, approval). A run that fails late must not
 * write its retry state over what happened to the row since it started. Each run below is held inside its warehouse read, which is
 * after its initial read of the event and before any of its writes, while the row moves.
 */

import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

import { WMS_LOGIN_REFUSED_PHRASE } from '@/lib/domain/wms/no-login-scope'
import { WMS_INBOUND_EVENT_PROCESSING_STATUS as STATUS } from '@/lib/domain/wms/inbound-event-status'

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })
mock.module('@/lib/domain/wms/mutation-audit', { namedExports: { recordWmsMutationEvent: async () => {} } })
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })

async function seed() {
  const { db } = await import('@/lib/db')
  const tag = `STALE-${randomUUID().replace(/-/g, '').toUpperCase()}`
  const warehouse = await db.warehouse.create({ data: { code: tag, name: tag, type: 'STANDARD' }, select: { id: true } })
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

/** A run that has read the event and is now waiting on the warehouse; `fail` makes that read throw. */
async function startRun(eventId: string, error: Error = new Error('warehouse read failed')) {
  const { processBookedInEvent } = await import('@/lib/connectors/mintsoft/sync/booked-in-service')
  let entered!: () => void
  let release!: () => void
  const reading = new Promise<void>((resolve) => { entered = resolve })
  const released = new Promise<void>((resolve) => { release = resolve })
  const done = processBookedInEvent(eventId, {
    fetchRemoteAsn: async () => {
      entered()
      await released
      throw error
    },
  })
  await reading
  return { fail: async () => { release(); return done } }
}

test('a booked-in run that fails late does not overwrite what happened to its event meanwhile', { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })

  await t.test('a failure still counts when nothing else touched the event, and the next run counts again', async () => {
    const seeded = await seed()
    try {
      assert.equal((await (await startRun(seeded.eventId)).fail()).status, 'failed')
      assert.equal((await seeded.row()).processingAttempts, 1)
      await (await startRun(seeded.eventId)).fail()
      const row = await seeded.row()
      assert.equal(row.processingAttempts, 2)
      assert.equal(row.processingStatus, STATUS.failedRetry)
    } finally {
      await seeded.cleanup()
    }
  })

  await t.test('two runs that fail side by side spend one attempt', async () => {
    const seeded = await seed()
    try {
      const first = await startRun(seeded.eventId, new Error('first'))
      const second = await startRun(seeded.eventId, new Error('second'))
      await first.fail()
      await second.fail()
      const row = await seeded.row()
      assert.equal(row.processingAttempts, 1)
      assert.equal(row.lastError, 'first')
    } finally {
      await seeded.cleanup()
    }
  })

  const moves = [
    { name: 'processed by another run', data: { processedAt: new Date(), processingStatus: STATUS.processed } },
    { name: 'held for review by another run', data: { processingStatus: STATUS.requiresReview, lastError: 'review' } },
    { name: 'dead-lettered by another run', data: { processingStatus: STATUS.dead, processingAttempts: 8, deadLetteredAt: new Date() } },
    { name: 'discarded by an operator', data: { processingStatus: STATUS.discarded } },
  ]
  const failures = [
    { name: 'a counted failure', error: new Error('warehouse read failed') },
    { name: 'a refused login', error: new Error(WMS_LOGIN_REFUSED_PHRASE) },
  ]
  for (const move of moves) {
    for (const failure of failures) {
      await t.test(`${failure.name} leaves an event ${move.name} as it is`, async () => {
        const seeded = await seed()
        try {
          const run = await startRun(seeded.eventId, failure.error)
          await seeded.db.wmsInboundReceiptEvent.update({ where: { id: seeded.eventId }, data: move.data })
          const before = await seeded.row()
          await run.fail()
          assert.deepEqual(await seeded.row(), before)
        } finally {
          await seeded.cleanup()
        }
      })
    }
  }
})
