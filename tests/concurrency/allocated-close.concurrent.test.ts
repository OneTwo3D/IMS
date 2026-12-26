import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { parseCostLayerSnapshot, type CostLayerSnapshotEntry } from '@/lib/cost-layer-snapshots'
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
  let valueAtStart = await layerValue()
  /** Receive more stock, as a backorder's goods arriving, and allocate what is still owed. */
  const restock = async (qty: number, cost: number, wh: 'A' | 'B' = 'A') => {
    for (const part of s.parts) {
      const units = qty * part.factor
      const unit = r2((cost * part.unitCost) / 4)
      await db.costLayer.create({ data: { productId: part.productId, warehouseId: whId[wh], receivedQty: D(units), remainingQty: D(units), unitCostBase: D(unit), receivedAt: new Date() } })
      await db.stockLevel.upsert({ where: { productId_warehouseId: { productId: part.productId, warehouseId: whId[wh] } }, create: { productId: part.productId, warehouseId: whId[wh], quantity: D(units), reservedQty: D(0) }, update: { quantity: { increment: D(units) } } })
      valueAtStart += units * unit
    }
    await s.allocate()
  }
  /** Somebody else sends `units` of the oldest stock: what this order pinned there now ships from a later layer. */
  const sendElsewhere = async (units: number) => {
    for (const part of s.parts) {
      const layer = await db.costLayer.findFirstOrThrow({ where: { productId: part.productId, remainingQty: { gt: 0 } }, orderBy: { receivedAt: 'asc' }, select: { id: true, unitCostBase: true, warehouseId: true } })
      const qty = units * part.factor
      await db.costLayer.update({ where: { id: layer.id }, data: { remainingQty: { decrement: qty } } })
      await db.stockLevel.update({ where: { productId_warehouseId: { productId: part.productId, warehouseId: layer.warehouseId } }, data: { quantity: { decrement: qty } } })
      valueAtStart -= qty * Number(layer.unitCostBase)
    }
  }
  /** A line added to the order after the fact (the same product), then allocated. */
  const addLine = async (qty: number) => {
    const line = await db.salesOrderLine.create({ data: { orderId: s.orderId, productId: s.productId, description: 'sh', qty: D(qty), unitPriceForeign: D(10), unitPriceBase: D(10), taxForeign: D(0), taxBase: D(0), totalForeign: D(10 * qty), totalBase: D(10 * qty), taxRateId: zero.id }, select: { id: true } })
    lines.push(line.id)
    const total = await db.salesOrder.findUniqueOrThrow({ where: { id: s.orderId }, select: { subtotalForeign: true, totalForeign: true, subtotalBase: true, totalBase: true } })
    await db.salesOrder.update({ where: { id: s.orderId }, data: { subtotalForeign: total.subtotalForeign.add(10 * qty), totalForeign: total.totalForeign.add(10 * qty), subtotalBase: total.subtotalBase.add(10 * qty), totalBase: total.totalBase.add(10 * qty) } })
    await s.allocate()
  }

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
  const refund = async (units: number[], kind: 'ims' | 'shop' = 'ims', options: { goods?: boolean; settle?: boolean; wait?: boolean } = {}) => {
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
      kind === 'shop' ? { internalBypassToken: INTERNAL_ACTION_BYPASS, externalRefundId: ++externalId } : options.wait ? { internalBypassToken: INTERNAL_ACTION_BYPASS, waitForPayment: true } : shipped > 0 ? { goodsCameBack: Boolean(options.goods) } : undefined,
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
    for (const row of await journals()) {
      const debit = r2(row.lines.reduce((sum, line) => sum + (line.debit ?? 0), 0))
      const credit = r2(row.lines.reduce((sum, line) => sum + (line.credit ?? 0), 0))
      assert.equal(debit, credit, `${label}: ${row.type} balances (${JSON.stringify(row.lines)})`)
    }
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
  return { s, db, D, lines, whId, post, nightly, batch, ship, refund, retry, journals, net, books, finish, assertClosed, belowZeroWarnings, restock, addLine, sendElsewhere, clean }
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
      const open = await openAllocatedBalanceForClosing(tx, { orderId: w.s.orderId, batchShipmentIds: new Set(last), otherBatchRelief: w.D(0), closingRelief: w.D(0), activeConnector: 'xero', allocatedInventoryAccount: '1210' })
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
  // Named, not "the first": marking warehouse B's shipment instead would free B's 6.00 pins for the refund.
  const shipment = await w.db.shipment.findFirstOrThrow({ where: { orderId: w.s.orderId, warehouseId: w.whId.A, allocatedReliefAmount: { gt: 0 } }, select: { id: true, allocatedReliefAmount: true } })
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
  // A failure prints the rows it was decided on.
  const seen: unknown[] = []
  for (const gate of gates) {
    await withWorld(TWO_WAREHOUSES, async (w) => {
      const shipmentId = await oneUnitFromFinished(w, -1)
      await gate?.[1](w, shipmentId)
      const refundId = await w.refund([1])
      taken.push(await refundRelief(w, refundId))
      seen.push({
        gate: gate?.[0] ?? 'none',
        flaggedShipmentId: shipmentId,
        order: await w.db.salesOrder.findUnique({ where: { id: w.s.orderId } }),
        shipments: await w.db.shipment.findMany({ where: { orderId: w.s.orderId }, include: { lines: true } }),
        refund: await w.db.salesOrderRefund.findUnique({ where: { id: refundId }, include: { lines: true } }),
        allocations: await w.db.orderAllocation.findMany({ where: { orderId: w.s.orderId } }),
        journals: await w.journals(),
      })
    })
  }
  const detail = () => `\n${JSON.stringify({ taken, seen }, null, 1)}`
  if (taken[0] !== r2(taken[1]! + 1)) assert.fail(`closes: the extra 1.00 is taken${detail()}`)
  if (taken[2] !== taken[1]) assert.fail(`and by no gated case${detail()}`)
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

// A second allocation pass and the last shipment in the same night: the pass's journal is still queued when Group B runs.

/** 4 units at 4.00 in stock against `ordered`: the rest is a backorder. */
const BACKORDER = (lines: number[], kit = false): Options => ({ lines, layers: [{ wh: 'A', qty: 4, cost: 4 }], kit })

for (const kit of [false, true]) {
  test(`a backorder restocked and shipped the same night as its allocation pass is closed (${kit ? 'kit' : 'product'})`, { skip }, async () => {
    await withWorld(BACKORDER([6], kit), async (w) => {
      await w.batch()
      await w.ship()
      await w.batch()
      await w.restock(2, 9)
      await w.ship()
      await w.batch()
      await w.assertClosed('restocked, allocated and shipped the same day')
    })
  })
}

test('all of a backorder shipped together after the restock, the same night, is closed', { skip }, async () => {
  await withWorld(BACKORDER([6]), async (w) => {
    await w.batch()
    await w.restock(2, 9)
    await w.ship()
    await w.batch()
    await w.assertClosed('six together')
  })
})

test('the same with the restock in the other warehouse', { skip }, async () => {
  await withWorld(BACKORDER([6]), async (w) => {
    await w.batch()
    await w.ship()
    await w.batch()
    await w.restock(2, 12, 'B')
    await w.ship()
    await w.batch()
    await w.assertClosed('two warehouses')
  })
})

test('a same-night second pass whose pinned stock was sent elsewhere: the difference leaves Inventory', { skip }, async () => {
  await withWorld({ lines: [6], layers: [{ wh: 'A', qty: 5, cost: 4 }] }, async (w) => {
    await w.batch()
    await w.ship([3])
    await w.batch()
    await w.restock(2, 9)
    await w.sendElsewhere(1)
    await w.ship()
    await w.batch()
    await w.assertClosed('sent elsewhere')
    assert.equal((await w.belowZeroWarnings()).length, 0)
  })
})

test('two lines, a refund and a same-night restock are closed', { skip }, async () => {
  await withWorld(BACKORDER([2, 4]), async (w) => {
    await w.batch()
    await w.ship()
    await w.batch()
    await w.refund([0, 1])
    await w.restock(2, 9)
    await w.ship()
    await w.batch()
    await w.assertClosed('two lines with a refund')
  })
})

test('a line added and shipped the same night is closed', { skip }, async () => {
  await withWorld({ lines: [4], layers: [{ wh: 'A', qty: 4, cost: 4 }, { wh: 'A', qty: 2, cost: 9 }] }, async (w) => {
    await w.batch()
    await w.ship([2])
    await w.batch()
    await w.addLine(2)
    await w.ship()
    await w.batch()
    await w.assertClosed('line added')
  })
})

test('a line added after the order closed is closed again when it ships', { skip }, async () => {
  await withWorld(TWO_WAREHOUSES, async (w) => {
    await w.batch()
    await w.ship()
    await w.batch()
    await w.assertClosed('first time')
    // As an order re-opened to take another line.
    await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { status: 'ALLOCATED' } })
    await w.restock(2, 9)
    await w.addLine(2)
    await w.ship()
    await w.batch()
    await w.assertClosed('after the added line')
  })
})

