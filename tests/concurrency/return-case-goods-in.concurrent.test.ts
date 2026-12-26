import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import test from 'node:test'

import { assert, assertBooks, stockActor, supportActor, withWorld, type World, type WorldOptions } from './return-case-goods-in-fixtures'

/**
 * Booking returned goods in on a return case, against a real Postgres. Expected figures are stated by hand from the
 * cost layers each test sets up (price 10, the costs named per layer). Gated behind RUN_DB_CONCURRENCY_TESTS=1.
 */
const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'
test.after(async () => { if (!skip) await (await import('@/lib/db')).db.$disconnect() })

const world = (name: string, options: WorldOptions, body: (w: World) => Promise<void>) =>
  test(name, { skip, timeout: 300_000 }, async () => withWorld(options, body))

const oneLayer = [{ wh: 'A' as const, qty: 4, cost: 4 }]
const twoLayers = [{ wh: 'A' as const, qty: 2, cost: 4 }, { wh: 'A' as const, qty: 2, cost: 6 }]
const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected

world('a booking moves the units back at the cost they left at, and posts DR Inventory / CR COGS once', { lines: [4], layers: twoLayers }, async (w) => {
  await w.batch(); await w.ship(); await w.batch()
  const before = await w.books()
  assert.equal(before.cogs, 20)
  const [first] = await w.book(0, 3, { requestId: 'r1' })
  const after = await w.books()
  assert.equal(first!.value, '14.000000', 'two units at 4 and one at 6')
  assert.equal(first!.posting, 'queued')
  assert.equal(first!.costBasis, 'dispatch')
  assert.deepEqual(await w.stock(), { A: 0, B: 0, returns: 3, reserved: 0 })
  assert.deepEqual([after.cogs, after.inventory - before.inventory, after.layerChange - before.layerChange], [6, 14, 14])
  assert.deepEqual([after.allocated, after.unearned, after.sales], [before.allocated, before.unearned, before.sales], 'nothing else moves')
  const layers = await w.db.costLayer.findMany({ where: { warehouseId: w.warehouses.returns }, orderBy: { unitCostBase: 'asc' } })
  assert.deepEqual(layers.map((layer) => [Number(layer.receivedQty), Number(layer.unitCostBase)]), [[2, 4], [1, 6]])

  const [again] = await w.book(0, 3, { requestId: 'r1' })
  assert.deepEqual([again!.receiptId, again!.replayed, again!.value], [first!.receiptId, true, '14.000000'])
  await assert.rejects(w.book(0, 2, { requestId: 'r1' }), code('idempotency_conflict'))
  assert.equal((await w.goodsJournals()).length, 1)
  assert.deepEqual(await w.stock(), { A: 0, B: 0, returns: 3, reserved: 0 })

  await assert.rejects(w.book(0, 2), code('more_than_dispatched'))
  const [last] = await w.book(0, 1, { to: 'B' })
  assert.equal(last!.value, '6.000000')
  await assert.rejects(w.book(0, 1), code('more_than_dispatched'))
  assert.equal((await w.books()).cogs, 0)
  assert.equal(Number((await w.caseRow()).lines[0]!.receivedQty), 4)
  assertBooks(await w.finish())
})

world('a dispatch the batch has not journaled: the booking posts at once and the totals are right after the real batch', { lines: [4], layers: twoLayers }, async (w) => {
  await w.batch(); await w.ship()
  const [booked] = await w.book(0, 3)
  assert.equal(booked!.posting, 'queued')
  assert.equal((await w.books()).cogs, -14, 'before the batch only the booking is posted')
  const books = await w.finish()
  assert.equal(books.cogs, 6)
  assertBooks(books)
})

world('dispatched before any batch ran (no revenue deferral yet): right after the batches', { lines: [4], layers: oneLayer }, async (w) => {
  await w.ship()
  await w.book(0, 4)
  const books = await w.finish()
  assert.equal(books.cogs, 0)
  assertBooks(books)
})

