import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * Alignment must not credit an ASN that was never created at the warehouse.
 *
 * A `wms_asn_maps` row left `CREATE_PENDING` by a failed or never-attempted push is a local reservation:
 * no request was made, so Mintsoft has no such ASN and a rise in its stock cannot be that ASN arriving. The
 * candidate query used to select on `closedAt IS NULL` alone, so the placeholder was a live candidate and
 * got `qtyAccountedViaSnapshot` credited against it.
 *
 * The boundary, proved here row by row: a never-claimed CREATE_PENDING is refused; the same row once it
 * HAS been claimed (`remoteCreateAttemptedAt` set — the creator demotes a stale in-flight claim back to
 * CREATE_PENDING while the warehouse may hold the ASN) and CREATE_IN_FLIGHT stay candidates; an OPEN ASN is
 * the control that proves the refusal is about the status and not about the fixture.
 *
 * Needs a real PostgreSQL.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'

mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {}, logActivityInTransaction: async () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })
mock.module('@/lib/domain/wms/mutation-audit', {
  namedExports: { recordWmsMutationEvent: async () => {} },
})
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })
mock.module('@/lib/fulfillment/backorder-allocator', {
  namedExports: { allocateBackordersForProducts: async () => ({}) },
})
mock.module('@/lib/fulfillment/overallocation-rebalancer', {
  namedExports: { releaseOverallocations: async () => ({}) },
})

function loadEnv() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is required when RUN_DB_CONCURRENCY_TESTS=1')
  }
}

const LINE_QTY = 10

type AsnShape = { status: 'CREATE_PENDING' | 'CREATE_IN_FLIGHT' | 'OPEN'; remoteCreateAttemptedAt: Date | null }

/** A dispatched (IN_TRANSIT) transfer with one ASN at the destination in the given create state. */
async function seed(label: string, asnShape: AsnShape) {
  const { db } = await import('@/lib/db')
  const uid = `${Date.now().toString(36)}${Math.floor(Math.random() * 1_679_616).toString(36).padStart(4, '0')}`.toUpperCase()
  const tag = `UNCR-${label}-${process.pid}-${uid}`
  const product = await db.product.create({
    data: { sku: tag, name: `uncreated asn ${label}`, type: 'SIMPLE', countryOfOrigin: 'CN' },
    select: { id: true },
  })
  const source = await db.warehouse.create({ data: { code: `UC${uid}S`, name: `${tag} source`, type: 'STANDARD' }, select: { id: true } })
  const destination = await db.warehouse.create({
    data: { code: `UC${uid}D`, name: `${tag} dest`, type: 'STANDARD' },
    select: { id: true, code: true, name: true },
  })
  const sourceLayer = await db.costLayer.create({
    data: { productId: product.id, warehouseId: source.id, receivedQty: `${LINE_QTY}.000000`, remainingQty: '0.000000', unitCostBase: 5 },
    select: { id: true },
  })
  const transfer = await db.stockTransfer.create({
    data: {
      reference: tag,
      fromWarehouseId: source.id,
      toWarehouseId: destination.id,
      status: 'IN_TRANSIT',
      dispatchedAt: new Date(),
      lines: {
        create: [{
          productId: product.id,
          sku: tag,
          productName: tag,
          qty: `${LINE_QTY}.0000`,
          qtyReceived: '0.0000',
          costLayerSnapshot: [{ costLayerId: sourceLayer.id, qty: `${LINE_QTY}.000000`, unitCostBase: '5.000000' }],
        }],
      },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  const asn = await db.wmsAsnMap.create({
    data: {
      connector: 'mintsoft', // wms-connector-boundary-ok: a test fixture row, not a core flow branch
      externalAsnId: tag,
      sourceType: 'STOCK_TRANSFER',
      sourceId: transfer.id,
      warehouseId: destination.id,
      status: asnShape.status,
      remoteCreateAttemptedAt: asnShape.remoteCreateAttemptedAt,
      lines: {
        create: [{
          externalAsnLineId: `${tag}-1`,
          sourceType: 'STOCK_TRANSFER_LINE',
          sourceLineId: transfer.lines[0]!.id,
          productId: product.id,
          sku: tag,
          expectedQty: `${LINE_QTY}.0000`,
        }],
      },
    },
    select: { lines: { select: { id: true } } },
  })
  const binding = {
    id: `binding-${tag}`,
    connector: 'mintsoft', // wms-connector-boundary-ok: a test fixture value, not a core flow branch
    active: true,
    externalWarehouseId: '1',
    stockSyncMode: 'ALIGN_TO_WMS' as const,
    syncFrequencyMinutes: 60,
    discrepancyThresholds: null,
    reportRecipients: [],
    alignmentConfirmedAt: new Date(),
    alignDownReasonId: null,
    warehouseId: destination.id,
    lastStockSyncAt: null,
    connection: { active: true },
    warehouse: destination,
  }
  return { db, product, binding, tag, asnLineMapId: asn.lines[0]!.id }
}

async function alignUp(binding: unknown, productId: string, sku: string) {
  const { applyMintsoftAlignmentForProduct } = await import('@/lib/connectors/mintsoft/sync/stock-sync')
  return applyMintsoftAlignmentForProduct({
    binding: binding as never,
    jobId: `uncreated-asn-${Date.now()}`,
    productId,
    sku,
    delta: LINE_QTY,
    imsQty: 0,
    dryRun: false,
  })
}

async function creditOf(db: Awaited<ReturnType<typeof seed>>['db'], id: string) {
  const row = await db.wmsAsnLineMap.findUniqueOrThrow({ where: { id }, select: { qtyAccountedViaSnapshot: true } })
  return Number(row.qtyAccountedViaSnapshot)
}

test(
  'a never-claimed CREATE_PENDING ASN is not an alignment candidate: nothing is credited against it',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async () => {
    loadEnv()
    const { db, product, binding, tag, asnLineMapId } = await seed('pending', { status: 'CREATE_PENDING', remoteCreateAttemptedAt: null })
    const aligned = await alignUp(binding, product.id, tag)
    assert.equal(aligned.applied, false, `a placeholder must not absorb a delta, got ${JSON.stringify(aligned)}`)
    assert.match(aligned.reason, /No open ASN line is available/)
    assert.equal(await creditOf(db, asnLineMapId), 0, 'no credit was booked against the never-created ASN')
  },
)

test(
  'control: the same ASN as OPEN IS credited, so the refusal above is about the create state',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async () => {
    loadEnv()
    const { db, product, binding, tag, asnLineMapId } = await seed('open', { status: 'OPEN', remoteCreateAttemptedAt: null })
    const aligned = await alignUp(binding, product.id, tag)
    assert.equal(aligned.applied, true, `an OPEN ASN absorbs the delta, got ${JSON.stringify(aligned)}`)
    assert.equal(await creditOf(db, asnLineMapId), LINE_QTY)
  },
)

test(
  'a CREATE_PENDING ASN that was claimed before, and a CREATE_IN_FLIGHT one, stay candidates (the warehouse may hold them)',
  { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' },
  async () => {
    loadEnv()
    for (const [label, status] of [['claimed', 'CREATE_PENDING'], ['inflight', 'CREATE_IN_FLIGHT']] as const) {
      const { db, product, binding, tag, asnLineMapId } = await seed(label, { status, remoteCreateAttemptedAt: new Date() })
      const aligned = await alignUp(binding, product.id, tag)
      assert.equal(aligned.applied, true, `${status} (claimed) stays a candidate, got ${JSON.stringify(aligned)}`)
      assert.equal(await creditOf(db, asnLineMapId), LINE_QTY, label)
    }
  },
)
