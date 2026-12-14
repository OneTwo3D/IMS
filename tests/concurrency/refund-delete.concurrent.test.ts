import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * o3d-ngmt.22 — deleting a refund recorded in error, against a real Postgres.
 *
 * Offline: the delete only writes PENDING sync-log / outbox rows; no connector is called (and tests/no-outbound-network.cjs would throw
 * if one were). Gated behind RUN_DB_CONCURRENCY_TESTS=1.
 */

const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'

mock.module('@/lib/auth/server', {
  namedExports: { requirePermission: async () => ({ user: { id: 'user-1', role: 'ADMIN' } }), requireAuth: async () => ({ user: { id: 'user-1', role: 'ADMIN' } }) },
})

async function openRig() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const [{ Prisma, PrismaClient }, { PrismaPg }, refundService, deleteService, { db: appDb }, alloc, custody] = await Promise.all([
    import('@/app/generated/prisma/client'),
    import('@prisma/adapter-pg'),
    import('@/lib/domain/sales/refund-service'),
    import('@/lib/domain/sales/refund-delete-service'),
    import('@/lib/db'),
    import('@/lib/domain/sales/allocation-service'),
    import('@/lib/domain/accounting/money-attempt-provenance'),
  ])
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL!, max: 6 }) })
  // Phase 2 for a void the ledger has confirmed: the delete re-run with the confirmation (o3d-2gv2g LOW-12 removed the service's own wrapper,
  // which had no production caller; the worker runs voidCreditNoteThenCompleteRefundDeletion).
  const completeAfterVoid = async (client: Parameters<typeof deleteService.deleteSalesOrderRefund>[0], input: { refundId: string; voidSyncLogId: string; actorUserId: string | null; reason: string | null }) => {
    const result = await deleteService.deleteSalesOrderRefund(client, { refundId: input.refundId, actorUserId: input.actorUserId, reason: input.reason, voidConfirmed: { syncLogId: input.voidSyncLogId } })
    return result.success ? { ok: true as const } : { ok: false as const, error: result.error }
  }
  return { Prisma, db, appDb, createSalesOrderRefund: refundService.createSalesOrderRefund, deleteSalesOrderRefund: deleteService.deleteSalesOrderRefund, evaluateRefundDeletion: deleteService.evaluateRefundDeletion, completeAfterVoid, lockSalesOrder: alloc.lockSalesOrder, custody: custody.stampingCustodyOnCreate }
}
type Rig = Awaited<ReturnType<typeof openRig>>

const SETTINGS: Array<[string, string]> = [
  ['plugin_xero_enabled', 'true'],
  ['xero_sync_enabled', 'true'],
  ['xero_sync_credit_note', 'submitted'],
  ['xero_sync_cogs_reversal', 'submitted'],
]

type World = { suffix: string; productId: string; mainId: string; returnsId: string; orderId: string; lineId: string; prefix: string; cleanup: () => Promise<void> }

/** A shipped order of 2 x GBP 100 whose units cost 45, with a returns warehouse. */
async function buildWorld(rig: Rig, opts: { orderOver?: Record<string, unknown> } = {}): Promise<World> {
  const { Prisma, db } = rig
  const D = (v: string) => new Prisma.Decimal(v)
  const suffix = randomUUID().replace(/-/g, '').slice(0, 10)
  for (const [key, value] of SETTINGS) await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  const product = await db.product.create({ data: { sku: `RD-${suffix}`, name: 'rd', type: 'SIMPLE' }, select: { id: true } })
  const main = await db.warehouse.create({ data: { code: `RM${suffix.slice(0, 8)}`, name: 'rd main' }, select: { id: true } })
  const returns = await db.warehouse.create({ data: { code: `RR${suffix.slice(0, 8)}`, name: 'rd returns' }, select: { id: true } })
  const layer = await db.costLayer.create({ data: { productId: product.id, warehouseId: main.id, receivedQty: D('2'), remainingQty: D('0'), unitCostBase: D('45') }, select: { id: true } })
  const snapshot = [{ costLayerId: layer.id, qty: '2', unitCostBase: '45' }]
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `RD-${suffix.slice(0, 8)}`, status: 'SHIPPED', currency: 'GBP', fxRateToBase: D('1'),
      subtotalForeign: D('200'), totalForeign: D('200'), subtotalBase: D('200'), taxBase: D('0'), totalBase: D('200'), paidAt: new Date(),
      lines: { create: [{ productId: product.id, description: 'rd', qty: D('2'), unitPriceForeign: D('100'), unitPriceBase: D('100'), taxForeign: D('0'), taxBase: D('0'), totalForeign: D('200'), totalBase: D('200') }] },
      ...(opts.orderOver ?? {}),
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  const lineId = order.lines[0].id
  await db.shipment.create({
    data: { orderId: order.id, warehouseId: main.id, status: 'SHIPPED', shippedAt: new Date(), cogsBatchAmount: D('90'), lines: { create: [{ lineId, productId: product.id, qty: D('2'), costLayerSnapshot: snapshot }] } },
  })
  await db.stockLevel.create({ data: { productId: product.id, warehouseId: main.id, quantity: D('0'), reservedQty: D('0') } })
  const world: World = {
    suffix, productId: product.id, mainId: main.id, returnsId: returns.id, orderId: order.id, lineId, prefix: `RD${suffix.slice(0, 6)}-`,
    cleanup: async () => {
      const oid = order.id
      const refundIds = (await db.salesOrderRefund.findMany({ where: { orderId: oid }, select: { id: true } })).map((r) => r.id)
      const allRefundIds = [...refundIds, ...(await db.salesOrderRefundDeletion.findMany({ where: { orderId: oid }, select: { refundId: true } })).map((r) => r.refundId)]
      await db.accountingSyncLog.deleteMany({ where: { OR: [{ referenceId: { in: allRefundIds } }, { referenceId: oid }] } }).catch(() => {})
      await db.accountingEvent.deleteMany({ where: { sourceEntityId: { in: allRefundIds } } }).catch(() => {})
      await db.integrationOutbox.deleteMany({ where: { OR: [{ payloadJson: { path: ['orderId'], equals: oid } }, { payloadJson: { path: ['accountingSyncLogId'], string_contains: '' } }] } }).catch(() => {})
      await db.cogsSubledgerMovement.deleteMany({ where: { sourceRef: { in: allRefundIds } } }).catch(() => {})
      await db.activityLog.deleteMany({ where: { entityId: oid } }).catch(() => {})
      await db.wmsOperatorTask.deleteMany({ where: { orderId: oid } }).catch(() => {})
      await db.payment.deleteMany({ where: { orderId: oid } }).catch(() => {})
      await db.salesOrderRefundDeletion.deleteMany({ where: { orderId: oid } }).catch(() => {})
      await db.salesOrderInvoiceDocument.deleteMany({ where: { orderId: oid } }).catch(() => {})
      await db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId: oid } } }).catch(() => {})
      await db.salesOrderRefund.deleteMany({ where: { orderId: oid } }).catch(() => {})
      await db.shipmentLine.deleteMany({ where: { shipment: { orderId: oid } } }).catch(() => {})
      await db.shipment.deleteMany({ where: { orderId: oid } }).catch(() => {})
      const extra = (world as unknown as { extraOrder?: string }).extraOrder
      if (extra) { await db.orderAllocation.deleteMany({ where: { orderId: extra } }).catch(() => {}); await db.salesOrderLine.deleteMany({ where: { orderId: extra } }).catch(() => {}); await db.salesOrder.delete({ where: { id: extra } }).catch(() => {}) }
      await db.orderAllocation.deleteMany({ where: { orderId: oid } }).catch(() => {})
      await db.salesOrderLine.deleteMany({ where: { orderId: oid } }).catch(() => {})
      await db.salesOrder.delete({ where: { id: oid } }).catch(() => {})
      await db.stockMovement.deleteMany({ where: { productId: product.id } }).catch(() => {})
      await db.costLayerSourceLine.deleteMany({ where: { costLayer: { productId: product.id } } }).catch(() => {})
      await db.costLayer.deleteMany({ where: { productId: product.id } }).catch(() => {})
      await db.stockLevel.deleteMany({ where: { productId: product.id } }).catch(() => {})
      await db.warehouse.deleteMany({ where: { id: { in: [main.id, returns.id] } } }).catch(() => {})
      await db.product.delete({ where: { id: product.id } }).catch(() => {})
      await db.setting.deleteMany({ where: { key: { in: ['refund_delete_enabled', 'xero_books_lock_date'] } } }).catch(() => {})
    },
  }
  return world
}