world('refunds before and after the booking change none of its figures', { lines: [4], layers: oneLayer }, async (w) => {
  await w.batch(); await w.ship(); await w.batch()
  await w.s.refund(1, { noWarehouse: true, inIms: true })
  const [booked] = await w.book(0, 2)
  assert.equal(booked!.value, '8.000000')
  const before = await w.books()
  await w.s.refund(2, { noWarehouse: true, inIms: true })
  const after = await w.books()
  assert.deepEqual([after.cogs, after.inventory], [before.cogs, before.inventory])
  assertBooks(await w.finish())
})

world('a refund waiting for its payment neither limits the booking nor changes its figures, and settling it changes none either', { lines: [4], layers: oneLayer }, async (w) => {
  await w.batch(); await w.ship(); await w.batch()
  const waiting = await w.waitingRefund(0, 2)
  const [booked] = await w.book(0, 3)
  assert.equal(booked!.value, '12.000000', 'money waiting for payment holds no units')
  const before = await w.books()
  await w.settleWaiting(waiting, 2)
  const after = await w.books()
  assert.deepEqual([after.cogs, after.inventory], [before.cogs, before.inventory])
  assert.equal(after.cogs, 4)
  assert.equal((await w.stock()).returns, 3)
})

world('units an old-route refund brought back are not booked in a second time', { lines: [4], layers: twoLayers }, async (w) => {
  await w.batch(); await w.ship(); await w.batch()
  await w.s.refund(3, { inIms: true })
  await assert.rejects(w.book(0, 2), code('more_than_dispatched'))
  const [booked] = await w.book(0, 1)
  assert.equal(booked!.value, '6.000000', 'the old refund took the two units at 4 and one at 6')
  assert.deepEqual(await w.stock(), { A: 0, B: 0, returns: 4, reserved: 0 })
  const books = await w.finish()
  assert.equal(books.cogs, 0)
  assertBooks(books)
})

world('money back first, then an old-route refund with the goods: the booking takes the units that one did not', { lines: [4], layers: twoLayers }, async (w) => {
  await w.batch(); await w.ship(); await w.batch()
  await w.s.refund(2, { noWarehouse: true, inIms: true })
  await w.s.refund(2, { inIms: true })
  const restocked = await w.db.costLayer.findMany({ where: { productId: w.s.productId, returnMovementId: { not: null } }, select: { receivedQty: true, unitCostBase: true } })
  const restockedValue = restocked.reduce((sum, layer) => sum + Number(layer.receivedQty) * Number(layer.unitCostBase), 0)
  const [booked] = await w.book(0, 2)
  // 4 + 4 + 6 + 6 left the warehouse: between them the two routes bring back exactly that.
  assert.equal(restockedValue + Number(booked!.value), 20, `restocked ${restockedValue}, booked ${booked!.value}`)
  assert.equal((await w.books()).cogs, 0)
})

world('after a booking no old route brings the same units back', { lines: [4], layers: twoLayers }, async (w) => {
  await w.batch(); await w.ship(); await w.batch()
  await w.book(0, 3)
  const refused = await w.s.request(1, { inIms: true })
  assert.equal(refused.success, false)
  assert.match((refused as { error: string }).error, /booked in on return case RMA/)
  assert.equal(await w.db.salesOrderRefund.count({ where: { orderId: w.s.orderId } }), 0)
  // A shop refund that asks for a restock is recorded without one.
  const shop = await w.s.refund(4)
  assert.equal(shop.createdRefund.id.length > 0, true)
  assert.deepEqual(await w.stock(), { A: 0, B: 0, returns: 3, reserved: 0 })
  assert.equal((await w.s.activity('refund_restock_skipped_case_receipts')).length, 1)
  const books = await w.finish()
  assert.equal(books.cogs, 6)
  assertBooks(books)
})

