import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { BATCH_TYPES, openShopRefundRig, shopRefundScenario } from './shop-refund-fixtures'

/**
 * Allocated Inventory (1210) is closed when an order finishes: Group B on the last shipment, a refund when it is what
 * finishes the order. Real allocation, dispatch, daily batch and refund code against a real Postgres, over orders with
 * several cost layers, warehouses and lines. The books are checked against the cost layers, not against IMS's own figures.
 */
const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'
const session = { user: { id: '00000000-0000-4000-8000-0000000000c1', role: 'ADMIN' } }
const permitted = async () => session
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/auth/server', { namedExports: { requirePermission: permitted, requireInternalUser: permitted, requireRole: permitted, requireFreshPermission: permitted } })
mock.module('@/lib/auth', { namedExports: { auth: async () => session } })

test.after(async () => { if (!skip) await (await import('@/lib/db')).db.$disconnect() })

const r2 = (value: number) => Math.round(value * 100) / 100
type Layer = { wh: 'A' | 'B'; qty: number; cost: number }
type Options = { lines: number[]; layers: Layer[]; kit?: boolean; service?: boolean }
type Entry = { accountCode: string; description?: string; debit?: number; credit?: number }

async function build(o: Options) {
  const s = await shopRefundScenario(await openShopRefundRig(), { lines: o.lines, stock: 0, kit: o.kit })
  const { db, rig } = s
  const D = (value: number) => new rig.Prisma.Decimal(String(value))
  await db.user.upsert({ where: { id: session.user.id }, create: { id: session.user.id, email: 'allocated-close@example.invalid', name: 'close', passwordHash: 'x' }, update: {} })
  const zero = await db.taxRate.create({ data: { name: `zero ${s.orderId}`, rate: 0, accountingTaxType: 'ZERORATEDOUTPUT' }, select: { id: true } })
  const second = await db.warehouse.create({ data: { code: `SB${randomUUID().slice(0, 7)}`, name: `second ${s.orderId}`, availableForSale: true }, select: { id: true } })
  const whId = { A: s.mainId, B: second.id }
  let at = Date.now() - 86_400_000 * 10
  for (const layer of o.layers) {
    for (const part of s.parts) {
      const qty = layer.qty * part.factor
      await db.costLayer.create({ data: { productId: part.productId, warehouseId: whId[layer.wh], receivedQty: D(qty), remainingQty: D(qty), unitCostBase: D(r2((layer.cost * part.unitCost) / 4)), receivedAt: new Date((at += 60_000)) } })
      await db.stockLevel.upsert({ where: { productId_warehouseId: { productId: part.productId, warehouseId: whId[layer.wh] } }, create: { productId: part.productId, warehouseId: whId[layer.wh], quantity: D(qty), reservedQty: D(0) }, update: { quantity: { increment: D(qty) } } })
    }
  }
  // Keep the caller's line order (the fixture sorts by random id).
  const free = await db.salesOrderLine.findMany({ where: { orderId: s.orderId }, select: { id: true, qty: true } })
  const lines = o.lines.map((qty) => free.splice(free.findIndex((row) => Number(row.qty) === qty), 1)[0]!.id)
  await db.salesOrderLine.updateMany({ where: { orderId: s.orderId }, data: { taxRateId: zero.id } })
  let serviceProductId: string | null = null
  if (o.service) {
    serviceProductId = (await db.product.create({ data: { sku: `NI-${randomUUID().slice(0, 8)}`, name: 'service', type: 'NON_INVENTORY', oversellAllowed: false }, select: { id: true } })).id
    await db.salesOrderLine.create({ data: { orderId: s.orderId, productId: serviceProductId, description: 'service', qty: D(1), unitPriceForeign: D(10), unitPriceBase: D(10), taxForeign: D(0), taxBase: D(0), totalForeign: D(10), totalBase: D(10), taxRateId: zero.id } })
    const total = 10 * o.lines.reduce((a, b) => a + b, 0) + 10
    await db.salesOrder.update({ where: { id: s.orderId }, data: { subtotalForeign: D(total), totalForeign: D(total), subtotalBase: D(total), totalBase: D(total) } })
  }
  await s.allocate()

  const layerValue = async () => (await db.costLayer.findMany({ where: { productId: { in: s.parts.map((p) => p.productId) } }, select: { remainingQty: true, unitCostBase: true } }))
    .reduce((sum, layer) => sum + Number(layer.remainingQty) * Number(layer.unitCostBase), 0)
  const valueAtStart = await layerValue()

  const post = () => db.accountingSyncLog.updateMany({ where: { status: 'PENDING' }, data: { status: 'SYNCED' } })
  /** The nightly batch with its journals left queued. */
  const nightly = async () => { const run = await rig.runDailyBatchSync(); assert.deepEqual(run.errors, [], 'the batch ran clean') }
  const batch = async () => { await post(); await nightly(); await post() }
  const promote = async () => { const { reconcileOrderAfterShipment } = await import('@/lib/domain/sales/shipment-service'); await reconcileOrderAfterShipment(db as never, { orderId: s.orderId }) }
  /** Ship `units` of each line (omitted = everything open), from warehouse `prefer` first. */
  const ship = async (units?: number[], prefer: 'A' | 'B' = 'A') => {
    const { createdShipments } = await rig.confirmSalesOrderShipments(db, s.orderId)
    const left = new Map(lines.map((id, i) => [id, units ? units[i] ?? 0 : Infinity]))
    const drafts = await db.shipment.findMany({ where: { id: { in: createdShipments.map((c: { id: string }) => c.id) } }, select: { id: true, warehouseId: true, lines: { select: { id: true, lineId: true, productId: true, qty: true } } } })
    drafts.sort((a, b) => Number(b.warehouseId === whId[prefer]) - Number(a.warehouseId === whId[prefer]))
    const go: string[] = []
    for (const draft of drafts) {
      let kept = 0
      for (const lineId of lines) {
        const mine = draft.lines.filter((line) => line.lineId === lineId)
        if (!mine.length) continue
        const factor = (productId: string) => s.parts.find((part) => part.productId === productId)!.factor
        const take = Math.min(...mine.map((line) => Number(line.qty) / factor(line.productId!)), left.get(lineId) ?? 0)
        left.set(lineId, (left.get(lineId) ?? 0) - take)
        for (const line of mine) {
          if (take > 0) { await db.shipmentLine.update({ where: { id: line.id }, data: { qty: D(take * factor(line.productId!)) } }); kept += 1 }
          else await db.shipmentLine.delete({ where: { id: line.id } })
        }
      }
      if (kept) go.push(draft.id); else await db.shipment.delete({ where: { id: draft.id } })
    }
    for (const id of go) { await s.dispatch(id); await promote() }
    return go
  }
  let externalId = 500_000_000 + Math.floor(Math.random() * 100_000_000)
  /** Through the app action, so the reservation release runs as in the app. */
  const refund = async (units: number[], kind: 'ims' | 'shop' = 'ims', options: { goods?: boolean; settle?: boolean } = {}) => {
    const settle = options.settle ?? true
    if (settle) await post()
    const { createRefund } = await import('@/app/actions/sales')
    const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
    const before = (await db.salesOrderRefund.findMany({ where: { orderId: s.orderId }, select: { id: true } })).map((row) => row.id)
    const shipped = await s.shippedUnits()
    const result = await createRefund(
      s.orderId,
      units.flatMap((q, i) => (q > 0 ? [{ lineId: lines[i]!, productId: s.productId, description: 'sh', qty: q, totalBase: q * 10, totalForeign: q * 10 }] : [])),
      'Customer refund',
      options.goods ? s.returnsId : undefined,
      kind === 'shop' ? { internalBypassToken: INTERNAL_ACTION_BYPASS, externalRefundId: ++externalId } : shipped > 0 ? { goodsCameBack: Boolean(options.goods) } : undefined,
    )
    assert.equal(result.success, true, `refund (${result.success ? '' : result.error})`)
    const made = await db.salesOrderRefund.findFirstOrThrow({ where: { orderId: s.orderId, id: { notIn: before } }, select: { id: true, accountingWarning: true, accountingRetryRequired: true } })
    if (settle) { assert.equal(made.accountingRetryRequired, false, made.accountingWarning ?? ''); await post() }
    return made.id
  }
  const retry = async (refundId: string) => {
    await post()
    const result = await (await import('@/app/actions/sales')).retryRefundAccounting(refundId)
    assert.equal(result.success, true, `retry (${result.success ? '' : result.error})`)
    await post()
  }
  /** Every journal of the order that reaches the ledger. */
  const journals = async () => {
    const refunds = (await db.salesOrderRefund.findMany({ where: { orderId: s.orderId }, select: { id: true } })).map((row) => row.id)
    const rows = await db.accountingSyncLog.findMany({
      where: { type: { not: 'CREDIT_NOTE' }, status: { notIn: ['CANCELLED', 'FAILED'] }, OR: [{ type: { in: [...BATCH_TYPES, 'ALLOCATION_REVERSAL'] } }, { referenceId: { in: refunds } }] },
      orderBy: { createdAt: 'asc' },
      select: { id: true, type: true, payload: true },
    })
    return rows.map((row) => ({ id: row.id, type: row.type, lines: (row.payload as { lines: Entry[] }).lines ?? [] }))
  }
  const net = async (code: string) => r2((await journals()).flatMap((row) => row.lines).filter((line) => line.accountCode === code).reduce((sum, line) => sum + (line.debit ?? 0) - (line.credit ?? 0), 0))
  const books = async () => ({ allocated: await net('1210'), inventory: await net('1200'), layers: r2((await layerValue()) - valueAtStart), transit: await net('1250') })
  /** Journal what is shipped, send whatever is still owed, journal again. */
  const finish = async () => {
    await batch()
    if ((await db.orderAllocation.count({ where: { orderId: s.orderId } })) > 0) {
      try { await ship() } catch (error) { if (!/already covered by active|nothing/i.test((error as Error).message)) throw error }
    }
    await batch()
    return books()
  }
  /** 1210 is empty, and Inventory moved by exactly what the cost layers did. */
  const assertClosed = async (label: string) => {
    const b = await books()
    assert.equal(b.allocated, 0, `${label}: Allocated Inventory is closed`)
    assert.ok(Math.abs(b.inventory - b.layers) < 0.02, `${label}: Inventory ${b.inventory} moved as the cost layers did (${b.layers})`)
  }
  const belowZeroWarnings = () => s.activity('allocated_inventory_close_below_zero')
  const clean = async () => {
    await db.integrationOutbox.deleteMany({ where: { payloadJson: { path: ['orderId'], equals: s.orderId } } })
    await db.accountingSyncLog.deleteMany({ where: { OR: [{ type: 'ALLOCATION_REVERSAL' }, { referenceType: 'SalesOrder', referenceId: s.orderId }] } })
    await s.clean()
    await db.stockLevel.deleteMany({ where: { warehouseId: second.id } })
    await db.warehouse.delete({ where: { id: second.id } }).catch(() => {})
    if (serviceProductId) await db.product.delete({ where: { id: serviceProductId } }).catch(() => {})
    await db.taxRate.delete({ where: { id: zero.id } }).catch(() => {})
    await db.user.delete({ where: { id: session.user.id } }).catch(() => {})
  }
  return { s, db, D, lines, whId, post, nightly, batch, ship, refund, retry, journals, net, books, finish, assertClosed, belowZeroWarnings, clean }
}
type World = Awaited<ReturnType<typeof build>>

