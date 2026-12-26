import './scratch-database-setup'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'

import { assertBooks, stockActor, withWorld, type World, type WorldOptions } from './return-case-goods-in-fixtures'

/**
 * What happens AFTER a booking on a return case (and around it): landed cost arriving later, taking a booking back in
 * every state its journal can be in, an invoice raised after the booking, and the old return routes beside it.
 */

mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
test.after(async () => { if (RUN) await (await import('@/lib/db')).db.$disconnect() })
const world = (name: string, options: WorldOptions, body: (w: World) => Promise<void>) =>
  test(name, { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1', timeout: 300_000 }, () => withWorld(options, body))
const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected
const r2 = (value: number) => Math.round(value * 100) / 100

const ten: WorldOptions = { lines: [10], layers: [{ wh: 'A', qty: 10, cost: 4 }] }
const five: WorldOptions = { lines: [5], layers: [{ wh: 'A', qty: 5, cost: 4 }] }
const undo = (w: World, receiptId: string, requestId: string = randomUUID()) => w.goodsIn.reverseReturnReceipt({ receiptId, requestId, actor: stockActor })
const uninvoice = (w: World, id: string | null) => w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { accountingInvoiceId: id } })
const openRefusals = (w: World) => w.receiptIds().then((ids) => w.db.accountingPostingRefusal.count({ where: { referenceId: { in: ids }, resolvedAt: null } }))
const firstRow = (w: World, receiptId: string) => w.db.accountingSyncLog.findFirstOrThrow({ where: { referenceType: 'ReturnCaseReceipt', referenceId: receiptId } })
const subledger = async (w: World) => r2((await w.db.cogsSubledgerMovement.findMany({ where: { sourceRef: { in: await w.receiptIds() } } })).reduce((sum, row) => sum + Number(row.baseDelta), 0))

/* ------------------------------------------------------------------------------------------------------------------ */
/* Cost that changes after the booking                                                                                */

/** 10 units bought on one PO at 4, all sold; `back` happens; then a freight bill of 10 (1 a unit) arrives. */
async function freightAfter(w: World, back: () => Promise<void>): Promise<{ cogs: number; inventory: number }> {
  const { db } = w
  const { recalculateDirectLandedCosts } = await import('@/lib/domain/purchasing/landed-cost-service')
  const { getAccountingSettings } = await import('@/lib/accounting')
  const u = randomUUID().slice(0, 8)
  const supplier = await db.supplier.create({ data: { name: `s${u}` } })
  const po = await db.purchaseOrder.create({
    data: {
      reference: `LA-${u}`, supplierId: supplier.id, status: 'RECEIVED', currency: 'GBP', fxRateToBase: 1, subtotalForeign: 40, subtotalBase: 40, totalForeign: 40, totalBase: 40,
      lines: { create: [{ productId: w.s.productId, qty: 10, qtyReceived: 10, unitCostForeign: 4, unitCostBase: 4, totalForeign: 40, totalBase: 40, landedUnitCostBase: 4 }] },
    },
    include: { lines: true },
  })
  try {
    await db.costLayer.updateMany({ where: { productId: w.s.productId }, data: { poLineId: po.lines[0]!.id } })
    await w.batch(); await w.ship(); await w.batch()
    await back()
    await w.post()
    await db.freightCostLine.create({ data: { poId: po.id, description: 'f', amountForeign: 10, amountBase: 10 } })
    const chart = await getAccountingSettings()
    const since = new Date()
    const result = await db.$transaction((tx) => recalculateDirectLandedCosts(tx, po.id, undefined, { triggeredById: null, accountingSettings: chart }), { timeout: 60_000 })
    const rows = await db.accountingSyncLog.findMany({ where: { createdAt: { gte: since }, type: 'COGS_REVERSAL' }, select: { payload: true } })
    const shipment = rows.flatMap((row) => (row.payload as { lines?: Array<{ accountCode: string; debit?: number; credit?: number }> }).lines ?? [])
      .reduce((sum, line) => sum + (line.accountCode === '5000' ? (line.debit ?? 0) - (line.credit ?? 0) : 0), 0)
    return {
      cogs: r2(shipment + result.cogsAdjustments.reduce((sum, row) => sum + Number(row.totalDelta), 0)),
      inventory: r2(result.inventoryTransitAdjustments.reduce((sum, row) => sum + Number(row.totalDelta), 0)),
    }
  } finally {
    await db.landedCostRevaluationRun.deleteMany({ where: { primaryPoId: po.id } })
    await db.costLayerRevaluation.deleteMany({})
    await db.costLayer.updateMany({ where: { productId: w.s.productId }, data: { poLineId: null } })
    await db.freightCostLine.deleteMany({ where: { poId: po.id } })
    await db.purchaseOrderLine.deleteMany({ where: { poId: po.id } })
    await db.purchaseOrder.delete({ where: { id: po.id } })
    await db.supplier.delete({ where: { id: supplier.id } })
  }
}