world('a returns-inbox parcel no refund covers is refused after a case booking', { lines: [4], layers: oneLayer }, async (w) => {
  await w.batch(); await w.ship(); await w.batch()
  await w.book(0, 4)
  await assert.rejects(w.s.arrive(1), /booked in/i)
  assert.deepEqual(await w.stock(), { A: 0, B: 0, returns: 4, reserved: 0 })
})

world('a returns-inbox restock first: the case can only book what is left', { lines: [4], layers: oneLayer }, async (w) => {
  await w.batch(); await w.ship(); await w.batch()
  await w.s.arrive(3)
  await assert.rejects(w.book(0, 2), code('more_than_dispatched'))
  await w.book(0, 1)
  assert.deepEqual(await w.stock(), { A: 0, B: 0, returns: 4, reserved: 0 })
  // The unrefunded parcel's restock is a stock gain: nobody owes a reclass for it.
  assertBooks(await w.finish(), { unrefundedRestock: true })
})

world('units in transit on an old refund are taken', { lines: [4], layers: oneLayer, transit: true }, async (w) => {
  await w.batch(); await w.ship(); await w.batch()
  await w.s.refund(3, { inIms: true })
  await assert.rejects(w.book(0, 2), code('more_than_dispatched'))
  await w.book(0, 1)
  assert.deepEqual(await w.stock(), { A: 0, B: 0, returns: 1, reserved: 0 })
})

world('two order lines of one product: each keeps its own units, and unnamed restocks limit the product', { lines: [3, 2], layers: [{ wh: 'A', qty: 3, cost: 4 }, { wh: 'A', qty: 2, cost: 6 }] }, async (w) => {
  await w.batch(); await w.ship(); await w.batch()
  await w.s.arrive(2)
  await w.book(1, 2)
  await assert.rejects(w.book(0, 2), code('more_than_dispatched'))
  await w.book(0, 1)
  assertBooks(await w.finish(), { unrefundedRestock: true })
  assert.deepEqual(await w.stock(), { A: 0, B: 0, returns: 5, reserved: 0 })
})

world('a kit comes back whole or one part at a time', { lines: [2], layers: [{ wh: 'A', qty: 2, cost: 4 }], kit: true }, async (w) => {
  await w.batch(); await w.ship(); await w.batch()
  const [part] = await w.book(0, 1, { part: 0 })
  assert.equal(part!.value, '2.000000')
  assert.equal(Number((await w.caseRow()).lines[0]!.receivedQty), 0, 'half a kit is not a unit back')
  await w.book(0, 2, { part: 1 })
  assert.equal(Number((await w.caseRow()).lines[0]!.receivedQty), 1)
  await assert.rejects(w.book(0, 3, { part: 1 }), code('more_than_dispatched'))
  await w.book(0, 1)
  assert.equal(Number((await w.caseRow()).lines[0]!.receivedQty), 2)
  const books = await w.finish()
  assert.equal(books.cogs, 0)
  assertBooks(books)
})

world('scrap records the arrival and moves and posts nothing', { lines: [4], layers: oneLayer }, async (w) => {
  await w.batch(); await w.ship(); await w.batch()
  const before = await w.books()
  const [scrapped] = await w.book(0, 3, { to: 'SCRAP' })
  assert.deepEqual([scrapped!.stocked, scrapped!.costBasis, scrapped!.posting, scrapped!.value], [false, 'scrap', 'none', '0.000000'])
  assert.deepEqual(await w.books(), before)
  assert.equal(Number((await w.caseRow()).lines[0]!.scrappedQty), 3)
  await assert.rejects(w.book(0, 2), code('more_than_dispatched'))
  const refused = await w.s.request(2, { inIms: true })
  assert.equal(refused.success, false, 'scrapped units cannot come back through a refund either')
})