async function recordRefund(rig: Rig, w: World, qty = 1) {
  const refund = await rig.createSalesOrderRefund(rig.db, {
    orderId: w.orderId,
    lines: [{ lineId: w.lineId, productId: w.productId, description: 'rd', qty, totalBase: 100 * qty }],
    reason: 'Customer return', returnWarehouseId: w.returnsId, creditNotePrefix: w.prefix,
  })
  assert.equal(refund.success, true, `refund (${refund.success ? '' : refund.error})`)
  return refund.success ? refund.createdRefund.id : ''
}

/** What the hand-off after a refund would have queued, written directly: a credit note posted in the ledger and a COGS reversal not yet sent. */
async function seedPostedCreditNote(rig: Rig, refundId: string, over: { status?: 'SYNCED' | 'PENDING' | 'FAILED' | 'PROCESSING'; id?: string | null; date?: string } = {}) {
  const { db } = rig
  const refund = await db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { creditNoteNumber: true } })
  const status = over.status ?? 'SYNCED'
  const ledgerId = over.id === undefined ? 'LEDGER-CN-1' : over.id
  const row = await db.accountingSyncLog.create({
    data: { type: 'CREDIT_NOTE', status, referenceType: 'SalesOrderRefund', referenceId: refundId, externalTransactionId: ledgerId, payload: { date: over.date ?? new Date().toISOString().slice(0, 10), creditNoteNumber: refund.creditNoteNumber }, ...rig.custody() },
    select: { id: true },
  })
  if (status === 'SYNCED' && ledgerId) await db.salesOrderRefund.update({ where: { id: refundId }, data: { accountingCreditNoteId: ledgerId, accountingCreditNoteConnector: 'xero' } })
  return row.id
}

async function seedCogsReversal(rig: Rig, refundId: string, status: 'PENDING' | 'SYNCED' = 'PENDING') {
  const { db } = rig
  const today = new Date().toISOString().slice(0, 10)
  const row = await db.accountingSyncLog.create({
    data: {
      type: 'COGS_REVERSAL', status, referenceType: 'SalesOrderRefund', referenceId: refundId, externalTransactionId: status === 'SYNCED' ? 'LEDGER-J-1' : null,
      payload: { date: today, _cogsReversalBase: 45, lines: [{ accountCode: '1200', description: 'COGS reversal', debit: 45 }, { accountCode: '5000', description: 'COGS reversal', credit: 45 }] }, ...rig.custody(),
    },
    select: { id: true },
  })
  await db.cogsSubledgerMovement.create({ data: { sourceType: 'REFUND_REVERSAL', sourceRef: refundId, idempotencyKey: `sales-order-refund:${refundId}:cogs-reversal`, baseDelta: '-45', journalDate: new Date(`${today}T00:00:00.000Z`) } })
  return row.id
}

const enable = (rig: Rig) => rig.db.setting.upsert({ where: { key: 'refund_delete_enabled' }, create: { key: 'refund_delete_enabled', value: 'true' }, update: { value: 'true' } })
const subledgerNet = async (rig: Rig, refundId: string) => (await rig.db.cogsSubledgerMovement.findMany({ where: { sourceRef: refundId } })).reduce((s, r) => s + Number(r.baseDelta), 0)

