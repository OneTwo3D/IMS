import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import './no-warehouse-connected'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { loadEnv, uid } from './po-landed-fixtures'

/**
 * Return cases when something else changes: the order is cancelled or edited, a draft is saved over a case's line, a
 * return reason is deleted while a case is being opened, two requests wait on one order lock, and a retry after erasure.
 * Gated behind RUN_DB_CONCURRENCY_TESTS=1.
 */

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'

const session = { user: { id: 'test-user', role: 'ADMIN' } }
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => session,
    requireInternalUser: async () => session,
    requireRole: async () => session,
    requireFreshPermission: async () => session,
    requireAuth: async () => session,
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {}, scheduleShoppingOrderStatusPush: async () => null } })
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })

test('return cases when the order or the reason changes', { skip: !RUN }, async (t) => {
  loadEnv()
  const { db } = await import('@/lib/db')
  const service = await import('@/lib/domain/returns/service')
  const { createSalesOrder, updateSalesOrder, updateSalesOrderStatus } = await import('@/app/actions/sales')
  const { deleteReturnReason } = await import('@/app/actions/return-reasons')
  const { eraseOrdersPersonalDataInTx } = await import('@/lib/domain/erasure/erase-personal-data')
  const { RETURN_CASES_SWITCH_KEY } = await import('@/lib/domain/returns/switch')
  const tag = uid()
  // Before anything the order actions write, so the timeline reads in order.
  const now = new Date(Date.now() - 60_000)

  const leftover = await db.setting.findMany({ where: { OR: [{ key: { startsWith: 'xero_' } }, { key: { in: ['plugin_xero_enabled', RETURN_CASES_SWITCH_KEY] } }] } })
  await db.setting.deleteMany({ where: { key: { in: leftover.map((row) => row.key) } } })
  await db.setting.create({ data: { key: RETURN_CASES_SWITCH_KEY, value: 'true' } })
  await db.user.upsert({ where: { id: 'test-user' }, create: { id: 'test-user', email: 'test-user@example.invalid', name: 'test user', passwordHash: 'x' }, update: {} })
  const rate = await db.taxRate.create({ data: { name: `ZQRC Std 20 ${tag}`, rate: '0.2', usedFor: 'SALES', taxCategory: 'STANDARD', accountingTaxType: 'OUTPUT2', active: true }, select: { id: true, name: true } })
  const warehouse = await db.warehouse.create({ data: { code: `RO${tag.slice(0, 8)}`, name: `Return order changes ${tag}`, active: true, availableForSale: true, syncToStore: true }, select: { id: true } })
  const product = (key: string, type: 'SIMPLE' | 'NON_INVENTORY') => db.product.create({ data: { sku: `RO-${key}-${tag}`, name: key, type, taxCategory: 'STANDARD', oversellAllowed: false }, select: { id: true, sku: true } })
  const widget = await product('widget', 'SIMPLE')
  const voucher = await product('voucher', 'NON_INVENTORY')
  await db.stockLevel.create({ data: { productId: widget.id, warehouseId: warehouse.id, quantity: 50 } })
  const orderIds: string[] = []
  const reasonIds: string[] = []

  t.after(async () => {
    await db.returnCaseEvent.deleteMany({ where: { returnCase: { orderId: { in: orderIds } } } })
    await db.returnCase.deleteMany({ where: { orderId: { in: orderIds } } })
    await db.returnReason.deleteMany({ where: { id: { in: reasonIds } } })
    await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: orderIds } } })
    await db.activityLog.deleteMany({ where: { entityId: { in: orderIds } } })
    await db.salesOrderLine.deleteMany({ where: { orderId: { in: orderIds } } })
    await db.salesOrder.deleteMany({ where: { id: { in: orderIds } } })
    await db.stockLevel.deleteMany({ where: { warehouseId: warehouse.id } })
    await db.product.deleteMany({ where: { id: { in: [widget.id, voucher.id] } } })
    await db.warehouse.deleteMany({ where: { id: warehouse.id } })
    await db.taxRate.deleteMany({ where: { id: rate.id } })
    await db.setting.deleteMany({ where: { key: { in: [RETURN_CASES_SWITCH_KEY, ...leftover.map((row) => row.key)] } } })
    for (const row of leftover) await db.setting.create({ data: { key: row.key, value: row.value } })
    await db.user.deleteMany({ where: { id: 'test-user' } })
    await db.$disconnect()
  })

  type Line = { product: { id: string; sku: string }; qty: number; price?: number; orderLineId?: string }
  const inputFor = (lines: Line[], extra: Record<string, unknown> = {}) => ({
    customerName: 'Return Changes Customer',
    customerEmail: 'rc@example.test',
    billingAddress: { line1: '1 Bill St', country: 'GB' },
    shippingAddress: { line1: '2 Ship St', country: 'GB' },
    currency: 'GBP',
    shipFromWarehouseId: warehouse.id,
    taxRateName: rate.name,
    taxRateValue: 0.2,
    pricesIncludeVat: false,
    shippingForeign: 5,
    notes: 'n',
    isDraft: false,
    lines: lines.map((line) => ({ productId: line.product.id, sku: line.product.sku, description: 'Item', qty: line.qty, unitPriceForeign: line.price ?? 10, ...(line.orderLineId ? { orderLineId: line.orderLineId } : {}) })),
    ...extra,
  })
  const create = async (lines: Line[], extra: Record<string, unknown> = {}) => {
    const result = await createSalesOrder(inputFor(lines, extra) as never)
    assert.equal(result.success, true, result.error)
    orderIds.push(result.order!.id)
    const rows = await db.salesOrderLine.findMany({ where: { orderId: result.order!.id }, select: { id: true, productId: true } })
    return { id: result.order!.id, line: (productId: string) => rows.find((row) => row.productId === productId)!.id }
  }
  const version = async (id: string) => (await db.salesOrder.findUniqueOrThrow({ where: { id }, select: { updatedAt: true } })).updatedAt.toISOString()
  const open = (orderId: string, lineId: string, qty = 1, extra: Record<string, unknown> = {}) =>
    service.openReturnCase({ orderId, kind: 'RETURN', idempotencyKey: randomUUID(), lines: [{ salesOrderLineId: lineId, qty }], ...extra } as never, 'SUPPORT', now)
  const stageOf = async (id: string) => (await db.returnCase.findUniqueOrThrow({ where: { id }, select: { stage: true, outcome: true } }))
  const codes = async (caseId: string) => (await db.returnCaseEvent.findMany({ where: { caseId }, orderBy: [{ at: 'asc' }, { id: 'asc' }], select: { code: true } })).map((row) => row.code)
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  await t.test('cancelling the order moves its case on in the same transaction', async () => {
    const order = await create([{ product: widget, qty: 1 }])
    const opened = await open(order.id, order.line(widget.id))
    assert.equal((await service.approveReturnCase(opened.id, { actorId: null }, now)).stage, 'REFUND_DUE') // (no warehouse system: nothing to stop by hand)
    const cancelled = await updateSalesOrderStatus(order.id, 'CANCELLED')
    assert.equal(cancelled.success, true, cancelled.error)
    // Never paid and never invoiced, so nothing is owed: the case ends.
    assert.deepEqual(await stageOf(opened.id), { stage: 'CLOSED', outcome: 'NOT_CHARGED' })
    assert.ok((await codes(opened.id)).includes('order_cancelled'))
  })

  await t.test('a price edit moves a case whose money changed, and writes nothing when it did not', async () => {
    const order = await create([{ product: voucher, qty: 1 }, { product: widget, qty: 1 }])
    const opened = await open(order.id, order.line(voucher.id))
    assert.equal((await service.approveReturnCase(opened.id, { actorId: null }, now)).stage, 'REFUND_DUE')
    const before = await codes(opened.id)
    const edit = (voucherPrice: number, widgetPrice: number) => async () => {
      const result = await updateSalesOrder(order.id, inputFor([
        { product: voucher, qty: 1, price: voucherPrice, orderLineId: order.line(voucher.id) },
        { product: widget, qty: 1, price: widgetPrice, orderLineId: order.line(widget.id) },
      ]) as never, await version(order.id))
      assert.equal(result.success, true, result.error)
    }
    await edit(10, 12)()
    assert.deepEqual(await codes(opened.id), before, 'nothing about the case changed: no timeline row')
    await edit(0, 12)()
    assert.deepEqual(await stageOf(opened.id), { stage: 'CLOSED', outcome: 'NO_REFUND' })
    assert.deepEqual((await codes(opened.id)).slice(before.length), ['order_edited'])
  })

  await t.test('a draft is saved over a line only once every case on it has ended, and the case keeps its line', async () => {
    const draft = await create([{ product: widget, qty: 2 }, { product: voucher, qty: 1 }], { isDraft: true })
    const line = draft.line(widget.id)
    const opened = await open(draft.id, line)
    const save = async (lines: Line[], notes: string) => updateSalesOrder(draft.id, inputFor(lines, { isDraft: true, notes }) as never, await version(draft.id))
    const same: Line[] = [{ product: widget, qty: 2, orderLineId: line }, { product: voucher, qty: 1 }]
    assert.match((await save(same, 'standing case')).error ?? '', new RegExp(`Return case ${opened.number} `))
    await service.rejectReturnCase(opened.id, { actorId: null }, now)
    const saved = await save(same, 'ended case')
    assert.equal(saved.success, true, saved.error)
    assert.equal((await db.returnCaseLine.findFirstOrThrow({ where: { caseId: opened.id } })).salesOrderLineId, line)
    assert.equal((await db.salesOrderLine.count({ where: { orderId: draft.id } })), 2)
    assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: draft.id }, select: { notes: true } })).notes, 'ended case')
    // Another product on that line is still refused, naming the case.
    assert.match((await save([{ product: voucher, qty: 1 }], 'other product')).error ?? '', new RegExp(`Return case ${opened.number} `))
  })

  await t.test('two requests waiting on one order lock are never both impossible to approve', async () => {
    const order = await create([{ product: widget, qty: 1 }])
    const line = order.line(widget.id)
    // The first to be written started LAST by its caller's clock.
    const first = await service.openReturnCase({ orderId: order.id, kind: 'WITHDRAWAL', idempotencyKey: randomUUID(), lines: [{ salesOrderLineId: line, qty: 1 }] }, 'SHOP_WITHDRAWAL', new Date(now.getTime() + 60_000))
    const second = await service.openReturnCase({ orderId: order.id, kind: 'WITHDRAWAL', idempotencyKey: randomUUID(), lines: [{ salesOrderLineId: line, qty: 1 }] }, 'SHOP_WITHDRAWAL', new Date(now.getTime() - 60_000))
    const rows = await db.returnCase.findMany({ where: { id: { in: [first.id, second.id] } }, orderBy: { createdAt: 'asc' }, select: { id: true } })
    assert.deepEqual(rows.map((row) => row.id), [first.id, second.id], 'created in the order they were written')
    await service.approveReturnCase(first.id, { actorId: null }, now)
  })

  await t.test('a withdrawal above the ordered quantity is kept as asked and claims the line at most', async () => {
    const order = await create([{ product: widget, qty: 2 }])
    const line = order.line(widget.id)
    const asked = await service.openReturnCase({ orderId: order.id, kind: 'WITHDRAWAL', idempotencyKey: randomUUID(), lines: [{ salesOrderLineId: line, qty: 5 }] }, 'SHOP_WITHDRAWAL', now)
    const { readReturnableLines } = await import('@/lib/domain/returns/availability')
    const free = (await readReturnableLines(db, order.id))[0]!
    assert.deepEqual([free.unshipped, free.shipped], ['0', '0'])
    // An edit refusal never names more units than the line has, however many cases overlap.
    await service.openReturnCase({ orderId: order.id, kind: 'WITHDRAWAL', idempotencyKey: randomUUID(), lines: [{ salesOrderLineId: line, qty: 2 }] }, 'SHOP_WITHDRAWAL', now)
    const refused = await updateSalesOrder(order.id, inputFor([{ product: widget, qty: 1, orderLineId: line }]) as never, await version(order.id))
    assert.match(refused.error ?? '', /reduce below the 2 unit/)
    await service.approveReturnCase(asked.id, { actorId: null }, now)
    const row = await db.returnCaseLine.findFirstOrThrow({ where: { caseId: asked.id } })
    assert.deepEqual([Number(row.requestedQty), Number(row.approvedQty)], [5, 2])
  })

  await t.test('after erasure the same request is a replay and a different one is not', async () => {
    const order = await create([{ product: widget, qty: 3 }])
    const line = order.line(widget.id)
    const key = randomUUID()
    const request = { orderId: order.id, kind: 'RETURN' as const, idempotencyKey: key, lines: [{ salesOrderLineId: line, qty: 1 }], staffNote: 'note' }
    const first = await service.openReturnCase(request, 'SUPPORT', now)
    await db.$transaction((tx) => eraseOrdersPersonalDataInTx(tx, [order.id], now))
    assert.equal((await service.openReturnCase(request, 'SUPPORT', now)).id, first.id)
    for (const other of [
      { ...request, lines: [{ salesOrderLineId: line, qty: 2 }] },
      { ...request, kind: 'UNKNOWN' as const },
      { ...request, amounts: [{ kind: 'SHIPPING' as const, agreedNet: '1' }] },
    ]) {
      await assert.rejects(service.openReturnCase(other, 'SUPPORT', now), (error: { code?: string }) => error.code === 'idempotency_conflict')
    }
  })

  await t.test('a return reason cannot vanish from a case being opened, whichever comes first', async () => {
    const order = await create([{ product: widget, qty: 4 }])
    const line = order.line(widget.id)
    const reason = async (name: string) => {
      const row = await db.returnReason.create({ data: { name: `${name} ${tag}` }, select: { id: true } })
      reasonIds.push(row.id)
      return row.id
    }
    const openWith = (reasonId: string) => ({ orderId: order.id, kind: 'RETURN' as const, idempotencyKey: randomUUID(), lines: [{ salesOrderLineId: line, qty: 1, reasonId }] })

    // The case first, not yet committed: the delete waits and then refuses.
    const used = await reason('used')
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let written!: () => void
    const ready = new Promise<void>((resolve) => { written = resolve })
    const opening = db.$transaction(async (tx) => {
      const opened = await service.openReturnCaseInTx(tx, openWith(used), 'SUPPORT', now)
      written()
      await gate
      return opened
    }, { timeout: 30_000 })
    await ready
    let deleted = false
    const deleting = deleteReturnReason(used).then((result) => { deleted = true; return result })
    await pause(500)
    assert.equal(deleted, false, 'the delete waits for the case being opened')
    release()
    const opened = await opening
    assert.match((await deleting).error ?? '', /used by 1 return case line/)
    assert.equal((await db.returnCaseLine.findFirstOrThrow({ where: { caseId: opened.id } })).reasonId, used)

    // The delete first, not yet committed: the opening waits and then says the reason is gone.
    const gone = await reason('gone')
    let commit!: () => void
    const held = new Promise<void>((resolve) => { commit = resolve })
    let locked!: () => void
    const isLocked = new Promise<void>((resolve) => { locked = resolve })
    const removing = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM return_reasons WHERE id = ${gone} FOR UPDATE`
      await tx.returnReason.delete({ where: { id: gone } })
      locked()
      await held
    }, { timeout: 30_000 })
    await isLocked
    const late = service.openReturnCase(openWith(gone), 'SUPPORT', now)
    const outcome = assert.rejects(late, /unknown return reason/)
    await pause(500)
    commit()
    await removing
    await outcome
  })
})