world('landed cost after a booking: the booked units are stock, not sold', ten, async (w) => {
  // 8 sold and 2 in stock: the freight of 10 splits 8 and 2.
  assert.deepEqual(await freightAfter(w, async () => { await w.book(0, 2) }), { cogs: 8, inventory: 2 })
})

world('landed cost after a booking that was taken back: all ten are sold, and it is counted once', ten, async (w) => {
  assert.deepEqual(await freightAfter(w, async () => { const [b] = await w.book(0, 2); await undo(w, b!.receiptId) }), { cogs: 10, inventory: 0 })
})

world('landed cost after booking, taking back and booking again', ten, async (w) => {
  assert.deepEqual(await freightAfter(w, async () => { const [b] = await w.book(0, 2); await undo(w, b!.receiptId); await w.book(0, 2) }), { cogs: 8, inventory: 2 })
})

world('a production cost recalculation after a booking does not take the booked units as sold', ten, async (w) => {
  const { db } = w
  const { updateManufacturingCostLines } = await import('@/app/actions/manufacturing')
  const u = randomUUID().slice(0, 8)
  const bom = await db.bom.create({ data: { name: `bom ${u}` }, select: { id: true } })
  const production = await db.productionOrder.create({
    data: { reference: `MO-${u}`, bomId: bom.id, outputProductId: w.s.productId, warehouseId: w.warehouses.A, qtyPlanned: 10, qtyProduced: 10, status: 'COMPLETED', completedAt: new Date() },
    select: { id: true },
  })
  const layer = await db.costLayer.findFirstOrThrow({ where: { productId: w.s.productId }, select: { id: true } })
  try {
    await db.costLayer.update({ where: { id: layer.id }, data: { productionOrderId: production.id } })
    await db.costLayerSourceLine.create({ data: { costLayerId: layer.id, sourceProductId: w.s.productId, qty: 10, unitCostBase: 4, totalCostBase: 40 } })
    await w.batch(); await w.ship(); await w.batch()
    await w.book(0, 2)
    await w.post()
    const key = 'xero_manufacturing_overhead_account'
    await db.setting.upsert({ where: { key }, create: { key, value: '700' }, update: { value: '700' } })
    const since = new Date()
    const result = await updateManufacturingCostLines(production.id, [{ description: 'overhead', amountForeign: 10, accountCode: '700' }])
    assert.equal(result.success, true, JSON.stringify(result))
    const rows = await db.accountingSyncLog.findMany({ where: { createdAt: { gte: since } }, select: { type: true, payload: true } })
    const net = (account: string) => r2(rows.flatMap((row) => (row.payload as { lines?: Array<{ accountCode: string; debit?: number; credit?: number }> }).lines ?? [])
      .reduce((sum, line) => sum + (line.accountCode === account ? (line.debit ?? 0) - (line.credit ?? 0) : 0), 0))
    assert.equal(net('5000'), 8, JSON.stringify(rows))
  } finally {
    await db.costLayerSourceLine.deleteMany({ where: { costLayerId: layer.id } })
    await db.costLayerRevaluation.deleteMany({})
    await db.costLayer.updateMany({ where: { id: layer.id }, data: { productionOrderId: null } })
    await db.manufacturingCostLine.deleteMany({ where: { productionOrderId: production.id } })
    await db.productionOrder.delete({ where: { id: production.id } })
    await db.setting.deleteMany({ where: { key: 'xero_manufacturing_overhead_account' } })
    await db.bom.delete({ where: { id: bom.id } })
  }
})