test('an eligible IMS refund is deleted: stock, layers, the COGS sub-ledger and the order status net back; the credit note void is queued, nothing is sent', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    await enable(rig)
    const refundId = await recordRefund(rig, w)
    const stockBefore = await rig.db.stockLevel.findUniqueOrThrow({ where: { productId_warehouseId: { productId: w.productId, warehouseId: w.returnsId } } })
    assert.equal(Number(stockBefore.quantity), 1, 'the refund returned one unit')
    const layers = await rig.db.costLayer.findMany({ where: { productId: w.productId, warehouseId: w.returnsId } })
    assert.equal(layers.length, 1)
    assert.ok(layers[0].returnMovementId, 'the return layer is tagged with the movement that created it')
    const cnSync = await seedPostedCreditNote(rig, refundId)
    const cogsSync = await seedCogsReversal(rig, refundId)
    assert.equal(await subledgerNet(rig, refundId), -45)
    // The "Refund in WooCommerce" task an IMS refund on a storefront order raises (the person is told to pay the customer back in the shop).
    const shopTask = await rig.db.wmsOperatorTask.create({ data: { connector: 'woocommerce', orderId: w.orderId, externalOrderId: refundId, reason: 'SHOP_REFUND_DUE', queryText: 'Please refund', contentHash: `h-${refundId}` }, select: { id: true } })

    // The owed-posting record an adopting refund raised (a manual margin reclass for a refund that adopted an already restocked arrival).
    const owed = await rig.db.accountingPostingRefusal.create({ data: { type: 'INVENTORY_ADJUSTMENT', referenceType: 'SalesOrderRefund', referenceId: refundId, scope: 'adoption-reclass', kind: 'refund_adoption_reclass_journal', reason: 'refused', committed: 'c', remedy: 'r' }, select: { id: true } })
    const verdict = await rig.evaluateRefundDeletion(rig.db, refundId)
    assert.deepEqual(verdict.refusals, [], 'eligible')

    // PHASE 1: a posted credit note only queues the void. Nothing else changes until the ledger confirms it.
    const first = await rig.deleteSalesOrderRefund(rig.db, { refundId, actorUserId: null, reason: 'entered twice' })
    assert.ok(first.success && first.pending && first.voidQueued)
    assert.equal(await rig.db.salesOrderRefund.count({ where: { id: refundId } }), 1, 'the refund is untouched while the void is pending')
    assert.equal(Number((await rig.db.stockLevel.findUniqueOrThrow({ where: { productId_warehouseId: { productId: w.productId, warehouseId: w.returnsId } } })).quantity), 1)
    assert.equal((await rig.db.accountingSyncLog.findUniqueOrThrow({ where: { id: cogsSync } })).status, 'PENDING')
    assert.equal(await subledgerNet(rig, refundId), -45)
    const voidRow = await rig.db.accountingSyncLog.findFirstOrThrow({ where: { type: 'CREDIT_NOTE_VOID', referenceId: refundId } })
    // A second press while pending queues nothing more.
    const again = await rig.deleteSalesOrderRefund(rig.db, { refundId, actorUserId: null, reason: 'entered twice' })
    assert.ok(again.success && again.pending)
    assert.equal(await rig.db.accountingSyncLog.count({ where: { type: 'CREDIT_NOTE_VOID', referenceId: refundId } }), 1)
    // PHASE 2: the worker has had the ledger confirm the void.
    await rig.db.accountingSyncLog.update({ where: { id: voidRow.id }, data: { status: 'SYNCED' } })
    const done = await rig.completeAfterVoid(rig.db, { refundId, voidSyncLogId: voidRow.id, actorUserId: null, reason: 'entered twice' })
    assert.ok(done.ok, done.ok ? '' : done.error)
    const result = { success: true as const, voidQueued: true }

    // SOFT DELETE: the record and its lines are KEPT for audit, marked deleted; the tombstone remembers it too.
    const kept = await rig.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId } })
    assert.ok(kept.deletedAt, 'the refund is marked deleted, not removed')
    assert.equal(kept.deleteReason, 'entered twice')
    assert.equal(await rig.db.salesOrderRefundLine.count({ where: { refundId } }), 0, 'no live line counts against refundable quantity')
    const keptLines = (await rig.db.salesOrderRefundDeletion.findUniqueOrThrow({ where: { refundId } })).reversal as { lines?: unknown[] }
    assert.equal(keptLines.lines?.length, 1, 'the lines are kept whole in the audit record')
    const tomb = await rig.db.salesOrderRefundDeletion.findUniqueOrThrow({ where: { refundId } })
    assert.equal(tomb.accountingCreditNoteId, 'LEDGER-CN-1')
    assert.equal(tomb.reason, 'entered twice')
    assert.equal(Number(tomb.totalBase), 100)
    // Stock: exactly what the return recorded goes back out.
    const stockAfter = await rig.db.stockLevel.findUniqueOrThrow({ where: { productId_warehouseId: { productId: w.productId, warehouseId: w.returnsId } } })
    assert.equal(Number(stockAfter.quantity), 0)
    assert.equal(await rig.db.costLayer.count({ where: { productId: w.productId, warehouseId: w.returnsId } }), 0)
    assert.equal(await rig.db.stockMovement.count({ where: { productId: w.productId, type: 'RETURN_INBOUND' } }), 0)
    // The sub-ledger nets back to the pre-refund state, at the amount the refund recorded.
    assert.equal(await subledgerNet(rig, refundId), 0)
    // The unsent COGS reversal is retired, proven never sent.
    const cogs = await rig.db.accountingSyncLog.findUniqueOrThrow({ where: { id: cogsSync } })
    assert.equal(cogs.status, 'CANCELLED')
    assert.equal(cogs.abandonedBeforeRemoteCall, true)
    // The credit note void is queued through the outbox, PENDING: nothing was sent and nothing was claimed.
    const voidRows = await rig.db.accountingSyncLog.findMany({ where: { type: 'CREDIT_NOTE_VOID', referenceId: refundId } })
    assert.equal(voidRows.length, 1)
    assert.equal(voidRows[0].status, 'SYNCED', 'confirmed by the (simulated) worker')
    assert.equal(voidRows[0].referenceType, 'SalesOrderRefund')
    assert.equal((voidRows[0].payload as Record<string, unknown>).creditNoteId, 'LEDGER-CN-1')
    assert.equal(tomb.voidSyncLogId, voidRows[0].id)
    const outbox = await rig.db.integrationOutbox.findMany({ where: { connector: 'xero', payloadJson: { path: ['accountingSyncLogId'], equals: voidRows[0].id } } })
    assert.equal(outbox.length, 1)
    assert.equal(outbox[0].status, 'PENDING')
    // The posted credit note row itself is left as the record of what was posted (the void row undoes it in the ledger).
    assert.equal((await rig.db.accountingSyncLog.findUniqueOrThrow({ where: { id: cnSync } })).status, 'SYNCED')
    // The task that would have told someone to refund the customer in the shop for a refund that is gone is closed.
    assert.equal((await rig.db.wmsOperatorTask.findUniqueOrThrow({ where: { id: shopTask.id } })).status, 'DONE')
    // ... and so is the owed-posting record of an adopting refund: nobody posts a reclass for a refund that no longer exists.
    const closedOwed = await rig.db.accountingPostingRefusal.findUniqueOrThrow({ where: { id: owed.id } })
    assert.ok(closedOwed.resolvedAt, 'the owed record is closed')
    assert.equal(closedOwed.resolution, 'refund_deleted')
    // The order's refund status is recomputed from what remains.
    assert.equal((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: w.orderId } })).refundStatus, 'NONE')
    // Audit and activity.
    const activity = await rig.db.activityLog.findMany({ where: { entityId: w.orderId, action: 'refund_deleted' } })
    assert.equal(activity.length, 1)
  } finally {
    await w.cleanup()
    await rig.db.$disconnect()
    await rig.appDb.$disconnect()
  }
})