world('taking a booking back is its exact opposite, and the units can be booked again', { lines: [4], layers: twoLayers }, async (w) => {
  await w.batch(); await w.ship(); await w.batch()
  const before = await w.books()
  const [booked] = await w.book(0, 3)
  await w.post()
  const undone = await w.goodsIn.reverseReturnReceipt({ receiptId: booked!.receiptId, requestId: 'u1', actor: stockActor })
  assert.equal(undone.posting, 'queued')
  assert.deepEqual(await w.books(), before)
  assert.deepEqual(await w.stock(), { A: 0, B: 0, returns: 0, reserved: 0 })
  assert.equal(Number((await w.caseRow()).lines[0]!.receivedQty), 0)
  assert.equal((await w.goodsIn.reverseReturnReceipt({ receiptId: booked!.receiptId, requestId: 'u1', actor: stockActor })).replayed, true)
  await assert.rejects(w.goodsIn.reverseReturnReceipt({ receiptId: booked!.receiptId, requestId: 'u2', actor: stockActor }), code('already_reversed'))
  assert.equal((await w.goodsJournals()).length, 2)
  const [again] = await w.book(0, 4)
  assert.equal(again!.value, '20.000000')
  const books = await w.finish()
  assert.equal(books.cogs, 0)
  assertBooks(books)
})

world('a booking whose units have moved on cannot be taken back', { lines: [4], layers: oneLayer }, async (w) => {
  await w.batch(); await w.ship(); await w.batch()
  const [booked] = await w.book(0, 2)
  await w.db.costLayer.updateMany({ where: { warehouseId: w.warehouses.returns }, data: { remainingQty: 1 } })
  await assert.rejects(w.goodsIn.reverseReturnReceipt({ receiptId: booked!.receiptId, requestId: 'u', actor: stockActor }), (error: Error) => code('units_used')(error) && /stock adjustment/.test(error.message))
  await w.db.costLayer.updateMany({ where: { warehouseId: w.warehouses.returns }, data: { remainingQty: 2 } })
  await w.db.stockLevel.updateMany({ where: { warehouseId: w.warehouses.returns }, data: { reservedQty: 1 } })
  await assert.rejects(w.goodsIn.reverseReturnReceipt({ receiptId: booked!.receiptId, requestId: 'u', actor: stockActor }), code('units_used'))
  await w.db.stockLevel.updateMany({ where: { warehouseId: w.warehouses.returns }, data: { reservedQty: 0 } })
  assert.equal((await w.goodsJournals()).length, 1)
})

world('never arrived posts nothing; goods that arrive after it are booked and the case asks', { lines: [4], layers: oneLayer, caseKind: 'none' }, async (w) => {
  await w.batch(); await w.ship(); await w.batch()
  await w.openCase('RETURN', [2])
  await w.approve()
  const before = await w.books()
  const input = { caseLineId: w.caseLines[0]!, qty: 2, reason: 'lost in the post', requestId: 'n1', actor: supportActor }
  const marked = await w.goodsIn.markNotArrived(input)
  assert.equal(marked.stage, 'CLOSED')
  assert.equal((await w.goodsIn.markNotArrived(input)).replayed, true)
  await assert.rejects(w.goodsIn.markNotArrived({ ...input, requestId: 'n2' }), code('not_awaited'))
  assert.deepEqual(await w.books(), before)

  const [booked] = await w.book(0, 1)
  assert.deepEqual([booked!.question, booked!.stage], ['goods_after_not_arrived', 'TO_DECIDE'])
  let line = (await w.caseRow()).lines[0]!
  assert.deepEqual([Number(line.receivedQty), Number(line.notArrivedQty)], [1, 1])
  await w.goodsIn.reverseReturnReceipt({ receiptId: booked!.receiptId, requestId: 'u', actor: stockActor })
  line = (await w.caseRow()).lines[0]!
  assert.deepEqual([Number(line.receivedQty), Number(line.notArrivedQty), (await w.caseRow()).openQuestion, (await w.caseRow()).stage], [0, 2, null, 'CLOSED'])

  await w.book(0, 1)
  const answered = await w.goodsIn.resolveReturnCaseQuestion({ caseId: w.caseId, actor: supportActor })
  assert.equal(answered.stage, 'REFUND_DUE')
})