test('a second allocation pass values the new units at their own layer, not the one the order already holds', { skip }, async () => {
  await withWorld(BACKORDER([6]), async (w) => {
    await w.batch()
    await w.restock(2, 9)
    await w.batch()
    const order = await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId }, select: { allocationBatchAmount: true } })
    assert.equal(Number(order.allocationBatchAmount), 34, '4 at 4.00 and 2 at 9.00')
  })
})

/** The allocation journal of a two-pass order, tampered with, asked at the moment Group B would ask. */
async function withSecondPassQueued(body: (w: World, journalId: string, ask: () => Promise<number | null>) => Promise<void>) {
  await withWorld(BACKORDER([6]), async (w) => {
    await w.batch()
    await w.ship()
    await w.batch()
    await w.restock(2, 9)
    await w.nightly() // A2 queues the second pass; nothing is left to ship yet, so nothing closes
    const order = await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId }, select: { allocationBatchSyncLogId: true } })
    const last = await w.ship()
    const { openAllocatedBalanceForClosing } = await import('@/lib/domain/accounting/allocated-close')
    const ask = () => w.db.$transaction(async (tx) => {
      const open = await openAllocatedBalanceForClosing(tx, { orderId: w.s.orderId, batchShipmentIds: new Set(last), otherBatchRelief: w.D(0), closingRelief: w.D(0), activeConnector: 'xero', allocatedInventoryAccount: '1210' })
      return open === null ? null : Number(open)
    })
    await body(w, order.allocationBatchSyncLogId!, ask)
  })
}