async function withWorld<T>(o: Options, body: (w: World) => Promise<T>): Promise<T> {
  const w = await build(o)
  try { return await body(w) } finally { await w.clean() }
}

/** Lines of 1 and 4: 1 unit at 6.00 and 4 at 4.00. After one of each is refunded before shipping, 2.00 more cost ships than is left on 1210. */
const DEARER_DISPATCH: Options = { lines: [1, 4], layers: [{ wh: 'A', qty: 1, cost: 6 }, { wh: 'A', qty: 4, cost: 4 }] }
/** 5 units: 3 at 4.00 in one warehouse, 2 at 6.00 in the other. A refund of one before shipping used to leave 2.00 behind. */
const TWO_WAREHOUSES: Options = { lines: [5], layers: [{ wh: 'A', qty: 3, cost: 4 }, { wh: 'B', qty: 2, cost: 6 }] }
const closingLines = (rows: Awaited<ReturnType<World['journals']>>) => rows.flatMap((row) => row.lines).filter((line) => line.description?.startsWith('Allocated Inventory closed'))

for (const kit of [false, true]) {
  for (const kind of ['ims', 'shop'] as const) {
    test(`two warehouses, a refund of 1 to 4 then the rest ships: closed (${kit ? 'kit' : 'product'}, ${kind})`, { skip }, async () => {
      for (const q of [1, 2, 3, 4]) {
        await withWorld({ ...TWO_WAREHOUSES, kit }, async (w) => {
          await w.batch()
          await w.refund([q], kind)
          await w.finish()
          await w.assertClosed(`refund ${q}`)
        })
      }
    })
    test(`two lines, two layers in one warehouse, one unit of each refunded: closed (${kit ? 'kit' : 'product'}, ${kind})`, { skip }, async () => {
      await withWorld({ lines: [1, 4], layers: [{ wh: 'A', qty: 1, cost: 4 }, { wh: 'A', qty: 4, cost: 6 }], kit }, async (w) => {
        await w.batch()
        await w.refund([1, 1], kind)
        await w.finish()
        await w.assertClosed('lines 1+4')
      })
    })
  }
}