world('a withdrawn case takes no goods: they are booked on a new case', { lines: [4], layers: oneLayer, caseKind: 'none' }, async (w) => {
  await w.batch(); await w.ship(); await w.batch()
  await w.openCase('UNKNOWN', [2])
  await w.service.withdrawReturnCase(w.caseId, { actorId: null }, new Date())
  await assert.rejects(w.book(0, 1), (error: Error) => code('case_withdrawn')(error) && /new case/.test(error.message))
  await w.openCase('RETURN', [2])
  await w.approve()
  await w.service.withdrawReturnCase(w.caseId, { actorId: null }, new Date())
  await assert.rejects(w.book(0, 1), code('case_withdrawn'))
  assert.equal((await w.receiptIds()).length, 0)
  await w.openCase('UNKNOWN', [2])
  await w.book(0, 2)
})

world('the case keeps asking while a late arrival still stands', { lines: [4], layers: oneLayer, caseKind: 'none' }, async (w) => {
  await w.batch(); await w.ship(); await w.batch()
  await w.openCase('RETURN', [2])
  await w.approve()
  await w.goodsIn.markNotArrived({ caseLineId: w.caseLines[0]!, qty: 2, reason: 'lost', requestId: 'n', actor: supportActor })
  assert.equal((await w.caseRow()).stage, 'CLOSED')
  const [first] = await w.book(0, 1)
  const [second] = await w.book(0, 1)
  await w.goodsIn.reverseReturnReceipt({ receiptId: first!.receiptId, requestId: 'u1', actor: stockActor })
  let row = await w.caseRow()
  assert.deepEqual([row.openQuestion, row.stage], ['goods_after_not_arrived', 'TO_DECIDE'])
  await w.goodsIn.reverseReturnReceipt({ receiptId: second!.receiptId, requestId: 'u2', actor: stockActor })
  row = await w.caseRow()
  assert.deepEqual([row.openQuestion, row.stage], [null, 'CLOSED'])

  // Once settled, an earlier arrival does not bring the question back by standing there.
  await w.book(0, 1)
  await w.goodsIn.resolveReturnCaseQuestion({ caseId: w.caseId, actor: supportActor })
  const [late] = await w.book(0, 1)
  await w.goodsIn.reverseReturnReceipt({ receiptId: late!.receiptId, requestId: 'u3', actor: stockActor })
  assert.equal((await w.caseRow()).openQuestion, null)
})

world('two late arrivals on a closed case: taking the first back leaves the question', { lines: [4], layers: oneLayer, caseKind: 'none' }, async (w) => {
  await w.batch(); await w.ship(); await w.batch()
  await w.openCase('RETURN', [2])
  await w.approve()
  await w.db.returnCase.update({ where: { id: w.caseId }, data: { closedAt: new Date(), stage: 'CLOSED' } })
  const [first] = await w.book(0, 1)
  await w.book(0, 1)
  await w.goodsIn.reverseReturnReceipt({ receiptId: first!.receiptId, requestId: 'u', actor: stockActor })
  assert.equal((await w.caseRow()).openQuestion, 'goods_after_closed')
})

world('a parcel that names no order line counts once across two lines of one product', { lines: [5, 5], layers: [{ wh: 'A', qty: 5, cost: 4 }, { wh: 'A', qty: 5, cost: 6 }] }, async (w) => {
  await w.batch(); await w.ship(); await w.batch()
  await w.s.arrive(5)
  await w.book(1, 5)
  await assert.rejects(w.book(0, 1), code('more_than_dispatched'))
})