test('a queued allocation journal counts for closing only while it is queued on the active connector', { skip }, async () => {
  await withSecondPassQueued(async (w, journalId, ask) => {
    const set = (data: Record<string, unknown>) => w.db.accountingSyncLog.update({ where: { id: journalId }, data })
    const original = await w.db.accountingSyncLog.findUniqueOrThrow({ where: { id: journalId }, select: { status: true, connector: true, payload: true } })
    assert.equal(original.status, 'PENDING')
    const open = await ask()
    assert.ok(open !== null && open > 0, `queued: closable (${open})`)
    await set({ status: 'PROCESSING' })
    assert.equal(await ask(), open, 'in flight counts too')
    await set({ status: 'CANCELLED' })
    assert.equal(await ask(), null, 'cancelled')
    await set({ status: 'FAILED' })
    assert.equal(await ask(), null, 'failed')
    await set({ status: 'PENDING', connector: 'quickbooks' })
    assert.equal(await ask(), null, 'another connector')
    await set({ connector: 'xero', payload: { lines: [] } })
    assert.equal(await ask(), null, 'a queued journal that does not carry the debit')
    await set({ payload: original.payload as object })
    assert.equal(await ask(), open)
  })
})

test('a balance that cannot be closed because the allocation journal failed is reported once', { skip }, async () => {
  await withSecondPassQueued(async (w, journalId, ask) => {
    await w.db.accountingSyncLog.update({ where: { id: journalId }, data: { status: 'FAILED' } })
    assert.equal(await ask(), null)
    assert.equal(await ask(), null)
    const warnings = await w.s.activity('allocated_inventory_close_unproven')
    assert.equal(warnings.length, 1)
    assert.equal(warnings[0]!.level, 'WARNING')
    assert.match(warnings[0]!.description, /one or more of the allocation journals is FAILED\./)
    assert.match(warnings[0]!.description, /Retry the failed journal on the Sync page first/)
    assert.match(warnings[0]!.description, /check whether a refund has been requested since the retried journal posted: such a refund clears the balance itself/)
    assert.match(warnings[0]!.description, /requested before that, including one still waiting for its payment, does not/)
    // The proof's own reason talks about reversing the debit by hand, which is not what is being asked here.
    assert.doesNotMatch(warnings[0]!.description, /revers|nothing to undo/i)
  })
})