/* ------------------------------------------------------------------------------------------------------------------ */
/* Taking a booking back, by what its journal did                                                                     */

const booked = async (w: World) => {
  await w.batch(); await w.ship(); await w.batch()
  const [b] = await w.book(0, 2)
  return { receiptId: b!.receiptId, before: await w.stock() }
}

world('taken back before its journal was sent: the journal is withdrawn and nothing is mirrored', five, async (w) => {
  const { receiptId } = await booked(w)
  const result = await undo(w, receiptId)
  assert.equal(result.posting, 'none')
  assert.deepEqual((await w.db.accountingSyncLog.findMany({ where: { referenceId: receiptId }, select: { referenceType: true, status: true } })), [{ referenceType: 'ReturnCaseReceipt', status: 'CANCELLED' }])
  assert.equal(await subledger(w), 0)
  assertBooks(await w.books())
})

world('taken back after its journal was posted: mirrored', five, async (w) => {
  const { receiptId } = await booked(w)
  await w.post()
  assert.equal((await undo(w, receiptId)).posting, 'queued')
  await w.post()
  const books = await w.books()
  assert.equal(books.cogs, 20)
  assert.equal(await subledger(w), 0)
  assertBooks(books)
})

for (const [name, data] of [
  ['cancelled, with nothing to say it never left', { status: 'CANCELLED' as const }],
  ['being sent', { status: 'PROCESSING' as const }],
  ['failed after being tried', { status: 'FAILED' as const, attemptRevision: 2 }],
] as const) {
  world(`refused when its journal is ${name}: the stock stays`, five, async (w) => {
    const { receiptId, before } = await booked(w)
    await w.db.accountingSyncLog.update({ where: { id: (await firstRow(w, receiptId)).id }, data })
    await assert.rejects(undo(w, receiptId), code('journal_uncertain'))
    assert.deepEqual(await w.stock(), before)
    assert.equal(await w.db.accountingSyncLog.count({ where: { referenceType: 'ReturnCaseReceiptReversal', referenceId: receiptId } }), 0)
  })
}

world('refused when the journal row is no longer on record', five, async (w) => {
  const { receiptId } = await booked(w)
  await w.db.accountingSyncLog.deleteMany({ where: { referenceId: receiptId } })
  await assert.rejects(undo(w, receiptId), code('journal_uncertain'))
})

world('a journal proven never to have left is not mirrored', five, async (w) => {
  const { receiptId } = await booked(w)
  await w.db.accountingSyncLog.update({ where: { id: (await firstRow(w, receiptId)).id }, data: { status: 'CANCELLED', abandonedBeforeRemoteCall: true } })
  assert.equal((await undo(w, receiptId)).posting, 'none')
  assert.equal(await w.db.accountingSyncLog.count({ where: { referenceType: 'ReturnCaseReceiptReversal', referenceId: receiptId } }), 0)
  assert.equal(await subledger(w), 0)
})

world('one request id cannot take back two bookings', five, async (w) => {
  await w.batch(); await w.ship(); await w.batch()
  const [first] = await w.book(0, 1)
  const [second] = await w.book(0, 1)
  await w.post()
  await undo(w, first!.receiptId, 'once')
  await assert.rejects(undo(w, second!.receiptId, 'once'), code('idempotency_conflict'))
})

/* ------------------------------------------------------------------------------------------------------------------ */
/* Invoiced after the booking                                                                                         */

