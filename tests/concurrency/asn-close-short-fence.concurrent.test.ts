import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'
import type { WmsAsnRef } from '@/lib/connectors/wms/types'
import { liveMintsoftBookedInAsnRef } from '@/tests/helpers/live-mintsoft-asn-ref'
import * as realBookedInJob from '@/lib/jobs/wms/process-mintsoft-booked-in-event'
import { remoteAsnFromDb } from '@/tests/helpers/remote-asn-from-db'

/**
 * The close-short fence against a booking that arrives while an ASN is being closed, on a real PostgreSQL:
 *   - the warehouse shows more booked in than IMS recorded -> the close is refused (and nothing is written);
 *   - the warehouse cannot be read -> the close is refused;
 *   - event INGESTION and closure serialise on the ASN header (an insert waits for a close in flight; a close waits for an insert in flight and then sees it);
 *   - a booking that still arrives for an ASN closed short is parked in Sync > Exceptions (REQUIRES_REVIEW), not applied and not dropped, and an
 *     operator's approval receives it.
 * No network: the warehouse read is a value handed to a mocked fetch.
 */

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const

const remoteBooked = new Map<string, number>()
let nonAdmin = false
let remoteMode: 'normal' | 'throw' | 'absent' | 'nolines' | 'unreadable' | 'dropped' = 'normal'

mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireRole: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireFreshPermission: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireAdmin: async () => {
      if (nonAdmin) throw new Error('Forbidden')
      return { user: { id: 'test-user', role: 'ADMIN' } }
    },
  },
})
mock.module('@/lib/jobs/wms/process-mintsoft-booked-in-event', {
  namedExports: {
    ...realBookedInJob,
    fetchMintsoftAsnStateForClose: async (externalAsnId: string) => {
      if (remoteMode === 'throw') throw new Error('Mintsoft unreachable')
      if (remoteMode === 'absent') return { kind: 'absent' as const }
      if (remoteMode === 'unreadable') return { kind: 'unreadable' as const }
      const ref = await remoteAsnFromDb(externalAsnId, remoteBooked)
      if (!ref) return { kind: 'absent' as const }
      if (remoteMode === 'nolines') return { kind: 'read' as const, asn: { ...ref, lines: [] }, itemsDropped: false }
      if (remoteMode === 'dropped') return { kind: 'read' as const, asn: { ...ref, lines: [] }, itemsDropped: true }
      return { kind: 'read' as const, asn: ref, itemsDropped: false }
    },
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

const UNIT_COST = 7

function uniqueTag(label: string): string {
  // Entropy first and never truncated: nothing that reads the tag limits its width.
  return `${randomUUID().replace(/-/g, '').toUpperCase()}FENCE${label}`.replace(/[^A-Z0-9]/g, '')
}

async function seed(label: string, qty: number, opts: { asnStatus?: 'OPEN' | 'PARTIALLY_BOOKED_IN'; received?: number } = {}) {
  const { db } = await import('@/lib/db')
  const tag = uniqueTag(label)
  const received = opts.received ?? 0
  const total = qty * UNIT_COST
  const product = await db.product.create({ data: { sku: tag, name: tag, type: 'SIMPLE', countryOfOrigin: 'CN' }, select: { id: true } })
  const warehouse = await db.warehouse.create({ data: { code: tag, name: `${tag} wh`, type: 'STANDARD' }, select: { id: true } })
  await db.stockLevel.create({ data: { productId: product.id, warehouseId: warehouse.id, quantity: String(received), reservedQty: '0' } })
  const supplier = await db.supplier.create({ data: { name: `${tag} supplier`, currency: 'GBP' }, select: { id: true } })
  const po = await db.purchaseOrder.create({
    data: {
      reference: tag, supplierId: supplier.id, status: received > 0 ? 'PARTIALLY_RECEIVED' : 'PO_SENT', currency: 'GBP', fxRateToBase: '1',
      subtotalForeign: total, subtotalBase: total, totalForeign: total, totalBase: total, destinationWarehouseId: warehouse.id,
      lines: { create: [{
        productId: product.id, qty: `${qty}.0000`, qtyReceived: `${received}.0000`,
        unitCostForeign: `${UNIT_COST}.000000`, unitCostBase: `${UNIT_COST}.000000`, landedUnitCostBase: `${UNIT_COST}.000000`,
        totalForeign: total, totalBase: total,
      }] },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  const asn = await db.wmsAsnMap.create({
    data: {
      connector: 'mintsoft', // wms-connector-boundary-ok: a test fixture row, not a core flow branch
      externalAsnId: tag, sourceType: 'PURCHASE_ORDER', sourceId: po.id, warehouseId: warehouse.id,
      status: opts.asnStatus ?? 'OPEN',
      lines: { create: [{
        externalAsnLineId: `${tag}-1`, sourceType: 'PURCHASE_ORDER_LINE', sourceLineId: po.lines[0]!.id,
        productId: product.id, sku: tag, expectedQty: `${qty}.0000`,
        lastProcessedReceivedQty: `${received}.0000`, qtyAccountedViaReceipt: `${received}.0000`,
      }] },
    },
    select: { id: true, lines: { select: { id: true, externalAsnLineId: true } } },
  })
  if (received > 0) {
    await db.costLayer.create({
      data: { productId: product.id, warehouseId: warehouse.id, receivedQty: `${received}.000000`, remainingQty: `${received}.000000`, unitCostBase: `${UNIT_COST}.000000`, poLineId: po.lines[0]!.id, isOpeningStock: false },
    })
  }
  return { tag, qty, productId: product.id, warehouseId: warehouse.id, poId: po.id, poLineId: po.lines[0]!.id, asnMapId: asn.id, externalAsnLineId: asn.lines[0]!.externalAsnLineId }
}


const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function pending<T>(promise: Promise<T>, ms = 400): Promise<boolean> {
  const settled = Symbol('settled')
  const winner = await Promise.race([promise.then(() => settled, () => settled), sleep(ms).then(() => 'timeout' as const)])
  return winner === 'timeout'
}

async function partialAsn(label: string) {
  remoteMode = 'normal'
  return seed(label, 10, { asnStatus: 'PARTIALLY_BOOKED_IN', received: 6 })
}

test('close short is refused when the warehouse shows more booked in than IMS has recorded', SKIP, async () => {
  loadEnv()
  const { db } = await import('@/lib/db')
  const { closeMintsoftAsnShort } = await import('@/app/actions/mintsoft-sync')
  const s = await partialAsn('AHEAD')
  remoteBooked.set(s.tag, 8)

  const refused = await closeMintsoftAsnShort(s.tag, 'supplier will not send the rest')
  assert.equal(refused.success, false)
  assert.match(String(refused.error), /more booked in/)
  assert.match(String(refused.error), /warehouse 8, IMS 6/)
  assert.equal((await db.wmsAsnMap.findUniqueOrThrow({ where: { id: s.asnMapId } })).closedAt, null)
  assert.equal(await db.activityLog.count({ where: { entityId: s.poId, action: 'mintsoft_asn_closed_short' } }), 0)

  remoteBooked.set(s.tag, 6)
  const closed = await closeMintsoftAsnShort(s.tag, 'supplier will not send the rest')
  assert.equal(closed.success, true, JSON.stringify(closed))
})

test('close short is refused when the warehouse cannot be read', SKIP, async () => {
  loadEnv()
  const { db } = await import('@/lib/db')
  const { closeMintsoftAsnShort } = await import('@/app/actions/mintsoft-sync')
  const s = await partialAsn('UNREAD')
  remoteMode = 'throw'
  try {
    const refused = await closeMintsoftAsnShort(s.tag, 'supplier will not send the rest')
    assert.equal(refused.success, false)
    assert.match(String(refused.error), /could not be read/)
  } finally {
    remoteMode = 'normal'
  }
  assert.equal((await db.wmsAsnMap.findUniqueOrThrow({ where: { id: s.asnMapId } })).closedAt, null)
})

test('event ingestion waits for a close in flight, and lands on the closed ASN', SKIP, async () => {
  loadEnv()
  const { db } = await import('@/lib/db')
  const { createMintsoftWebhookEventRepository } = await import('@/lib/jobs/wms/process-mintsoft-booked-in-event')
  const { lockPurchaseOrders, lockWmsAsnMaps } = await import('@/lib/domain/wms/transfer-asn-lock-order')
  const s = await partialAsn('INGEST')
  const repository = createMintsoftWebhookEventRepository()

  let ingest: Promise<{ id: string }> | null = null
  await db.$transaction(async (tx) => {
    await lockPurchaseOrders(tx, [s.poId])
    await lockWmsAsnMaps(tx, [s.asnMapId]) // the close holds the header FOR UPDATE
    ingest = repository.createEvent({ externalEventId: `${s.tag}-late`, externalAsnId: s.tag, payload: { asnId: s.tag } })
    assert.equal(await pending(ingest), true, 'the insert must wait for the close, not slip in under it')
    await tx.wmsAsnMap.update({ where: { id: s.asnMapId }, data: { closedAt: new Date() } })
  })
  const created = await ingest!
  const row = await db.wmsInboundReceiptEvent.findUniqueOrThrow({ where: { id: created.id } })
  assert.equal(row.processingStatus, 'PENDING')
})

test('a close waits for an event insert in flight and then refuses on it', SKIP, async () => {
  loadEnv()
  const { db } = await import('@/lib/db')
  const { closeAsnShort } = await import('@/lib/domain/wms/asn-close-short')
  const s = await partialAsn('CLOSEWAIT')
  const remote = await remoteAsnFromDb(s.tag)

  let close: Promise<unknown> | null = null
  // The ingestion transaction exactly as the repository runs it: header FOR SHARE, then the insert, held open.
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM wms_asn_maps WHERE connector = 'mintsoft' AND "externalAsnId" = ${s.tag} FOR SHARE`
    await tx.wmsInboundReceiptEvent.create({ data: { connector: 'mintsoft', externalEventId: `${s.tag}-inflight`, externalAsnId: s.tag, payload: { asnId: s.tag } } })
    close = db.$transaction((ctx) => closeAsnShort(ctx, { connector: 'mintsoft', externalAsnId: s.tag, now: new Date(), remote: { kind: 'read', asn: remote! } }))
    assert.equal(await pending(close), true, 'the close must wait for the insert in flight')
  })
  const result = (await close!) as { kind: string; error?: string }
  assert.equal(result.kind, 'refused')
  assert.match(String(result.error), /not yet processed/)
  assert.equal((await db.wmsAsnMap.findUniqueOrThrow({ where: { id: s.asnMapId } })).closedAt, null)
})

test('a booking that arrives after the ASN was closed short is parked for review, not dropped, and approval receives it', SKIP, async () => {
  loadEnv()
  const { db } = await import('@/lib/db')
  const { closeMintsoftAsnShort } = await import('@/app/actions/mintsoft-sync')
  const { processBookedInEvent } = await import('@/lib/connectors/mintsoft/sync/booked-in-service')
  const s = await partialAsn('LATE')
  remoteBooked.set(s.tag, 6)
  const closed = await closeMintsoftAsnShort(s.tag, 'supplier will not send the rest')
  assert.equal(closed.success, true, JSON.stringify(closed))

  const event = await db.wmsInboundReceiptEvent.create({
    data: { connector: 'mintsoft', externalEventId: `${s.tag}-after`, externalAsnId: s.tag, payload: { asnId: s.tag } },
    select: { id: true },
  })
  const fetchRemoteAsn = async () => {
    const remote = liveMintsoftBookedInAsnRef({
      externalAsnId: s.tag, externalLineId: s.externalAsnLineId, sourceLineId: s.poLineId, sku: s.tag, expectedQty: s.qty, bookedQty: 8,
    })
    return { ...remote, status: 'PARTIALLYBOOKED', raw: null }
  }

  const parked = await processBookedInEvent(event.id, { fetchRemoteAsn })
  assert.equal(parked.status, 'requires_review', JSON.stringify(parked))
  const row = await db.wmsInboundReceiptEvent.findUniqueOrThrow({ where: { id: event.id } })
  assert.equal(row.processingStatus, 'REQUIRES_REVIEW')
  assert.equal(row.processedAt, null)
  assert.match(String(row.lastError), /closed short/)
  assert.equal(await db.purchaseReceipt.count({ where: { poId: s.poId } }), 0, 'nothing is applied silently')
  const level = await db.stockLevel.findUniqueOrThrow({ where: { productId_warehouseId: { productId: s.productId, warehouseId: s.warehouseId } } })
  assert.equal(Number(level.quantity), 6)

  // Recoverable: the operator approves it from Sync > Exceptions and the 2 units are received.
  const approved = await processBookedInEvent(event.id, { fetchRemoteAsn, approveReview: true })
  assert.equal(approved.status, 'processed', JSON.stringify(approved))
  const after = await db.stockLevel.findUniqueOrThrow({ where: { productId_warehouseId: { productId: s.productId, warehouseId: s.warehouseId } } })
  assert.equal(Number(after.quantity), 8)
})

test('a warehouse ASN that no longer exists is refused with a way out, and an administrator can close short anyway', SKIP, async () => {
  loadEnv()
  const { db } = await import('@/lib/db')
  const { closeMintsoftAsnShort } = await import('@/app/actions/mintsoft-sync')
  for (const mode of ['absent', 'nolines'] as const) {
    const s = await partialAsn(mode === 'absent' ? 'GONE' : 'NOITEM')
    remoteMode = mode
    try {
      const refused = await closeMintsoftAsnShort(s.tag, 'the warehouse deleted the ASN')
      assert.equal(refused.success, false)
      assert.equal(refused.warehouseAsnGone, true, JSON.stringify(refused))
      assert.match(String(refused.error), /administrator can close it short anyway/)
      assert.doesNotMatch(String(refused.error), /try again/i)
      assert.equal((await db.wmsAsnMap.findUniqueOrThrow({ where: { id: s.asnMapId } })).closedAt, null)

      const forced = await closeMintsoftAsnShort(s.tag, 'the warehouse deleted the ASN', { warehouseAsnGone: true })
      assert.equal(forced.success, true, JSON.stringify(forced))
      assert.notEqual((await db.wmsAsnMap.findUniqueOrThrow({ where: { id: s.asnMapId } })).closedAt, null)
      const log = await db.activityLog.findFirstOrThrow({ where: { entityId: s.poId, action: 'mintsoft_asn_closed_short' } })
      assert.match(log.description, /administrator override/)
    } finally {
      remoteMode = 'normal'
    }
  }
})

test('the override never skips a readable quantity that is ahead of IMS', SKIP, async () => {
  loadEnv()
  const { closeMintsoftAsnShort } = await import('@/app/actions/mintsoft-sync')
  const s = await partialAsn('OVRAHEAD')
  remoteBooked.set(s.tag, 9)
  const refused = await closeMintsoftAsnShort(s.tag, 'forcing it', { warehouseAsnGone: true })
  assert.equal(refused.success, false)
  assert.match(String(refused.error), /more booked in/)
})

test('an event is still inserted when the ASN header lock outlasts the ingestion wait', SKIP, async () => {
  loadEnv()
  const { db } = await import('@/lib/db')
  const { createMintsoftWebhookEventRepository } = await import('@/lib/jobs/wms/process-mintsoft-booked-in-event')
  const { lockPurchaseOrders, lockWmsAsnMaps } = await import('@/lib/domain/wms/transfer-asn-lock-order')
  const s = await partialAsn('TIMEOUT')
  const repository = createMintsoftWebhookEventRepository({ lockWaitMs: 300 })
  let created: { id: string } | null = null
  await db.$transaction(async (tx) => {
    await lockPurchaseOrders(tx, [s.poId])
    await lockWmsAsnMaps(tx, [s.asnMapId])
    created = await repository.createEvent({ externalEventId: `${s.tag}-slow`, externalAsnId: s.tag, payload: { asnId: s.tag } })
    // Inserted WITHOUT the lock, while the close still holds it.
    assert.ok(created?.id)
  })
  const row = await db.wmsInboundReceiptEvent.findUniqueOrThrow({ where: { id: created!.id } })
  assert.equal(row.processingStatus, 'PENDING')
})

test('a late booking on a transfer ASN that was closed is not parked as a short close', SKIP, async () => {
  loadEnv()
  const { db } = await import('@/lib/db')
  const { processBookedInEvent } = await import('@/lib/connectors/mintsoft/sync/booked-in-service')
  const s = await partialAsn('XFER')
  await db.wmsAsnMap.update({ where: { id: s.asnMapId }, data: { closedAt: new Date(), sourceType: 'STOCK_TRANSFER' } })
  const event = await db.wmsInboundReceiptEvent.create({
    data: { connector: 'mintsoft', externalEventId: `${s.tag}-x`, externalAsnId: s.tag, payload: { asnId: s.tag } },
    select: { id: true },
  })
  await processBookedInEvent(event.id, {
    fetchRemoteAsn: async () => ({ ...liveMintsoftBookedInAsnRef({ externalAsnId: s.tag, externalLineId: s.externalAsnLineId, sourceLineId: s.poLineId, sku: s.tag, expectedQty: s.qty, bookedQty: 8 }), status: 'PARTIALLYBOOKED', raw: null }),
  })
  const row = await db.wmsInboundReceiptEvent.findUniqueOrThrow({ where: { id: event.id } })
  assert.doesNotMatch(String(row.lastError), /closed short/)
})

test('a reply IMS cannot read, or an item it dropped, is unreadable: no override offered, and a non-admin gets an inline error', SKIP, async () => {
  loadEnv()
  const { db } = await import('@/lib/db')
  const { closeMintsoftAsnShort } = await import('@/app/actions/mintsoft-sync')
  for (const mode of ['unreadable', 'dropped'] as const) {
    const s = await partialAsn(mode === 'unreadable' ? 'UNRD' : 'DROP')
    remoteMode = mode
    try {
      const refused = await closeMintsoftAsnShort(s.tag, 'cannot read it')
      assert.equal(refused.success, false)
      assert.notEqual(refused.warehouseAsnGone, true, 'no override is offered for something that may still hold bookings')
      assert.doesNotMatch(String(refused.error), /no longer/)
      const forced = await closeMintsoftAsnShort(s.tag, 'cannot read it', { warehouseAsnGone: true })
      assert.equal(forced.success, false, 'the override does not apply to an unreadable reply')
      assert.equal((await db.wmsAsnMap.findUniqueOrThrow({ where: { id: s.asnMapId } })).closedAt, null)
    } finally {
      remoteMode = 'normal'
    }
  }

  const g = await partialAsn('NONADM')
  remoteMode = 'absent'
  nonAdmin = true
  try {
    const result = await closeMintsoftAsnShort(g.tag, 'not an admin', { warehouseAsnGone: true })
    assert.equal(result.success, false)
    assert.match(String(result.error), /Forbidden/)
  } finally {
    nonAdmin = false
    remoteMode = 'normal'
  }
})