test('a service line that never ships does not keep the balance open', { skip }, async () => {
  await withWorld({ ...TWO_WAREHOUSES, service: true }, async (w) => {
    await w.batch()
    await w.refund([1])
    await w.finish()
    await w.assertClosed('with a service line')
  })
})

test('the balance smaller than the cost dispatched: the difference leaves Inventory, and a lost journal is rebuilt the same', { skip }, async () => {
  await withWorld(DEARER_DISPATCH, async (w) => {
    await w.batch()
    await w.refund([1, 1])
    await w.ship()
    await w.finish()
    await w.assertClosed('negative difference')
    const closing = closingLines(await w.journals())
    assert.equal(closing.length, 1)
    assert.ok((closing[0]!.credit ?? 0) > 0, `Inventory is credited (${JSON.stringify(closing)})`)

    const groupB = (await w.journals()).filter((row) => row.type === 'DAILY_BATCH_GROUP_B')
    assert.equal(groupB.length, 1)
    await w.db.accountingSyncLog.delete({ where: { id: groupB[0]!.id } })
    await w.batch()
    const rebuilt = (await w.journals()).filter((row) => row.type === 'DAILY_BATCH_GROUP_B')
    const bare = (lines: Entry[]) => lines.map((line) => `${line.accountCode} ${line.debit ?? 0} ${line.credit ?? 0} ${line.description}`).sort()
    assert.deepEqual(bare(rebuilt[0]!.lines), bare(groupB[0]!.lines))
    await w.assertClosed('after the rebuild')
  })
})