for (const warranty of [false, true]) {
  const label = warranty ? ' (warranty replacement)' : ''
  const prepare = async (w: World) => {
    if (warranty) await w.db.salesOrderLine.updateMany({ where: { orderId: w.s.orderId }, data: { warrantyReplacement: true } })
    await uninvoice(w, null); await w.ship()
    const [b] = await w.book(0, 2)
    assert.equal(b!.posting, 'not_costed')
    assert.equal(await openRefusals(w), 1)
    await uninvoice(w, 'INV-late')
    return b!.receiptId
  }
  world(`booked before the invoice: the batch that costs the shipment credits it${label}`, five, async (w) => {
    await prepare(w)
    const books = await w.finish()
    assert.equal(books.inventory, -12, JSON.stringify(books))
    assert.equal(books.cogs, warranty ? 0 : 12, JSON.stringify(books))
    assert.equal(await subledger(w), warranty ? 0 : -8)
    assert.equal(await openRefusals(w), 0)
  })
  world(`booked before the invoice, taken back after the batch: the credit is taken back too${label}`, five, async (w) => {
    const receiptId = await prepare(w)
    await w.finish()
    assert.equal((await undo(w, receiptId)).posting, 'queued')
    await w.post()
    const books = await w.books()
    assert.equal(books.inventory, -20, JSON.stringify(books))
    assert.equal(books.cogs, warranty ? 0 : 20, JSON.stringify(books))
    assert.equal(await subledger(w), 0)
    assert.equal(await openRefusals(w), 0)
  })
}