test('a cancelled allocation journal is not described as one that can be retried', { skip }, async () => {
  await withSecondPassQueued(async (w, journalId, ask) => {
    await w.db.accountingSyncLog.update({ where: { id: journalId }, data: { status: 'CANCELLED' } })
    assert.equal(await ask(), null)
    const [warning] = await w.s.activity('allocated_inventory_close_unproven')
    assert.match(warning!.description, /one or more of the allocation journals is CANCELLED\./)
    assert.match(warning!.description, /A cancelled journal cannot be retried/)
    // Two passes: each is named with what it debited, and the entries are about their total.
    assert.match(warning!.description, /IMS debited £34\.00 in 2 journals: pass 1, £16\.00 \(SYNCED[^)]*\); pass 2, £18\.00 \(CANCELLED[^)]*\)\./)
    assert.match(warning!.description, /If all £34\.00 of the allocation journals was posted/)
    assert.doesNotMatch(warning!.description, /refund/i)
    assert.doesNotMatch(warning!.description, /Retry the failed journal/)
  })
})

/**
 * The warning gives an entry per state of the ledger. Each is applied to the real journals here: with the allocation journal
 * cancelled, the account holds only what IMS credited; adding what really reached the ledger and the entry must give zero.
 */
const WARNED: Array<{ name: string; options: Options; debit: number; credited: number; sendElsewhere?: number }> = [
  { name: 'left in the account', options: { lines: [5], layers: [{ wh: 'A', qty: 5, cost: 4 }, { wh: 'A', qty: 5, cost: 2.4 }] }, debit: 20, credited: 12, sendElsewhere: 5 },
  { name: 'overdrawn', options: { lines: [5], layers: [{ wh: 'A', qty: 5, cost: 4 }, { wh: 'A', qty: 5, cost: 6 }] }, debit: 20, credited: 30, sendElsewhere: 5 },
]
for (const c of WARNED) {
  test(`a cancelled allocation journal: the warning's entry is right whether it posted, did not, or posted in part (${c.name})`, { skip }, async () => {
    await withWorld(c.options, async (w) => {
      await w.batch()
      const order = await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId }, select: { allocationBatchSyncLogId: true, allocationBatchAmount: true } })
      assert.equal(Number(order.allocationBatchAmount), c.debit)
      await w.db.accountingSyncLog.update({ where: { id: order.allocationBatchSyncLogId! }, data: { status: 'CANCELLED' } })
      if (c.sendElsewhere) await w.sendElsewhere(c.sendElsewhere)
      await w.ship()
      // The run also says it will not recreate the cancelled journal; its Group B pass still runs.
      await w.s.rig.runDailyBatchSync()
      await w.post()
      const [warning, ...more] = await w.s.activity('allocated_inventory_close_unproven')
      assert.equal(more.length, 0)
      const text = warning!.description
      /** 1210 as DR positive: without the cancelled journal. */
      const actual = (await w.books()).allocated
      assert.equal(actual, -c.credited)
      const entry = (pattern: RegExp) => {
        const found = pattern.exec(text)
        assert.ok(found, `${pattern} in: ${text}`)
        return (found[1] === 'DR Inventory / CR Allocated Inventory' ? -1 : 1) * Number(found[2])
      }
      const figure = '(DR (?:Inventory|Allocated Inventory) / CR (?:Inventory|Allocated Inventory)) £([0-9]+\\.[0-9]{2})'
      // Posted in full (another way): the ledger holds the debit as well.
      assert.equal(r2(actual + c.debit + entry(new RegExp(`all £${c.debit.toFixed(2)} of the allocation journal was posted[^.]*?post ${figure}`))), 0, 'posted')
      // Not posted at all: the entry for a posted journal must not be used.
      assert.equal(r2(actual + entry(new RegExp(`none of it was posted, do not post that entry[^£]*?${figure}`))), 0, 'not posted')
      // Posted in part, or unknown: the stated rule, for any amount that reached the ledger.
      assert.match(text, new RegExp(`only part of it was posted, post the difference between that part and the £${c.credited.toFixed(2)} credited: DR Inventory / CR Allocated Inventory if the part is larger, DR Allocated Inventory / CR Inventory if it is smaller`))
      assert.match(text, /If you have already posted a correction for an earlier warning on this order, post only the difference/)
      // No refund closes the account after a cancelled journal, so the warning does not send the reader to wait for one.
      assert.doesNotMatch(text, /refund/i)
    })
  })
}

