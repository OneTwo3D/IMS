import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'
import { purge } from '../helpers/purge-rows'

/**
 * THE GUIDED BOOKING OF A SHOP REFUND TASK, on a real database (switches `prestart_refund_booking_enabled`, `prestart_refund_ims_is_master`).
 * The record and task are written by the real writer; the booking, the stock adjustment and the accounting queue are the real ones. No network.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/prestart-refund-booking.test.ts would have been skipped. Fix the invocation (npm run test:db).')
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any

let actingUser: { id: string; role: string } = { id: '', role: 'ADMIN' }
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: actingUser }),
    requireInternalUser: async () => ({ user: actingUser }),
    requireFreshPermission: async () => ({ user: actingUser }),
    freshAuthFailureResult: () => null,
  },
})
/** What the follow-ups of a stock adjustment asked for. */
const followUps = { pushed: [] as string[], allocated: [] as string[] }
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async (ids: string[]) => { followUps.pushed.push(...ids) }, pushProductMetadata: async () => ({ success: true }) } })
mock.module('@/lib/fulfillment/backorder-allocator', { namedExports: { allocateBackordersForProducts: async (ids: string[]) => { followUps.allocated.push(...ids) } } })

const BOOKING = 'prestart_refund_booking_enabled'
const MASTER = 'prestart_refund_ims_is_master'
const REASON = 'Return of an order sent before IMS'
const HOLD_ENV = ['PRODUCER_HOLD_ENFORCED_DESTINATIONS', 'XERO_WRITE_ALLOWED_TENANT', 'XERO_WRITES_LIVE_FROM'] as const
/** IMS takes the journals over from this day. */
const LIVE_FROM = '2026-12-28'

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db')
  const booking = await import('../../lib/domain/prestart-refunds/booking')
  const { insertPrestartRefundTask } = await import('../../lib/domain/prestart-refunds/task')
  const actions = await import('../../app/actions/prestart-refunds')
  const refused = await import('../../app/actions/refused-actions')
  const { businessDateYmd } = await import('../../lib/business-date')
  return { db: db as Any, booking, insertPrestartRefundTask, actions, refused, businessDateYmd }
}
type Env = Awaited<ReturnType<typeof load>>
let loaded: Promise<Env> | null = null
const env = () => (loaded ??= load())

type LineSpec = { productId?: string | null; sku?: string; qty?: number; ordered?: number | null; limit?: number | null; giftCard?: boolean }

