import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'
import { purge } from '../helpers/purge-rows'

/**
 * SHOP REFUNDS IMS CANNOT BOOK, on a real database (switch `wc_prestart_refund_tasks_enabled`). Only the shop's REST reads are doubled; the webhook
 * processing, the order importer, the refund sync and every write are the real ones. Gated on RUN_DB_RETENTION_TESTS (npm run test:db). No network.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/wc-prestart-refund-tasks.test.ts would have been skipped. Fix the invocation (npm run test:db).')
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any

const REFUND_GONE = 'WC API error: 404 woocommerce_rest_shop_order_refund_invalid_id Invalid ID.'
/** What the doubled shop holds. */
const shop = {
  orders: new Map<number, Any>(),
  refunds: new Map<number, Any[]>(),
  /** Refunds answered by id although the order's list leaves them out. */
  singleRefunds: new Map<number, Any>(),
  refundMissing: REFUND_GONE,
  failing: false,
  /** Paths that answer with an error. */
  failPaths: new Set<string>(),
  /** A path that never answers: only the caller's abort signal ends the request. */
  hang: null as string | null,
  reads: [] as string[],
}

mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: actingUserId } }),
    requireFreshPermission: async () => ({ user: { id: actingUserId } }),
    freshAuthFailureResult: () => null,
    requireInternalUser: async () => ({ user: { id: actingUserId, role: 'ADMIN' } }),
  },
})
let actingUserId: string | null = null

async function fakeWcFetch(path: string, params: Record<string, string> = {}, _creds?: unknown, options: { signal?: AbortSignal } = {}) {
  shop.reads.push(path)
  if (shop.hang === path) {
    await new Promise((_, reject) => {
      // A read with no signal would hang for ever; the timer only lets the test fail instead.
      const giveUp = setTimeout(() => reject(new Error('the read was never aborted')), 8_000)
      options.signal?.addEventListener('abort', () => { clearTimeout(giveUp); reject(options.signal!.reason) })
    })
  }
  if (shop.failPaths.has(path)) return { data: null, totalPages: 0, totalItems: 0, error: 'WC API error: 500 test' }
  const answer = (data: unknown, total = Array.isArray(data) ? data.length : 0) => ({ data, totalPages: 1, totalItems: total, totalItemsPresent: true, totalPagesPresent: true })
  if (shop.failing) return { data: null, totalPages: 0, totalItems: 0, error: 'WC API error: 500 test' }
  const refunds = /^\/orders\/(\d+)\/refunds$/.exec(path)
  if (refunds) {
    const all = shop.refunds.get(Number(refunds[1])) ?? []
    return answer(params.page === '1' ? all : [], all.length)
  }
  const oneRefund = /^\/orders\/(\d+)\/refunds\/(\d+)$/.exec(path)
  if (oneRefund) {
    const refund = shop.singleRefunds.get(Number(oneRefund[2])) ?? shop.refunds.get(Number(oneRefund[1]))?.find((row: Any) => row.id === Number(oneRefund[2]))
    return refund ? answer(refund) : { data: null, totalPages: 0, totalItems: 0, error: shop.refundMissing }
  }
  const one = /^\/orders\/(\d+)$/.exec(path)
  if (one) {
    const order = shop.orders.get(Number(one[1]))
    return order ? answer(order) : { data: null, totalPages: 0, totalItems: 0, error: 'WC API error: 404 not found' }
  }
  if (path === '/orders') {
    const at = (value: string) => Date.parse(`${value}Z`)
    const matching = [...shop.orders.values()]
      .filter((order) => params.status === 'any' || order.status === params.status)
      .filter((order) => !params.modified_after || at(order.date_modified_gmt) > at(params.modified_after))
      .filter((order) => !params.modified_before || at(order.date_modified_gmt) < at(params.modified_before))
      .sort((a, b) => at(a.date_modified_gmt) - at(b.date_modified_gmt))
    const size = Number(params.per_page)
    return answer(matching.slice((Number(params.page) - 1) * size, Number(params.page) * size), matching.length)
  }
  return answer([])
}

const CUTOFF = '2026-12-19T00:00:00.000Z'
const SENT_BEFORE = '2026-12-17T10:00:00'
const REFUNDED_AFTER = '2026-12-29T10:36:00'

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const realApi = await import('../../lib/connectors/woocommerce/api')
  mock.module('@/lib/connectors/woocommerce/api', { namedExports: { ...realApi, wcFetch: fakeWcFetch } })
  const { db } = await import('../../lib/db')
  const webhooks = await import('../../lib/connectors/woocommerce/webhooks')
  const prestart = await import('../../lib/connectors/woocommerce/sync/prestart-refund')
  const actions = await import('../../app/actions/refused-actions')
  const { importWcOrder } = await import('../../lib/connectors/woocommerce/sync/order-import')
  const { syncWcRefund } = await import('../../lib/connectors/woocommerce/sync/refund-sync')
  return { db: db as Any, webhooks, prestart, actions, importWcOrder, syncWcRefund }
}
type Env = Awaited<ReturnType<typeof load>>
let loaded: Promise<Env> | null = null
const env = () => (loaded ??= load())

const DIVERT = 'prestart_refund_divert_historical_enabled'
const DIVERGENCE = 'wc_order_divergence_detection_enabled'
const SETTINGS: Record<string, string> = {
  wc_initial_import_completed: 'true',
  wc_url: 'https://shop.example.com',
  wc_sync_order_statuses: JSON.stringify(['processing']),
}
const TOUCHED_KEYS = [...Object.keys(SETTINGS), 'wc_prestart_refund_tasks_enabled', 'wc_prestart_refund_read_cursor', 'wc_prestart_refund_read_last_run_at', 'wc_prestart_refund_historical_cursor', DIVERT, DIVERGENCE]