test('once a journal that had not reached the ledger has posted, a later refund clears the balance itself', { skip }, async () => {
  await withWorld(WARNED[0]!.options, async (w) => {
    await w.batch()
    const order = await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId }, select: { allocationBatchSyncLogId: true } })
    const journal = (status: 'CANCELLED' | 'SYNCED') => w.db.accountingSyncLog.update({ where: { id: order.allocationBatchSyncLogId! }, data: { status } })
    await journal('CANCELLED')
    await w.sendElsewhere(5)
    await w.ship()
    await w.s.rig.runDailyBatchSync()
    await w.post()
    assert.equal((await w.s.activity('allocated_inventory_close_unproven')).length, 1)
    await journal('SYNCED')
    assert.equal((await w.books()).allocated, 8, 'the daily batch does not come back to it')
    await w.refund([1])
    assert.equal((await w.books()).allocated, 0)
  })
})

test('a refund waiting for its payment does not move Allocated Inventory when paid, and the warning does not send the reader to wait for it', { skip }, async () => {
  await withWorld(WARNED[0]!.options, async (w) => {
    await w.batch()
    const order = await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId }, select: { allocationBatchSyncLogId: true } })
    await w.db.accountingSyncLog.update({ where: { id: order.allocationBatchSyncLogId! }, data: { status: 'CANCELLED' } })
    await w.sendElsewhere(5)
    const refundId = await w.refund([1], 'ims', { wait: true, settle: false })
    await w.post()
    await w.ship()
    await w.s.rig.runDailyBatchSync()
    await w.post()
    const [warning] = await w.s.activity('allocated_inventory_close_unproven')
    assert.doesNotMatch(warning!.description, /refund/i)
    const { balance, credited } = warning!.metadata as { balance: number; credited: number }
    const before = (await w.books()).allocated
    assert.equal(before, -credited)
    const waiting = await w.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { paymentState: true } })
    assert.equal(waiting.paymentState, 'WAITING')
    const { settleRefund } = await import('@/lib/domain/sales/refund-settlement')
    const settled = await settleRefund(refundId, 'BY_HAND', 10, new Date().toISOString().slice(0, 10))
    assert.equal(settled.ok, true, JSON.stringify(settled))
    await w.post()
    const after = (await w.books()).allocated
    assert.equal(after, before, 'recording the payment moves nothing in Allocated Inventory')
    assert.equal(r2(after + (balance + credited) - balance), 0, 'the warned entry, on a journal that posted, leaves nothing')
    assert.match(warning!.description, new RegExp(`post DR Inventory / CR Allocated Inventory £${balance.toFixed(2)} by hand`))
  })
})

test('the same balance with another amount credited is warned about again', { skip }, async () => {
  await withSecondPassQueued(async (w, journalId) => {
    await w.db.accountingSyncLog.update({ where: { id: journalId }, data: { status: 'FAILED' } })
    const { openAllocatedBalanceForClosing } = await import('@/lib/domain/accounting/allocated-close')
    const last = await w.db.shipment.findMany({ where: { orderId: w.s.orderId, shipmentJournalDate: null }, select: { id: true } })
    const ask = (closingRelief: number) => w.db.$transaction((tx) => openAllocatedBalanceForClosing(tx, { orderId: w.s.orderId, batchShipmentIds: new Set(last.map((row) => row.id)), otherBatchRelief: w.D(0), closingRelief: w.D(closingRelief), activeConnector: 'xero', allocatedInventoryAccount: '1210' }))
    await ask(0)
    await ask(0)
    assert.equal((await w.s.activity('allocated_inventory_close_unproven')).length, 1)
    const { allocationBatchAmount } = await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId }, select: { allocationBatchAmount: true } })
    await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { allocationBatchAmount: allocationBatchAmount!.add(1) } })
    await ask(1)
    const figures = (await w.s.activity('allocated_inventory_close_unproven')).map((row) => row.metadata as { balance: number; credited: number })
    assert.equal(figures.length, 2)
    assert.equal(figures[1]!.balance, figures[0]!.balance)
    assert.equal(r2(figures[1]!.credited - figures[0]!.credited), 1)
  })
})