async function world(t: { after: (fn: () => Promise<void>) => void }, options: { booking?: boolean; master?: boolean; reason?: boolean; ledger?: boolean } = {}) {
  const e = await env()
  const { db } = e
  const run = `PRB-${randomUUID().slice(0, 8)}`
  const COGS = `C-${run}`
  const settings: Array<[string, string]> = [
    ...(options.booking === false ? [] : [[BOOKING, 'true'] as [string, string]]),
    ...(options.master ? [[MASTER, 'true'] as [string, string]] : []),
    ...(options.ledger === false ? [] : [['plugin_xero_enabled', 'true'], ['xero_sync_enabled', 'true'], ['xero_sync_inventory_adjustment', 'submitted'], ['xero_inventory_account', '630'], ['xero_cogs_account', COGS]] as Array<[string, string]>),
  ]
  const touched = [BOOKING, MASTER, 'plugin_xero_enabled', 'xero_sync_enabled', 'xero_sync_inventory_adjustment', 'xero_inventory_account', 'xero_cogs_account']
  const saved: Array<{ key: string; value: string }> = await db.setting.findMany({ where: { key: { in: touched } }, select: { key: true, value: true } })
  await db.setting.deleteMany({ where: { key: { in: touched } } })
  for (const [key, value] of settings) await db.setting.create({ data: { key, value } })
  const savedEnv = HOLD_ENV.map((key) => [key, process.env[key]] as const)
  process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS = 'xero'
  process.env.XERO_WRITE_ALLOWED_TENANT = '4f7f0c6e-1111-4222-8333-944455556666'
  process.env.XERO_WRITES_LIVE_FROM = `${LIVE_FROM}T00:00:00Z`

  const user = await db.user.create({ data: { email: `prb-${randomUUID()}@example.invalid`, name: 'PRB Booker', role: 'ADMIN', active: true, passwordHash: 'x' } })
  actingUser = { id: user.id, role: 'ADMIN' }
  const productIds: string[] = []
  const warehouseIds: string[] = []
  const reasonIds: string[] = []
  const connectionIds: string[] = []
  const refundIds: string[] = []
  const orderLinks: string[] = []

  t.after(async () => {
    const movements: string[] = (await db.stockMovement.findMany({ where: { productId: { in: productIds } }, select: { id: true } })).map((m: Any) => m.id)
    await db.prestartRefundBooking.deleteMany({ where: { line: { record: { externalRefundId: { in: refundIds } } } } })
    await db.prestartRefund.deleteMany({ where: { externalRefundId: { in: refundIds } } })
    await db.refusedAction.deleteMany({ where: { entityType: 'SHOP_REFUND', entityId: { in: refundIds } } })
    await db.activityLog.deleteMany({ where: { entityId: { in: [...refundIds, ...productIds, ...movements] } } })
    await db.cogsSubledgerMovement.deleteMany({ where: { sourceRef: { in: movements } } })
    await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: movements } } })
    await db.accountingPostingRefusal.deleteMany({ where: { referenceId: { in: movements } } })
    await db.cogsEntry.deleteMany({ where: { movementId: { in: movements } } })
    await db.costLayer.deleteMany({ where: { productId: { in: productIds } } })
    await db.stockMovement.deleteMany({ where: { productId: { in: productIds } } })
    await db.stockLevel.deleteMany({ where: { productId: { in: productIds } } })
    await db.productComponent.deleteMany({ where: { productId: { in: productIds } } })
    if (orderLinks.length > 0) await purge(db, 'sales_orders', 'id', orderLinks)
    await purge(db, 'products', 'id', productIds)
    await db.externalWmsBinding.deleteMany({ where: { connectionId: { in: connectionIds } } })
    await db.wmsConnection.deleteMany({ where: { id: { in: connectionIds } } })
    await db.warehouse.deleteMany({ where: { id: { in: warehouseIds } } })
    await db.adjustmentReason.deleteMany({ where: { id: { in: reasonIds } } })
    await purge(db, 'users', 'id', [user.id])
    await db.setting.deleteMany({ where: { key: { in: touched } } })
    for (const row of saved) await db.setting.create({ data: row })
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  async function warehouse(extra: Record<string, unknown> = {}) {
    const row = await db.warehouse.create({ data: { code: `${run}-${warehouseIds.length}`.toUpperCase(), name: run, active: true, isDefault: false, ...extra }, select: { id: true, code: true } })
    warehouseIds.push(row.id)
    return row as { id: string; code: string }
  }
  async function product(suffix: string, extra: Record<string, unknown> = {}) {
    const row = await db.product.create({ data: { sku: `${run}-${suffix}`, name: `${run} ${suffix}`, type: 'SIMPLE', ...extra }, select: { id: true, sku: true } })
    productIds.push(row.id)
    return row as { id: string; sku: string }
  }
  const layer = (productId: string, warehouseId: string, qty: number, unitCostBase: string, remainingQty = qty) =>
    db.costLayer.create({ data: { productId, warehouseId, receivedQty: qty, remainingQty, unitCostBase, receivedAt: new Date('2026-12-19T00:00:00Z') } })
  if (options.reason !== false) {
    const row = await db.adjustmentReason.create({ data: { name: REASON, accountCode: COGS, direction: 'ADDS', active: true }, select: { id: true } })
    reasonIds.push(row.id)
  }

  const shopOrderId = String(600_000_000 + Math.floor(Math.random() * 300_000_000))
  async function record(lines: LineSpec[], extra: { gate?: 'ORDER_BEFORE_START' | 'ORDER_NOT_HELD'; order?: string } = {}) {
    const shopRefundId = String(700_000_000 + Math.floor(Math.random() * 200_000_000))
    refundIds.push(shopRefundId)
    const order = extra.order ?? shopOrderId
    await e.insertPrestartRefundTask(
      db,
      extra.gate ?? 'ORDER_BEFORE_START',
      { shopRefundId, shopOrderId: order, orderNumber: order, refundedOn: '2026-12-29', lines: [], amount: '10.00', currency: 'GBP', neverCompleted: false },
      {
        connector: 'woocommerce',
        saleSettledOn: '2026-12-17',
        lines: lines.map((line) => ({
          sku: line.sku ?? '', name: 'thing', refundedQuantity: line.qty ?? 1, orderedQuantity: line.ordered === undefined ? null : line.ordered,
          // A record with its order read: the limit is the order's total of the product. `limit: null` is a record made without the order.
          orderQuantityLimit: line.limit === undefined ? (line.ordered ?? 100) : line.limit,
          productId: line.productId ?? null, externalLineItemId: null, isGiftCard: line.giftCard === true, isKit: false,
        })),
      },
    )
    const made = await db.prestartRefund.findFirstOrThrow({ where: { externalRefundId: shopRefundId }, include: { lines: { orderBy: { lineNo: 'asc' } } } })
    return made as { id: string; externalRefundId: string; externalOrderId: string; lines: Array<{ id: string }> }
  }

  const came = (lineId: string, warehouseId: string, quantity = '1', extra: Record<string, unknown> = {}) =>
    ({ lineId, answer: 'CAME_BACK' as const, items: [{ warehouseId, quantity, ...extra }] })
  /** The input with the item's product filled in from the record line, as the form sends it. */
  async function book(recordId: string, lines: Any[], extra: Record<string, unknown> = {}) {
    const rows = await db.prestartRefundLine.findMany({ where: { recordId }, select: { id: true, productId: true } })
    const productOf = new Map(rows.map((row: Any) => [row.id, row.productId]))
    return e.booking.bookPrestartRefund(db, {
      recordId,
      token: randomUUID(),
      externalReturnNumber: 'R1',
      returnDate: '2026-12-29',
      lines: lines.map((line) => ({ ...line, items: line.items?.map((item: Any) => ({ productId: productOf.get(line.lineId) ?? undefined, ...item })) })),
      ...extra,
    }, { userId: user.id, openingStockCutoff: new Date('2026-12-19T00:00:00Z'), now: new Date('2027-01-05T12:00:00Z') })
  }
  const movements = (productId: string) => db.stockMovement.findMany({ where: { productId, type: 'ADJUSTMENT' }, orderBy: { createdAt: 'asc' } })
  const onHand = async (productId: string, warehouseId: string) =>
    Number((await db.stockLevel.findUnique({ where: { productId_warehouseId: { productId, warehouseId } } }))?.quantity ?? 0)
  const taskOf = (shopRefundId: string) => db.refusedAction.findFirst({ where: { entityType: 'SHOP_REFUND', entityId: shopRefundId } })
  const recordOf = (id: string) => db.prestartRefund.findUnique({ where: { id }, include: { lines: { include: { bookings: true }, orderBy: { lineNo: 'asc' } } } })
  return { ...e, run, COGS, user, warehouse, product, layer, record, came, book, movements, onHand, taskOf, recordOf, shopOrderId, orderLinks, connectionIds }
}