/** The settings and the opening-stock instant this test needs; everything it touched is put back afterwards. */
async function world(t: { after: (fn: () => Promise<void>) => void }, options: { on?: boolean; cutoff?: string | null } = {}) {
  const e = await env()
  const { db } = e
  const before: Array<{ key: string; value: string }> = await db.setting.findMany({ where: { key: { in: TOUCHED_KEYS } }, select: { key: true, value: true } })
  await db.setting.deleteMany({ where: { key: { in: TOUCHED_KEYS } } })
  const values = { ...SETTINGS, ...(options.on === false ? {} : { wc_prestart_refund_tasks_enabled: 'true' }) }
  for (const [key, value] of Object.entries(values)) await db.setting.create({ data: { key, value } })
  assert.equal(await db.firstLoadApplyRun.count(), 0, 'precondition: no run record')
  const cutoff = options.cutoff === undefined ? CUTOFF : options.cutoff
  if (cutoff) await db.firstLoadApplyRun.create({ data: { version: 1, manifestDigest: `psr-${randomUUID()}`, runId: `psr-${randomUUID()}`, status: 'APPLIED', facts: { openingStockCutoffAt: cutoff } } })
  shop.orders.clear(); shop.refunds.clear(); shop.failing = false; shop.failPaths.clear(); shop.hang = null; shop.reads = []
  const orderIds: number[] = []
  const refundIds: number[] = []
  t.after(async () => {
    await db.refusedAction.deleteMany({ where: { entityType: 'SHOP_REFUND', entityId: { in: refundIds.map(String) } } })
    // Bookings restrict the delete of their record lines.
    await db.prestartRefundBooking.deleteMany({ where: { line: { record: { externalRefundId: { in: refundIds.map(String) } } } } })
    await db.prestartRefund.deleteMany({ where: { externalRefundId: { in: refundIds.map(String) } } })
    await db.activityLog.deleteMany({ where: { entityId: { in: refundIds.map(String) } } })
    await db.shoppingSyncLog.deleteMany({ where: { externalId: { in: orderIds.map(String) } } })
    await db.shoppingWithdrawalSuppression?.deleteMany({ where: { externalOrderId: { in: orderIds.map(String) } } })
    await db.firstLoadApplyRun.deleteMany({ where: { manifestDigest: { startsWith: 'psr-' } } })
    await db.setting.deleteMany({ where: { key: { in: TOUCHED_KEYS } } })
    for (const row of before) await db.setting.create({ data: row })
  })

  const base = 500_000_000 + Math.floor(Math.random() * 300_000_000)
  let next = base
  /** An order the shop holds and IMS does not, with its refunds. */
  function order(input: { settled?: string; completed?: boolean; refunds?: Array<{ at?: string; qty?: number; sku?: string }>; status?: string } = {}) {
    const id = next++
    orderIds.push(id)
    const settled = input.settled ?? SENT_BEFORE
    const refunds = (input.refunds ?? [{}]).map((refund) => {
      const refundId = next++
      refundIds.push(refundId)
      const qty = refund.qty ?? 1
      const at = refund.at ?? REFUNDED_AFTER
      return {
        id: refundId, parent_id: id, date_created: at, date_created_gmt: at, amount: `${qty * 10}.00`, reason: 'Ada Test changed her mind', refunded_by: 1, refunded_payment: true, meta_data: [],
        line_items: qty === 0 ? [] : [{ id: refundId + 1_000_000, name: 'Secret product name', product_id: 1, variation_id: 0, quantity: -qty, tax_class: '', subtotal: `-${qty * 10}.00`, subtotal_tax: '0', total: `-${qty * 10}.00`, total_tax: '0', sku: refund.sku ?? 'PSR-SKU', meta_data: [], refund_total: qty * 10, taxes: [] }],
      }
    })
    const payload: Any = {
      id, number: String(id), status: input.status ?? 'refunded', currency: 'GBP', total: '10.00', total_tax: '0', discount_total: '0', shipping_total: '0', shipping_tax: '0', cart_tax: '0', prices_include_tax: false,
      date_created_gmt: settled, date_modified_gmt: REFUNDED_AFTER, date_paid_gmt: settled, date_completed_gmt: input.completed === false ? null : settled, customer_id: 0,
      billing: { first_name: 'Ada', last_name: 'Test', email: `psr-${id}@example.invalid`, country: 'GB' }, shipping: { country: 'GB' },
      payment_method: 'bacs', payment_method_title: 'BACS', customer_note: '', meta_data: [], tax_lines: [], shipping_lines: [], fee_lines: [], coupon_lines: [], line_items: [],
      refunds: refunds.map((refund) => ({ id: refund.id, reason: refund.reason, total: `-${refund.amount}` })),
    }
    shop.orders.set(id, payload)
    shop.refunds.set(id, refunds)
    return { id, payload, refunds }
  }
  const deliverOrder = (payload: Any) => e.webhooks.processWcWebhookPayload({ resource: 'orders', topic: 'order.updated', payload, originAttestation: 'store:shop.example.com' })
  const deliverRefundCreated = (refund: Any) => e.webhooks.processWcWebhookPayload({ resource: 'orders', topic: 'refund.created', payload: refund, originAttestation: 'store:shop.example.com' })
  const deliverRefundResource = (refund: Any) => e.webhooks.processWcWebhookPayload({ resource: 'refunds', topic: 'refund.updated', payload: refund, originAttestation: 'store:shop.example.com' })
  const tasks = (ids: number[]) => db.refusedAction.findMany({ where: { entityType: 'SHOP_REFUND', entityId: { in: ids.map(String) } }, orderBy: { entityId: 'asc' } })
  return { ...e, order, deliverOrder, deliverRefundCreated, deliverRefundResource, tasks, trackRefund: (id: number) => refundIds.push(id), trackOrder: (id: number) => orderIds.push(id) }
}

const ids = (refunds: Array<{ id: number }>) => refunds.map((refund) => refund.id)

test('[db] a full refund of an order sent before IMS started gives ONE task across all three deliveries and repeats, with no personal data and no stock or ledger row', { skip }, async (t) => {
  const w = await world(t)
  const o = w.order()
  const movements = await w.db.stockMovement.count({ where: { product: { sku: 'PSR-SKU' } } })
  for (let round = 0; round < 2; round++) {
    assert.equal((await w.deliverOrder(o.payload))!.status, 200)
    assert.equal((await w.deliverRefundCreated(o.refunds[0]))!.status, 200, 'the task is written, so the refund delivery is acknowledged')
    assert.equal((await w.deliverRefundResource(o.refunds[0]))!.status, 200)
  }
  const rows = await w.tasks(ids(o.refunds))
  assert.equal(rows.length, 1)
  assert.deepEqual([rows[0].action, rows[0].gate, rows[0].severity, rows[0].resolvedAt, rows[0].attempts], ['PRESTART_REFUND', 'ORDER_BEFORE_START', 'MEDIUM', null, 1])
  assert.deepEqual(rows[0].intent, { orderNumber: String(o.id), shopOrderId: String(o.id), refundedOn: '2026-12-29', lines: [{ sku: 'PSR-SKU', quantity: 1 }], amount: '10.00', currency: 'GBP' })
  assert.doesNotMatch(JSON.stringify(rows[0]), /Ada|Secret|changed her mind|example\.invalid/)
  assert.equal(await w.db.salesOrderRefund.count({ where: { externalRefundId: o.refunds[0]!.id } }), 0)
  assert.equal(await w.db.shoppingOrderLink.count({ where: { connector: 'woocommerce', externalOrderId: String(o.id) } }), 0, 'no sales order was made')
  assert.equal(await w.db.stockMovement.count({ where: { product: { sku: 'PSR-SKU' } } }), movements)
})

test('[db] each shape writes the task on its own, and two refunds of one order are two tasks, also under concurrent deliveries', { skip }, async (t) => {
  const w = await world(t)
  const viaCreated = w.order()
  await w.deliverRefundCreated(viaCreated.refunds[0])
  assert.equal((await w.tasks(ids(viaCreated.refunds))).length, 1)
  const viaResource = w.order()
  await w.deliverRefundResource(viaResource.refunds[0])
  assert.equal((await w.tasks(ids(viaResource.refunds))).length, 1)
  const two = w.order({ refunds: [{}, { qty: 2 }] })
  await Promise.all(Array.from({ length: 6 }, (_, i) => i % 2 ? w.deliverOrder(two.payload) : w.deliverRefundCreated(two.refunds[i % 4 === 0 ? 0 : 1])))
  assert.equal((await w.tasks(ids(two.refunds))).length, 2)
})

test('[db] a closed task is never reopened, and the close needs a known outcome and names the person', { skip }, async (t) => {
  const w = await world(t)
  const user = await w.db.user.create({ data: { email: `psr-${randomUUID()}@example.invalid`, name: 'PSR', role: 'ADMIN', active: true, passwordHash: 'x' } })
  t.after(async () => { await purge(w.db, 'users', 'id', [user.id]) })
  actingUserId = user.id
  const o = w.order()
  await w.deliverOrder(o.payload)
  const [row] = await w.tasks(ids(o.refunds))
  assert.equal((await w.actions.closePrestartRefundTaskAction(row.id, 'NOPE' as Any) as Any).success, false)
  assert.equal((await w.actions.closePrestartRefundTaskAction(row.id, 'ALREADY_CORRECTED') as Any).success, true)
  assert.equal((await w.actions.closePrestartRefundTaskAction(row.id, 'NOTHING_CAME_BACK') as Any).success, false, 'already closed')
  await w.deliverOrder(o.payload)
  await w.deliverRefundCreated(o.refunds[0])
  await w.deliverRefundResource(o.refunds[0])
  const { insertPrestartRefundTask } = await import('../../lib/domain/prestart-refunds/task')
  assert.equal(await insertPrestartRefundTask(w.db, 'ORDER_NOT_HELD', { shopRefundId: String(o.refunds[0]!.id), shopOrderId: String(o.id), orderNumber: 'x', refundedOn: null, lines: [], amount: null, currency: null, neverCompleted: false }, { connector: 'woocommerce', saleSettledOn: null, lines: [] }), false, 'another gate makes no second row')
  const after = await w.tasks(ids(o.refunds))
  assert.equal(after.length, 1)
  assert.ok(after[0].resolvedAt)
  assert.equal(after[0].resolution, 'OPERATOR_CONFIRMED')
  const log = await w.db.activityLog.findMany({ where: { entityId: String(o.refunds[0]!.id), action: 'prestart_refund_task_closed' } })
  assert.equal(log.length, 1)
  assert.equal(log[0].userId, user.id)
  assert.equal(log[0].metadata.outcome, 'ALREADY_CORRECTED')
})

test('[db] a refund made before the opening-stock instant gives none; an order settled after it gets the other wording; a never-completed order says so', { skip }, async (t) => {
  const w = await world(t)
  const early = w.order({ refunds: [{ at: '2026-12-18T09:00:00' }] })
  await w.deliverOrder(early.payload)
  assert.equal((await w.deliverRefundCreated(early.refunds[0]))!.status, 200)
  assert.equal((await w.tasks(ids(early.refunds))).length, 0)
  const late = w.order({ settled: '2026-12-20T09:00:00' })
  await w.deliverOrder(late.payload)
  const [lateRow] = await w.tasks(ids(late.refunds))
  assert.equal(lateRow.gate, 'ORDER_NOT_HELD')
  assert.match(lateRow.detail, /should be in IMS/)
  const unsent = w.order({ completed: false })
  await w.deliverOrder(unsent.payload)
  assert.match((await w.tasks(ids(unsent.refunds)))[0].detail, /never marked this order as sent/)
})