test('a posted COGS reversal is countered, not edited: a swapped journal is queued and the sub-ledger gets the exact opposite', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    await enable(rig)
    const refundId = await recordRefund(rig, w)
    await seedCogsReversal(rig, refundId, 'SYNCED')
    const result = await rig.deleteSalesOrderRefund(rig.db, { refundId, actorUserId: null, reason: null })
    assert.equal(result.success, true, result.success ? '' : result.error)
    assert.ok(result.success && result.counterJournalQueued)
    const counter = await rig.db.accountingSyncLog.findMany({ where: { type: 'COGS_REVERSAL', referenceType: 'SalesOrderRefundDeletion', referenceId: refundId } })
    assert.equal(counter.length, 1)
    const lines = (counter[0].payload as { lines: Array<{ accountCode: string; debit?: number; credit?: number }> }).lines
    assert.deepEqual(lines.map((l) => [l.accountCode, l.debit ?? null, l.credit ?? null]), [['1200', null, 45], ['5000', 45, null]], 'debit and credit swapped, at the recorded amount')
    assert.equal(await subledgerNet(rig, refundId), 0)
  } finally {
    await w.cleanup()
    await rig.db.$disconnect()
    await rig.appDb.$disconnect()
  }
})

test('an unsent credit note is retired instead of voided, and no void is queued', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    await enable(rig)
    const refundId = await recordRefund(rig, w)
    const cn = await seedPostedCreditNote(rig, refundId, { status: 'PENDING', id: null })
    const result = await rig.deleteSalesOrderRefund(rig.db, { refundId, actorUserId: null, reason: null })
    assert.equal(result.success, true, result.success ? '' : result.error)
    assert.ok(result.success && !result.voidQueued)
    assert.equal((await rig.db.accountingSyncLog.findUniqueOrThrow({ where: { id: cn } })).status, 'CANCELLED')
    assert.equal(await rig.db.accountingSyncLog.count({ where: { type: 'CREDIT_NOTE_VOID', referenceId: refundId } }), 0)
  } finally {
    await w.cleanup()
    await rig.db.$disconnect()
    await rig.appDb.$disconnect()
  }
})

const RECLASS_KEY = (refundId: string) => ({ type: 'INVENTORY_ADJUSTMENT', referenceType: 'SalesOrderRefund', referenceId: refundId, scope: 'adoption-reclass' })

/** An adoption-reclass refusal for the refund, claimed and marked handled by op-A (through the real functions). Returns its id. */
async function reclassMarkedHandled(rig: Rig, refundId: string): Promise<string> {
  const mark = await import('@/lib/domain/accounting/posting-mark-handled')
  const row = await rig.db.accountingPostingRefusal.create({
    data: { ...RECLASS_KEY(refundId), kind: 'refund_adoption_reclass_journal', reason: 'refused', committed: 'c', remedy: 'r' },
    select: { id: true },
  })
  const claimed = await rig.db.$transaction((tx) => mark.claimPostingForHandPosting(tx as never, { id: row.id, userId: 'op-A' }))
  assert.equal(claimed.ok, true, 'PRECONDITION: claimed')
  const marked = await rig.db.$transaction((tx) => mark.markPostingHandled(tx as never, { id: row.id, userId: 'op-A', note: 'JNL-1' }))
  assert.equal(marked.ok, true, 'PRECONDITION: marked')
  return row.id
}

/** The same, then unmarked by op-B through the real unmark: reopened and auto-claimed by the unmarker. */
async function reclassReopenedByUnmark(rig: Rig, refundId: string): Promise<{ id: string }> {
  const mark = await import('@/lib/domain/accounting/posting-mark-handled')
  const id = await reclassMarkedHandled(rig, refundId)
  const unmarked = await rig.db.$transaction((tx) => mark.unmarkPostingHandled(tx as never, { id, userId: 'op-B' }))
  assert.equal(unmarked.ok, true, 'PRECONDITION: unmarked')
  const row = await rig.db.accountingPostingRefusal.findUniqueOrThrow({ where: { id } })
  assert.equal(row.resolvedAt, null, 'PRECONDITION: reopened')
  assert.equal(row.handPostClaimedBy, 'op-B', 'PRECONDITION: auto-claimed by the unmarker')
  return { id }
}

test('an adoption reclass an UNMARK reopened (claimed automatically by the unmarker) is closed with the refund; a claim a person took later is left to them', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    await enable(rig)
    const refundId = await recordRefund(rig, w)
    // The state the unmark leaves is produced BY the unmark (claim, mark, unmark on the real DB), not written by hand: the close depends on the unmark
    // stamping the claim and `unmarkedAt` from one clock read at the same precision, which only the real write can keep true.
    const at = new Date('2026-12-01T10:00:00Z')
    const owed = await reclassReopenedByUnmark(rig, refundId)
    const first = await rig.deleteSalesOrderRefund(rig.db, { refundId, actorUserId: null, reason: 'entered twice' })
    assert.equal(first.success, true, first.success ? '' : first.error)
    const closed = await rig.db.accountingPostingRefusal.findUniqueOrThrow({ where: { id: owed.id } })
    assert.ok(closed.resolvedAt, 'no stray "post by hand" task for a deleted refund')
    assert.equal(closed.resolution, 'refund_deleted')
    assert.equal(closed.handPostClaimedAt, null, 'the automatic claim is given back with the resolution')
    assert.equal(closed.handPostClaimedBy, null)

    // A claim a PERSON took (or re-took after a Release) later than the unmark is theirs, and the delete leaves the row open.
    const w2 = await buildWorld(rig)
    try {
      const refund2 = await recordRefund(rig, w2)
      const kept = await rig.db.accountingPostingRefusal.create({
        data: {
          type: 'INVENTORY_ADJUSTMENT', referenceType: 'SalesOrderRefund', referenceId: refund2, scope: 'adoption-reclass', kind: 'refund_adoption_reclass_journal', reason: 'refused', committed: 'c', remedy: 'r',
          unmarkedAt: at, handPostClaimedAt: new Date('2026-12-01T11:00:00Z'), handPostClaimedBy: 'op-C',
        },
        select: { id: true },
      })
      const second = await rig.deleteSalesOrderRefund(rig.db, { refundId: refund2, actorUserId: null, reason: 'entered twice' })
      assert.equal(second.success, true, second.success ? '' : second.error)
      const still = await rig.db.accountingPostingRefusal.findUniqueOrThrow({ where: { id: kept.id } })
      assert.equal(still.resolvedAt, null)
      assert.equal(still.handPostClaimedBy, 'op-C')
    } finally {
      await w2.cleanup()
    }
  } finally {
    await w.cleanup()
    await rig.db.$disconnect()
    await rig.appDb.$disconnect()
  }
})

