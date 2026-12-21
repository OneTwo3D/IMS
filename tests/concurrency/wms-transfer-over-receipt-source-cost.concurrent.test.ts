import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

import { normalizeMintsoftAsnFetchByIdResult } from '@/lib/connectors/mintsoft/api/client'
import { liveAsnBody, liveAsnItem } from '@/tests/fixtures/mintsoft-live-asn-bodies'
import { WMS_INBOUND_EVENT_PROCESSING_STATUS } from '@/lib/domain/wms/inbound-event-status'

/**
 * An APPROVED over-receipt on a TRANSFER ASN is costed from the SOURCE warehouse's FIFO layers (oldest first), or refused.
 * Every quantity and cost below is an input of this test, not a value read back from the code under test.
 * Nothing here talks to Mintsoft: the remote body is a live-shaped fixture.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' }

mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })
mock.module('@/lib/domain/wms/mutation-audit', { namedExports: { recordWmsMutationEvent: async () => {} } })
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })

function loadEnv() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_CONCURRENCY_TESTS=1')
}

const EXPECTED_QTY = 12
const DISPATCH_UNIT_COST = 4
const EXCESS_QTY = 5
/** Source layers still on hand after the dispatch: oldest first. 3 @ 2.00 then 10 @ 5.00. */
const OLD_LAYER = { qty: 3, unitCost: 2 }
const NEW_LAYER = { qty: 10, unitCost: 5 }