const documents = async (db: Any) => [await db.salesOrder.count(), await db.salesOrderRefund.count()]

test('[db] a return is booked by a stock adjustment: movement, cost layer, booking row and journal together, dated the Qoblex return; the task closes; no sales document', { skip }, async (t) => {
  const w = await world(t)
  const place = await w.warehouse()
  const item = await w.product('A')
  await w.layer(item.id, place.id, 4, '10.013499')
  const rec = await w.record([{ productId: item.id, sku: item.sku }])
  const line = rec.lines[0]!.id
  const ownDocs = () => w.db.accountingSyncLog.count({ where: { referenceId: rec.id } })
  const before = await documents(w.db)

  for (const [extra, refusal] of [
    [{ externalReturnNumber: '' }, /Qoblex return number/], [{ returnDate: '' }, /date of the Qoblex return/], [{ returnDate: '2027-02-01' }, /in the future/],
    [{ returnDate: '2026-12-16' }, /before the sale/], [{ returnDate: '2026-12-18' }, /opening stock was counted/],
  ] as const) {
    const refused = await w.book(rec.id, [w.came(line, place.id)], extra)
    assert.match(refused.success ? 'booked' : refused.error, refusal)
  }
  // Booked earlier on the counting day itself: only the date is known, so IMS cannot tell whether the count included it.
  const countingDay = await w.book(rec.id, [w.came(line, place.id)], { returnDate: '2026-12-19' })
  assert.match(countingDay.success ? 'booked' : countingDay.error, /cannot tell whether the opening stock count of 2026-12-19 already included .*"Already corrected".*stock adjustment.*"Goods booked in by hand"/)
  assert.equal((await w.movements(item.id)).length, 0)

  const done = await w.book(rec.id, [w.came(line, place.id)], { returnDate: '2026-12-27' })
  assert.deepEqual([done.success, done.success && done.closed], [true, true], JSON.stringify(done))
  const [movement] = await w.movements(item.id)
  assert.deepEqual([movement.referenceType, movement.referenceId, movement.toWarehouseId, Number(movement.qty)], ['PrestartRefund', rec.id, place.id, 1])
  assert.match(movement.note, /Return of an order sent before IMS: order .*Qoblex return R1/)
  const stored = await w.recordOf(rec.id)
  const [row] = stored.lines[0].bookings
  assert.deepEqual([row.movementId, row.warehouseId, Number(row.quantity), row.unitCostBase.toString(), row.costSource, row.externalReturnNumber], [movement.id, place.id, 1, '10.013499', 'WAREHOUSE_AVERAGE', 'R1'])
  assert.equal(await w.db.costLayer.count({ where: { adjustmentMovementId: movement.id } }), 1)
  assert.deepEqual([stored.state, stored.closeOutcome, stored.closedByUserId], ['CLOSED', 'BOOKED', w.user.id])
  assert.equal((await w.taskOf(rec.externalRefundId)).resolution, 'OPERATOR_CONFIRMED')
  // Returned before IMS took the journals over: the old system posted it, so nothing is queued and the COGS sub-ledger is untouched.
  assert.equal(await w.db.accountingSyncLog.count({ where: { referenceId: movement.id, status: { in: ['PENDING', 'PROCESSING', 'SYNCED'] } } }), 0)
  assert.equal(await w.db.cogsSubledgerMovement.count({ where: { sourceRef: movement.id } }), 0)
  assert.deepEqual(await documents(w.db), before)
  assert.equal(await ownDocs(), 0)
})

test('[db] the journal is queued when the return is dated from the day IMS took the journals over, and dated today once IMS is the master', { skip }, async (t) => {
  const w = await world(t)
  const place = await w.warehouse()
  const item = await w.product('A')
  await w.layer(item.id, place.id, 4, '2.5')
  const journalOf = async () => {
    const movement = (await w.movements(item.id)).at(-1)
    return { movement, logs: await w.db.accountingSyncLog.findMany({ where: { referenceId: movement.id } }), cogs: await w.db.cogsSubledgerMovement.findMany({ where: { sourceRef: movement.id } }) }
  }
  const first = await w.record([{ productId: item.id, sku: item.sku }])
  assert.equal((await w.book(first.id, [w.came(first.lines[0]!.id, place.id, '1')], { returnDate: LIVE_FROM })).success, true)
  const after = await journalOf()
  assert.equal(after.logs.length, 1)
  assert.equal(after.logs[0].payload.date, LIVE_FROM)
  assert.deepEqual(after.logs[0].payload.lines.map((line: Any) => [line.accountCode, line.debit ?? null, line.credit ?? null]), [['630', 2.5, null], [w.COGS, null, 2.5]])
  assert.deepEqual(after.cogs.map((row: Any) => [Number(row.baseDelta), row.journalDate.toISOString().slice(0, 10)]), [[-2.5, LIVE_FROM]])

  await w.db.setting.create({ data: { key: MASTER, value: 'true' } })
  const second = await w.record([{ productId: item.id, sku: item.sku }], { order: '123' })
  const done = await w.book(second.id, [w.came(second.lines[0]!.id, place.id, '1')], { externalReturnNumber: '', returnDate: '' })
  assert.equal(done.success, true, JSON.stringify(done))
  const now = await journalOf()
  assert.equal(now.logs[0].payload.date, w.businessDateYmd(new Date()))
  assert.equal((await w.recordOf(second.id)).lines[0].bookings[0].externalReturnNumber, null)
})