test('an unmark AFTER the refund was deleted refuses and leaves the reclass task closed (never reopened for a deleted refund)', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    await enable(rig)
    const refundId = await recordRefund(rig, w)
    const id = await reclassMarkedHandled(rig, refundId)
    const deleted = await rig.deleteSalesOrderRefund(rig.db, { refundId, actorUserId: null, reason: 'entered twice' })
    assert.equal(deleted.success, true, deleted.success ? '' : deleted.error)
    const mark = await import('@/lib/domain/accounting/posting-mark-handled')
    const result = await rig.db.$transaction((tx) => mark.unmarkPostingHandled(tx as never, { id, userId: 'op-B' }))
    assert.equal(result.ok, false)
    assert.equal((result as { code?: string }).code, 'refund_deleted')
    const row = await rig.db.accountingPostingRefusal.findUniqueOrThrow({ where: { id } })
    assert.ok(row.resolvedAt, 'still resolved: no stray task')
    assert.equal(row.handPostClaimedBy, null)
  } finally {
    await w.cleanup()
    await rig.db.$disconnect()
    await rig.appDb.$disconnect()
  }
})

test('an unmark RACING the refund delete never leaves an open reclass task, whichever commits first', { skip }, async () => {
  const rig = await openRig()
  const mark = await import('@/lib/domain/accounting/posting-mark-handled')
  try {
    for (let round = 0; round < 6; round += 1) {
      const w = await buildWorld(rig)
      try {
        await enable(rig)
        const refundId = await recordRefund(rig, w)
        const id = await reclassMarkedHandled(rig, refundId)
        const [deleted, unmarked] = await Promise.all([
          rig.deleteSalesOrderRefund(rig.db, { refundId, actorUserId: null, reason: 'entered twice' }),
          // A staggered start across rounds, so both orders of the two commits are exercised.
          (async () => {
            await new Promise((resolve) => setTimeout(resolve, round * 15))
            return rig.db.$transaction((tx) => mark.unmarkPostingHandled(tx as never, { id, userId: 'op-B' }))
          })(),
        ])
        assert.equal(deleted.success, true, deleted.success ? '' : deleted.error)
        const how = unmarked.ok ? 'unmark won' : (unmarked as { code: string }).code
        const row = await rig.db.accountingPostingRefusal.findUniqueOrThrow({ where: { id } })
        assert.ok(row.resolvedAt, `round ${round}: no open "post the reclass by hand" task for a deleted refund (${how})`)
        assert.equal(row.handPostClaimedBy, null, `round ${round}: and no claim left on it (${how})`)
      } finally {
        await w.cleanup()
      }
    }
  } finally {
    await rig.db.$disconnect()
    await rig.appDb.$disconnect()
  }
})

test('an unmark that has reopened the reclass task but not yet committed holds the refund delete back, which then closes it (deterministic interleaving)', { skip }, async () => {
  const rig = await openRig()
  const mark = await import('@/lib/domain/accounting/posting-mark-handled')
  const w = await buildWorld(rig)
  try {
    await enable(rig)
    const refundId = await recordRefund(rig, w)
    const id = await reclassMarkedHandled(rig, refundId)
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let reopened!: () => void
    const reopenedGate = new Promise<void>((resolve) => { reopened = resolve })
    const unmarking = rig.db.$transaction(async (tx) => {
      const done = await mark.unmarkPostingHandled(tx as never, { id, userId: 'op-B' })
      assert.equal(done.ok, true, 'PRECONDITION: the unmark reopened the row')
      reopened()
      await gate // holds the posting-key lock and the reopened (uncommitted) row
    }, { timeout: 30_000, maxWait: 20_000 })
    await reopenedGate
    let deleteSettled = false
    const deleting = rig.deleteSalesOrderRefund(rig.db, { refundId, actorUserId: null, reason: 'entered twice' }).finally(() => { deleteSettled = true })
    // Either the delete queues behind the unmark's key lock (the fix), or it runs on past it and commits having seen the OLD, marked row (the defect).
    for (let i = 0; i < 80 && !deleteSettled; i += 1) {
      const waiting = await rig.db.$queryRaw<Array<{ n: bigint }>>`SELECT count(*)::bigint AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`
      if (Number(waiting[0]?.n ?? 0) > 0) break
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    release()
    await unmarking
    const deleted = await deleting
    assert.equal(deleted.success, true, deleted.success ? '' : deleted.error)
    const row = await rig.db.accountingPostingRefusal.findUniqueOrThrow({ where: { id } })
    assert.ok(row.resolvedAt, 'the delete saw the reopened row and closed it: no stray task for a deleted refund')
    assert.equal(row.resolution, 'refund_deleted')
    assert.equal(row.handPostClaimedBy, null)
  } finally {
    await w.cleanup()
    await rig.db.$disconnect()
    await rig.appDb.$disconnect()
  }
})

test('setting off: the delete is refused and changes nothing', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    const refundId = await recordRefund(rig, w)
    await rig.db.setting.deleteMany({ where: { key: 'refund_delete_enabled' } })
    const result = await rig.deleteSalesOrderRefund(rig.db, { refundId, actorUserId: null, reason: null })
    assert.equal(result.success, false)
    assert.ok(!result.success && result.refusals.some((r) => r.code === 'setting_off'))
    assert.equal(await rig.db.salesOrderRefund.count({ where: { id: refundId } }), 1)
    assert.equal(await rig.db.stockMovement.count({ where: { productId: w.productId, type: 'RETURN_INBOUND' } }), 1)
    assert.equal(await rig.db.salesOrderRefundDeletion.count({ where: { refundId } }), 0)
    await rig.db.setting.upsert({ where: { key: 'refund_delete_enabled' }, create: { key: 'refund_delete_enabled', value: 'false' }, update: { value: 'false' } })
    const off = await rig.deleteSalesOrderRefund(rig.db, { refundId, actorUserId: null, reason: null })
    assert.equal(off.success, false)
  } finally {
    await w.cleanup()
    await rig.db.$disconnect()
    await rig.appDb.$disconnect()
  }
})