test('a late landed cost and the closing difference on one shipment add up, and are rebuilt the same', { skip }, async () => {
  await withWorld(DEARER_DISPATCH, async (w) => {
    await w.batch()
    await w.refund([1, 1])
    const [shipmentId] = await w.ship()
    const layer = await w.db.costLayer.findFirstOrThrow({ where: { productId: w.s.productId }, select: { id: true } })
    await w.db.shipment.update({ where: { id: shipmentId! }, data: { lateCostShares: [{ costLayerId: layer.id, purchaseOrderId: `late-${w.s.orderId}`, amount: 1 }] } })
    await w.batch()
    const b = await w.books()
    assert.equal(b.allocated, 0)
    assert.equal(b.transit, -1, 'the late share left Stock in Transit')
    const shipment = await w.db.shipment.findUniqueOrThrow({ where: { id: shipmentId! }, select: { allocatedReliefAmount: true, cogsBatchAmount: true, lateCostPostedTransitAmount: true, lateCostPostedInventoryRestoreAmount: true } })
    const restore = Number(shipment.lateCostPostedInventoryRestoreAmount)
    assert.equal(r2(Number(shipment.allocatedReliefAmount)), r2(Number(shipment.cogsBatchAmount) - Number(shipment.lateCostPostedTransitAmount) + restore), 'the stored restore is what the journal used')
    // The late cost alone gives back its share (1.00) and the closing difference (-2.00) comes on top of it.
    assert.equal(restore, -1)

    const before = (await w.journals()).find((row) => row.type === 'DAILY_BATCH_GROUP_B')!
    await w.db.accountingSyncLog.delete({ where: { id: before.id } })
    await w.batch()
    const after = (await w.journals()).find((row) => row.type === 'DAILY_BATCH_GROUP_B')!
    const bare = (lines: Entry[]) => lines.map((line) => `${line.accountCode} ${line.debit ?? 0} ${line.credit ?? 0} ${line.description}`).sort()
    assert.deepEqual(bare(after.lines), bare(before.lines))
    await w.db.transitSubledgerMovement.deleteMany({ where: { sourceRef: `late-${w.s.orderId}` } })
  })
})

async function reduceReservation(w: World, units: number) {
  const row = await w.db.orderAllocation.findFirstOrThrow({ where: { orderId: w.s.orderId } })
  const result = await (await import('@/app/actions/allocation')).updateAllocation(row.id, w.s.mainId, units)
  assert.equal(result.success, true, result.success ? '' : result.error)
}

test('a reservation reduced by hand while the allocation journal is queued: held while a unit is owed, closed when the order finishes', { skip }, async () => {
  await withWorld({ lines: [5], layers: [{ wh: 'A', qty: 2, cost: 4 }, { wh: 'A', qty: 3, cost: 6 }] }, async (w) => {
    await w.nightly()
    await reduceReservation(w, 4)
    await w.post()
    await w.finish()
    assert.ok((await w.books()).allocated > 0, 'a unit is still owed: nothing is closed')
    await w.refund([1])
    await w.assertClosed('the owed unit refunded')
  })
})