test('with nothing credited, the warning says what to post for a journal that posted in part', { skip }, async () => {
  await withSecondPassQueued(async (w, journalId, ask) => {
    await w.db.accountingSyncLog.update({ where: { id: journalId }, data: { status: 'CANCELLED' } })
    await w.db.shipment.updateMany({ where: { orderId: w.s.orderId }, data: { allocatedReliefAmount: w.D(0) } })
    await ask()
    const [warning] = await w.s.activity('allocated_inventory_close_unproven')
    assert.equal((warning!.metadata as { credited: number }).credited, 0)
    assert.match(warning!.description, /If none of it was posted, do not post any entry\. If only part of it was posted, post DR Inventory \/ CR Allocated Inventory for that part\./)
  })
})

test('the amount warned about is what would be left after the closing shipment\'s own credit', { skip }, async () => {
  await withSecondPassQueued(async (w, journalId) => {
    await w.db.accountingSyncLog.update({ where: { id: journalId }, data: { status: 'FAILED' } })
    const order = await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId }, select: { allocationBatchAmount: true, shipments: { select: { allocatedReliefAmount: true } } } })
    const relieved = order.shipments.reduce((sum, shipment) => sum + Number(shipment.allocatedReliefAmount ?? 0), 0)
    const { openAllocatedBalanceForClosing } = await import('@/lib/domain/accounting/allocated-close')
    const last = await w.db.shipment.findMany({ where: { orderId: w.s.orderId, shipmentJournalDate: null }, select: { id: true } })
    await w.db.$transaction((tx) => openAllocatedBalanceForClosing(tx, { orderId: w.s.orderId, batchShipmentIds: new Set(last.map((row) => row.id)), otherBatchRelief: w.D(0), closingRelief: w.D(7), activeConnector: 'xero', allocatedInventoryAccount: '1210' }))
    const [warning] = await w.s.activity('allocated_inventory_close_unproven')
    const expected = r2(Number(order.allocationBatchAmount) - relieved - 7)
    assert.ok(Math.abs(expected) > 0.005)
    assert.equal((warning!.metadata as { balance: number }).balance, expected)
    assert.match(warning!.description, new RegExp(`£${Math.abs(expected).toFixed(2).replace('.', '\\.')} would be left`))
  })
})

test('a debit that was wholly a shadow is not reported: it is not IMS\'s to correct', { skip }, async () => {
  await withSecondPassQueued(async (w, _journalId, ask) => {
    const order = await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId }, select: { allocationBatchPasses: true } })
    const ids = (order.allocationBatchPasses as Array<{ syncLogId: string }>).map((pass) => pass.syncLogId)
    assert.equal(ids.length, 2)
    await w.db.accountingSyncLog.updateMany({ where: { id: { in: ids } }, data: { status: 'CANCELLED' } })
    for (const id of ids) await w.db.outboundShadowWrite.create({ data: { destination: 'xero', operation: 'inventory.journals', subjectType: 'DailyBatch', subjectId: id, payloadDigest: 'a'.repeat(64), reason: 'no_grant', owner: 'xeroom', phase: 'P1', grantState: 'absent', accountingSyncLogId: id } })
    try {
      assert.equal(await ask(), null)
      assert.equal((await w.s.activity('allocated_inventory_close_unproven')).length, 0)
    } finally {
      await w.db.outboundShadowWrite.deleteMany({ where: { accountingSyncLogId: { in: ids } } })
    }
  })
})