type Refusal = { name: string; code: string; arrange: (rig: Rig, w: World, refundId: string) => Promise<void>; world?: Record<string, unknown> }

const REFUSALS: Refusal[] = [
  { name: 'a WooCommerce-originated refund', code: 'woocommerce_origin', arrange: async (rig, _w, id) => { await rig.db.salesOrderRefund.update({ where: { id }, data: { externalRefundId: 7000000 + Math.floor(Math.random() * 1000000), source: 'WOO_SYNC' } }) } },
  { name: 'an automatic (chargeback) refund', code: 'automatic_origin', arrange: async (rig, _w, id) => { await rig.db.salesOrderRefund.update({ where: { id }, data: { source: 'CHARGEBACK_POLLER' } }) } },
  { name: 'a credit note with a payment against it', code: 'credit_note_settled', arrange: async (rig, w, id) => { await rig.db.payment.create({ data: { orderId: w.orderId, refundId: id, amount: '-100', currency: 'GBP' } }) } },
  { name: 'a credit note dated on or before the books lock date', code: 'books_locked', arrange: async (rig, _w, id) => { await seedPostedCreditNote(rig, id); const day = new Date().toISOString().slice(0, 10); await rig.db.setting.upsert({ where: { key: 'xero_books_lock_date' }, create: { key: 'xero_books_lock_date', value: day }, update: { value: day } }) } },
  { name: 'returned stock that was since consumed', code: 'stock_moved', arrange: async (rig, w) => { await rig.db.costLayer.updateMany({ where: { productId: w.productId, warehouseId: w.returnsId }, data: { remainingQty: '0' } }) } },
  { name: 'returned stock that was since reserved', code: 'stock_moved', arrange: async (rig, w) => { await rig.db.stockLevel.update({ where: { productId_warehouseId: { productId: w.productId, warehouseId: w.returnsId } }, data: { reservedQty: '1' } }) } },
  { name: 'returned stock that was since moved out', code: 'stock_moved', arrange: async (rig, w) => { await rig.db.stockLevel.update({ where: { productId_warehouseId: { productId: w.productId, warehouseId: w.returnsId } }, data: { quantity: '0' } }) } },
  { name: 'a return whose layers IMS did not tag', code: 'stock_untraceable', arrange: async (rig, w) => { await rig.db.costLayer.updateMany({ where: { productId: w.productId, warehouseId: w.returnsId }, data: { returnMovementId: null } }) } },
  { name: 'a legacy zero-cost return that has no tagged layer (a layer may still exist untagged)', code: 'stock_untraceable', arrange: async (rig, w) => { await rig.db.costLayer.updateMany({ where: { productId: w.productId, warehouseId: w.returnsId }, data: { returnMovementId: null, unitCostBase: '0' } }); await rig.db.stockMovement.updateMany({ where: { productId: w.productId, type: 'RETURN_INBOUND' }, data: { unitCostBase: '0', totalValueBase: '0' } }) } },
  { name: 'a returned layer another order has pinned while a different layer supplies the free stock', code: 'stock_moved', arrange: async (rig, w) => {
    const layer = await rig.db.costLayer.findFirstOrThrow({ where: { productId: w.productId, warehouseId: w.returnsId }, select: { id: true } })
    await rig.db.stockLevel.update({ where: { productId_warehouseId: { productId: w.productId, warehouseId: w.returnsId } }, data: { quantity: '5' } })
    await rig.db.costLayer.create({ data: { productId: w.productId, warehouseId: w.returnsId, receivedQty: '4', remainingQty: '4', unitCostBase: '50' } })
    const other = await rig.db.salesOrder.create({ data: { orderNumber: `RDX-${w.suffix}`, status: 'PROCESSING', currency: 'GBP', fxRateToBase: '1', subtotalForeign: '100', totalForeign: '100', subtotalBase: '100', taxBase: '0', totalBase: '100', lines: { create: [{ productId: w.productId, description: 'x', qty: '1', unitPriceForeign: '100', unitPriceBase: '100', taxForeign: '0', taxBase: '0', totalForeign: '100', totalBase: '100' }] } }, select: { id: true, lines: { select: { id: true } } } })
    await rig.db.orderAllocation.create({ data: { orderId: other.id, lineId: other.lines[0].id, productId: w.productId, warehouseId: w.returnsId, qty: '1', costLayerSnapshot: [{ costLayerId: layer.id, qty: '1', unitCostBase: '45' }] } })
    await rig.db.stockLevel.update({ where: { productId_warehouseId: { productId: w.productId, warehouseId: w.returnsId } }, data: { reservedQty: '1' } })
    ;(w as unknown as { extraOrder?: string }).extraOrder = other.id
  } },
  { name: 'an order carrying store credit', code: 'store_credit_order', arrange: async (rig, w) => { await rig.db.salesOrder.update({ where: { id: w.orderId }, data: { storeCreditForeign: '5' } }) } },
  { name: 'an erased order', code: 'order_erased', arrange: async (rig, w) => { await rig.db.salesOrder.update({ where: { id: w.orderId }, data: { erasedAt: new Date() } }) } },
  { name: 'a credit note being sent right now', code: 'accounting_in_flight', arrange: async (rig, _w, id) => { await seedPostedCreditNote(rig, id, { status: 'PROCESSING', id: null }) } },
  { name: 'a refund that routed goods in transit', code: 'in_transit_return', arrange: async (rig, _w, id) => { await rig.db.salesOrderRefund.update({ where: { id }, data: { returnInTransit: true } }) } },
  { name: 'a refund whose accounting still needs a retry', code: 'accounting_unfinished', arrange: async (rig, _w, id) => { await rig.db.salesOrderRefund.update({ where: { id }, data: { accountingRetryRequired: true } }) } },
  { name: 'a refund that moved unearned revenue', code: 'journal_unsupported', arrange: async (rig, _w, id) => { await rig.db.accountingSyncLog.create({ data: { type: 'UNEARNED_REV_REVERSAL', status: 'SYNCED', referenceType: 'SalesOrderRefund', referenceId: id, externalTransactionId: 'LEDGER-U-1', payload: {}, ...rig.custody() } }) } },
]