test('a refund still waiting when the last shipment is journaled: it closes the balance when it is retried, once', { skip }, async () => {
  await withWorld(TWO_WAREHOUSES, async (w) => {
    await w.batch()
    const refundId = await w.s.refundWaiting(1, { noWarehouse: true, lines: [{ lineId: w.lines[0]!, qty: 1 }] })
    await w.ship([4])
    await w.batch()
    assert.notEqual((await w.books()).allocated, 0, 'Group B leaves a waiting refund to close')
    await w.retry(refundId)
    await w.assertClosed('after the retry')
    await w.batch()
    await w.batch()
    await w.assertClosed('after two more runs')
  })
})

test('a finishing refund leaves alone what a dispatched, unjournaled shipment still has to relieve', { skip }, async () => {
  await withWorld(TWO_WAREHOUSES, async (w) => {
    await w.batch()
    await w.ship([2])
    await w.batch()
    await w.ship([2])
    await w.refund([1])
    await w.batch()
    await w.assertClosed('after the batch journals the last shipment')
    assert.equal((await w.belowZeroWarnings()).length, 0)
  })
})

test('closed once: further batch runs and a second refund add nothing', { skip }, async () => {
  await withWorld(TWO_WAREHOUSES, async (w) => {
    await w.batch()
    await w.refund([1])
    await w.finish()
    await w.batch()
    await w.assertClosed('after another run')
    await w.refund([1])
    await w.batch()
    assert.equal((await w.books()).allocated, 0)
  })
})

test('the refund that finishes a fully journaled order closes it, and cannot be deleted', { skip }, async () => {
  await withWorld(TWO_WAREHOUSES, async (w) => {
    await w.batch()
    await w.ship([4], 'B')
    await w.batch()
    const refundId = await w.refund([1])
    await w.assertClosed('refund of the unsent unit')
    const { evaluateRefundDeletion } = await import('@/lib/domain/sales/refund-delete-service')
    const verdict = await w.db.$transaction((tx) => evaluateRefundDeletion(tx as never, refundId))
    assert.equal(verdict.eligible, false)
    assert.ok(verdict.refusals.some((refusal) => /allocated inventory/i.test(refusal.message)), JSON.stringify(verdict.refusals))
  })
})

test('after the last shipment closed the balance, a later unwind of the allocation credits nothing more', { skip }, async () => {
  await withWorld(TWO_WAREHOUSES, async (w) => {
    await w.batch()
    await w.refund([1])
    await w.finish()
    await w.assertClosed('closed')
    const { reverseOrphanedAllocationPosting, lockSalesOrder } = await import('@/lib/domain/sales/allocation-service')
    await w.db.$transaction(async (tx) => {
      await lockSalesOrder(tx, w.s.orderId)
      await reverseOrphanedAllocationPosting(tx, w.s.orderId, [], { why: 'test' })
    })
    await w.assertClosed('after the unwind')
  })
})

test('Group B and the finishing refund at the same moment: exactly one of them closes', { skip }, async () => {
  for (let i = 0; i < 4; i += 1) {
    await withWorld(TWO_WAREHOUSES, async (w) => {
      await w.batch()
      await w.ship([4], 'B')
      await w.post()
      const [, refundId] = await Promise.all([w.nightly(), w.refund([1], 'ims', { settle: false })])
      await w.post()
      const made = await w.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { accountingRetryRequired: true } })
      if (made.accountingRetryRequired) await w.retry(refundId)
      await w.batch()
      await w.assertClosed(`run ${i}`)
    })
  }
})

