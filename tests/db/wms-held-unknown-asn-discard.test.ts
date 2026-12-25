import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * DISCARDING A HELD UNKNOWN-ASN BOOKED-IN EVENT AGAINST A REAL DATABASE: the processing-status CHECK on wms_inbound_receipt_events must allow DISCARDED
 * (a mocked client cannot see a constraint), the discard is a compare-and-set from the held state only, it is refused once the ASN is mapped, and the
 * booked-in processor then treats the event as a duplicate. GATED on RUN_DB_RETENTION_TESTS (npm run test:db). Nothing reaches the network.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/wms-held-unknown-asn-discard.test.ts would have been skipped')
}

async function setup() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  const { HELD_UNKNOWN_ASN_MARKER } = await import('@/lib/domain/wms/inbound-event-status')
  const RUN = `hua${randomUUID().slice(0, 8)}`
  const eventIds: string[] = []
  const mapIds: string[] = []
  const warehouseIds: string[] = []
  const event = async (label: string, extra: Record<string, unknown> = {}) => {
    const row = await db.wmsInboundReceiptEvent.create({
      data: {
        connector: 'mintsoft', externalEventId: `${RUN}-${label}`, externalAsnId: `${RUN}-ASN-${label}`, payload: {},
        processingStatus: 'PENDING_RETRY', nextRetryAt: new Date(Date.now() + 3600_000), lastError: `${HELD_UNKNOWN_ASN_MARKER} ASN is not known`,
        ...extra,
      },
      select: { id: true },
    })
    eventIds.push(row.id)
    return row.id
  }
  const cleanup = async () => {
    await db.wmsAsnMap.deleteMany({ where: { id: { in: mapIds } } })
    await db.warehouse.deleteMany({ where: { id: { in: warehouseIds } } })
    await db.wmsInboundReceiptEvent.deleteMany({ where: { id: { in: eventIds } } })
  }
  return { db, RUN, event, mapIds, warehouseIds, cleanup }
}

test('the status CHECK allows DISCARDED and the discard closes a held event, which the processor then treats as a duplicate', { skip }, async (t) => {
  const { db, event, cleanup } = await setup()
  t.after(cleanup)
  const { discardHeldUnknownAsnEventRow } = await import('@/lib/domain/wms/held-unknown-asn-discard')
  const { processBookedInEvent } = await import('@/lib/connectors/mintsoft/sync/booked-in-service')
  const id = await event('a')
  const out = await discardHeldUnknownAsnEventRow(id)
  assert.equal(out.kind, 'discarded')
  const row = await db.wmsInboundReceiptEvent.findUniqueOrThrow({ where: { id } })
  assert.equal(row.processingStatus, 'DISCARDED')
  assert.equal(row.nextRetryAt, null)
  assert.equal(row.processedAt, null)
  const processed = await processBookedInEvent(id, { fetchRemoteAsn: async () => { throw new Error('must not be read') } } as never)
  assert.equal(processed.status, 'duplicate')
  assert.equal((await db.wmsInboundReceiptEvent.findUniqueOrThrow({ where: { id } })).processingStatus, 'DISCARDED', 'the processor wrote nothing')
  assert.equal((await discardHeldUnknownAsnEventRow(id)).kind, 'not_held', 'a second discard is refused')
})

test('only the held shape can be discarded, and the CHECK still refuses an unknown status', { skip }, async (t) => {
  const { db, event, cleanup } = await setup()
  t.after(cleanup)
  const { discardHeldUnknownAsnEventRow } = await import('@/lib/domain/wms/held-unknown-asn-discard')
  const dead = await event('dead', { processingStatus: 'DEAD', lastError: 'x' })
  const noMarker = await event('plain', { lastError: 'ASN not mapped yet' })
  assert.equal((await discardHeldUnknownAsnEventRow(dead)).kind, 'not_held')
  assert.equal((await discardHeldUnknownAsnEventRow(noMarker)).kind, 'not_held')
  await assert.rejects(db.wmsInboundReceiptEvent.update({ where: { id: dead }, data: { processingStatus: 'NOT_A_STATUS' } }), /check|constraint/i)
})

test('a discard is refused once the ASN is mapped', { skip }, async (t) => {
  const { db, RUN, event, mapIds, warehouseIds, cleanup } = await setup()
  t.after(cleanup)
  const { discardHeldUnknownAsnEventRow } = await import('@/lib/domain/wms/held-unknown-asn-discard')
  const id = await event('m')
  const warehouse = await db.warehouse.create({ data: { code: RUN.slice(0, 12), name: RUN }, select: { id: true } })
  warehouseIds.push(warehouse.id)
  const map = await db.wmsAsnMap.create({ data: { connector: 'mintsoft', externalAsnId: `${RUN}-ASN-m`, sourceType: 'PURCHASE_ORDER', sourceId: RUN, warehouseId: warehouse.id, status: 'OPEN' }, select: { id: true } })
  mapIds.push(map.id)
  assert.equal((await discardHeldUnknownAsnEventRow(id)).kind, 'asn_known')
  assert.equal((await db.wmsInboundReceiptEvent.findUniqueOrThrow({ where: { id } })).processingStatus, 'PENDING_RETRY')
})
