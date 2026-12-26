import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import type { SeededPo } from './po-landed-fixtures'

/**
 * A LINKED FREIGHT ORDER IS RECEIVED once no goods order it is linked to has anything outstanding, whichever way the last units were
 * accounted for: receipt, warehouse book-in, stock alignment, a replacement turned into a credit, closing or cancelling a goods order,
 * or sending the freight order after the goods are all in. A closed or cancelled freight order is left alone, and marking one received
 * writes nothing but its status and received date. Real actions, real Postgres.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const

// The signed-in user: replaced by a real row once the database is open (some writes record who did them).
let userId = 'test-user'
const signedIn = async () => ({ user: { id: userId, role: 'ADMIN' } })
mock.module('@/lib/auth/server', { namedExports: { requirePermission: signedIn, requireInternalUser: signedIn, requireRole: signedIn } })
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })
mock.module('@/lib/domain/wms/mutation-audit', { namedExports: { recordWmsMutationEvent: async () => {} } })
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })

test('linked freight orders become received', SKIP, async (t) => {
  const fixtures = await import('./po-landed-fixtures')
  const { loadEnv, enableStockReceiptPosting, seedPo, addAsn, alignUp, receive, bookIn } = fixtures
  loadEnv()
  await enableStockReceiptPosting()
  const { db } = await import('@/lib/db')
  const actions = await import('@/app/actions/purchase-orders')
  const { receiveCompletedFreightForGoodsOrders } = await import('@/lib/domain/purchasing/linked-freight-receipt')

  userId = (await db.user.create({ data: { email: `${randomUUID()}@freight.test`, name: 'freight', passwordHash: 'x', role: 'ADMIN' } })).id
  // The user row must go: a database with users in it is refused as a test database by every file that runs after this one.
  t.after(async () => {
    await db.activityLog.deleteMany({ where: { userId } })
    await db.user.delete({ where: { id: userId } })
  })
  const ok = <T extends { success: boolean; error?: string }>(result: T): T => { assert.equal(result.success, true, result.error); return result }
  const statusOf = async (id: string) => (await db.purchaseOrder.findUniqueOrThrow({ where: { id } })).status
  const goods = () => seedPo('freight', [10])
  const take = async (po: SeededPo, qty: number) => ok(await receive(po, po.lines[0]!, qty))
  const giveBack = async (po: SeededPo, qty: number, outcome: 'CREDIT' | 'REPLACEMENT') => ok(await actions.returnPurchaseOrder(
    po.poId, [{ poLineId: po.lines[0]!.poLineId, qtyReturned: qty, warehouseId: po.warehouseId }], 'faulty', undefined, randomUUID(), outcome,
  ))

  /** A freight order with a cost, linked to the goods orders and (unless told otherwise) sent. */
  async function freightFor(orders: SeededPo[], send = true): Promise<string> {
    const { supplierId } = await db.purchaseOrder.findUniqueOrThrow({ where: { id: orders[0]!.poId }, select: { supplierId: true } })
    const created = ok(await actions.createFreightPo({
      supplierId: supplierId!, currency: 'GBP', primaryPoIds: orders.map((o) => o.poId), taxRateValue: 0,
      costLines: [{ description: 'freight', amountForeign: 30, vatable: false, distributionMethod: 'BY_VALUE' }],
    }))
    const id = created.po!.id
    if (send) ok(await actions.advancePoStatus(id, 'PO_SENT'))
    return id
  }

  await t.test('two goods orders sharing one freight order, received at the same moment: it ends received', async () => {
    for (let round = 0; round < 8; round += 1) {
      const [a, b] = [await goods(), await goods()]
      const freight = await freightFor([a, b])
      await Promise.all([take(a, 10), take(b, 10)])
      assert.equal(await statusOf(freight), 'RECEIVED', `round ${round}`)
    }
  })

  await t.test('it waits while any linked order has units outstanding', async () => {
    const [a, b] = [await goods(), await goods()]
    const freight = await freightFor([a, b])
    await take(a, 10)
    await take(b, 4)
    assert.equal(await statusOf(freight), 'PO_SENT')
    await take(b, 6)
    assert.equal(await statusOf(freight), 'RECEIVED')
  })

  await t.test('closing the other goods order short completes it', async () => {
    const [a, b] = [await goods(), await goods()]
    const freight = await freightFor([a, b])
    await take(a, 10)
    await take(b, 4)
    ok(await actions.advancePoStatus(b.poId, 'CLOSED'))
    assert.equal(await statusOf(freight), 'RECEIVED')
  })

  await t.test('cancelling the other goods order completes it', async () => {
    const [a, b] = [await goods(), await goods()]
    const freight = await freightFor([a, b])
    await take(a, 10)
    ok(await actions.cancelPurchaseOrder(b.poId))
    assert.equal(await statusOf(b.poId), 'CANCELLED')
    assert.equal(await statusOf(freight), 'RECEIVED')
  })

  await t.test('two goods orders sharing a freight order, one closed and one received at the same moment', async () => {
    for (let round = 0; round < 8; round += 1) {
      const [a, b] = [await goods(), await goods()]
      const freight = await freightFor([a, b])
      await take(b, 4)
      const [, closed] = await Promise.all([take(a, 10), actions.advancePoStatus(b.poId, 'CLOSED')])
      ok(closed)
      assert.equal(await statusOf(freight), 'RECEIVED', `round ${round}`)
    }
  })

  await t.test('another goods order partly returned for credit does not hold it back', async () => {
    const [a, b] = [await goods(), await goods()]
    const freight = await freightFor([a, b])
    await take(b, 10)
    await giveBack(b, 3, 'CREDIT')
    assert.equal(await statusOf(b.poId), 'PARTIALLY_RETURNED')
    await take(a, 10)
    assert.equal(await statusOf(freight), 'RECEIVED')
  })

  await t.test('a replacement turned into a credit completes it', async () => {
    const [a, b] = [await goods(), await goods()]
    const freight = await freightFor([a, b])
    await take(a, 10)
    await giveBack(a, 2, 'REPLACEMENT')
    await take(b, 10)
    assert.equal(await statusOf(freight), 'PO_SENT', 'two replacement units are still awaited')
    const ret = await db.purchaseReturn.findFirstOrThrow({ where: { poId: a.poId }, select: { id: true } })
    ok(await actions.convertReplacementToCredit(a.poId, ret.id, randomUUID(), 2))
    assert.equal(await statusOf(freight), 'RECEIVED')
  })

  await t.test('a warehouse book-in completes it', async () => {
    const a = await goods()
    const asn = await addAsn(a, a.lines[0]!, { expectedQty: 10 })
    const freight = await freightFor([a])
    await bookIn(asn, a.lines[0]!, 10, 10)
    assert.equal(await statusOf(a.poId), 'RECEIVED', 'PRECONDITION: the book-in received the goods order')
    assert.equal(await statusOf(freight), 'RECEIVED')
  })

  await t.test('a stock alignment completes it', async () => {
    const a = await goods()
    await addAsn(a, a.lines[0]!, { expectedQty: 10, status: 'CREATE_PENDING', attempted: true })
    const freight = await freightFor([a])
    const aligned = await alignUp(a, a.lines[0]!, { delta: 10, imsQty: 0 })
    assert.equal(aligned.applied, true, JSON.stringify(aligned))
    assert.equal(await statusOf(freight), 'RECEIVED')
  })

  await t.test('a freight order raised after the goods are in is received when it is sent, not while it is a draft', async () => {
    const a = await goods()
    await take(a, 10)
    const freight = await freightFor([a], false)
    assert.equal(await statusOf(freight), 'DRAFT')
    ok(await actions.advancePoStatus(freight, 'PO_SENT'))
    assert.equal(await statusOf(freight), 'RECEIVED')
  })

  for (const status of ['CLOSED', 'CANCELLED', 'INVOICED'] as const) {
    await t.test(`a freight order that is ${status} is left alone`, async () => {
      const [a, b] = [await goods(), await goods()]
      const freight = await freightFor([a, b])
      await db.purchaseOrder.update({ where: { id: freight }, data: { status } })
      await take(a, 10)
      await take(b, 4)
      ok(await actions.advancePoStatus(b.poId, 'CLOSED'))
      const row = await db.purchaseOrder.findUniqueOrThrow({ where: { id: freight } })
      assert.deepEqual([row.status, row.receivedAt], [status, null])
    })
  }

  await t.test('goods orders that are all cancelled bring nothing: it stays as it is', async () => {
    const [a, b] = [await goods(), await goods()]
    const freight = await freightFor([a, b])
    ok(await actions.cancelPurchaseOrder(a.poId))
    ok(await actions.cancelPurchaseOrder(b.poId))
    assert.equal(await statusOf(freight), 'PO_SENT')
  })

  // ── A freight order that shows Received can still be undone while nothing of its own has been billed ──────────────────
  const costOf = async (po: SeededPo) => (await db.costLayer.findMany({ where: { productId: po.lines[0]!.productId }, orderBy: { id: 'asc' } }))
    .map((layer) => Number(layer.unitCostBase))

  await t.test('sent after its goods are in, a wrong freight order can be cancelled and its cost comes back out', async () => {
    const a = await goods()
    await take(a, 10)
    const without = await costOf(a)
    const freight = await freightFor([a])
    assert.equal(await statusOf(freight), 'RECEIVED')
    assert.notDeepEqual(await costOf(a), without, 'PRECONDITION: the freight is in the cost of the goods')
    ok(await actions.cancelPurchaseOrder(freight))
    assert.equal(await statusOf(freight), 'CANCELLED')
    assert.deepEqual(await costOf(a), without)
  })

  await t.test('received because another order was cancelled, it can be cancelled too', async () => {
    const [a, b] = [await goods(), await goods()]
    const freight = await freightFor([a, b])
    await take(a, 10)
    ok(await actions.cancelPurchaseOrder(b.poId))
    assert.equal(await statusOf(freight), 'RECEIVED')
    ok(await actions.cancelPurchaseOrder(freight))
    assert.equal(await statusOf(freight), 'CANCELLED')
  })

  await t.test('once a linked goods order is closed its costs are locked, so the cancel is refused and nothing changes', async () => {
    const [a, b] = [await goods(), await goods()]
    const freight = await freightFor([a, b])
    await take(a, 10)
    await take(b, 4)
    ok(await actions.advancePoStatus(b.poId, 'CLOSED'))
    assert.equal(await statusOf(freight), 'RECEIVED')
    const before = [await costOf(a), await costOf(b)]
    const refused = await actions.cancelPurchaseOrder(freight)
    assert.equal(refused.success, false)
    assert.match(String(refused.error), /locked status/)
    assert.equal(await statusOf(freight), 'RECEIVED')
    assert.deepEqual([await costOf(a), await costOf(b)], before)
  })

  await t.test('a received freight order with a bill cannot be cancelled', async () => {
    const a = await goods()
    await take(a, 10)
    const freight = await freightFor([a])
    await db.purchaseInvoice.create({ data: { poId: freight, invoiceDate: new Date(), totalForeign: 30, totalBase: 30, fxRateToBase: 1 } })
    const refused = await actions.cancelPurchaseOrder(freight)
    assert.equal(refused.success, false)
    assert.equal(await statusOf(freight), 'RECEIVED')
  })

  await t.test('a goods order cannot be amended down to what has arrived (that is what Close is for), so no amend completes freight', async () => {
    const a = await goods()
    const freight = await freightFor([a])
    await take(a, 4)
    assert.equal(await statusOf(freight), 'PO_SENT')
    const line = a.lines[0]!
    const refused = await actions.updatePurchaseOrder(a.poId, {
      currency: 'GBP', pricesIncludeVat: false, taxRateValue: 0,
      lines: [{ poLineId: line.poLineId, productId: line.productId, sku: line.sku, productName: 'amended', qty: 4, unitCostForeign: fixtures.UNIT_COST }],
    })
    assert.match(String(refused.error), /nothing outstanding[\s\S]*use Close/)
    assert.equal(await statusOf(freight), 'PO_SENT')
  })

  await t.test('marking it received writes its status and date and nothing else', async () => {
    const [a, b] = [await goods(), await goods()]
    const freight = await freightFor([a, b])
    await take(a, 10)
    await take(b, 10)
    await db.purchaseOrder.update({ where: { id: freight }, data: { status: 'PO_SENT', receivedAt: null } })
    const ids = [a.poId, b.poId, freight]
    const products = [a.lines[0]!.productId, b.lines[0]!.productId]
    async function money() {
      const movements = await db.stockMovement.findMany({ where: { productId: { in: products } }, orderBy: { id: 'asc' } })
      const references = [...ids, ...movements.map((m) => m.id)]
      return {
        movements,
        layers: await db.costLayer.findMany({ where: { productId: { in: products } }, orderBy: { id: 'asc' } }),
        journals: await db.accountingSyncLog.findMany({ where: { referenceId: { in: references } }, orderBy: { id: 'asc' } }),
        transit: await db.transitSubledgerMovement.findMany({ where: { sourceRef: { in: references } }, orderBy: { id: 'asc' } }),
        grir: await db.grirSubledgerMovement.findMany({ where: { poId: { in: ids } }, orderBy: { id: 'asc' } }),
        freightLines: await db.freightCostLine.findMany({ where: { poId: freight }, orderBy: { id: 'asc' } }),
        links: await db.landedCostLink.findMany({ where: { freightPoId: freight }, orderBy: { id: 'asc' } }),
        orders: (await db.purchaseOrder.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' }, include: { lines: { orderBy: { id: 'asc' } } } }))
          .map((po) => (po.id === freight ? { ...po, status: null, receivedAt: null, updatedAt: null } : po)),
      }
    }
    const before = await money()
    assert.ok(before.layers.length >= 2 && before.journals.length > 0, 'PRECONDITION: there are costs and journals to compare')
    assert.deepEqual(await db.$transaction((tx) => receiveCompletedFreightForGoodsOrders(tx, [a.poId])), [freight])
    assert.equal(await statusOf(freight), 'RECEIVED')
    assert.deepEqual(await money(), before)
  })
})