for (const refusal of REFUSALS) {
  test(`refused: ${refusal.name}`, { skip }, async () => {
    const rig = await openRig()
    const w = await buildWorld(rig)
    try {
      await enable(rig)
      const refundId = await recordRefund(rig, w)
      await refusal.arrange(rig, w, refundId)
      const before = {
        stock: Number((await rig.db.stockLevel.findUniqueOrThrow({ where: { productId_warehouseId: { productId: w.productId, warehouseId: w.returnsId } } })).quantity),
        movements: await rig.db.stockMovement.count({ where: { productId: w.productId } }),
        layers: await rig.db.costLayer.count({ where: { productId: w.productId } }),
        syncs: await rig.db.accountingSyncLog.count({ where: { referenceId: refundId } }),
      }
      const result = await rig.deleteSalesOrderRefund(rig.db, { refundId, actorUserId: null, reason: null })
      assert.equal(result.success, false, `${refusal.name} must be refused`)
      assert.ok(!result.success && result.refusals.some((r) => r.code === refusal.code), `expected ${refusal.code}, got ${!result.success ? result.refusals.map((r) => r.code).join(',') : 'success'}`)
      assert.ok(!result.success && result.error.length > 40, 'operator wording')
      // Nothing moved.
      assert.equal(await rig.db.salesOrderRefund.count({ where: { id: refundId } }), 1)
      assert.equal(await rig.db.salesOrderRefundDeletion.count({ where: { refundId } }), 0)
      assert.equal(await rig.db.stockMovement.count({ where: { productId: w.productId } }), before.movements)
      assert.equal(await rig.db.costLayer.count({ where: { productId: w.productId } }), before.layers)
      assert.equal(await rig.db.accountingSyncLog.count({ where: { referenceId: refundId } }), before.syncs)
      assert.equal(await rig.db.accountingSyncLog.count({ where: { type: 'CREDIT_NOTE_VOID', referenceId: refundId } }), 0)
      void before.stock
    } finally {
      await w.cleanup()
      await rig.db.$disconnect()
      await rig.appDb.$disconnect()
    }
  })
}

test('a posted credit note the ledger refuses (allocated there) leaves IMS exactly as it was; once confirmed the delete resumes after a crash and runs once', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    await enable(rig)
    const { voidCreditNote } = await import('@/lib/connectors/xero/credit-notes')
    const refundId = await recordRefund(rig, w)
    await seedPostedCreditNote(rig, refundId)
    await seedCogsReversal(rig, refundId)
    const stock = async () => Number((await rig.db.stockLevel.findUniqueOrThrow({ where: { productId_warehouseId: { productId: w.productId, warehouseId: w.returnsId } } })).quantity)

    // A crash before the commit of phase 1: nothing queued.
    const crashing = { $transaction: async (fn: (tx: never) => Promise<unknown>, opts?: unknown) => rig.db.$transaction(async (tx) => { await fn(tx as never); throw new Error('simulated crash before commit') }, opts as never) } as never
    await assert.rejects(() => rig.deleteSalesOrderRefund(crashing, { refundId, actorUserId: null, reason: null }), /simulated crash/)
    assert.equal(await rig.db.accountingSyncLog.count({ where: { type: 'CREDIT_NOTE_VOID', referenceId: refundId } }), 0)

    const queued = await rig.deleteSalesOrderRefund(rig.db, { refundId, actorUserId: null, reason: null })
    assert.ok(queued.success && queued.pending)
    const voidRow = await rig.db.accountingSyncLog.findFirstOrThrow({ where: { type: 'CREDIT_NOTE_VOID', referenceId: refundId } })

    // The ledger says the credit note is ALLOCATED (not represented by any IMS payment): the worker's void is refused and never reaches phase 2.
    const allocated = await voidCreditNote({ creditNoteId: 'LEDGER-CN-1' }, undefined, {
      get: async <T,>() => ({ ok: true, status: 200, data: { CreditNotes: [{ CreditNoteID: 'LEDGER-CN-1', Type: 'ACCRECCREDIT', Status: 'AUTHORISED', Allocations: [{ Amount: 5 }] }] } as T }),
      post: async () => { throw new Error('must not write') },
    })
    assert.equal(allocated.success, false)
    assert.equal(await rig.db.salesOrderRefund.count({ where: { id: refundId } }), 1, 'IMS is unchanged')
    assert.equal(await stock(), 1)
    assert.equal(await subledgerNet(rig, refundId), -45)
    assert.equal(await rig.db.salesOrderRefundDeletion.count({ where: { refundId } }), 0)

    // The ledger confirms (the allocation was removed there). Phase 2 crashes before commit once: nothing changes; the resume completes.
    await rig.db.accountingSyncLog.update({ where: { id: voidRow.id }, data: { status: 'SYNCED' } })
    await assert.rejects(() => rig.completeAfterVoid(crashing, { refundId, voidSyncLogId: voidRow.id, actorUserId: null, reason: null }), /simulated crash/)
    assert.equal(await rig.db.salesOrderRefund.count({ where: { id: refundId } }), 1)
    assert.equal(await stock(), 1)
    const finished = await rig.completeAfterVoid(rig.db, { refundId, voidSyncLogId: voidRow.id, actorUserId: null, reason: null })
    assert.ok(finished.ok, finished.ok ? '' : finished.error)
    // A retry of the worker entry (or a double press) does nothing twice.
    assert.ok((await rig.completeAfterVoid(rig.db, { refundId, voidSyncLogId: voidRow.id, actorUserId: null, reason: null })).ok)
    const replay = await rig.deleteSalesOrderRefund(rig.db, { refundId, actorUserId: null, reason: null })
    assert.ok(replay.success && replay.alreadyDeleted)
    assert.equal(await rig.db.salesOrderRefundDeletion.count({ where: { refundId } }), 1, 'one tombstone')
    assert.equal(await rig.db.accountingSyncLog.count({ where: { type: 'CREDIT_NOTE_VOID', referenceId: refundId } }), 1, 'one void')
    assert.equal(await stock(), 0, 'stock went out once')
    assert.equal(await subledgerNet(rig, refundId), 0)
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: 'refund_deleted' } }), 1)
  } finally {
    await w.cleanup()
    await rig.db.$disconnect()
    await rig.appDb.$disconnect()
  }
})