test('[db] unit cost: the warehouse average, else the product average, else it must be typed; a typed cost is kept and zero only when typed', { skip }, async (t) => {
  const w = await world(t)
  const here = await w.warehouse()
  const elsewhere = await w.warehouse()
  const averaged = await w.product('AVG')
  const history = await w.product('HIST')
  const none = await w.product('NONE')
  await w.layer(averaged.id, here.id, 1, '3')
  await w.layer(averaged.id, here.id, 3, '5')
  await w.layer(averaged.id, elsewhere.id, 10, '100')
  await w.layer(history.id, elsewhere.id, 2, '7', 0)
  const rec = await w.record([{ productId: averaged.id, sku: averaged.sku }, { productId: history.id, sku: history.sku }, { productId: none.id, sku: none.sku, qty: 3 }])
  const [a, h, n] = rec.lines.map((line) => line.id)

  const refused = await w.book(rec.id, [w.came(a!, here.id), w.came(h!, here.id), w.came(n!, here.id)])
  assert.match(refused.success ? 'booked' : refused.error, /holds no cost/)
  assert.equal((await w.movements(averaged.id)).length, 0, 'one refusal books nothing at all')

  const done = await w.book(rec.id, [w.came(a!, here.id), w.came(h!, here.id), { ...w.came(n!, here.id, '1', { unitCost: '0' }), keepOpen: true }])
  assert.deepEqual([done.success, done.success && done.closed], [true, false], JSON.stringify(done))
  const costs = async () => (await w.recordOf(rec.id)).lines.map((line: Any) => line.bookings.map((row: Any) => [row.unitCostBase.toString(), row.costSource]).sort())
  assert.deepEqual(await costs(), [[['4.5', 'WAREHOUSE_AVERAGE']], [['7', 'PRODUCT_AVERAGE']], [['0', 'ENTERED']]])
  const typed = await w.book(rec.id, [w.came(n!, here.id, '2', { unitCost: '1.234567' })])
  assert.deepEqual([typed.success, typed.success && typed.closed], [true, true], JSON.stringify(typed))
  assert.deepEqual((await costs())[2], [['0', 'ENTERED'], ['1.234567', 'ENTERED']])
})

test('[db] never more than was refunded, and never more than was ordered over the refunds of one order', { skip }, async (t) => {
  const w = await world(t)
  const place = await w.warehouse()
  const item = await w.product('A')
  await w.layer(item.id, place.id, 1, '1')
  const first = await w.record([{ productId: item.id, sku: item.sku, qty: 2, ordered: 3 }])
  const second = await w.record([{ productId: item.id, sku: item.sku, qty: 2, ordered: 3 }])
  const over = await w.book(first.id, [w.came(first.lines[0]!.id, place.id, '3')])
  assert.match(over.success ? 'booked' : over.error, /2 was refunded/)
  assert.equal((await w.book(first.id, [w.came(first.lines[0]!.id, place.id, '2')])).success, true)
  const across = await w.book(second.id, [w.came(second.lines[0]!.id, place.id, '2')])
  assert.match(across.success ? 'booked' : across.error, /the order had 3/)
  assert.equal((await w.book(second.id, [w.came(second.lines[0]!.id, place.id, '1')])).success, true)
  assert.equal(await w.onHand(item.id, place.id), 3)
  const again = await w.book(first.id, [w.came(first.lines[0]!.id, place.id, '1')])
  assert.match(again.success ? 'booked' : again.error, /task is closed/)
})

test('[db] two order lines of one product: refunds are booked up to their sum, also over two refund records; with no known total the quantity must be confirmed', { skip }, async (t) => {
  const w = await world(t)
  const place = await w.warehouse()
  const item = await w.product('A')
  await w.layer(item.id, place.id, 1, '1')
  // Order lines of 2 and 3: no line quantity is known, 5 can be booked.
  const line = { productId: item.id, sku: item.sku, limit: 5 }
  const first = await w.record([{ ...line, qty: 3 }])
  const second = await w.record([{ ...line, qty: 3 }])
  // A record that names its line shares the same ceiling.
  const named = await w.record([{ ...line, qty: 1, ordered: 2 }])
  assert.equal((await w.book(first.id, [w.came(first.lines[0]!.id, place.id, '3')])).success, true)
  const over = await w.book(second.id, [w.came(second.lines[0]!.id, place.id, '3')])
  assert.match(over.success ? 'booked' : over.error, /the order had 5 of this product/)
  const confirmed = await w.book(second.id, [{ ...w.came(second.lines[0]!.id, place.id, '3'), quantityChecked: true }])
  assert.equal(confirmed.success, false, 'a tick does not lift a known ceiling')
  assert.equal((await w.book(second.id, [w.came(second.lines[0]!.id, place.id, '2')])).success, true)
  const full = await w.book(named.id, [w.came(named.lines[0]!.id, place.id, '1')])
  assert.match(full.success ? 'booked' : full.error, /the order had 5 of this product/)
  assert.equal(await w.onHand(item.id, place.id), 5)

  // Two lines of one refund add up too.
  const order = `700${w.shopOrderId}`
  const both = await w.record([{ ...line, qty: 2, limit: 3 }, { ...line, qty: 2, limit: 3 }], { order })
  const tooMany = await w.book(both.id, both.lines.map((row) => w.came(row.id, place.id, '2')))
  assert.match(tooMany.success ? 'booked' : tooMany.error, /the order had 3 of this product/)

  const other = await w.product('B')
  await w.layer(other.id, place.id, 1, '1')
  const blind = await w.record([{ productId: other.id, sku: other.sku, qty: 2, limit: null }], { order: `600${w.shopOrderId}` })
  const silent = await w.book(blind.id, [w.came(blind.lines[0]!.id, place.id, '2')])
  assert.match(silent.success ? 'booked' : silent.error, /does not know how many/)
  assert.equal((await w.movements(other.id)).length, 0)
  const ticked = await w.book(blind.id, [{ ...w.came(blind.lines[0]!.id, place.id, '2'), quantityChecked: true }])
  assert.equal(ticked.success, true, JSON.stringify(ticked))
})