test('the gates: without proof from stored data the last shipment closes nothing', { skip }, async () => {
  await withWorld(TWO_WAREHOUSES, async (w) => {
    await w.batch()
    await w.refund([1])
    await w.ship([2])
    await w.batch()
    const last = await w.ship([2])
    const { openAllocatedBalanceForClosing } = await import('@/lib/domain/accounting/allocated-close')
    const ask = () => w.db.$transaction(async (tx) => {
      const open = await openAllocatedBalanceForClosing(tx, { orderId: w.s.orderId, batchShipmentIds: new Set(last), otherBatchRelief: w.D(0), activeConnector: 'xero', allocatedInventoryAccount: '1210' })
      return open === null ? null : Number(open)
    })
    const open = await ask()
    assert.ok(open !== null && open > 0, `closable to begin with (${open})`)
    const order = await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId }, select: { inventoryAllocatedDate: true, refundStatus: true, allocationBatchSyncLogId: true } })
    const journaled = await w.db.shipment.findFirstOrThrow({ where: { orderId: w.s.orderId, shipmentJournalDate: { not: null } }, select: { id: true, allocatedReliefAmount: true } })
    const refundRow = await w.db.salesOrderRefund.findFirstOrThrow({ where: { orderId: w.s.orderId }, select: { id: true } })
    const setOrder = (data: Record<string, unknown>) => w.db.salesOrder.update({ where: { id: w.s.orderId }, data })
    const setShipment = (data: Record<string, unknown>) => w.db.shipment.update({ where: { id: journaled.id }, data })
    const setRefund = (data: Record<string, unknown>) => w.db.salesOrderRefund.update({ where: { id: refundRow.id }, data })
    const setJournal = (status: 'SYNCED' | 'CANCELLED') => w.db.accountingSyncLog.update({ where: { id: order.allocationBatchSyncLogId! }, data: { status } })

    const gates: Array<[string, () => Promise<unknown>, () => Promise<unknown>]> = [
      ['the allocation journal did not post', () => setJournal('CANCELLED'), () => setJournal('SYNCED')],
      ['Group A2 still owes a pass', () => setOrder({ inventoryAllocatedDate: null }), () => setOrder({ inventoryAllocatedDate: order.inventoryAllocatedDate })],
      ['the order is refunded in full', () => setOrder({ refundStatus: 'FULL' }), () => setOrder({ refundStatus: order.refundStatus })],
      ['a shipment was costed straight from Inventory', () => setShipment({ cogsRelievedFromInventoryAt: new Date() }), () => setShipment({ cogsRelievedFromInventoryAt: null })],
      ['a journaled shipment records no relief', () => setShipment({ allocatedReliefAmount: null }), () => setShipment({ allocatedReliefAmount: journaled.allocatedReliefAmount })],
      ['a refund is waiting', () => setRefund({ accountingRetryRequired: true }), () => setRefund({ accountingRetryRequired: false })],
      ['an order-level reversal from before per-refund ones', () => w.db.accountingSyncLog.create({ data: { connector: 'xero', type: 'UNEARNED_REV_REVERSAL', status: 'SYNCED', referenceType: 'SalesOrder', referenceId: w.s.orderId, payload: { lines: [] } } }), () => w.db.accountingSyncLog.deleteMany({ where: { referenceType: 'SalesOrder', referenceId: w.s.orderId, type: 'UNEARNED_REV_REVERSAL' } })],
    ]
    for (const [name, tamper, restore] of gates) {
      await tamper()
      assert.equal(await ask(), null, name)
      await restore()
      assert.equal(await ask(), open, `${name}: restored`)
    }
  })
})

test('a balance already below zero is not written back by Group B, and is reported', { skip }, async () => {
  await withWorld(TWO_WAREHOUSES, async (w) => {
    await w.batch()
    await w.refund([1])
    await w.ship([2])
    await w.batch()
    // As if the first shipment's journal had credited 100.00 more than it did.
    const first = await w.db.shipment.findFirstOrThrow({ where: { orderId: w.s.orderId, shipmentJournalDate: { not: null } }, select: { id: true, allocatedReliefAmount: true } })
    await w.db.shipment.update({ where: { id: first.id }, data: { allocatedReliefAmount: w.D(Number(first.allocatedReliefAmount) + 100) } })
    await w.finish()
    const reliefs = await w.db.shipment.findMany({ where: { orderId: w.s.orderId }, select: { id: true, allocatedReliefAmount: true, cogsBatchAmount: true, lateCostPostedInventoryRestoreAmount: true } })
    const last = reliefs.find((row) => row.id !== first.id)!
    assert.equal(Number(last.allocatedReliefAmount), Number(last.cogsBatchAmount), 'the last shipment relieves its own cost, as before')
    assert.equal(last.lateCostPostedInventoryRestoreAmount, null)
    assert.equal((await w.belowZeroWarnings()).length, 1)
  })
})

/** A finished-but-for-one-unit order with 1.00 more left in Allocated than the last unit's own pins explain. */
async function oneUnitFromFinished(w: World, extraRecordedRelief: number) {
  await w.batch()
  await w.ship([4], 'B')
  await w.batch()
  const shipment = await w.db.shipment.findFirstOrThrow({ where: { orderId: w.s.orderId, allocatedReliefAmount: { gt: 0 } }, select: { id: true, allocatedReliefAmount: true } })
  await w.db.shipment.update({ where: { id: shipment.id }, data: { allocatedReliefAmount: w.D(Number(shipment.allocatedReliefAmount) + extraRecordedRelief) } })
  return shipment.id
}
const refundRelief = async (w: World, refundId: string) => Number((await w.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { allocatedReliefAmount: true } })).allocatedReliefAmount)