test('concurrency: the delete waits for the order lock a shipment holds, and runs a second refund alongside without losing either', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    await enable(rig)
    const refundId = await recordRefund(rig, w, 1)

    // 1. A shipment (anything holding the order lock) is mid-flight: the delete must not get past the lock until it commits.
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    let holding!: () => void
    const holdingStarted = new Promise<void>((resolve) => { holding = resolve })
    const shipment = rig.db.$transaction(async (tx) => {
      await rig.lockSalesOrder(tx, w.orderId)
      holding()
      await held
    }, { timeout: 20000 })
    await holdingStarted
    let finished = false
    const deleting = rig.deleteSalesOrderRefund(rig.db, { refundId, actorUserId: null, reason: null }).then((r) => { finished = true; return r })
    await new Promise((resolve) => setTimeout(resolve, 600))
    assert.equal(finished, false, 'the delete is parked behind the order lock')
    release()
    await shipment
    const result = await deleting
    assert.equal(result.success, true, result.success ? '' : result.error)

    // 2. A second refund recorded while another is being deleted: both orders of arrival leave a coherent order.
    const a = await recordRefund(rig, w, 1)
    const [deleted, created] = await Promise.all([
      rig.deleteSalesOrderRefund(rig.db, { refundId: a, actorUserId: null, reason: null }),
      rig.createSalesOrderRefund(rig.db, { orderId: w.orderId, lines: [{ lineId: w.lineId, productId: w.productId, description: 'rd', qty: 1, totalBase: 100 }], reason: 'second', returnWarehouseId: w.returnsId, creditNotePrefix: w.prefix }),
    ])
    assert.equal(deleted.success, true, deleted.success ? '' : deleted.error)
    assert.equal(created.success, true, created.success ? '' : created.error)
    const remaining = await rig.db.salesOrderRefund.findMany({ where: { orderId: w.orderId, deletedAt: null }, select: { totalBase: true } })
    assert.equal(remaining.length, 1, 'exactly the second refund remains live')
    const order = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: w.orderId }, select: { refundStatus: true } })
    assert.equal(order.refundStatus, 'PARTIAL', 'status follows the refunds that remain (one of two units)')
    const stock = await rig.db.stockLevel.findUniqueOrThrow({ where: { productId_warehouseId: { productId: w.productId, warehouseId: w.returnsId } } })
    assert.equal(Number(stock.quantity), 1, 'only the surviving refund\'s unit is on hand')
  } finally {
    await w.cleanup()
    await rig.db.$disconnect()
    await rig.appDb.$disconnect()
  }
})

test('analytics: the Returns report and the figure reads exclude the deleted refund', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    await enable(rig)
    const refundId = await recordRefund(rig, w)
    const { getRefundStats } = await import('@/app/actions/sales-stats')
    const mine = async () => (await getRefundStats()).filter((row) => row.orderId === w.orderId)
    assert.equal((await mine()).length, 1, 'the refund is in the Returns report')
    const result = await rig.deleteSalesOrderRefund(rig.db, { refundId, actorUserId: null, reason: null })
    assert.equal(result.success, true, result.success ? '' : result.error)
    assert.equal((await mine()).length, 0, 'and is gone from it once deleted')
    const aggregate = await rig.db.salesOrderRefund.aggregate({ where: { orderId: w.orderId, deletedAt: null }, _sum: { totalBase: true }, _count: true })
    assert.equal(aggregate._count, 0)
    assert.equal(await rig.db.salesOrderRefund.count({ where: { id: refundId } }), 1, 'the row itself is kept for audit')
  } finally {
    await w.cleanup()
    await rig.db.$disconnect()
    await rig.appDb.$disconnect()
  }
})

test('soft delete: a deleted refund cannot be deleted, retried or paid again, and its units and money count nowhere', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    await enable(rig)
    const refundId = await recordRefund(rig, w, 2)
    assert.equal((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: w.orderId } })).refundStatus, 'FULL')
    await seedPostedCreditNote(rig, refundId, { status: 'PENDING', id: null })
    const first = await rig.deleteSalesOrderRefund(rig.db, { refundId, actorUserId: null, reason: 'entered in error' })
    assert.equal(first.success, true, first.success ? '' : first.error)
    assert.ok((await rig.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId } })).deletedAt)

    // NOT MUTATED AGAIN: a second delete is the idempotent no-op (no second stock reversal, no second activity row)...
    const stockBefore = Number((await rig.db.stockLevel.findUniqueOrThrow({ where: { productId_warehouseId: { productId: w.productId, warehouseId: w.returnsId } } })).quantity)
    const activityBefore = await rig.db.activityLog.count({ where: { entityId: w.orderId, action: 'refund_deleted' } })
    const second = await rig.deleteSalesOrderRefund(rig.db, { refundId, actorUserId: null, reason: 'again' })
    assert.ok(second.success && second.alreadyDeleted)
    assert.equal(Number((await rig.db.stockLevel.findUniqueOrThrow({ where: { productId_warehouseId: { productId: w.productId, warehouseId: w.returnsId } } })).quantity), stockBefore)
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: 'refund_deleted' } }), activityBefore)
    // ...an accounting retry refuses it...
    const { retrySalesOrderRefundAccounting } = await import('@/lib/domain/sales/refund-service')
    const retry = await retrySalesOrderRefundAccounting(rig.db as never, { refundId, accountingSettings: {} as never })
    assert.equal(retry.success, false)
    // ...and a refund payment cannot be recorded against it.
    const { addPayment } = await import('@/app/actions/sales')
    const paid = await addPayment({ orderId: w.orderId, refundId, amount: 100, currency: 'GBP', method: 'BANK', paidAt: new Date().toISOString() } as never).catch((e: unknown) => ({ success: false, error: String(e) }))
    assert.equal((paid as { success?: boolean }).success, false)
    assert.equal(await rig.db.payment.count({ where: { refundId } }), 0)

    // NOT COUNTED: the order reads as unrefunded, the whole quantity is refundable again, and the refund report omits it.
    assert.equal((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: w.orderId } })).refundStatus, 'NONE')
    const { getRefundStats } = await import('@/app/actions/sales-stats')
    assert.equal((await getRefundStats()).filter((row) => row.orderId === w.orderId).length, 0)
    const again = await rig.createSalesOrderRefund(rig.db, {
      orderId: w.orderId,
      lines: [{ lineId: w.lineId, productId: w.productId, description: 'rd', qty: 2, totalBase: 200 }],
      reason: 'real return', returnWarehouseId: w.returnsId, creditNotePrefix: w.prefix,
    })
    assert.equal(again.success, true, again.success ? '' : again.error)
  } finally {
    await w.cleanup()
    await rig.db.$disconnect()
    await rig.appDb.$disconnect()
  }
})