world('goods beyond what was approved are booked up to what was sent', { lines: [4], layers: oneLayer, caseKind: 'none' }, async (w) => {
  await w.batch(); await w.ship(); await w.batch()
  await w.openCase('RETURN', [1])
  await assert.rejects(w.book(0, 1), code('case_undecided'))
  await w.approve()
  await w.book(0, 3)
  assert.equal(Number((await w.caseRow()).lines[0]!.receivedQty), 3)
  await assert.rejects(w.book(0, 2), code('more_than_dispatched'))
})

world('refusals: cancel line, rejected case, wrong product, closed warehouse, switch off', { lines: [4], layers: oneLayer, caseKind: 'none' }, async (w) => {
  await w.batch(); await w.ship([2]); await w.batch()
  await w.openCase('RETURN', [4])
  await w.service.approveReturnCase(w.caseId, { actorId: null }, new Date())
  const lines = (await w.caseRow()).lines
  const cancel = lines.find((line) => line.route === 'CANCEL')!
  const back = lines.find((line) => line.route === 'RETURN')!
  w.caseLines[0] = cancel.id
  await assert.rejects(w.book(0, 1), code('line_is_cancel'))
  w.caseLines[0] = back.id
  await assert.rejects(w.goodsIn.bookReturnGoodsIn({ caseLineId: back.id, productId: 'nothing', qty: 1, destination: 'SCRAP', requestId: 'x', actor: { userId: null, checkedPermission: 'purchasing.receive' } }), code('wrong_product'))
  await assert.rejects(w.book(0, 1, { to: 'no-such-warehouse' }), code('warehouse_unavailable'))
  const { RETURN_CASES_SWITCH_KEY } = await import('@/lib/domain/returns/switch')
  await w.db.setting.update({ where: { key: RETURN_CASES_SWITCH_KEY }, data: { value: 'false' } })
  await assert.rejects(w.book(0, 1), code('switched_off'))
  await w.db.setting.update({ where: { key: RETURN_CASES_SWITCH_KEY }, data: { value: 'true' } })
  await w.db.returnCase.update({ where: { id: w.caseId }, data: { rejectedAt: new Date() } })
  await assert.rejects(w.book(0, 1), code('case_rejected'))
  assert.equal((await w.receiptIds()).length, 0)
})

world('goods first on an unknown case: approval keeps them as a return, and it cannot be rejected', { lines: [4], layers: oneLayer }, async (w) => {
  await w.batch(); await w.ship(); await w.batch()
  await w.book(0, 2)
  await assert.rejects(w.service.rejectReturnCase(w.caseId, { actorId: null }, new Date()), code('goods_booked'))
  await assert.rejects(w.service.withdrawReturnCase(w.caseId, { actorId: null }, new Date()), code('not_withdrawable'))
  await assert.rejects(w.service.approveReturnCase(w.caseId, { actorId: null, lines: [{ caseLineId: w.caseLines[0]!, approvedQty: 1 }] }, new Date()), code('goods_booked'))
  await w.approve()
  const row = await w.caseRow()
  assert.deepEqual([row.lines[0]!.route, row.stage], ['RETURN', 'REFUND_DUE'])
})

world('dispatch cost not on record: the average at the dispatch date, or the cost a stock adjuster gives', { lines: [4], layers: twoLayers }, async (w) => {
  await w.batch(); await w.ship(); await w.batch()
  await w.db.shipmentLine.updateMany({ where: { shipment: { orderId: w.s.orderId } }, data: { costLayerSnapshot: [] } })
  await w.db.cogsEntry.deleteMany({ where: { costLayer: { productId: w.s.productId } } })
  const [average] = await w.book(0, 1)
  assert.deepEqual([average!.costBasis, average!.value], ['average_at_dispatch', '5.000000'])
  const [given] = await w.book(0, 1, { unitCost: 3.25 })
  assert.deepEqual([given!.costBasis, given!.value], ['operator', '3.250000'])
  await w.db.costLayer.updateMany({ where: { productId: w.s.productId, warehouseId: w.warehouses.A }, data: { receivedAt: new Date(Date.now() + 86_400_000) } })
  const [today] = await w.book(0, 1)
  assert.equal(today!.costBasis, 'average_today')
  await w.db.costLayer.updateMany({ where: { productId: w.s.productId }, data: { unitCostBase: 0 } })
  await assert.rejects(w.book(0, 1), code('cost_unknown'))
})