test('the gates of the finishing refund: it takes what is left only where nothing can still change it', { skip }, async () => {
  type Gate = [string, (w: World, shipmentId: string) => Promise<unknown>]
  // The record says 1.00 LESS was relieved than the journal did, so 1.00 more than the pins is left to take.
  const gates: Array<Gate | null> = [
    null,
    ['Group A2 still owes a pass', (w) => w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { inventoryAllocatedDate: null } })],
    ['a shipment was costed straight from Inventory', (w, id) => w.db.shipment.update({ where: { id }, data: { cogsRelievedFromInventoryAt: new Date() } })],
  ]
  const taken: number[] = []
  for (const gate of gates) {
    await withWorld(TWO_WAREHOUSES, async (w) => {
      const shipmentId = await oneUnitFromFinished(w, -1)
      await gate?.[1](w, shipmentId)
      taken.push(await refundRelief(w, await w.refund([1])))
    })
  }
  assert.equal(taken[0], r2(taken[1]! + 1), 'closes: the extra 1.00 is taken')
  assert.equal(taken[2], taken[1], 'and by no gated case')
})

test('a balance already below zero is not written back by a refund, and is reported', { skip }, async () => {
  await withWorld(TWO_WAREHOUSES, async (w) => {
    await oneUnitFromFinished(w, 100)
    // The journal cannot back the inflated record, so give it the matching credit: a genuinely over-credited account.
    const journal = (await w.journals()).find((row) => row.type === 'DAILY_BATCH_GROUP_B')!
    await w.db.accountingSyncLog.update({ where: { id: journal.id }, data: { payload: { lines: journal.lines.map((line) => (line.accountCode === '1210' ? { ...line, credit: (line.credit ?? 0) + 100 } : line)) } } })
    const refundId = await w.refund([1])
    assert.equal(await refundRelief(w, refundId), 0, 'nothing negative is recorded')
    assert.equal((await w.belowZeroWarnings()).length, 1)
  })
})

/** Reprice warehouse A's layers: the fixture rounds costs to pence, these tests need units under half a penny. */
async function cheapWarehouseA(w: World, unitCost: number) {
  await w.db.costLayer.updateMany({ where: { warehouseId: w.whId.A, productId: { in: w.s.parts.map((part) => part.productId) } }, data: { unitCostBase: w.D(unitCost) } })
}
async function addFromWarehouseB(w: World, units: number) {
  const result = await (await import('@/app/actions/allocation')).addAllocation(w.s.orderId, w.lines[0]!, w.s.productId, w.whId.B, units)
  assert.equal(result.success, true, result.success ? '' : result.error)
}
/** A removal the sweep must not act on posts no journal at all, not an empty one. */
const assertNoEmptyReversal = async (w: World) => assert.deepEqual(
  (await w.journals()).filter((row) => row.type === 'ALLOCATION_REVERSAL' && row.lines.every((line) => !line.debit && !line.credit)),
  [],
)
const stampOf = async (w: World) => (await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId }, select: { inventoryAllocatedDate: true } })).inventoryAllocatedDate

for (const [units, unitCost] of [[2, 0.004], [10, 0.0049]] as const) {
  test(`${units} units at ${unitCost} taken off one at a time: the balance is closed and later units are reclassified`, { skip }, async () => {
    await withWorld({ lines: [units], layers: [{ wh: 'A', qty: units, cost: 4 }, { wh: 'B', qty: units, cost: 4 }] }, async (w) => {
      await cheapWarehouseA(w, unitCost)
      await w.batch()
      const debited = await w.net('1210')
      assert.ok(debited > 0, 'the cheap units were debited')
      for (let left = units - 1; left >= 0; left -= 1) {
        await reduceReservation(w, left)
        await w.post()
        if (left > 0) assert.equal(await w.net('1210'), debited, `nothing is taken while ${left} unit(s) are still reserved`)
      }
      const emptied = await w.net('1210')
      await assertNoEmptyReversal(w)
      await addFromWarehouseB(w, units)
      const handedBack = (await stampOf(w)) === null
      await w.batch()
      const debitedAgain = await w.net('1210')
      await w.finish()
      // Inventory moved by the units that shipped from the second warehouse (the layer value at the start predates the repricing).
      assert.deepEqual(
        { emptied, handedBack, debitedAgain, end: await w.net('1210'), inventory: await w.net('1200') },
        { emptied: 0, handedBack: true, debitedAgain: units * 4, end: 0, inventory: -units * 4 },
      )
    })
  })
}