world('part posted and part not costed, taken back: nothing is left owed by hand', five, async (w) => {
  await uninvoice(w, null)
  await w.ship([3]); await w.ship([2])
  const shipments = await w.db.shipment.findMany({ where: { orderId: w.s.orderId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })
  assert.equal(shipments.length, 2)
  // One shipment's cost went to COGS on the shipment itself; the other waits for an invoice.
  await w.db.shipment.update({ where: { id: shipments[0]!.id }, data: { cogsRelievedFromInventoryAt: new Date() } })
  const [b] = await w.book(0, 5)
  assert.equal(b!.posting, 'queued')
  assert.equal(await openRefusals(w), 1)
  await undo(w, b!.receiptId)
  assert.equal(await openRefusals(w), 0)
})

/** The nightly batch while the parallel-run hold is on: its journals are recorded as shadows and never sent. */
const shadowedBatch = async (w: World) => {
  process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS = 'xero'
  try { await w.rig.runDailyBatchSync() } finally { delete process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS }
}
const uncostedThenBatch = async (w: World, batch: (w: World) => Promise<unknown>) => {
  await uninvoice(w, null); await w.ship()
  const [b] = await w.book(0, 2)
  await uninvoice(w, 'INV-late')
  await batch(w)
  return b!.receiptId
}

world('credited by a batch journal that was only shadowed: taking it back mirrors nothing', five, async (w) => {
  const receiptId = await uncostedThenBatch(w, shadowedBatch)
  assert.equal(await subledger(w), -8)
  assert.equal((await undo(w, receiptId)).posting, 'none')
  assert.equal(await w.db.accountingSyncLog.count({ where: { referenceType: 'ReturnCaseReceiptReversal', referenceId: receiptId } }), 0)
  assert.equal(await subledger(w), 0)
})

world('refused when nobody can tell whether the batch journal that credited it was sent', five, async (w) => {
  const receiptId = await uncostedThenBatch(w, (world) => world.rig.runDailyBatchSync())
  await w.db.accountingSyncLog.updateMany({ where: { type: 'DAILY_BATCH_GROUP_B', status: 'PENDING' }, data: { status: 'PROCESSING' } })
  const before = await w.stock()
  await assert.rejects(undo(w, receiptId), code('journal_uncertain'))
  assert.deepEqual(await w.stock(), before)
})

for (const takeBack of [false, true]) {
  world(`part refused by the queue and part not costed: the batch credit leaves the refused part owed${takeBack ? ', and taking it back ends both' : ''}`, five, async (w) => {
    await uninvoice(w, null)
    await w.ship([3]); await w.ship([2])
    const shipments = await w.db.shipment.findMany({ where: { orderId: w.s.orderId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })
    await w.db.shipment.update({ where: { id: shipments[0]!.id }, data: { cogsRelievedFromInventoryAt: new Date(), shipmentJournalDate: new Date() } })
    const cogsAccount = await w.db.setting.findUniqueOrThrow({ where: { key: 'xero_cogs_account' } })
    await w.db.setting.update({ where: { key: 'xero_cogs_account' }, data: { value: '' } })
    let receiptId: string
    try {
      const [b] = await w.book(0, 5)
      assert.equal(b!.posting, 'owed')
      receiptId = b!.receiptId
    } finally {
      await w.db.setting.update({ where: { key: 'xero_cogs_account' }, data: { value: cogsAccount.value } })
    }
    assert.equal(await openRefusals(w), 2)
    await uninvoice(w, 'INV-late')
    await w.batch()
    const open = await w.db.accountingPostingRefusal.findMany({ where: { referenceId: receiptId, resolvedAt: null }, select: { scope: true, remedy: true } })
    assert.deepEqual(open.map((row) => row.scope), [''], JSON.stringify(open))
    if (!takeBack) return
    await undo(w, receiptId)
    assert.equal(await openRefusals(w), 0)
  })
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* The old return routes beside a booking                                                                             */

world('a shop refund beside a booking: the returns-inbox units are still handed to the reclass', five, async (w) => {
  await w.batch(); await w.ship(); await w.batch()
  await w.s.arrive(2)
  await w.book(0, 3)
  await w.s.refund(5)
  const books = await w.finish()
  assert.deepEqual([books.gain, books.owed], [-8, 8], JSON.stringify(books))
  assertBooks(books)
})

world('refund movements removed by retention are still counted as back', five, async (w) => {
  await w.batch(); await w.ship(); await w.batch()
  await w.s.refund(2, { inIms: true })
  const movements = await w.db.stockMovement.findMany({ where: { type: 'RETURN_INBOUND', productId: w.s.productId }, select: { id: true } })
  await w.db.cogsEntry.deleteMany({ where: { movementId: { in: movements.map((row) => row.id) } } })
  await w.db.stockMovement.deleteMany({ where: { id: { in: movements.map((row) => row.id) } } })
  await assert.rejects(w.book(0, 5), code('more_than_dispatched'))
  await w.book(0, 3)
})

world('a returns-inbox item that names the order but is not linked to it is refused beside a booking', five, async (w) => {
  await w.batch(); await w.ship(); await w.batch()
  await w.book(0, 2)
  const order = await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId }, select: { orderNumber: true, externalOrderNumber: true } })
  const ids = await w.s.parcel(2)
  await w.db.wmsReturnsInbox.updateMany({ where: { id: { in: ids } }, data: { orderId: null, reference: `RMA${order.externalOrderNumber || order.orderNumber}` } })
  try {
    await assert.rejects(w.s.restock(ids), /already booked in on return case/)
  } finally {
    await w.db.wmsReturnsInbox.deleteMany({ where: { id: { in: ids } } })
  }
})

world('a unit cost of 0 has to be confirmed', { lines: [4], layers: [{ wh: 'A', qty: 4, cost: 4 }] }, async (w) => {
  await w.batch(); await w.ship(); await w.batch()
  await w.db.shipmentLine.updateMany({ where: { shipment: { orderId: w.s.orderId } }, data: { costLayerSnapshot: [] } })
  await assert.rejects(w.book(0, 1, { unitCost: 0 }), code('zero_cost_unconfirmed'))
  assert.equal(await w.db.returnCaseReceipt.count({ where: { caseLine: { returnCase: { orderId: w.s.orderId } } } }), 0)
})

world('a refund of a part-sent line is not told to refund without returning stock', five, async (w) => {
  await w.batch(); await w.ship([3]); await w.batch()
  await w.book(0, 1)
  const refused = await w.s.request(1, { inIms: true })
  assert.equal(refused.success, false)
  const error = refused.success ? '' : refused.error
  assert.match(error, /has not been sent yet/)
  assert.doesNotMatch(error, /Refund without returning stock/)
})