world('a cost on record cannot be replaced, and a product without stock tracking is only recorded', { lines: [4], layers: oneLayer }, async (w) => {
  await w.batch(); await w.ship(); await w.batch()
  await assert.rejects(w.book(0, 1, { unitCost: 1 }), code('cost_known'))
  await w.db.product.update({ where: { id: w.s.productId }, data: { type: 'NON_INVENTORY' } })
  const before = await w.books()
  const [recorded] = await w.book(0, 2)
  assert.deepEqual([recorded!.stocked, recorded!.costBasis, recorded!.posting], [false, 'not_stock_tracked', 'none'])
  assert.deepEqual(await w.books(), before)
  assert.equal(Number((await w.caseRow()).lines[0]!.receivedQty), 2)
  await w.db.product.update({ where: { id: w.s.productId }, data: { type: 'SIMPLE' } })
})

world('accounting not connected loses nothing and posts nothing; an unmapped account records the journal as owed', { lines: [4], layers: oneLayer }, async (w) => {
  await w.batch(); await w.ship(); await w.batch()
  const set = (key: string, value: string) => w.db.setting.update({ where: { key }, data: { value } })
  await set('xero_sync_enabled', 'false')
  const [off] = await w.book(0, 1)
  assert.equal(off!.posting, 'not_connected')
  assert.equal((await w.goodsJournals()).length, 0)
  await set('xero_sync_enabled', 'true')
  await set('xero_cogs_account', '')
  const [owed] = await w.book(0, 1)
  assert.equal(owed!.posting, 'owed')
  assert.equal(await w.db.accountingPostingRefusal.count({ where: { referenceType: 'ReturnCaseReceipt', referenceId: owed!.receiptId, resolvedAt: null } }), 1)
  await w.goodsIn.reverseReturnReceipt({ receiptId: owed!.receiptId, requestId: 'u', actor: stockActor })
  assert.equal(await w.db.accountingPostingRefusal.count({ where: { referenceId: owed!.receiptId, resolvedAt: null } }), 0, 'the debt ends with the booking')
  assert.equal((await w.goodsJournals()).length, 0)
  await set('xero_cogs_account', '5000')
  assert.deepEqual(await w.stock(), { A: 0, B: 0, returns: 1, reserved: 0 })
})

world('proof of sending moves a withdrawal refund no earlier than itself', { lines: [4], layers: oneLayer, caseKind: 'none' }, async (w) => {
  await w.batch(); await w.ship()
  const opened = await w.service.openReturnCase(
    { orderId: w.s.orderId, kind: 'WITHDRAWAL', idempotencyKey: `w-${w.s.orderId}`, lines: [{ salesOrderLineId: w.lines[0]!, qty: 4 }], receivedAt: new Date(Date.now() - 20 * 86_400_000) },
    'SUPPORT', new Date(),
  )
  const sentOn = new Date(Date.now() - 86_400_000)
  const proof = await w.goodsIn.recordProofOfSending({ caseId: opened.id, sentOn, actor: supportActor })
  assert.equal(proof.refundDueAt!.getTime(), sentOn.getTime())
  const early = await w.goodsIn.recordProofOfSending({ caseId: opened.id, sentOn: new Date(Date.now() - 19 * 86_400_000), actor: supportActor })
  assert.equal(early.refundDueAt!.getTime(), opened.receivedAt.getTime() + 14 * 86_400_000)
})