test('[db] the quantity of one order line is never the ceiling: a record with no order total asks for the check, unless another record of the goods has one', { skip }, async (t) => {
  const w = await world(t)
  const place = await w.warehouse()
  const item = await w.product('A')
  await w.layer(item.id, place.id, 1, '1')
  // Order lines of 1 and 2; these records name one line each and were made without the order's total.
  const line = { productId: item.id, sku: item.sku, limit: null }
  const first = await w.record([{ ...line, qty: 1, ordered: 1 }])
  const second = await w.record([{ ...line, qty: 2, ordered: 2 }])
  const silent = await w.book(first.id, [w.came(first.lines[0]!.id, place.id, '1')])
  assert.match(silent.success ? 'booked' : silent.error, /does not know how many/)
  assert.equal((await w.actions.getPrestartRefundBookingForm(first.id))!.lines[0]!.limit, null)
  assert.equal((await w.book(first.id, [{ ...w.came(first.lines[0]!.id, place.id, '1'), quantityChecked: true }])).success, true)
  const rest = await w.book(second.id, [{ ...w.came(second.lines[0]!.id, place.id, '2'), quantityChecked: true }])
  assert.equal(rest.success, true, JSON.stringify(rest))
  assert.equal(await w.onHand(item.id, place.id), 3)

  // A record that does hold the order's total supplies it, to the line and to its ceiling.
  const order = `500${w.shopOrderId}`
  const blind = await w.record([{ ...line, qty: 3, ordered: 1 }], { order })
  await w.record([{ ...line, qty: 1, limit: 2 }], { order })
  const over = await w.book(blind.id, [w.came(blind.lines[0]!.id, place.id, '3')])
  assert.match(over.success ? 'booked' : over.error, /the order had 2 of this product/)
})

test('[db] refunds of one order share the ceiling when one names the product by SKU and another only by the matched product', { skip }, async (t) => {
  const w = await world(t)
  const place = await w.warehouse()
  const item = await w.product('A')
  await w.layer(item.id, place.id, 1, '1')
  const bySku = await w.record([{ productId: item.id, sku: item.sku, qty: 2, limit: 2 }])
  const noSku = await w.record([{ productId: item.id, sku: '', qty: 2, limit: 2 }])
  const unmatched = await w.record([{ productId: null, sku: item.sku, qty: 1, limit: 2 }])
  assert.equal((await w.book(bySku.id, [w.came(bySku.lines[0]!.id, place.id, '1')])).success, true)
  const over = await w.book(noSku.id, [w.came(noSku.lines[0]!.id, place.id, '2')])
  assert.match(over.success ? 'booked' : over.error, /the order had 2 of this product/)
  assert.equal((await w.book(noSku.id, [w.came(noSku.lines[0]!.id, place.id, '1')])).success, true)
  const more = await w.book(unmatched.id, [w.came(unmatched.lines[0]!.id, place.id, '1', { sku: item.sku })])
  assert.match(more.success ? 'booked' : more.error, /the order had 2 of this product/)
  assert.equal(await w.onHand(item.id, place.id), 2)
})

test('[db] the quantity the form offers for a part of a nested kit can be saved as it is', { skip }, async (t) => {
  const w = await world(t, { master: true })
  const place = await w.warehouse()
  const part = await w.product('PART')
  const inner = await w.product('INNER', { type: 'KIT' })
  const outer = await w.product('OUTER', { type: 'KIT' })
  await w.db.productComponent.create({ data: { productId: inner.id, componentId: part.id, qty: '0.3335' } })
  await w.db.productComponent.create({ data: { productId: outer.id, componentId: inner.id, qty: '0.3335' } })
  await w.layer(part.id, place.id, 1, '1')
  const rec = await w.record([{ productId: outer.id, sku: outer.sku, qty: 3, ordered: 3 }])
  const offered = (await w.actions.getPrestartRefundBookingForm(rec.id))!.lines[0]!.items[0]!
  // 0.3335 x 0.3335 x 3 = 0.33366675, rounded up.
  assert.equal(offered.quantity, '0.3337')
  const saved = await w.book(rec.id, [w.came(rec.lines[0]!.id, place.id, offered.quantity, { productId: part.id })])
  assert.equal(saved.success, true, JSON.stringify(saved))
})

test('[db] a double submit and two people at once book once', { skip }, async (t) => {
  const w = await world(t)
  const place = await w.warehouse()
  for (let round = 0; round < 5; round++) {
    const item = await w.product(`C${round}`)
    await w.layer(item.id, place.id, 1, '1')
    const rec = await w.record([{ productId: item.id, sku: item.sku, qty: 2 }], { order: `900${round}${w.shopOrderId}` })
    const line = rec.lines[0]!.id
    // The same submission six times, the line left open so only the token stops the repeats.
    const token = randomUUID()
    const same = await Promise.all(Array.from({ length: 6 }, () => w.book(rec.id, [{ ...w.came(line, place.id, '1'), keepOpen: true }], { token })))
    assert.deepEqual(same.map((result) => result.success), Array(6).fill(true), JSON.stringify(same))
    assert.equal(same.filter((result) => result.success && !result.replayed).length, 1)
    assert.equal((await w.movements(item.id)).length, 1)
    // Different submissions for what is left: one of them gets it.
    const rivals = await Promise.all(Array.from({ length: 6 }, () => w.book(rec.id, [w.came(line, place.id, '1')])))
    assert.equal(rivals.filter((result) => result.success).length, 1, JSON.stringify(rivals))
    assert.equal((await w.movements(item.id)).length, 2)
    assert.equal((await w.recordOf(rec.id)).lines[0].bookings.length, 2)
  }
})