test('one re-allocation that swaps the accounted product for another: the new product is reclassified', { skip }, async () => {
  await withWorld({ lines: [5], layers: [{ wh: 'A', qty: 5, cost: 3 }] }, async (w) => {
    await w.batch()
    const other = await w.db.product.create({ data: { sku: `SWAP-${randomUUID().slice(0, 8)}`, name: 'other', type: 'SIMPLE', oversellAllowed: false }, select: { id: true } })
    try {
      await w.db.costLayer.create({ data: { productId: other.id, warehouseId: w.whId.A, receivedQty: w.D(5), remainingQty: w.D(5), unitCostBase: w.D(3) } })
      await w.db.stockLevel.create({ data: { productId: other.id, warehouseId: w.whId.A, quantity: w.D(5), reservedQty: w.D(0) } })
      // Not a path the app takes (both line rewriters release first): the line's product changes under its reservation.
      await w.db.salesOrderLine.update({ where: { id: w.lines[0]! }, data: { productId: other.id, fulfillmentRequirements: w.s.rig.Prisma.DbNull } })
      await w.s.allocate()
      const handedBack = (await stampOf(w)) === null
      const retained = (await w.s.activity('allocation_accounting_stage_retained')).length
      await w.batch()
      assert.deepEqual({ handedBack, retained, debited: await w.net('1210') }, { handedBack: true, retained: 0, debited: 15 })
    } finally {
      await w.db.orderAllocation.deleteMany({ where: { productId: other.id } })
      await w.db.salesOrderLine.updateMany({ where: { productId: other.id }, data: { productId: w.s.productId } })
      await w.db.costLayer.deleteMany({ where: { productId: other.id } })
      await w.db.stockLevel.deleteMany({ where: { productId: other.id } })
      await w.db.product.delete({ where: { id: other.id } }).catch(() => {})
    }
  })
})

test('a line refunded before shipping while the waiting line takes its stock: the waiting line is reclassified', { skip }, async () => {
  await withWorld({ lines: [3, 2], layers: [{ wh: 'A', qty: 3, cost: 4 }] }, async (w) => {
    await w.batch()
    const held = await w.db.orderAllocation.findMany({ where: { orderId: w.s.orderId }, select: { lineId: true, qty: true } })
    assert.equal(held.length, 1, 'one line is reserved, the other waits')
    const first = w.lines.indexOf(held[0]!.lineId)
    assert.equal(Number(held[0]!.qty), [3, 2][first], 'the reserved line is reserved in full')
    const waiting = [3, 2][1 - first]!
    await w.refund(w.lines.map((id) => (id === held[0]!.lineId ? Number(held[0]!.qty) : 0)))
    const handedBack = (await stampOf(w)) === null
    await w.batch()
    const debitedAgain = await w.net('1210')
    await w.ship(w.lines.map((id) => (id === held[0]!.lineId ? 0 : 1)))
    await w.batch()
    const afterOne = await w.net('1210')
    assert.deepEqual({ handedBack, debitedAgain, afterOne }, { handedBack: true, debitedAgain: waiting * 4, afterOne: (waiting - 1) * 4 })
    await w.finish()
    await w.assertClosed('the waiting line shipped')
  })
})

test('removing the last cheap units does not sweep up what a refused reversal left open', { skip }, async () => {
  await withWorld({ lines: [3], layers: [{ wh: 'A', qty: 2, cost: 6 }, { wh: 'A', qty: 1, cost: 4 }] }, async (w) => {
    await w.db.costLayer.updateMany({ where: { warehouseId: w.whId.A, unitCostBase: w.D(6), productId: w.s.productId }, data: { unitCostBase: w.D(0.004) } })
    // The allocation journal is still queued, so the reversal of the 4.00 unit is refused and left to the operator.
    await w.nightly()
    await reduceReservation(w, 2)
    assert.equal((await w.s.activity('allocation_reversal_unproved')).length + (await w.s.activity('allocation_reversal_unqueued')).length, 1)
    await w.post()
    await reduceReservation(w, 1)
    await reduceReservation(w, 0)
    assert.equal(await w.net('1210'), 4.01, 'still standing for the hand posting the operator was told about')
    await assertNoEmptyReversal(w)
  })
})