test('[db] with no opening-stock instant on record the task says so, and the daily read does not run', { skip }, async (t) => {
  const w = await world(t, { cutoff: null })
  const o = w.order()
  await w.deliverOrder(o.payload)
  const [row] = await w.tasks(ids(o.refunds))
  assert.equal(row.gate, 'CUTOFF_MISSING')
  assert.match(row.detail, /opening-stock date is not recorded/)
  const read = await w.prestart.runWcPrestartRefundDailyRead()
  assert.equal(read?.reason, 'opening_stock_date_not_recorded')
  assert.equal(await w.db.setting.count({ where: { key: 'wc_prestart_refund_read_cursor' } }), 0)
})

test('[db] a task that cannot be written answers an error so the shop sends the delivery again', { skip }, async (t) => {
  const w = await world(t)
  const o = w.order()
  await w.db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION psr_refuse_task() RETURNS trigger AS $$ BEGIN IF NEW.entity_id = '${o.refunds[0]!.id}' THEN RAISE EXCEPTION 'psr: refused'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`)
  await w.db.$executeRawUnsafe('CREATE TRIGGER psr_refuse_task BEFORE INSERT ON refused_actions FOR EACH ROW EXECUTE FUNCTION psr_refuse_task()')
  const drop = async () => {
    await w.db.$executeRawUnsafe('DROP TRIGGER IF EXISTS psr_refuse_task ON refused_actions')
    await w.db.$executeRawUnsafe('DROP FUNCTION IF EXISTS psr_refuse_task()')
  }
  t.after(drop)
  assert.equal((await w.deliverOrder(o.payload))!.status, 500)
  assert.equal((await w.deliverRefundCreated(o.refunds[0]))!.status, 500)
  assert.equal((await w.deliverRefundResource(o.refunds[0]))!.status, 500)
  assert.equal((await w.tasks(ids(o.refunds))).length, 0)
  await drop()
  assert.equal((await w.deliverOrder(o.payload))!.status, 200)
  assert.equal((await w.tasks(ids(o.refunds))).length, 1)
})

test('[db] switched OFF: the answers are as before, the shop is not read for refunds and no row is written', { skip }, async (t) => {
  const w = await world(t, { on: false })
  const o = w.order()
  assert.equal((await w.deliverOrder(o.payload))!.status, 200)
  assert.equal((await w.deliverRefundCreated(o.refunds[0]))!.status, 500, 'order not found, as before')
  assert.equal((await w.deliverRefundResource(o.refunds[0]))!.status, 200, 'result ignored, as before')
  assert.equal(await w.prestart.runWcPrestartRefundDailyRead(), null)
  assert.equal((await w.tasks(ids(o.refunds))).length, 0)
  assert.deepEqual(shop.reads.filter((path) => path.endsWith('/refunds') || path === '/orders'), [])
})

test('[db] the daily read lists unheld refunded orders from the opening-stock instant, moves its cursor only on success and runs once a day', { skip }, async (t) => {
  const w = await world(t)
  const o = w.order({ refunds: [{}, {}] })
  const old = w.order()
  old.payload.date_modified_gmt = '2026-12-10T09:00:00'
  const cursor = () => w.db.setting.findUnique({ where: { key: 'wc_prestart_refund_read_cursor' } })
  const now = new Date('2027-01-01T03:00:00.000Z')

  shop.failing = true
  const failed = await w.prestart.runWcPrestartRefundDailyRead(now)
  assert.equal(failed!.errors.length > 0, true)
  assert.equal(await cursor(), null, 'held on a failed read')

  shop.failing = false
  const refunds = shop.refunds.get(o.id)!
  shop.refunds.delete(o.id)
  const realGet = shop.refunds.get.bind(shop.refunds)
  shop.refunds.get = ((id: number) => { if (id === o.id) throw new Error('refund list unavailable'); return realGet(id) }) as Any
  const partial = await w.prestart.runWcPrestartRefundDailyRead(now)
  assert.equal(partial!.errors.length, 1)
  assert.equal(await cursor(), null, 'held when one order could not be handled')
  shop.refunds.get = realGet as Any
  shop.refunds.set(o.id, refunds)

  const read = await w.prestart.runWcPrestartRefundDailyRead(now)
  assert.deepEqual([read!.created, read!.errors], [2, []])
  assert.equal((await w.tasks(ids(old.refunds))).length, 0, 'modified before the opening-stock instant: not read')
  assert.ok(Date.parse((await cursor())!.value) > Date.parse(CUTOFF))
  assert.equal(await w.prestart.runWcPrestartRefundDailyRead(new Date(now.getTime() + 3_600_000)), null, 'not due again within the day')
  const nextDay = await w.prestart.runWcPrestartRefundDailyRead(new Date(now.getTime() + 24 * 3_600_000))
  assert.equal(nextDay!.created, 0)
})

test('[db] the daily read finds a partial refund on an order that stayed completed, and asks nothing about orders without refunds', { skip }, async (t) => {
  const w = await world(t)
  const partial = w.order({ status: 'completed' })
  const plain = w.order({ status: 'completed', refunds: [] })
  shop.reads.length = 0
  const read = await w.prestart.runWcPrestartRefundDailyRead(new Date('2027-01-01T03:00:00.000Z'))
  assert.deepEqual([read!.orders, read!.created, read!.errors], [1, 1, []])
  assert.equal((await w.tasks(ids(partial.refunds))).length, 1)
  assert.equal(shop.reads.some((path) => path.includes(String(plain.id))), false)
})

test('[db] a refund missing from the shop list is asked for by itself; only an explicit "no such refund" counts as deleted', { skip }, async (t) => {
  const w = await world(t)
  const o = w.order({ refunds: [{}, {}] })
  const [listed, hidden] = o.refunds
  shop.refunds.set(o.id, [listed])
  t.after(() => { shop.singleRefunds.clear(); shop.refundMissing = REFUND_GONE })

  shop.refundMissing = 'WC API error: 404 rest_no_route No route was found'
  assert.equal((await w.deliverOrder(o.payload))!.status, 500, 'unknown, so the shop sends it again')
  const now = new Date('2027-01-01T03:00:00.000Z')
  const held = await w.prestart.runWcPrestartRefundDailyRead(now)
  assert.equal(held!.errors.length, 1)
  assert.equal(await w.db.setting.findUnique({ where: { key: 'wc_prestart_refund_read_cursor' } }), null, 'the cursor is held')

  shop.singleRefunds.set(hidden.id, hidden)
  assert.equal((await w.deliverOrder(o.payload))!.status, 200)
  assert.equal((await w.tasks(ids(o.refunds))).length, 2)

  const deleted = w.order({ refunds: [{}, {}] })
  shop.refunds.set(deleted.id, [deleted.refunds[0]])
  shop.refundMissing = REFUND_GONE
  assert.equal((await w.deliverOrder(deleted.payload))!.status, 200)
  assert.equal((await w.tasks(ids(deleted.refunds))).length, 1, 'the deleted refund needs no check')
})

test('[db] the daily read stops at its time budget, keeps what it proved, and the next passes finish without skipping an order', { skip }, async (t) => {
  const w = await world(t)
  const at = ['2026-12-24T10:00:00', '2026-12-26T10:00:00', '2026-12-28T10:00:00']
  const orders = at.map((modified) => { const o = w.order(); o.payload.date_modified_gmt = modified; return o })
  const setting = (key: string) => w.db.setting.findUnique({ where: { key } })
  const now = new Date('2027-01-01T03:00:00.000Z')
  // The clock jumps past the deadline once the second order's refunds are read.
  const clock = () => (shop.reads.some((path) => path === `/orders/${orders[1].id}/refunds`) ? 1_000_000 : 0)
  shop.reads.length = 0
  const first = await w.prestart.runWcPrestartRefundDailyRead(now, { clock })
  assert.deepEqual([first!.created, first!.budgetStop, first!.errors], [2, true, []])
  const cursor = Date.parse((await setting('wc_prestart_refund_read_cursor'))!.value)
  assert.ok(cursor > Date.parse(CUTOFF) && cursor < Date.parse(`${at[2]}Z`), 'moved on, but not past the order it left')
  assert.equal(await setting('wc_prestart_refund_read_last_run_at'), null, 'not stamped, so the next pass continues')

  const second = await w.prestart.runWcPrestartRefundDailyRead(now)
  assert.deepEqual([second!.created, second!.budgetStop, second!.errors], [1, undefined, []])
  assert.equal((await w.tasks(orders.flatMap((o) => ids(o.refunds)))).length, 3)
  assert.notEqual(await setting('wc_prestart_refund_read_last_run_at'), null)

  // No time at all: no shop request, no progress, and the run says so.
  await w.db.setting.deleteMany({ where: { key: { in: ['wc_prestart_refund_read_last_run_at'] } } })
  shop.reads.length = 0
  const none = await w.prestart.runWcPrestartRefundDailyRead(now, { deadlineAtMs: 0 })
  assert.deepEqual([none!.budgetStop, none!.errors.length, shop.reads.length], [true, 1, 0])
})

test('[db] held and hand-linked orders are untouched; a refund on an order held as history raises the task, and the refund itself is unchanged', { skip }, async (t) => {
  const w = await world(t)
  const suffix = randomUUID().slice(0, 8)
  const warehouse = await w.db.warehouse.create({ data: { code: `PSR${suffix}`, name: `psr ${suffix}`, active: true, isDefault: false }, select: { id: true } })
  const product = await w.db.product.create({ data: { sku: `PSR-${suffix}`, name: `psr ${suffix}`, type: 'SIMPLE' }, select: { id: true, sku: true } })
  const held: string[] = []
  t.after(async () => {
    await w.db.activityLog.deleteMany({ where: { entityId: { in: held } } })
    await w.db.shoppingSyncLog.deleteMany({ where: { entityId: { in: held } } })
    await purge(w.db, 'sales_orders', 'id', held)
    const customers = await w.db.customer.findMany({ where: { email: { startsWith: 'psr-' } }, select: { id: true } })
    await purge(w.db, 'customers', 'id', customers.map((row: { id: string }) => row.id))
    await purge(w.db, 'products', 'id', [product.id])
    await purge(w.db, 'warehouses', 'id', [warehouse.id])
  })

  async function importHeld(settled: string) {
    const o = w.order({ settled, refunds: [{ sku: product.sku }] })
    const line = { id: o.id + 2_000_000, name: 'psr', product_id: 1, variation_id: 0, quantity: 1, subtotal: '10', subtotal_tax: '0', total: '10', total_tax: '0', sku: product.sku, price: 10, taxes: [], meta_data: [] }
    o.refunds[0]!.line_items[0]!.meta_data = [{ key: '_refunded_item_id', value: String(line.id) }] as Any
    const imported = await w.importWcOrder({ ...o.payload, status: 'completed', refunds: [], line_items: [line] }, { createAdmission: 'preauthorised-by-status-query' })
    assert.ok(imported.success && imported.orderId, JSON.stringify(imported))
    held.push(imported.orderId as string)
    return { ...o, orderId: imported.orderId as string }
  }

  const history = await importHeld(SENT_BEFORE)
  const synced = await w.syncWcRefund(history.id, history.refunds[0] as Any)
  assert.equal(synced.outcome, 'applied', JSON.stringify(synced))
  const [row] = await w.tasks(ids(history.refunds))
  assert.equal(row.gate, 'ORDER_BEFORE_START')
  assert.equal(row.intent.salesOrderId, history.orderId)
  assert.match(row.detail, /history only/)
  assert.equal((await w.syncWcRefund(history.id, history.refunds[0] as Any)).outcome, 'already-applied')
  await w.deliverRefundResource(history.refunds[0])
  assert.equal((await w.tasks(ids(history.refunds))).length, 1)
  assert.equal(await w.db.salesOrderRefund.count({ where: { orderId: history.orderId } }), 1)
  assert.equal(await w.db.stockMovement.count({ where: { productId: product.id } }), 0)

  // Hand-linked: handled outside import, nothing of ours runs.
  const linked = await importHeld(SENT_BEFORE)
  await w.db.shoppingOrderLink.updateMany({ where: { orderId: linked.orderId }, data: { handLinked: true } })
  await w.deliverRefundCreated(linked.refunds[0])
  await w.deliverOrder(linked.payload)
  await w.deliverRefundResource(linked.refunds[0])
  assert.equal((await w.tasks(ids(linked.refunds))).length, 0)

  // Settled after the instant and never despatched (refunded before it was sent): cancelling its units is right, so no warning.
  const after = w.order({ settled: '2026-12-20T09:00:00', completed: false, refunds: [{ sku: product.sku }] })
  const line = { id: after.id + 2_000_000, name: 'psr', product_id: 1, variation_id: 0, quantity: 1, subtotal: '10', subtotal_tax: '0', total: '10', total_tax: '0', sku: product.sku, price: 10, taxes: [], meta_data: [] }
  after.refunds[0]!.line_items[0]!.meta_data = [{ key: '_refunded_item_id', value: String(line.id) }] as Any
  const imported = await w.importWcOrder({ ...after.payload, refunds: [], line_items: [line] }, { createAdmission: 'preauthorised-by-status-query' })
  held.push(imported.orderId as string)
  await w.syncWcRefund(after.id, after.refunds[0] as Any)
  assert.equal((await w.tasks(ids(after.refunds))).length, 0)
})

const records = (w: Awaited<ReturnType<typeof world>>, refunds: Array<{ id: number }>) => w.db.prestartRefund.findMany({
  where: { connector: 'woocommerce', externalRefundId: { in: refunds.map((refund) => String(refund.id)) } },
  orderBy: { externalRefundId: 'asc' }, include: { lines: { orderBy: { lineNo: 'asc' } } },
})
/** The daily read as the next day's run: due again, and the historical sweep from its start. */
async function nextDailyRead(w: Awaited<ReturnType<typeof world>>, options: Parameters<Env['prestart']['runWcPrestartRefundDailyRead']>[1] = {}) {
  await w.db.setting.deleteMany({ where: { key: { in: ['wc_prestart_refund_read_last_run_at', 'wc_prestart_refund_historical_cursor'] } } })
  return w.prestart.runWcPrestartRefundDailyRead(new Date(), options)
}
async function actor(w: Awaited<ReturnType<typeof world>>, t: { after: (fn: () => Promise<void>) => void }) {
  const user = await w.db.user.create({ data: { email: `psr-${randomUUID()}@example.invalid`, name: 'PSR Closer', role: 'ADMIN', active: true, passwordHash: 'x' } })
  t.after(async () => { await purge(w.db, 'users', 'id', [user.id]) })
  actingUserId = user.id
  return user as { id: string }
}
/** A product and warehouse of this test, and `importHeld`: the shop order imported into IMS with one line of the product. */
async function holding(w: Awaited<ReturnType<typeof world>>, t: { after: (fn: () => Promise<void>) => void }) {
  const suffix = randomUUID().slice(0, 8)
  const warehouse = await w.db.warehouse.create({ data: { code: `PSR${suffix}`, name: `psr ${suffix}`, active: true, isDefault: false }, select: { id: true } })
  const product = await w.db.product.create({ data: { sku: `PSR-${suffix}`, name: `psr ${suffix}`, type: 'SIMPLE' }, select: { id: true, sku: true } })
  const held: string[] = []
  t.after(async () => {
    await w.db.activityLog.deleteMany({ where: { entityId: { in: held } } })
    await w.db.shoppingSyncLog.deleteMany({ where: { entityId: { in: held } } })
    await purge(w.db, 'sales_orders', 'id', held)
    const customers = await w.db.customer.findMany({ where: { email: { startsWith: 'psr-' } }, select: { id: true } })
    await purge(w.db, 'customers', 'id', customers.map((row: { id: string }) => row.id))
    await purge(w.db, 'products', 'id', [product.id])
    await purge(w.db, 'warehouses', 'id', [warehouse.id])
  })
  async function importHeld(o: ReturnType<Awaited<ReturnType<typeof world>>['order']>, status = 'completed', twin = false) {
    const line = { id: o.id + 2_000_000, name: 'psr', product_id: 1, variation_id: 0, quantity: 1, subtotal: '10', subtotal_tax: '0', total: '10', total_tax: '0', sku: product.sku, price: 10, taxes: [], meta_data: [] }
    o.refunds[0]!.line_items[0]!.meta_data = [{ key: '_refunded_item_id', value: String(line.id) }] as Any
    const imported = await w.importWcOrder({ ...o.payload, status, refunds: [], line_items: twin ? [line, { ...line, id: line.id + 1 }] : [line], ...(twin ? { total: '20.00' } : {}) }, { createAdmission: 'preauthorised-by-status-query' })
    assert.ok(imported.success && imported.orderId, JSON.stringify(imported))
    held.push(imported.orderId as string)
    return imported.orderId as string
  }
  return { product, warehouse, importHeld }
}

test('[db] the record holds gift card, kit, unmatched and foreign currency lines as stated, with no personal data, and the task reminds about the card', { skip }, async (t) => {
  const w = await world(t)
  const suffix = randomUUID().slice(0, 8)
  const kit = await w.db.product.create({ data: { sku: `PSR-KIT-${suffix}`, name: `psr kit ${suffix}`, type: 'KIT' }, select: { id: true, sku: true } })
  t.after(async () => { await purge(w.db, 'products', 'id', [kit.id]) })
  const o = w.order({ refunds: [{ sku: kit.sku, qty: 2 }] })
  o.payload.currency = 'EUR'
  const refund = o.refunds[0]!
  const card = { ...refund.line_items[0]!, id: refund.id + 3_000_000, name: 'Gift card', sku: '', quantity: -1, meta_data: [{ key: '_refunded_item_id', value: String(o.id + 11) }] as Any }
  const unknown = { ...refund.line_items[0]!, id: refund.id + 4_000_000, name: 'Nowhere thing', sku: `PSR-NONE-${suffix}`, product_id: 0, quantity: -1 }
  refund.line_items.push(card, unknown)
  o.payload.line_items = [{ id: o.id + 11, name: 'Gift card', product_id: 0, variation_id: 0, quantity: 3, sku: '', meta_data: [{ key: '_o3d_is_voucher', value: 'yes' }], taxes: [], subtotal: '0', total: '0', total_tax: '0', subtotal_tax: '0', price: 0 }]
  await w.deliverOrder(o.payload)

  const [record] = await records(w, o.refunds)
  assert.deepEqual([record.externalOrderId, record.externalOrderNumber, record.currency, record.amount.toString(), record.state], [String(o.id), String(o.id), 'EUR', '20', 'OPEN'])
  assert.deepEqual([record.refundedOn.toISOString().slice(0, 10), record.saleSettledOn.toISOString().slice(0, 10)], ['2026-12-29', '2026-12-17'])
  assert.deepEqual(record.lines.map((line: Any) => [line.sku, line.name, Number(line.refundedQuantity), line.orderedQuantity === null ? null : Number(line.orderedQuantity), line.productId, line.isGiftCard, line.isKit]), [
    [kit.sku, 'Secret product name', 2, null, kit.id, false, true],
    ['', 'Gift card', 1, 3, null, true, false],
    [`PSR-NONE-${suffix}`, 'Nowhere thing', 1, null, null, false, false],
  ])
  // The shop's order line id only where the refund names it.
  assert.deepEqual(record.lines.map((line: Any) => line.externalLineItemId), [null, o.id + 11, null])
  assert.doesNotMatch(JSON.stringify(record), /Ada|example\.invalid|changed her mind/)
  const [row] = await w.tasks(ids(o.refunds))
  assert.match(row.detail, /check that the card was cancelled/)

  const listed = (await w.actions.listRefusedActions()).rows.find((entry: Any) => entry.id === row.id)
  if (listed) assert.equal(listed.refundRecordId, record.id)
  const view = await w.actions.getPrestartRefundRecord(record.id)
  assert.deepEqual([view!.orderNumber, view!.open, view!.hasGiftCard, view!.lines.length, view!.lines[0]!.product!.sku], [String(o.id), true, true, 3, kit.sku])
  for (const table of ['stockMovement', 'costLayer']) assert.equal(await w.db[table].count({ where: { productId: kit.id } }), 0)
})

test('[db] two writers at once make one task and one record', { skip }, async (t) => {
  const w = await world(t)
  const { insertPrestartRefundTask } = await import('../../lib/domain/prestart-refunds/task')
  for (let round = 0; round < 10; round++) {
    const refundId = 900_000_000 + Math.floor(Math.random() * 90_000_000)
    w.trackRefund(refundId)
    const facts = { shopRefundId: String(refundId), shopOrderId: '1', orderNumber: '1', refundedOn: '2026-12-29', lines: [{ sku: 'A', quantity: 1 }], amount: '10.00', currency: 'GBP', neverCompleted: false }
    const record = { connector: 'woocommerce', saleSettledOn: '2026-12-17', lines: [{ sku: 'A', name: 'a', refundedQuantity: 1, orderedQuantity: 1, orderQuantityLimit: 1, productId: null, externalLineItemId: null, isGiftCard: false, isKit: false }] }
    const made = await Promise.all(Array.from({ length: 8 }, () => insertPrestartRefundTask(w.db, 'ORDER_BEFORE_START', facts, record)))
    assert.equal(made.filter(Boolean).length, 1)
    const found = await records(w, [{ id: refundId }])
    assert.deepEqual([found.length, found[0].lines.length, (await w.tasks([refundId])).length], [1, 1, 1])
  }
})

test('[db] closing a task stores the chosen outcome and the person on the record', { skip }, async (t) => {
  const w = await world(t)
  const user = await actor(w, t)
  const o = w.order()
  await w.deliverOrder(o.payload)
  const [row] = await w.tasks(ids(o.refunds))
  assert.equal((await w.actions.closePrestartRefundTaskAction(row.id, 'ORDER_IMPORTED' as Any) as Any).success, false, 'only IMS sets that one')
  assert.equal((await w.actions.closePrestartRefundTaskAction(row.id, 'NOTHING_CAME_BACK') as Any).success, true)
  const [record] = await records(w, o.refunds)
  assert.deepEqual([record.state, record.closeOutcome, record.closedByUserId, record.closedAt !== null], ['CLOSED', 'NOTHING_CAME_BACK', user.id, true])
  const view = await w.actions.getPrestartRefundRecord(record.id)
  assert.deepEqual([view!.open, view!.outcome, view!.closedBy], [false, 'Nothing came back', 'PSR Closer'])
})

test('[db] tasks made before records existed get one, open or closed, also when the shop no longer has the refund', { skip }, async (t) => {
  const w = await world(t)
  const user = await actor(w, t)
  const o = w.order({ refunds: [{}, {}, {}] })
  await w.deliverOrder(o.payload)
  const [open, closed, gone] = await w.tasks(ids(o.refunds))
  await w.actions.closePrestartRefundTaskAction(closed.id, 'ALREADY_CORRECTED')
  await w.db.prestartRefund.deleteMany({ where: { externalRefundId: { in: ids(o.refunds).map(String) } } })
  shop.refunds.set(o.id, o.refunds.filter((refund) => String(refund.id) !== gone.entityId))

  const read = await nextDailyRead(w)
  assert.deepEqual(read!.errors, [])
  const made = await records(w, o.refunds)
  assert.deepEqual(made.map((record: Any) => [record.externalRefundId, record.state, record.closeOutcome, record.closedByUserId, record.lines.length]), [
    [open.entityId, 'OPEN', null, null, 1],
    [closed.entityId, 'CLOSED', 'ALREADY_CORRECTED', user.id, 1],
    [gone.entityId, 'OPEN', null, null, 1],
  ])
  assert.equal(made[2].saleSettledOn, null)
  const after = await w.tasks(ids(o.refunds))
  assert.deepEqual(after.map((row: Any) => row.resolvedAt !== null), [false, true, false], 'no task is opened or closed')
})

test('[db] a task for an order that should be in IMS closes itself once the order is there with the refund recorded', { skip }, async (t) => {
  const w = await world(t)
  const { product, warehouse, importHeld } = await holding(w, t)
  // An order taken in as open work needs a warehouse the shop sells from.
  await w.db.warehouse.update({ where: { id: warehouse.id }, data: { syncToStore: true } })
  const o = w.order({ settled: '2026-12-20T09:00:00', completed: false, refunds: [{ sku: product.sku }] })
  await w.deliverOrder(o.payload)
  assert.equal((await w.tasks(ids(o.refunds)))[0].gate, 'ORDER_NOT_HELD')
  await nextDailyRead(w)
  assert.equal((await w.tasks(ids(o.refunds)))[0].resolvedAt, null, 'the order is still missing')

  await importHeld(o, 'processing')
  await nextDailyRead(w)
  assert.equal((await w.tasks(ids(o.refunds)))[0].resolvedAt, null, 'held, but the refund is not recorded on it yet')

  assert.equal((await w.syncWcRefund(o.id, o.refunds[0] as Any)).outcome, 'applied')
  await nextDailyRead(w)
  const [row] = await w.tasks(ids(o.refunds))
  assert.deepEqual([row.resolvedAt !== null, row.resolution], [true, 'ORDER_IMPORTED'])
  const [record] = await records(w, o.refunds)
  assert.deepEqual([record.state, record.closeOutcome, record.closedByUserId], ['CLOSED', 'ORDER_IMPORTED', null])

  // Taken in as history (imported already refunded): its units were counted as cancelled, so a person still has to answer.
  const history = w.order({ settled: '2026-12-20T09:00:00', completed: false, refunds: [{ sku: product.sku }] })
  await w.deliverOrder(history.payload)
  await importHeld(history, 'refunded')
  assert.equal((await w.syncWcRefund(history.id, history.refunds[0] as Any)).outcome, 'applied')
  await nextDailyRead(w)
  assert.equal((await w.tasks(ids(history.refunds)))[0].resolvedAt, null)
})

test('[db] a task that could not be written for a refund on a historical order is raised by the daily read', { skip }, async (t) => {
  const w = await world(t)
  const { product, importHeld } = await holding(w, t)
  const o = w.order({ refunds: [{ sku: product.sku }] })
  const orderId = await importHeld(o)
  shop.failPaths.add(`/orders/${o.id}`)
  assert.equal((await w.syncWcRefund(o.id, o.refunds[0] as Any)).outcome, 'applied')
  assert.equal((await w.tasks(ids(o.refunds))).length, 0)
  assert.equal(await w.db.activityLog.count({ where: { action: 'wc_prestart_refund_warning_failed', description: { contains: String(o.refunds[0]!.id) } } }), 1)

  const failing = await nextDailyRead(w)
  assert.ok(failing!.errors.some((error) => error.includes(`refund ${o.refunds[0]!.id}`)), 'the failure is reported')
  shop.failPaths.clear()
  await nextDailyRead(w)
  const [row] = await w.tasks(ids(o.refunds))
  assert.deepEqual([row.gate, row.intent.salesOrderId], ['ORDER_BEFORE_START', orderId])
  assert.equal((await records(w, o.refunds)).length, 1)
})

test('[db] a shop request still in flight at the deadline is aborted, and what was read is kept', { skip }, async (t) => {
  const w = await world(t)
  const at = ['2026-12-24T10:00:00', '2026-12-28T10:00:00']
  const orders = at.map((modified) => { const o = w.order(); o.payload.date_modified_gmt = modified; return o })
  const setting = (key: string) => w.db.setting.findUnique({ where: { key } })
  for (const hang of [`/orders/${orders[1].id}/refunds`, '/orders']) {
    await w.db.setting.deleteMany({ where: { key: 'wc_prestart_refund_read_cursor' } })
    shop.hang = hang
    const started = Date.now()
    const read = await nextDailyRead(w, { deadlineAtMs: Date.now() + 1_500, abortGraceMs: 200 })
    assert.ok(Date.now() - started < 6_000, `${hang}: the request was cut`)
    assert.equal(read!.budgetStop, true, hang)
    assert.equal(await setting('wc_prestart_refund_read_last_run_at'), null, 'not stamped, so the next pass continues')
    if (hang !== '/orders') {
      assert.deepEqual([read!.created, read!.errors], [1, []])
      assert.ok(Date.parse((await setting('wc_prestart_refund_read_cursor'))!.value) < Date.parse(`${at[1]}Z`), 'not past the order it left')
    }
  }
  shop.hang = null
  await nextDailyRead(w)
  assert.equal((await w.tasks(orders.flatMap((o) => ids(o.refunds)))).length, 2)
})

test('[db] review follow-ups: the automatic close is read back onto a late record, the amount keeps its currency precision, and two lines of a product give no ordered quantity', { skip }, async (t) => {
  const w = await world(t)
  const { insertPrestartRefundTask, closePrestartRefundTask } = await import('../../lib/domain/prestart-refunds/task')
  const suffix = randomUUID().slice(0, 8)
  const refundId = 900_000_000 + Math.floor(Math.random() * 90_000_000)
  w.trackRefund(refundId)
  const facts = { shopRefundId: String(refundId), shopOrderId: '1', orderNumber: '1', refundedOn: '2026-12-29', lines: [], amount: '1.234', currency: 'KWD', neverCompleted: false }
  const record = { connector: 'woocommerce', saleSettledOn: '2026-12-17', lines: [] }
  await insertPrestartRefundTask(w.db, 'ORDER_NOT_HELD', facts, record)
  const [row] = await w.tasks([refundId])
  await w.db.$transaction(async (tx: Any) => {
    await closePrestartRefundTask(tx, { taskId: row.id, shopRefundId: String(refundId), outcome: 'ORDER_IMPORTED', userId: null })
    await tx.activityLog.create({ data: { entityType: 'SYNC', entityId: String(refundId), action: 'prestart_refund_task_order_imported', tag: 'sync', description: 'test', metadata: { outcome: 'ORDER_IMPORTED' } } })
  })
  await w.db.prestartRefund.deleteMany({ where: { externalRefundId: String(refundId) } })
  await insertPrestartRefundTask(w.db, 'ORDER_NOT_HELD', facts, record)
  const [made] = await records(w, [{ id: refundId }])
  assert.deepEqual([made.state, made.closeOutcome], ['CLOSED', 'ORDER_IMPORTED'])
  const amountShown = async () => (await w.actions.getPrestartRefundRecord(made.id))!.amount
  assert.equal(await amountShown(), '1.234')
  await w.db.prestartRefund.update({ where: { id: made.id }, data: { currency: 'JPY', amount: '500' } })
  assert.equal(await amountShown(), '500')
  await w.db.prestartRefund.update({ where: { id: made.id }, data: { currency: 'GBP', amount: '20' } })
  assert.equal(await amountShown(), '20.00')

  const product = await w.db.product.create({ data: { sku: `PSR-TWO-${suffix}`, name: `psr two ${suffix}` }, select: { id: true, sku: true } })
  t.after(async () => { await purge(w.db, 'products', 'id', [product.id]) })
  const o = w.order({ refunds: [{ sku: product.sku }] })
  const line = o.refunds[0]!.line_items[0]!
  o.payload.line_items = [1, 2].map((n) => ({ id: o.id + 20 + n, name: 'x', product_id: line.product_id, variation_id: 0, quantity: 2, sku: product.sku, meta_data: [], taxes: [], subtotal: '0', total: '0', total_tax: '0', subtotal_tax: '0', price: 0 }))
  await w.deliverOrder(o.payload)
  const [two] = await records(w, o.refunds)
  assert.deepEqual([two.lines[0].orderedQuantity, Number(two.lines[0].orderQuantityLimit)], [null, 4])
})


test('[db] a refund deleted in the shop closes its open task only with the booking switch on, and not while only the list leaves it out', { skip }, async (t) => {
  const w = await world(t)
  const o = w.order({ refunds: [{}, {}] })
  await w.deliverOrder(o.payload)
  const [gone, kept] = await w.tasks(ids(o.refunds))
  shop.refunds.set(o.id, o.refunds.filter((refund) => String(refund.id) === kept.entityId))
  await nextDailyRead(w)
  assert.equal((await w.tasks(ids(o.refunds)))[0].resolvedAt, null, 'switch off: as before')

  const keys = ['prestart_refund_booking_enabled', 'wc_prestart_refund_deleted_cursor']
  await w.db.setting.create({ data: { key: keys[0], value: 'true' } })
  t.after(async () => { await w.db.setting.deleteMany({ where: { key: { in: keys } } }) })
  const read = await nextDailyRead(w)
  assert.deepEqual(read!.errors, [])
  const [first, second] = await w.tasks(ids(o.refunds))
  assert.deepEqual([first.id, first.resolution, first.resolvedAt !== null, second.resolvedAt], [gone.id, 'REFUND_DELETED', true, null])
  const [record] = await records(w, o.refunds)
  assert.deepEqual([record.state, record.closeOutcome, record.closedByUserId], ['CLOSED', 'REFUND_DELETED', null])
})

test('[db] a refund deleted in the shop after a partial booking takes no more, until the shop answers with it again; the task can still be closed by hand', { skip }, async (t) => {
  const w = await world(t)
  const { bookPrestartRefund, loadPrestartRefundBookingForm } = await import('../../lib/domain/prestart-refunds/booking')
  const user = await actor(w, t)
  const holds = await holding(w, t)
  const keys = ['prestart_refund_booking_enabled', 'wc_prestart_refund_deleted_cursor']
  await w.db.setting.create({ data: { key: keys[0], value: 'true' } })
  t.after(async () => { await w.db.setting.deleteMany({ where: { key: { in: keys } } }) })
  const o = w.order({ refunds: [{ qty: 2, sku: holds.product.sku }] })
  await w.deliverOrder(o.payload)
  const [record] = await records(w, o.refunds)
  // One of the two units is booked. The sweep asks only whether a booking exists, so the row stands in for the whole booking.
  await w.db.prestartRefundBooking.create({
    data: { lineId: record.lines[0].id, productId: holds.product.id, warehouseId: holds.warehouse.id, quantity: '1', unitCostBase: '1', costSource: 'ENTERED', movementId: `psr-${randomUUID()}` },
  })
  const book = () => bookPrestartRefund(w.db, { recordId: record.id, token: randomUUID(), lines: [{ lineId: record.lines[0].id, answer: 'DID_NOT_COME_BACK' }] }, { userId: user.id, openingStockCutoff: new Date(CUTOFF) })
  const formRefusal = async () => (await loadPrestartRefundBookingForm(w.db, record.id, { showCosts: false }))!.refusal ?? ''
  const state = async () => ({ task: (await w.tasks(ids(o.refunds)))[0], record: (await records(w, o.refunds))[0] })

  shop.refunds.set(o.id, [])
  assert.deepEqual((await nextDailyRead(w))!.errors, [])
  const marked = await state()
  assert.deepEqual([marked.task.resolvedAt, marked.record.state, marked.record.shopDeletedAt !== null], [null, 'OPEN', true])
  assert.match(marked.task.detail, /has since deleted this refund/)
  assert.match(await formRefusal(), /no longer exists in the shop.*stock adjustment.*close the task/)
  const refused = await book()
  assert.match(refused.success ? 'booked' : refused.error, /no longer exists in the shop/)

  // A wrong "no such refund": the next round finds it again.
  shop.refunds.set(o.id, o.refunds)
  assert.deepEqual((await nextDailyRead(w))!.errors, [])
  const back = await state()
  assert.equal(back.record.shopDeletedAt, null)
  assert.doesNotMatch(back.task.detail, /has since deleted/)
  assert.doesNotMatch(await formRefusal(), /no longer exists/)

  shop.refunds.set(o.id, [])
  await nextDailyRead(w)
  assert.notEqual((await state()).record.shopDeletedAt, null)
  const closed = await w.actions.closePrestartRefundTaskAction((await state()).task.id, 'BOOKED_BY_HAND')
  assert.equal((closed as Any).success, true, JSON.stringify(closed))
  assert.deepEqual([(await state()).record.state, (await state()).record.closeOutcome], ['CLOSED', 'BOOKED_BY_HAND'])
})

/** Switched on after the world is made: the world's clean-up removes it. */
const divertOn = (w: Awaited<ReturnType<typeof world>>) => w.db.setting.create({ data: { key: DIVERT, value: 'true' } })
/** Nothing recorded on the order: no refund row (so no credit note owed), no ledger row, no movement. */
async function assertNothingRecorded(w: Awaited<ReturnType<typeof world>>, orderId: string, productId: string) {
  assert.equal(await w.db.salesOrderRefund.count({ where: { orderId } }), 0)
  assert.equal(await w.db.accountingSyncLog.count({ where: { referenceId: orderId } }), 0)
  assert.equal((await w.db.salesOrder.findUnique({ where: { id: orderId }, select: { refundStatus: true } })).refundStatus, 'NONE')
  assert.equal(await w.db.stockMovement.count({ where: { productId } }), 0)
}
const divertedNotes = (w: Awaited<ReturnType<typeof world>>, orderId: string) => w.db.activityLog.findMany({ where: { entityType: 'SALES_ORDER', entityId: orderId, action: 'prestart_refund_diverted' } })

test('[db] with the divert switch on, a refund of a historical order gets the task and record and nothing else, once over every delivery, and stays so', { skip }, async (t) => {
  const w = await world(t)
  await divertOn(w)
  await actor(w, t)
  const { product, importHeld } = await holding(w, t)
  const { getShopRefundsLeftToTasks } = await import('../../app/actions/prestart-refunds')
  const o = w.order({ refunds: [{ sku: product.sku }] })
  const orderId = await importHeld(o)
  const refund = o.refunds[0]!

  const both = await Promise.all([w.syncWcRefund(o.id, refund as Any), w.syncWcRefund(o.id, refund as Any)])
  assert.deepEqual(both.map((result) => result.outcome), ['handled-unapplied-terminal', 'handled-unapplied-terminal'], JSON.stringify(both))
  await w.deliverRefundCreated(refund)
  await w.deliverRefundResource(refund)
  await assertNothingRecorded(w, orderId, product.id)
  const [row] = await w.tasks(ids(o.refunds))
  assert.deepEqual([row.gate, row.intent.salesOrderId, row.resolvedAt], ['ORDER_BEFORE_START', orderId, null])
  assert.match(row.detail, /not recorded on the order/)
  const [record] = await records(w, o.refunds)
  assert.notEqual(record.divertedAt, null)
  const notes = await divertedNotes(w, orderId)
  assert.equal(notes.length, 1)
  assert.match(notes[0].description, new RegExp(`Shop refund ${refund.id} \\(GBP 10\\.00\\).*not recorded as an IMS refund`))
  // The switch itself: off by default, ADMIN, and only together with the tasks.
  const { findSwitch } = await import('../../lib/domain/settings/system-switches')
  const definition = findSwitch(w.prestart.PRESTART_REFUND_DIVERT_HISTORICAL_KEY)!
  assert.deepEqual([w.prestart.PRESTART_REFUND_DIVERT_HISTORICAL_KEY, definition.defaultValue, definition.adminOnly, definition.requires?.map((row) => row.key)], [DIVERT, 'false', true, ['wc_prestart_refund_tasks_enabled']])
  // The order-change comparison does not wait for a refund that will never be recorded on the order.
  await w.db.setting.create({ data: { key: DIVERGENCE, value: 'true' } })
  t.after(async () => {
    await w.db.wcOrderDivergenceRecheck.deleteMany({ where: { orderId } })
    await w.db.refusedAction.deleteMany({ where: { entityId: orderId } })
  })
  const { surfaceWcOrderDivergence } = await import('../../lib/connectors/woocommerce/sync/order-divergence')
  await surfaceWcOrderDivergence(orderId, { ...o.payload, status: 'completed' })
  assert.equal(await w.db.wcOrderDivergenceRecheck.count({ where: { orderId } }), 0)
  // WooCommerce lowers the line by what was refunded: the record explains it, so it is not reported as an edit of the order.
  const lowered = { ...o.payload, status: 'completed', total: '0.00', date_modified_gmt: '2026-12-30T10:00:00', line_items: [{ id: o.id + 2_000_000, sku: product.sku, quantity: 0, subtotal: '0' }] }
  await surfaceWcOrderDivergence(orderId, lowered)
  t.after(async () => { await w.db.wcOrderDivergence.deleteMany({ where: { orderId } }) })
  assert.deepEqual(await w.db.wcOrderDivergence.findMany({ where: { orderId, resolvedAt: null }, select: { differences: true } }), [])
  assert.equal(await w.db.wcOrderDivergenceRecheck.count({ where: { orderId } }), 0)
  assert.deepEqual(record.lines.map((line: Any) => line.externalLineItemId), [o.id + 2_000_000])
  // A record line that cannot be placed on the order: the comparison waits.
  await w.db.prestartRefundLine.updateMany({ where: { recordId: record.id }, data: { sku: 'PSR-ELSEWHERE', productId: null, externalLineItemId: null } })
  await surfaceWcOrderDivergence(orderId, lowered)
  assert.equal(await w.db.wcOrderDivergenceRecheck.count({ where: { orderId } }), 1)
  assert.equal(await w.db.wcOrderDivergence.count({ where: { orderId, resolvedAt: null } }), 0)
  const shown = await getShopRefundsLeftToTasks(orderId)
  assert.deepEqual(shown.map((entry) => [entry.recordId, entry.shopRefundId, entry.open]), [[record.id, String(refund.id), true]])

  // Switched off again: a person may have booked the goods, so this refund is still not recorded.
  await w.db.setting.deleteMany({ where: { key: DIVERT } })
  assert.equal((await w.syncWcRefund(o.id, refund as Any)).outcome, 'handled-unapplied-terminal')
  await assertNothingRecorded(w, orderId, product.id)
})

test('[db] a task raised before the order was held stays the one task when the order arrives as history and its refund is diverted', { skip }, async (t) => {
  const w = await world(t)
  await divertOn(w)
  const { product, importHeld } = await holding(w, t)
  const o = w.order({ refunds: [{ sku: product.sku }] })
  await w.deliverRefundCreated(o.refunds[0])
  const [before] = await w.tasks(ids(o.refunds))
  assert.match(before.detail, /so IMS does not hold it/)
  // Something added to the text since the task was made.
  await w.db.refusedAction.update({ where: { id: before.id }, data: { detail: `${before.detail} Added later.` } })
  const orderId = await importHeld(o)
  assert.equal((await w.syncWcRefund(o.id, o.refunds[0] as Any)).outcome, 'handled-unapplied-terminal')
  await assertNothingRecorded(w, orderId, product.id)
  // The record was written while the refund named no order line; leaving it to the task adds the id the refund names now.
  assert.deepEqual((await records(w, o.refunds))[0].lines.map((line: Any) => line.externalLineItemId), [o.id + 2_000_000])
  const [after, ...others] = await w.tasks(ids(o.refunds))
  assert.equal(others.length, 0)
  assert.doesNotMatch(after.detail, /does not hold/)
  assert.match(after.detail, /^IMS holds this order as history only, so the refund is not recorded on the order.* Added later\.$/)
  assert.deepEqual([after.id, after.gate, after.resolvedAt, after.intent.salesOrderId, after.intent.shopOrderId], [before.id, 'ORDER_BEFORE_START', null, orderId, String(o.id)])
  assert.equal((await divertedNotes(w, orderId)).length, 1)

  // A task a person has closed keeps its text and stays closed.
  const closed = w.order({ refunds: [{ sku: product.sku }] })
  await w.deliverRefundCreated(closed.refunds[0])
  const [open] = await w.tasks(ids(closed.refunds))
  const resolvedAt = new Date('2026-12-30T00:00:00Z')
  await w.db.refusedAction.update({ where: { id: open.id }, data: { resolvedAt, resolution: 'OPERATOR_CONFIRMED' } })
  await importHeld(closed)
  assert.equal((await w.syncWcRefund(closed.id, closed.refunds[0] as Any)).outcome, 'handled-unapplied-terminal')
  const [kept] = await w.tasks(ids(closed.refunds))
  assert.deepEqual([kept.detail, kept.resolvedAt, kept.intent.salesOrderId], [open.detail, resolvedAt, undefined])
})

test('[db] with two order lines of one SKU the comparison places a diverted refund by the line id it names, and waits when it names none or one not on the order', { skip }, async (t) => {
  const w = await world(t)
  await divertOn(w)
  await w.db.setting.create({ data: { key: DIVERGENCE, value: 'true' } })
  const { product, importHeld } = await holding(w, t)
  const { surfaceWcOrderDivergence } = await import('../../lib/connectors/woocommerce/sync/order-divergence')
  const orderIds: string[] = []
  t.after(async () => {
    await w.db.wcOrderDivergenceRecheck.deleteMany({ where: { orderId: { in: orderIds } } })
    await w.db.wcOrderDivergence.deleteMany({ where: { orderId: { in: orderIds } } })
    await w.db.refusedAction.deleteMany({ where: { entityId: { in: orderIds } } })
  })
  for (const named of ['second', 'none', 'elsewhere'] as const) {
    const o = w.order({ refunds: [{ sku: product.sku }] })
    const orderId = await importHeld(o, 'completed', true)
    orderIds.push(orderId)
    const lineId = o.id + 2_000_000
    o.refunds[0]!.line_items[0]!.meta_data = (named === 'none' ? [] : [{ key: '_refunded_item_id', value: String(named === 'second' ? lineId + 1 : lineId + 7) }]) as Any
    assert.equal((await w.syncWcRefund(o.id, o.refunds[0] as Any)).outcome, 'handled-unapplied-terminal')
    const lines = [0, 1].map((n) => ({ id: lineId + n, sku: product.sku, quantity: named === 'second' && n === 1 ? 0 : 1, subtotal: named === 'second' && n === 1 ? '0' : '10' }))
    await surfaceWcOrderDivergence(orderId, { ...o.payload, status: 'completed', total: named === 'second' ? '10.00' : '20.00', date_modified_gmt: '2026-12-30T10:00:00', line_items: lines })
    assert.equal(await w.db.wcOrderDivergenceRecheck.count({ where: { orderId } }), named === 'second' ? 0 : 1, named)
    assert.equal(await w.db.wcOrderDivergence.count({ where: { orderId, resolvedAt: null } }), 0, named)
  }
})

test('[db] the divert leaves every other refund as it was: task switch off, a despatch or cost on record, settled after the start, refunded before it, already recorded', { skip }, async (t) => {
  const w = await world(t)
  const { product, warehouse, importHeld } = await holding(w, t)
  const applied = async (o: Any, orderId: string) => {
    const result = await w.syncWcRefund(o.id, o.refunds[0] as Any)
    assert.equal(result.outcome, 'applied', JSON.stringify(result))
    assert.equal(await w.db.salesOrderRefund.count({ where: { orderId } }), 1)
    assert.equal((await divertedNotes(w, orderId)).length, 0)
  }
  const make = async (input: Parameters<typeof w.order>[0] = {}) => {
    const o = w.order({ ...input, refunds: [{ sku: product.sku, ...input.refunds?.[0] }] })
    return { o, orderId: await importHeld(o) }
  }

  // Divert on but the task switch off: as before.
  await divertOn(w)
  await w.db.setting.deleteMany({ where: { key: 'wc_prestart_refund_tasks_enabled' } })
  const noTasks = await make()
  await applied(noTasks.o, noTasks.orderId)
  await w.db.setting.create({ data: { key: 'wc_prestart_refund_tasks_enabled', value: 'true' } })
  // Already recorded: left alone.
  assert.equal((await w.syncWcRefund(noTasks.o.id, noTasks.o.refunds[0] as Any)).outcome, 'already-applied')

  // The marker says history, a shipped shipment or a booked line cost says IMS despatched it.
  const shipped = await make()
  await w.db.shipment.create({ data: { orderId: shipped.orderId, warehouseId: warehouse.id, status: 'SHIPPED' } })
  await applied(shipped.o, shipped.orderId)
  const costed = await make()
  await w.db.salesOrderLine.updateMany({ where: { orderId: costed.orderId }, data: { cogsBase: 1 } })
  await applied(costed.o, costed.orderId)

  // Refunded before the opening stock was counted: already in the count, not this route.
  const early = await make({ refunds: [{ at: '2026-12-18T09:00:00' }] })
  await applied(early.o, early.orderId)

  // The shop says it was settled after the start: not a pre-start order, although IMS holds it as history.
  const later = await make()
  Object.assign(shop.orders.get(later.o.id), { date_completed_gmt: '2026-12-20T09:00:00', date_paid_gmt: '2026-12-20T09:00:00' })
  await applied(later.o, later.orderId)
})

test('[db] a refund that cannot be left to its task is not recorded either, and the daily read does it later, as it does one that was never delivered', { skip }, async (t) => {
  const w = await world(t)
  await divertOn(w)
  const { product, importHeld } = await holding(w, t)
  const o = w.order({ refunds: [{ sku: product.sku }] })
  const orderId = await importHeld(o)
  shop.failPaths.add(`/orders/${o.id}`)
  const failed = await w.syncWcRefund(o.id, o.refunds[0] as Any)
  assert.equal(failed.outcome, 'retryable-failure', JSON.stringify(failed))
  await assertNothingRecorded(w, orderId, product.id)
  assert.equal((await w.tasks(ids(o.refunds))).length, 0)

  // The daily read has the order from its list; a refund read that fails keeps the read owed.
  shop.failPaths.clear()
  shop.failPaths.add(`/orders/${o.id}/refunds`)
  const stillFailing = await nextDailyRead(w)
  assert.ok(stillFailing!.errors.some((error) => error.startsWith(`order ${o.id}:`)), JSON.stringify(stillFailing))
  assert.equal(await w.db.setting.findUnique({ where: { key: 'wc_prestart_refund_read_last_run_at' } }), null)
  shop.failPaths.clear()
  await nextDailyRead(w)
  await assertNothingRecorded(w, orderId, product.id)
  assert.equal((await w.tasks(ids(o.refunds))).length, 1)
  assert.equal((await divertedNotes(w, orderId)).length, 1)

  // Never delivered at all.
  const silent = w.order({ refunds: [{ sku: product.sku }] })
  const silentId = await importHeld(silent)
  await w.db.setting.deleteMany({ where: { key: 'wc_prestart_refund_read_cursor' } })
  await nextDailyRead(w)
  await assertNothingRecorded(w, silentId, product.id)
  assert.equal((await w.tasks(ids(silent.refunds))).length, 1)
})