test('the below-zero warning states the balance after the journal, once, and says so if already corrected', { skip }, async () => {
  await withWorld(TWO_WAREHOUSES, async (w) => {
    await w.batch()
    await w.ship([2])
    await w.batch()
    const first = await w.db.shipment.findFirstOrThrow({ where: { orderId: w.s.orderId, shipmentJournalDate: { not: null } }, select: { id: true, allocatedReliefAmount: true } })
    await w.db.shipment.update({ where: { id: first.id }, data: { allocatedReliefAmount: w.D(Number(first.allocatedReliefAmount) + 100) } })
    const journal = (await w.journals()).find((row) => row.type === 'DAILY_BATCH_GROUP_B')!
    await w.db.accountingSyncLog.update({ where: { id: journal.id }, data: { payload: { lines: journal.lines.map((line) => (line.accountCode === '1210' ? { ...line, credit: (line.credit ?? 0) + 100 } : line)) } } })
    await w.finish()
    const warnings = await w.belowZeroWarnings()
    assert.equal(warnings.length, 1)
    const allocated = (await w.books()).allocated
    assert.ok(allocated < 0)
    assert.equal((warnings[0]!.metadata as { balance: number }).balance, allocated, 'the balance after the journal')
    assert.match(warnings[0]!.description, /already (posted|corrected)/i)
    await w.refund([1])
    await w.refund([1])
    assert.equal((await w.belowZeroWarnings()).length, 1, 'not said again for the same amount')
  })
})