test('[db] two refunds of one order booked at once share the ordered quantity', { skip }, async (t) => {
  const w = await world(t)
  const place = await w.warehouse()
  for (let round = 0; round < 5; round++) {
    const item = await w.product(`O${round}`)
    await w.layer(item.id, place.id, 1, '1')
    const order = `800${round}${w.shopOrderId}`
    const lines = { productId: item.id, sku: item.sku, ordered: 1 }
    const records = [await w.record([lines], { order }), await w.record([lines], { order })]
    const results = await Promise.all(records.map((rec) => w.book(rec.id, [w.came(rec.lines[0]!.id, place.id)])))
    assert.equal(results.filter((result) => result.success).length, 1, JSON.stringify(results))
    assert.equal((await w.movements(item.id)).length, 1)
  }
})

test('[db] a kit books its components by today\'s recipe and never itself; a warehouse-system warehouse and quarantine are accepted', { skip }, async (t) => {
  const w = await world(t, { master: true })
  const thirdParty = await w.warehouse()
  const connection = await w.db.wmsConnection.create({ data: { connector: 'mintsoft', label: `${w.run} wms` } })
  w.connectionIds.push(connection.id)
  await w.db.externalWmsBinding.create({ data: { connectionId: connection.id, connector: 'mintsoft', warehouseId: thirdParty.id, externalWarehouseId: w.run, active: true } })
  const quarantine = await w.warehouse({ type: 'QUARANTINE' })
  const bolt = await w.product('BOLT')
  const nut = await w.product('NUT')
  const stranger = await w.product('OTHER')
  const kit = await w.product('KIT', { type: 'KIT' })
  await w.db.productComponent.createMany({ data: [{ productId: kit.id, componentId: bolt.id, qty: 4 }, { productId: kit.id, componentId: nut.id, qty: 2 }] })
  await w.layer(bolt.id, thirdParty.id, 1, '0.5')
  await w.layer(nut.id, quarantine.id, 1, '0.25')
  const rec = await w.record([{ productId: kit.id, sku: kit.sku, qty: 2, ordered: 2 }])
  const line = rec.lines[0]!.id

  const form = await w.actions.getPrestartRefundBookingForm(rec.id)
  assert.deepEqual([form!.refusal, form!.lines[0]!.kind, form!.lines[0]!.items.map((item) => [item.productId, item.quantity]).sort()], [null, 'kit', [[bolt.id, '8'], [nut.id, '4']].sort()])

  const items = (extra: Any[] = []) => [{ lineId: line, answer: 'CAME_BACK', items: [
    { productId: bolt.id, warehouseId: thirdParty.id, quantity: '8' }, { productId: nut.id, warehouseId: quarantine.id, quantity: '3' }, ...extra,
  ] }]
  for (const wrong of [kit.id, stranger.id]) {
    const refused = await w.book(rec.id, items([{ productId: wrong, warehouseId: quarantine.id, quantity: '1' }]))
    assert.match(refused.success ? 'booked' : refused.error, /not part of this line/)
  }
  const above = [{ ...items()[0]!, items: items()[0]!.items.map((item: Any) => (item.productId === bolt.id ? { ...item, quantity: '9' } : item)) }]
  const refused = await w.book(rec.id, above)
  assert.match(refused.success ? 'booked' : refused.error, /more than today's recipe gives/)
  const done = await w.book(rec.id, items())
  assert.deepEqual([done.success, done.success && done.closed], [true, true], JSON.stringify(done))
  assert.deepEqual([await w.onHand(bolt.id, thirdParty.id), await w.onHand(nut.id, quarantine.id)], [8, 3])
  assert.equal((await w.movements(kit.id)).length, 0)
})

test('[db] a gift card inside a refunded kit is neither offered nor booked; a kit of only gift cards books nothing', { skip }, async (t) => {
  const w = await world(t)
  const place = await w.warehouse()
  const bolt = await w.product('BOLT')
  const card = await w.product('CARD', { giftCard: true })
  const kit = await w.product('KIT', { type: 'KIT' })
  const cardsOnly = await w.product('CARDKIT', { type: 'KIT' })
  await w.db.productComponent.createMany({ data: [{ productId: kit.id, componentId: bolt.id, qty: 4 }, { productId: kit.id, componentId: card.id, qty: 1 }, { productId: cardsOnly.id, componentId: card.id, qty: 1 }] })
  await w.layer(bolt.id, place.id, 1, '1')
  await w.layer(card.id, place.id, 1, '1')
  const rec = await w.record([{ productId: kit.id, sku: kit.sku, ordered: 1 }, { productId: cardsOnly.id, sku: cardsOnly.sku, ordered: 1 }])
  const [kitLine, cardLine] = rec.lines.map((line) => line.id)
  const form = await w.booking.loadPrestartRefundBookingForm(w.db, rec.id, { showCosts: false })
  assert.deepEqual(form!.lines.map((line) => [line.kind, line.items.map((item) => item.productId)]), [['kit', [bolt.id]], ['no_stock', []]])

  const later = { lineId: cardLine, answer: 'LATER' }
  const asPart = await w.book(rec.id, [{ lineId: kitLine, answer: 'CAME_BACK', items: [{ productId: card.id, warehouseId: place.id, quantity: '1' }] }, later])
  assert.match(asPart.success ? 'booked' : asPart.error, /not part of this line/)
  const booked = await w.book(rec.id, [{ lineId: kitLine, answer: 'CAME_BACK', items: [{ productId: bolt.id, warehouseId: place.id, quantity: '4' }] }, later])
  assert.ok(booked.success, JSON.stringify(booked))
  assert.deepEqual([(await w.movements(bolt.id)).length, (await w.movements(card.id)).length], [1, 0])
})

test('[db] a kit line shows which parts are booked, never a sum of them', { skip }, async (t) => {
  const w = await world(t, { master: true })
  const place = await w.warehouse()
  const bolt = await w.product('BOLT')
  const nut = await w.product('NUT')
  const kit = await w.product('KIT', { type: 'KIT' })
  const other = await w.product('A')
  await w.db.productComponent.createMany({ data: [{ productId: kit.id, componentId: bolt.id, qty: 4 }, { productId: kit.id, componentId: nut.id, qty: 2 }] })
  for (const item of [bolt, nut, other]) await w.layer(item.id, place.id, 1, '1')
  // A second line left for later keeps the task open, so the form is still shown.
  const rec = await w.record([{ productId: kit.id, sku: kit.sku, qty: 2, ordered: 2 }, { productId: other.id, sku: other.sku, qty: 2 }])
  const [kitLine, otherLine] = rec.lines.map((line) => line.id)
  const shown = async () => (await w.actions.getPrestartRefundBookingForm(rec.id))!.lines.map((line) => [line.progress, line.done])
  assert.deepEqual(await shown(), [['no parts booked', false], ['booked 0', false]])
  const done = await w.book(rec.id, [
    { lineId: kitLine, answer: 'CAME_BACK', items: [{ productId: bolt.id, warehouseId: place.id, quantity: '8' }, { productId: nut.id, warehouseId: place.id, quantity: '4' }] },
    { lineId: otherLine, answer: 'LATER' },
  ])
  assert.ok(done.success, JSON.stringify(done))
  assert.deepEqual(await shown(), [[`parts booked: 8 x ${bolt.sku}, 4 x ${nut.sku}`, true], ['booked 0', false]])
})

test('[db] a submission repeated after a stop right after its commit still runs the follow-ups, books nothing more, and may run them twice', { skip }, async (t) => {
  const w = await world(t)
  const place = await w.warehouse()
  const item = await w.product('A')
  await w.layer(item.id, place.id, 1, '1')
  const rec = await w.record([{ productId: item.id, sku: item.sku }])
  const token = randomUUID()
  const input = { recordId: rec.id, token, externalReturnNumber: 'R1', returnDate: '2026-12-29', lines: [{ lineId: rec.lines[0]!.id, answer: 'CAME_BACK' as const, items: [{ productId: item.id, warehouseId: place.id, quantity: '1' }] }] }
  // The first attempt commits and stops there: nothing after it ran.
  const first = await w.booking.bookPrestartRefund(w.db, input, { userId: w.user.id, openingStockCutoff: new Date('2026-12-19T00:00:00Z') })
  assert.ok(first.success && !first.replayed, JSON.stringify(first))
  for (let attempt = 0; attempt < 2; attempt++) {
    followUps.pushed.length = 0
    followUps.allocated.length = 0
    assert.deepEqual(await w.actions.bookPrestartRefundAction(input), { success: true })
    assert.deepEqual([followUps.pushed, followUps.allocated], [[item.id], [item.id]])
  }
  assert.equal((await w.movements(item.id)).length, 1)
  assert.equal(await w.onHand(item.id, place.id), 1)
})

test('[db] gift card, unmatched and non-stock lines; answers that book nothing close the task with the right outcome', { skip }, async (t) => {
  const w = await world(t)
  const place = await w.warehouse()
  const found = await w.product('FOUND')
  const service = await w.product('SERVICE', { type: 'NON_INVENTORY' })
  await w.layer(found.id, place.id, 1, '2')
  const rec = await w.record([{ giftCard: true }, { sku: 'UNKNOWN' }, { productId: service.id, sku: service.sku }])
  const [card, unknown, fee] = rec.lines.map((line) => line.id)
  const nothing = (lineId: string) => ({ lineId, answer: 'DID_NOT_COME_BACK' })

  const asStock = await w.book(rec.id, [w.came(card!, place.id), nothing(unknown!), nothing(fee!)])
  assert.match(asStock.success ? 'booked' : asStock.error, /gift card is never stock/)
  const missing = await w.book(rec.id, [nothing(card!), nothing(fee!)])
  assert.match(missing.success ? 'booked' : missing.error, /say whether it came back/)
  const noSuch = await w.book(rec.id, [nothing(card!), w.came(unknown!, place.id, '1', { sku: 'NOPE-NOPE' }), nothing(fee!)])
  assert.match(noSuch.success ? 'booked' : noSuch.error, /no product with SKU/)
  const later = await w.book(rec.id, [nothing(card!), { lineId: unknown!, answer: 'LATER' }, nothing(fee!)])
  assert.deepEqual([later.success, later.success && later.closed], [true, false], JSON.stringify(later))
  const picked = await w.book(rec.id, [nothing(card!), w.came(unknown!, place.id, '1', { sku: found.sku }), nothing(fee!)])
  assert.deepEqual([picked.success, picked.success && picked.closed], [true, true], JSON.stringify(picked))
  assert.equal(await w.onHand(found.id, place.id), 1)

  for (const [answer, outcome] of [['DID_NOT_COME_BACK', 'NOTHING_CAME_BACK'], ['ALREADY_CORRECTED', 'ALREADY_CORRECTED']] as const) {
    const other = await w.record([{ productId: found.id, sku: found.sku }])
    assert.equal((await w.book(other.id, [{ lineId: other.lines[0]!.id, answer }])).success, true)
    const stored = await w.recordOf(other.id)
    assert.deepEqual([stored.state, stored.closeOutcome, stored.lines[0].bookings.length], ['CLOSED', outcome, 0])
  }
  assert.equal((await w.movements(found.id)).length, 1)

  // The task's own buttons book nothing either.
  const byButton = await w.record([{ productId: found.id, sku: found.sku }])
  assert.equal((await w.refused.closePrestartRefundTaskAction((await w.taskOf(byButton.externalRefundId)).id, 'BOOKED_BY_HAND') as Any).success, true)
  assert.equal((await w.movements(found.id)).length, 1)
})

test('[db] refused with nothing written: switch off, no reason, order to be imported, order now held', { skip }, async (t) => {
  const w = await world(t, { reason: false })
  const place = await w.warehouse()
  const item = await w.product('A')
  await w.layer(item.id, place.id, 1, '1')
  const rec = await w.record([{ productId: item.id, sku: item.sku }])
  const attempt = async (id: string, lineId: string) => {
    const result = await w.book(id, [w.came(lineId, place.id)])
    return result.success ? 'booked' : result.error
  }
  assert.match(await attempt(rec.id, rec.lines[0]!.id), /no active adjustment reason "Return of an order sent before IMS"/)
  const form = await w.actions.getPrestartRefundBookingForm(rec.id)
  assert.deepEqual([form!.refusal, form!.reasonAccountCode, form!.lines.length], [null, null, 1])
  assert.match(form!.reasonProblem!, /no active adjustment reason/)
  // An answer that books nothing needs no reason.
  const gone = await w.record([{ productId: item.id, sku: item.sku }], { order: `400${w.shopOrderId}` })
  const answered = await w.book(gone.id, [{ lineId: gone.lines[0]!.id, answer: 'DID_NOT_COME_BACK' }])
  assert.deepEqual([answered.success, answered.success && answered.closed], [true, true], JSON.stringify(answered))

  const toImport = await w.record([{ productId: item.id, sku: item.sku }], { gate: 'ORDER_NOT_HELD' })
  assert.match(await attempt(toImport.id, toImport.lines[0]!.id), /import the order/)

  const order = await w.db.salesOrder.create({
    data: {
      orderNumber: w.run, status: 'PROCESSING', currency: 'GBP', fxRateToBase: '1', subtotalForeign: '1', totalForeign: '1', subtotalBase: '1', taxBase: '0', totalBase: '1',
      shoppingLinks: { create: { connector: 'woocommerce', externalOrderId: rec.externalOrderId } },
    },
    select: { id: true },
  })
  w.orderLinks.push(order.id)
  assert.match(await attempt(rec.id, rec.lines[0]!.id), /IMS now holds this order/)

  await w.db.setting.delete({ where: { key: BOOKING } })
  assert.match(await attempt(rec.id, rec.lines[0]!.id), /switched off/)
  assert.equal(await w.actions.getPrestartRefundBookingForm(rec.id), null)
  assert.equal((await w.refused.getPrestartRefundRecord(rec.id))!.creditNoteReminder, null)
  assert.equal((await w.movements(item.id)).length, 0)
  await w.db.setting.create({ data: { key: BOOKING, value: 'true' } })
  assert.match((await w.refused.getPrestartRefundRecord(rec.id))!.creditNoteReminder!, /finance makes it by hand in Xero/)
})

test('[db] the form offers no warehouse while Qoblex is master, the default return warehouse after, and lists what was added since the refund', { skip }, async (t) => {
  const w = await world(t)
  const place = await w.warehouse()
  const item = await w.product('A')
  await w.layer(item.id, place.id, 1, '9')
  // An inbound movement must come with its cost layer, in one transaction.
  await w.db.$transaction(async (tx: Any) => {
    const movement = await tx.stockMovement.create({ data: { type: 'ADJUSTMENT', productId: item.id, toWarehouseId: place.id, qty: 1, note: 'by hand' } })
    await tx.costLayer.create({ data: { productId: item.id, warehouseId: place.id, receivedQty: 1, remainingQty: 1, unitCostBase: '9', receivedAt: new Date('2026-12-19T00:00:00Z'), adjustmentMovementId: movement.id } })
  })
  const rec = await w.record([{ productId: item.id, sku: item.sku }])
  const before = await w.actions.getPrestartRefundBookingForm(rec.id)
  assert.deepEqual([before!.imsIsMaster, before!.defaultWarehouseId, before!.reasonAccountCode, before!.lines[0]!.items[0]!.costs[place.id]], [false, null, w.COGS, '9'])
  assert.deepEqual(before!.recentAdditions.map((row) => [row.sku, row.quantity, row.warehouse, row.note]), [[item.sku, '1', place.code, 'by hand']])

  const flagged = await w.db.warehouse.findFirst({ where: { defaultReturnWarehouse: true, active: true }, select: { id: true } })
  const mine = flagged ? null : await w.warehouse({ type: 'QUARANTINE', defaultReturnWarehouse: true })
  await w.db.setting.create({ data: { key: MASTER, value: 'true' } })
  const after = await w.actions.getPrestartRefundBookingForm(rec.id)
  assert.equal(after!.defaultWarehouseId, (flagged ?? mine)!.id)
})

test('[db] the switch list names the keys the booking reads, both off by default and ADMIN', { skip }, async () => {
  const { booking } = await env()
  const { findSwitch } = await import('../../lib/domain/settings/system-switches')
  for (const key of [booking.PRESTART_REFUND_BOOKING_SETTING_KEY, booking.PRESTART_REFUND_IMS_MASTER_SETTING_KEY]) {
    assert.deepEqual([findSwitch(key)?.defaultValue, findSwitch(key)?.adminOnly], ['false', true], key)
  }
})