async function seed(label: string, sourceLayers: Array<{ qty: number; unitCost: number }>, opts: { destFirst?: boolean; destStock?: number; splitRows?: boolean } = {}) {
  const { db } = await import('@/lib/db')
  const uid = `${Date.now().toString(36)}${Math.floor(Math.random() * 1_679_616).toString(36).padStart(4, '0')}`.toUpperCase()
  const tag = `TOR-${label}-${process.pid}-${uid}`
  const makeSource = () => db.warehouse.create({ data: { code: `TS${uid}`.slice(0, 12), name: `${tag} source`, type: 'STANDARD' }, select: { id: true, code: true } })
  const makeDestination = () => db.warehouse.create({ data: { code: `TD${uid}`.slice(0, 12), name: `${tag} dest`, type: 'STANDARD' }, select: { id: true, code: true } })
  let source: Awaited<ReturnType<typeof makeSource>>
  let destination: Awaited<ReturnType<typeof makeDestination>>
  if (opts.destFirst) {
    // cuids sort by creation time: the destination row then sorts BEFORE the source row in `ORDER BY productId, warehouseId`.
    destination = await makeDestination()
    await new Promise((resolve) => setTimeout(resolve, 5))
    source = await makeSource()
    assert.ok(destination.id < source.id, 'PRECONDITION: the destination must sort before the source')
  } else {
    source = await makeSource()
    destination = await makeDestination()
  }
  const product = await db.product.create({
    data: { sku: `${tag}-P1`, name: `transfer over-receipt ${label}`, type: 'SIMPLE', countryOfOrigin: 'CN' },
    select: { id: true, sku: true },
  })

  // The layer the (already done) dispatch consumed: fully consumed, snapshotted on the transfer line.
  const dispatched = await db.costLayer.create({
    data: { productId: product.id, warehouseId: source.id, receivedQty: `${EXPECTED_QTY}.000000`, remainingQty: '0.000000', unitCostBase: DISPATCH_UNIT_COST, receivedAt: new Date('2026-01-01T00:00:00Z') },
    select: { id: true },
  })
  let day = 2
  let onHand = 0
  for (const layer of sourceLayers) {
    await db.costLayer.create({
      data: { productId: product.id, warehouseId: source.id, receivedQty: `${layer.qty}.000000`, remainingQty: `${layer.qty}.000000`, unitCostBase: layer.unitCost, receivedAt: new Date(`2026-01-0${day}T00:00:00Z`) },
    })
    day += 1
    onHand += layer.qty
  }
  await db.stockLevel.create({ data: { productId: product.id, warehouseId: source.id, quantity: onHand, reservedQty: 0 } })
  if (opts.destStock !== undefined) await db.stockLevel.create({ data: { productId: product.id, warehouseId: destination.id, quantity: opts.destStock, reservedQty: 0 } })

  const transfer = await db.stockTransfer.create({
    data: {
      reference: tag,
      fromWarehouseId: source.id,
      toWarehouseId: destination.id,
      status: 'IN_TRANSIT',
      dispatchedAt: new Date(),
      lines: {
        create: [{
          productId: product.id, sku: product.sku, productName: tag,
          qty: `${EXPECTED_QTY}.0000`, qtyReceived: '0.0000',
          costLayerSnapshot: [{ costLayerId: dispatched.id, qty: `${EXPECTED_QTY}.000000`, unitCostBase: `${DISPATCH_UNIT_COST}.000000` }] as never,
        }],
      },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  const transferLineId = transfer.lines[0]!.id
  const asn = await db.wmsAsnMap.create({
    data: {
      connector: 'mintsoft', // wms-connector-boundary-ok: a test fixture row, not a core flow branch
      externalAsnId: tag,
      sourceType: 'STOCK_TRANSFER',
      sourceId: transfer.id,
      warehouseId: destination.id,
      status: 'OPEN',
      lines: {
        create: opts.splitRows
          // The line's units sit on TWO ASN rows (8 + 4): a book-in beyond row A's 8 can be units still in transit on row B.
          ? [
            { externalAsnLineId: '61001', sourceType: 'STOCK_TRANSFER_LINE', sourceLineId: transferLineId, productId: product.id, sku: product.sku, expectedQty: '8.0000' },
            { externalAsnLineId: '61002', sourceType: 'STOCK_TRANSFER_LINE', sourceLineId: transferLineId, productId: product.id, sku: product.sku, expectedQty: '4.0000' },
          ]
          : [{ externalAsnLineId: '61001', sourceType: 'STOCK_TRANSFER_LINE', sourceLineId: transferLineId, productId: product.id, sku: product.sku, expectedQty: `${EXPECTED_QTY}.0000` }],
      },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  const event = await db.wmsInboundReceiptEvent.create({
    data: { connector: 'mintsoft', externalEventId: `${tag}-evt`, externalAsnId: tag, payload: { asnId: tag } }, // wms-connector-boundary-ok: test fixture row
    select: { id: true },
  })
  return { db, tag, source, destination, product, transfer, transferLineId, asn, asnLineMapId: asn.lines[0]!.id, event }
}

function remote(seeded: Awaited<ReturnType<typeof seed>>, booked: number, split = false) {
  const body = liveAsnBody({
    poReference: seeded.tag,
    items: split
      ? [
        liveAsnItem({ id: 61001, sourceLineId: seeded.transferLineId, sku: seeded.product.sku, expected: 8, booked, received: booked }),
        liveAsnItem({ id: 61002, sourceLineId: seeded.transferLineId, sku: seeded.product.sku, expected: 4, booked: 0, received: 0 }),
      ]
      : [liveAsnItem({ id: 61001, sourceLineId: seeded.transferLineId, sku: seeded.product.sku, expected: EXPECTED_QTY, booked, received: booked })],
  })
  const normalized = normalizeMintsoftAsnFetchByIdResult(seeded.tag, { status: 200, data: body })
  assert.ok(normalized, 'PRECONDITION: the live-shaped ASN body must normalize')
  return normalized
}

/** The approval's options: it names the review it approves (`reviewDetails.generatedAt`), as the route's caller reads it from GET. */
async function approveOpts(
  seeded: Awaited<ReturnType<typeof seed>>,
  eventId: string,
  fetchRemoteAsn: () => Promise<ReturnType<typeof remote>>,
) {
  const row = await seeded.db.wmsInboundReceiptEvent.findUniqueOrThrow({ where: { id: eventId }, select: { reviewDetails: true } })
  const generatedAt = (row.reviewDetails as { generatedAt?: string } | null)?.generatedAt
  return { fetchRemoteAsn, approveReview: true as const, ...(generatedAt ? { reviewedGeneratedAt: generatedAt } : {}) }
}

async function state(seeded: Awaited<ReturnType<typeof seed>>) {
  const { db, product, source, destination } = seeded
  const level = async (warehouseId: string) => Number((await db.stockLevel.findUnique({ where: { productId_warehouseId: { productId: product.id, warehouseId } }, select: { quantity: true } }))?.quantity ?? 0)
  const layers = async (warehouseId: string) => db.costLayer.findMany({ where: { productId: product.id, warehouseId }, orderBy: { createdSeq: 'asc' }, select: { receivedQty: true, remainingQty: true, unitCostBase: true } })
  const movements = await db.stockMovement.findMany({ where: { productId: product.id }, select: { type: true, qty: true, totalValueBase: true, fromWarehouseId: true, toWarehouseId: true } })
  return { sourceQty: await level(source.id), destQty: await level(destination.id), sourceLayers: await layers(source.id), destLayers: await layers(destination.id), movements }
}

const sumValue = (rows: Array<{ remainingQty?: unknown; receivedQty: unknown; unitCostBase: unknown }>) =>
  rows.reduce((sum, row) => sum + Number(row.receivedQty) * Number(row.unitCostBase), 0)

test('approved transfer over-receipt: the excess is consumed from the source FIFO layers (spanning two) and received at that cost', SKIP, async () => {
  loadEnv()
  const seeded = await seed('ok', [OLD_LAYER, NEW_LAYER])
  const { processBookedInEvent } = await import('@/lib/connectors/mintsoft/sync/booked-in-service')
  const fetchRemoteAsn = async () => remote(seeded, EXPECTED_QTY + EXCESS_QTY)

  // Unapproved: held for review, nothing written.
  const held = await processBookedInEvent(seeded.event.id, { fetchRemoteAsn })
  assert.equal(held.status, 'requires_review', JSON.stringify(held))
  const heldState = await state(seeded)
  assert.equal(heldState.destQty, 0)
  assert.equal(heldState.sourceQty, OLD_LAYER.qty + NEW_LAYER.qty)
  assert.equal(heldState.movements.length, 0)

  const approved = await processBookedInEvent(seeded.event.id, await approveOpts(seeded, seeded.event.id, fetchRemoteAsn))
  assert.equal(approved.status, 'processed', JSON.stringify(approved))
  const after = await state(seeded)

  assert.equal(after.sourceQty, OLD_LAYER.qty + NEW_LAYER.qty - EXCESS_QTY, 'source on hand drops by the excess')
  assert.equal(after.destQty, EXPECTED_QTY + EXCESS_QTY, 'destination gets expected + excess')
  // Source FIFO: oldest layer (3 @ 2) fully consumed, then 2 of the newer (@ 5).
  assert.deepEqual(after.sourceLayers.map((l) => [Number(l.receivedQty), Number(l.remainingQty)]).slice(1), [[3, 0], [10, 8]])
  const excessCost = OLD_LAYER.qty * OLD_LAYER.unitCost + (EXCESS_QTY - OLD_LAYER.qty) * NEW_LAYER.unitCost // 16
  // Destination layers: 12 @ 4 from the dispatch snapshot + 3 @ 2 + 2 @ 5 from the source layers; every unit backed.
  assert.equal(after.destLayers.reduce((s, l) => s + Number(l.receivedQty), 0), EXPECTED_QTY + EXCESS_QTY)
  assert.equal(sumValue(after.destLayers), EXPECTED_QTY * DISPATCH_UNIT_COST + excessCost)
  assert.deepEqual(
    after.destLayers.map((l) => [Number(l.receivedQty), Number(l.unitCostBase)]).sort((a, b) => a[1]! - b[1]!),
    [[3, 2], [12, 4], [2, 5]].sort((a, b) => a[1]! - b[1]!),
  )
  // Valuation balances: the excess OUT value equals the excess IN value.
  const outs = after.movements.filter((m) => m.type === 'TRANSFER_OUT')
  const overIns = after.movements.filter((m) => m.type === 'TRANSFER_IN' && Number(m.qty) === EXCESS_QTY)
  assert.equal(outs.length, 1)
  assert.equal(overIns.length, 1)
  assert.equal(Number(outs[0]!.totalValueBase), excessCost)
  assert.equal(Number(overIns[0]!.totalValueBase), excessCost)

  const line = await seeded.db.stockTransferLine.findUniqueOrThrow({ where: { id: seeded.transferLineId }, select: { qtyReceived: true } })
  assert.equal(Number(line.qtyReceived), EXPECTED_QTY)
  const asnLine = await seeded.db.wmsAsnLineMap.findUniqueOrThrow({ where: { id: seeded.asnLineMapId }, select: { lastProcessedReceivedQty: true } })
  assert.equal(Number(asnLine.lastProcessedReceivedQty), EXPECTED_QTY + EXCESS_QTY)
  const transfer = await seeded.db.stockTransfer.findUniqueOrThrow({ where: { id: seeded.transfer.id }, select: { status: true } })
  assert.equal(transfer.status, 'RECEIVED')

  // A replay of the same booked quantity adds nothing.
  const again = await processBookedInEvent((await seeded.db.wmsInboundReceiptEvent.create({
    data: { connector: 'mintsoft', externalEventId: `${seeded.tag}-evt2`, externalAsnId: seeded.tag, payload: { asnId: seeded.tag } }, // wms-connector-boundary-ok: test fixture row
    select: { id: true },
  })).id, { fetchRemoteAsn })
  assert.equal(again.status, 'processed', JSON.stringify(again))
  const replay = await state(seeded)
  assert.equal(replay.destQty, EXPECTED_QTY + EXCESS_QTY)
  assert.equal(replay.sourceQty, after.sourceQty)
})

test('approved transfer over-receipt: a source that cannot cover the excess refuses the approval and writes nothing', SKIP, async () => {
  loadEnv()
  // Only 3 units on hand at the source; the excess is 5.
  const seeded = await seed('short', [OLD_LAYER])
  const { processBookedInEvent } = await import('@/lib/connectors/mintsoft/sync/booked-in-service')
  const fetchRemoteAsn = async () => remote(seeded, EXPECTED_QTY + EXCESS_QTY)

  await processBookedInEvent(seeded.event.id, { fetchRemoteAsn })
  const refused = await processBookedInEvent(seeded.event.id, await approveOpts(seeded, seeded.event.id, fetchRemoteAsn))
  assert.equal(refused.status, 'requires_review', JSON.stringify(refused))
  const after = await state(seeded)
  assert.equal(after.sourceQty, OLD_LAYER.qty, 'source untouched, never negative')
  assert.equal(after.destQty, 0, 'not even the expected quantity is booked: the whole approval is refused')
  assert.equal(after.movements.length, 0)
  const row = await seeded.db.wmsInboundReceiptEvent.findUniqueOrThrow({ where: { id: seeded.event.id }, select: { processingStatus: true, lastError: true } })
  assert.equal(row.processingStatus, WMS_INBOUND_EVENT_PROCESSING_STATUS.requiresReview)
  assert.match(row.lastError ?? '', /cannot be approved, nothing was booked/)
  assert.match(row.lastError ?? '', /5 unit\(s\) over the expected quantity/)
  const asnLine = await seeded.db.wmsAsnLineMap.findUniqueOrThrow({ where: { id: seeded.asnLineMapId }, select: { lastProcessedReceivedQty: true } })
  assert.equal(Number(asnLine.lastProcessedReceivedQty), 0)
})

test('a transfer delivered at the expected quantity is unchanged (source untouched)', SKIP, async () => {
  loadEnv()
  const seeded = await seed('exact', [OLD_LAYER, NEW_LAYER])
  const { processBookedInEvent } = await import('@/lib/connectors/mintsoft/sync/booked-in-service')
  const done = await processBookedInEvent(seeded.event.id, { fetchRemoteAsn: async () => remote(seeded, EXPECTED_QTY) })
  assert.equal(done.status, 'processed', JSON.stringify(done))
  const after = await state(seeded)
  assert.equal(after.sourceQty, OLD_LAYER.qty + NEW_LAYER.qty)
  assert.equal(after.destQty, EXPECTED_QTY)
  assert.equal(after.movements.filter((m) => m.type === 'TRANSFER_OUT').length, 0)
})

test('two concurrent approvals of the same event, and a concurrent second event, book the excess exactly once', SKIP, async () => {
  loadEnv()
  const seeded = await seed('race', [OLD_LAYER, NEW_LAYER])
  const { processBookedInEvent } = await import('@/lib/connectors/mintsoft/sync/booked-in-service')
  const fetchRemoteAsn = async () => remote(seeded, EXPECTED_QTY + EXCESS_QTY)
  await processBookedInEvent(seeded.event.id, { fetchRemoteAsn })
  const second = await seeded.db.wmsInboundReceiptEvent.create({
    data: { connector: 'mintsoft', externalEventId: `${seeded.tag}-evt-b`, externalAsnId: seeded.tag, payload: { asnId: seeded.tag } }, // wms-connector-boundary-ok: test fixture row
    select: { id: true },
  })

  const results = await Promise.allSettled([
    processBookedInEvent(seeded.event.id, await approveOpts(seeded, seeded.event.id, fetchRemoteAsn)),
    processBookedInEvent(seeded.event.id, await approveOpts(seeded, seeded.event.id, fetchRemoteAsn)),
    processBookedInEvent(second.id, await approveOpts(seeded, second.id, fetchRemoteAsn)),
  ])
  for (const r of results) assert.equal(r.status, 'fulfilled', JSON.stringify(r))

  const after = await state(seeded)
  assert.equal(after.sourceQty, OLD_LAYER.qty + NEW_LAYER.qty - EXCESS_QTY, 'the source is debited once')
  assert.equal(after.destQty, EXPECTED_QTY + EXCESS_QTY, 'the destination is credited once')
  assert.equal(after.movements.filter((m) => m.type === 'TRANSFER_OUT').length, 1)
  assert.equal(after.movements.filter((m) => m.type === 'TRANSFER_IN' && Number(m.qty) === EXCESS_QTY).length, 1)
  assert.equal(after.destLayers.reduce((s, l) => s + Number(l.receivedQty), 0), EXPECTED_QTY + EXCESS_QTY)
  const asnLine = await seeded.db.wmsAsnLineMap.findUniqueOrThrow({ where: { id: seeded.asnLineMapId }, select: { lastProcessedReceivedQty: true } })
  assert.equal(Number(asnLine.lastProcessedReceivedQty), EXPECTED_QTY + EXCESS_QTY)
})

test('a further excess on a later event books only the difference, costed from the next source layer units', SKIP, async () => {
  loadEnv()
  const seeded = await seed('grow', [OLD_LAYER, NEW_LAYER])
  const { processBookedInEvent } = await import('@/lib/connectors/mintsoft/sync/booked-in-service')
  await processBookedInEvent(seeded.event.id, { fetchRemoteAsn: async () => remote(seeded, EXPECTED_QTY + EXCESS_QTY) })
  await processBookedInEvent(seeded.event.id, await approveOpts(seeded, seeded.event.id, async () => remote(seeded, EXPECTED_QTY + EXCESS_QTY)))
  const later = await seeded.db.wmsInboundReceiptEvent.create({
    data: { connector: 'mintsoft', externalEventId: `${seeded.tag}-evt-later`, externalAsnId: seeded.tag, payload: { asnId: seeded.tag } }, // wms-connector-boundary-ok: test fixture row
    select: { id: true },
  })
  const more = async () => remote(seeded, EXPECTED_QTY + EXCESS_QTY + 2)
  const held = await processBookedInEvent(later.id, { fetchRemoteAsn: more })
  assert.equal(held.status, 'requires_review', JSON.stringify(held))
  const done = await processBookedInEvent(later.id, await approveOpts(seeded, later.id, more))
  assert.equal(done.status, 'processed', JSON.stringify(done))
  const after = await state(seeded)
  assert.equal(after.sourceQty, OLD_LAYER.qty + NEW_LAYER.qty - EXCESS_QTY - 2)
  assert.equal(after.destQty, EXPECTED_QTY + EXCESS_QTY + 2)
  assert.equal(after.movements.filter((m) => m.type === 'TRANSFER_OUT').length, 2)
  const lastOut = after.movements.filter((m) => m.type === 'TRANSFER_OUT').map((m) => Number(m.totalValueBase)).sort((a, b) => a - b)
  assert.deepEqual(lastOut, [2 * NEW_LAYER.unitCost, OLD_LAYER.qty * OLD_LAYER.unitCost + 2 * NEW_LAYER.unitCost])
})

test('stock reserved at the source is not available to the excess: the approval is refused', SKIP, async () => {
  loadEnv()
  const seeded = await seed('reserved', [OLD_LAYER, NEW_LAYER])
  const { processBookedInEvent } = await import('@/lib/connectors/mintsoft/sync/booked-in-service')
  const fetchRemoteAsn = async () => remote(seeded, EXPECTED_QTY + EXCESS_QTY)
  await seeded.db.stockLevel.update({
    where: { productId_warehouseId: { productId: seeded.product.id, warehouseId: seeded.source.id } },
    data: { reservedQty: OLD_LAYER.qty + NEW_LAYER.qty - 2 },
  })
  await processBookedInEvent(seeded.event.id, { fetchRemoteAsn })
  const refused = await processBookedInEvent(seeded.event.id, await approveOpts(seeded, seeded.event.id, fetchRemoteAsn))
  assert.equal(refused.status, 'requires_review', JSON.stringify(refused))
  assert.ok(refused.status === 'requires_review' && refused.refusalReasons?.some((r) => /over the expected quantity, but .* has only/.test(r)), JSON.stringify(refused))
  const after = await state(seeded)
  assert.equal(after.sourceQty, OLD_LAYER.qty + NEW_LAYER.qty)
  assert.equal(after.destQty, 0)
  assert.equal(after.movements.length, 0)
})

test('the warehouse booked MORE since the review: the approval is refused with a fresh review, then approves the new figure', SKIP, async () => {
  loadEnv()
  const seeded = await seed('drift', [OLD_LAYER, NEW_LAYER])
  const { processBookedInEvent } = await import('@/lib/connectors/mintsoft/sync/booked-in-service')
  await processBookedInEvent(seeded.event.id, { fetchRemoteAsn: async () => remote(seeded, EXPECTED_QTY + EXCESS_QTY) }) // reviewed at +5
  const moreNow = async () => remote(seeded, EXPECTED_QTY + EXCESS_QTY + 2)
  const refused = await processBookedInEvent(seeded.event.id, await approveOpts(seeded, seeded.event.id, moreNow))
  assert.equal(refused.status, 'requires_review', JSON.stringify(refused))
  assert.ok(refused.status === 'requires_review' && refused.refusalReasons?.some((r) => /more than the 5 that was reviewed/.test(r)), JSON.stringify(refused))
  let after = await state(seeded)
  assert.equal(after.sourceQty, OLD_LAYER.qty + NEW_LAYER.qty, 'the source is not drained by more than the operator saw')
  assert.equal(after.destQty, 0)
  assert.equal(after.movements.length, 0)
  const row = await seeded.db.wmsInboundReceiptEvent.findUniqueOrThrow({ where: { id: seeded.event.id }, select: { reviewDetails: true, lastError: true } })
  assert.match(row.lastError ?? '', /more than the 5 that was reviewed/)
  assert.equal(((row.reviewDetails as { lines: Array<{ currentRemoteReceivedQty: number }> }).lines[0]!).currentRemoteReceivedQty, EXPECTED_QTY + EXCESS_QTY + 2, 'the review now shows the new figure')

  const approved = await processBookedInEvent(seeded.event.id, await approveOpts(seeded, seeded.event.id, moreNow))
  assert.equal(approved.status, 'processed', JSON.stringify(approved))
  after = await state(seeded)
  assert.equal(after.sourceQty, OLD_LAYER.qty + NEW_LAYER.qty - EXCESS_QTY - 2)
  assert.equal(after.destQty, EXPECTED_QTY + EXCESS_QTY + 2)
})

test('units of the same transfer line still in transit on another ASN row: the excess is not charged to the source (refused)', SKIP, async () => {
  loadEnv()
  const seeded = await seed('transit', [OLD_LAYER, NEW_LAYER], { splitRows: true })
  const { processBookedInEvent } = await import('@/lib/connectors/mintsoft/sync/booked-in-service')
  // Row A expects 8 and the warehouse books 11 on it; row B (4 units, dispatched, still in transit) has nothing booked.
  const fetchRemoteAsn = async () => remote(seeded, 11, true)
  const held = await processBookedInEvent(seeded.event.id, { fetchRemoteAsn })
  assert.equal(held.status, 'requires_review', JSON.stringify(held))
  const refused = await processBookedInEvent(seeded.event.id, await approveOpts(seeded, seeded.event.id, fetchRemoteAsn))
  assert.equal(refused.status, 'requires_review', JSON.stringify(refused))
  assert.ok(refused.status === 'requires_review' && refused.refusalReasons?.some((r) => /not yet landed once this booking is in/.test(r)), JSON.stringify(refused))
  const after = await state(seeded)
  assert.equal(after.sourceQty, OLD_LAYER.qty + NEW_LAYER.qty, 'the source is not charged for units that already left it')
  assert.equal(after.destQty, 0)
  assert.equal(after.movements.length, 0)
})

test('an approval does not deadlock with a two-warehouse locker that is part-way through taking its rows', SKIP, async () => {
  loadEnv()
  // The destination row EXISTS and sorts BEFORE the source row. A locker that holds the destination row and then reaches for the
  // source (the `ORDER BY productId, warehouseId` walk) used to meet an approval that already held the source row and wanted the
  // destination one: a cycle. The approval now takes both rows in one sorted statement, so it waits for the locker instead.
  const seeded = await seed('lockorder', [OLD_LAYER, NEW_LAYER], { destFirst: true, destStock: 1 })
  const { processBookedInEvent } = await import('@/lib/connectors/mintsoft/sync/booked-in-service')
  const { db } = seeded
  const fetchRemoteAsn = async () => remote(seeded, EXPECTED_QTY + EXCESS_QTY)
  await processBookedInEvent(seeded.event.id, { fetchRemoteAsn })

  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  let destinationHeld!: () => void
  const held = new Promise<void>((resolve) => { destinationHeld = resolve })
  const locker = db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "stock_levels" WHERE "productId" = ${seeded.product.id} AND "warehouseId" = ${seeded.destination.id} FOR UPDATE`
    destinationHeld()
    await gate
    await tx.$queryRaw`SELECT id FROM "stock_levels" WHERE "productId" = ${seeded.product.id} AND "warehouseId" = ${seeded.source.id} FOR UPDATE`
  }, { timeout: 30_000, maxWait: 30_000 })
  await held
  const approval = processBookedInEvent(seeded.event.id, await approveOpts(seeded, seeded.event.id, fetchRemoteAsn))
  await new Promise((resolve) => setTimeout(resolve, 700)) // the approval is now queued behind the locker's destination row
  release()
  const [lockerResult, approvalResult] = await Promise.allSettled([locker, approval])
  assert.equal(lockerResult.status, 'fulfilled', `the locker was the deadlock victim: ${JSON.stringify(lockerResult)}`)
  assert.equal(approvalResult.status, 'fulfilled', `the approval failed (deadlock?): ${approvalResult.status === 'rejected' ? String(approvalResult.reason) : ''}`)
  assert.equal(approvalResult.status === 'fulfilled' && approvalResult.value.status, 'processed', JSON.stringify(approvalResult))
  const after = await state(seeded)
  assert.equal(after.sourceQty, OLD_LAYER.qty + NEW_LAYER.qty - EXCESS_QTY)
  assert.equal(after.destQty, 1 + EXPECTED_QTY + EXCESS_QTY)
})

test('row A already credited by the dispatch snapshot, warehouse books 11 on it, row B (4) still in transit: refused (snapshot credit is not counted twice)', SKIP, async () => {
  loadEnv()
  const seeded = await seed('snapcredit', [OLD_LAYER, NEW_LAYER], { splitRows: true })
  const { processBookedInEvent } = await import('@/lib/connectors/mintsoft/sync/booked-in-service')
  // Stock-sync alignment credited row A's 8 units from the snapshot: landed on the line is 8, row B's 4 are still outstanding.
  await seeded.db.wmsAsnLineMap.updateMany({ where: { asnMapId: seeded.asn.id, externalAsnLineId: '61001' }, data: { qtyAccountedViaSnapshot: '8.0000' } })
  const fetchRemoteAsn = async () => remote(seeded, 11, true)
  const held = await processBookedInEvent(seeded.event.id, { fetchRemoteAsn })
  assert.equal(held.status, 'requires_review', JSON.stringify(held))
  const refused = await processBookedInEvent(seeded.event.id, await approveOpts(seeded, seeded.event.id, fetchRemoteAsn))
  assert.equal(refused.status, 'requires_review', JSON.stringify(refused))
  assert.ok(refused.status === 'requires_review' && refused.refusalReasons?.some((r) => /4 unit\(s\) of this transfer line are not yet landed once this booking is in/.test(r)), JSON.stringify(refused))
  const after = await state(seeded)
  assert.equal(after.sourceQty, OLD_LAYER.qty + NEW_LAYER.qty, 'the source is not charged for units still in transit')
  assert.equal(after.movements.filter((m) => m.type === 'TRANSFER_OUT').length, 0)
})

test('an approval that does not name the review, or names a superseded one, is refused with a fresh review (a recheck overwrote reviewDetails)', SKIP, async () => {
  loadEnv()
  const seeded = await seed('token', [OLD_LAYER, NEW_LAYER])
  const { processBookedInEvent } = await import('@/lib/connectors/mintsoft/sync/booked-in-service')
  const fetchRemoteAsn = async () => remote(seeded, EXPECTED_QTY + EXCESS_QTY)
  await processBookedInEvent(seeded.event.id, { fetchRemoteAsn })
  const shown = await approveOpts(seeded, seeded.event.id, fetchRemoteAsn) // the review the operator opened (+5)

  // No token at all.
  const blind = await processBookedInEvent(seeded.event.id, { fetchRemoteAsn, approveReview: true })
  assert.equal(blind.status, 'requires_review', JSON.stringify(blind))
  assert.ok(blind.status === 'requires_review' && blind.refusalReasons?.some((r) => /did not name the review/.test(r)), JSON.stringify(blind))

  // A recheck re-drives the event in review (warehouse now shows +7) and overwrites reviewDetails; the operator approves the page they loaded.
  await processBookedInEvent(seeded.event.id, { fetchRemoteAsn: async () => remote(seeded, EXPECTED_QTY + EXCESS_QTY + 2) })
  const stale = await processBookedInEvent(seeded.event.id, { ...shown, fetchRemoteAsn: async () => remote(seeded, EXPECTED_QTY + EXCESS_QTY + 2) })
  assert.equal(stale.status, 'requires_review', JSON.stringify(stale))
  assert.ok(stale.status === 'requires_review' && stale.refusalReasons?.some((r) => /review changed since the approval was prepared/.test(r)), JSON.stringify(stale))
  const after = await state(seeded)
  assert.equal(after.sourceQty, OLD_LAYER.qty + NEW_LAYER.qty)
  assert.equal(after.movements.length, 0)

  // Approving the CURRENT review books the figure it shows.
  const current = async () => remote(seeded, EXPECTED_QTY + EXCESS_QTY + 2)
  const approved = await processBookedInEvent(seeded.event.id, await approveOpts(seeded, seeded.event.id, current))
  assert.equal(approved.status, 'processed', JSON.stringify(approved))
  assert.equal((await state(seeded)).sourceQty, OLD_LAYER.qty + NEW_LAYER.qty - EXCESS_QTY - 2)
})