test('an order with an order-level unearned reversal is not closed by its finishing refund either', { skip }, async () => {
  const taken: number[] = []
  for (const tamper of [false, true]) {
    await withWorld(TWO_WAREHOUSES, async (w) => {
      await oneUnitFromFinished(w, -1)
      if (tamper) await w.db.accountingSyncLog.create({ data: { connector: 'xero', type: 'UNEARNED_REV_REVERSAL', status: 'CANCELLED', referenceType: 'SalesOrder', referenceId: w.s.orderId, payload: { lines: [] } } })
      taken.push(await refundRelief(w, await w.refund([1])))
    })
  }
  assert.equal(taken[0], r2(taken[1]! + 1))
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

// The record of a removal too small to post is read by the sweep however much later: the activity-log purge must not take it.
test('10 units at 0.0049 taken off over more than the INFO retention: the records survive the purge and the balance is still closed', { skip }, async () => {
  await withWorld({ lines: [10], layers: [{ wh: 'A', qty: 10, cost: 4 }, { wh: 'B', qty: 10, cost: 4 }] }, async (w) => {
    const { purgeExpiredActivityLogs } = await import('@/lib/activity-log-cleanup')
    await cheapWarehouseA(w, 0.0049)
    await w.batch()
    for (let left = 9; left >= 1; left -= 1) await reduceReservation(w, left)
    await w.post()
    const records = async () => (await w.s.activity('allocation_reversal_rounded_away')).length
    assert.equal(await records(), 9)
    const old = new Date(Date.now() - 40 * 86_400_000)
    await w.db.activityLog.updateMany({ where: { entityType: 'SALES_ORDER', entityId: w.s.orderId, action: 'allocation_reversal_rounded_away' }, data: { createdAt: old } })
    const control = await w.db.activityLog.create({ data: { entityType: 'SALES_ORDER', entityId: w.s.orderId, action: 'allocated_close_purge_control', level: 'INFO', tag: 'accounting', description: 'ordinary INFO row', createdAt: old } })
    await purgeExpiredActivityLogs()
    assert.equal(await w.db.activityLog.count({ where: { id: control.id } }), 0, 'the purge did delete an ordinary row of the same age')
    assert.equal(await records(), 9)
    await reduceReservation(w, 0)
    await w.post()
    const emptied = await w.net('1210')
    await addFromWarehouseB(w, 10)
    const handedBack = (await stampOf(w)) === null
    await w.batch()
    assert.deepEqual({ emptied, handedBack, debitedAgain: await w.net('1210') }, { emptied: 0, handedBack: true, debitedAgain: 40 })
  })
})

/**
 * The guards of the sweep, each against a debited order whose rows are gone, with the removal handed to the reversal directly. Each test also
 * shows the same call closing the balance once the thing it guards against is taken away, so a refusal is not the call being inert.
 */
async function emptiedCheapOrder(units: number, body: (w: World, cheap: CostLayerSnapshotEntry, remove: (entries: CostLayerSnapshotEntry[]) => Promise<string>) => Promise<void>) {
  await withWorld({ lines: [units], layers: [{ wh: 'A', qty: units, cost: 4 }] }, async (w) => {
    await cheapWarehouseA(w, 0.0049)
    await w.batch()
    const row = await w.db.orderAllocation.findFirstOrThrow({ where: { orderId: w.s.orderId }, select: { costLayerSnapshot: true } })
    const cheap = { ...parseCostLayerSnapshot(row.costLayerSnapshot)[0]!, qty: '1' }
    assert.equal(cheap.postedUnitCostBase != null, true, 'the batch recorded what it posted')
    await w.db.orderAllocation.deleteMany({ where: { orderId: w.s.orderId } })
    const { reverseOrphanedAllocationPosting, lockSalesOrder } = await import('@/lib/domain/sales/allocation-service')
    await body(w, cheap, (entries) => w.db.$transaction(async (tx) => {
      await lockSalesOrder(tx as never, w.s.orderId)
      return reverseOrphanedAllocationPosting(tx as never, w.s.orderId, entries)
    }))
  })
}
const roundedAway = async (w: World) => (await w.s.activity('allocation_reversal_rounded_away')).length
const unevidencedOf = (entry: CostLayerSnapshotEntry): CostLayerSnapshotEntry => ({ ...entry, postedUnitCostBase: undefined })

test('rounding records of another order do not count towards this one', { skip }, async () => {
  await emptiedCheapOrder(10, async (w, cheap, remove) => {
    const record = await w.db.activityLog.create({ data: { entityType: 'SALES_ORDER', entityId: randomUUID(), action: 'allocation_reversal_rounded_away', level: 'INFO', tag: 'accounting', description: 'another order', metadata: { postedAmount: '100' } } })
    try {
      assert.equal(await remove([cheap]), 'nothing_open')
      assert.equal(await w.net('1210'), 0.05)
      await w.db.activityLog.update({ where: { id: record.id }, data: { entityId: w.s.orderId } })
      assert.equal(await remove([cheap]), 'reversed', 'the same record counts once it is this order\'s')
      await w.post()
      assert.equal(await w.net('1210'), 0)
    } finally {
      await w.db.activityLog.deleteMany({ where: { id: record.id } })
    }
  })
})

test('the sweep closes nothing while a relief cannot be read', { skip }, async () => {
  await emptiedCheapOrder(2, async (w, cheap, remove) => {
    const shipment = await w.db.shipment.create({ data: { orderId: w.s.orderId, warehouseId: w.whId.A, status: 'SHIPPED' }, select: { id: true } })
    assert.equal(await remove([cheap]), 'nothing_open')
    assert.equal(await w.net('1210'), 0.01)
    await w.db.shipment.delete({ where: { id: shipment.id } })
    assert.equal(await remove([cheap]), 'reversed')
    await w.post()
    assert.equal(await w.net('1210'), 0)
  })
})

test('the sweep does not run for a removal that includes units with no record of what was posted', { skip }, async () => {
  await emptiedCheapOrder(2, async (w, cheap, remove) => {
    assert.equal(await remove([cheap, unevidencedOf(cheap)]), 'nothing_open')
    assert.equal(await w.net('1210'), 0.01)
    assert.equal(await remove([cheap]), 'reversed')
  })
})

test('a balance with nothing open is not swept, and nothing is reported about it', { skip }, async () => {
  await emptiedCheapOrder(2, async (w, cheap, remove) => {
    const order = await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId }, select: { allocationBatchAmount: true } })
    await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { allocationReversalAmount: order.allocationBatchAmount! } })
    assert.equal(await remove([cheap]), 'nothing_open')
    assert.equal((await w.s.activity('allocation_reversal_unproved')).length, 0)
  })
})

test('a removal with nothing posted for it leaves no rounding record', { skip }, async () => {
  await emptiedCheapOrder(2, async (w, cheap, remove) => {
    await remove([unevidencedOf(cheap)])
    await remove([{ ...cheap, postedUnitCostBase: '0' }])
    assert.equal(await roundedAway(w), 0)
  })
})
