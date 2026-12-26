import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * Unpaid WooCommerce orders give their reservation back after the store's hold-stock period, end to end on a scratch database through the REAL importer, the REAL allocation and the REAL deallocation service,
 * with the store stubbed (nothing reaches a network): released once with an activity entry; Woo shows it paid, or the period has not passed, or the period is blank / 0 or never read, or the switch is off: nothing
 * is released; a later payment reserves the order again.
 */

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const skip = !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1'

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })

// The person's allocation actions ask for a session; the test is that person. `session.userId` is set by the test that uses it.
const session = { userId: 'unset' }
let authMocked = false
async function mockAuth() {
  if (authMocked) return
  const actual = await import('@/lib/auth/server')
  mock.module('@/lib/auth/server', {
    namedExports: { ...actual, requirePermission: async () => ({ user: { id: session.userId } }), requireInternalUser: async () => ({ user: { id: session.userId } }) },
  })
  authMocked = true
}

let accountingMocked = false
async function mockAccounting() {
  if (accountingMocked) return
  const actual = await import('@/lib/accounting')
  mock.module('@/lib/accounting', {
    namedExports: {
      ...actual,
      getAccountingSettings: async () => ({ connector: 'xero', salesAccount: '200', shippingAccount: '260', discountAccount: '270', reverseChargeSalesTaxType: '' }),
      isAccountingSyncTypeEnabledFor: async () => false,
      queueAccountingSync: async () => ({ queued: true }),
    },
  })
  accountingMocked = true
}

async function loadDb() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  return db
}

const ADDRESS = { first_name: 'A', last_name: 'B', company: '', address_1: '1 St', address_2: '', city: 'Leeds', state: '', postcode: 'LS1 1AA', country: 'GB', email: 'a@b.c', phone: '' }

type Spec = { id: number; sku: string; qty: number; unit: number; discount?: number }
type Over = { specs: Spec[]; shipping?: number; at: string; taxDelta?: number; paidAt?: string; status?: string; created?: string; createdVia?: string }
const two = (n: number) => n.toFixed(2)

// 20% VAT on every line and on the shipping. WooCommerce's figures: line total = subtotal - discount; tax = 20% of the line total.
function payload(externalId: number, wcRateId: number, o: Over) {
  const shipping = o.shipping ?? 5
  const lines = o.specs.map((s) => {
    const subtotal = s.qty * s.unit
    const total = subtotal - (s.discount ?? 0)
    const tax = Math.round(total * 20) / 100
    return { id: s.id, name: `Item ${s.sku}`, product_id: s.id, variation_id: 0, quantity: s.qty, tax_class: '', subtotal: two(subtotal), subtotal_tax: two(tax), total: two(total), total_tax: two(tax), sku: s.sku, price: s.unit, taxes: [{ id: wcRateId, total: two(tax), subtotal: two(tax) }], meta_data: [] }
  })
  const net = lines.reduce((s, l) => s + Number(l.total), 0)
  const lineTax = lines.reduce((s, l) => s + Number(l.total_tax), 0)
  const shipTax = Math.round(shipping * 20) / 100
  const discount = o.specs.reduce((s, x) => s + (x.discount ?? 0), 0)
  const totalTax = lineTax + shipTax + (o.taxDelta ?? 0)
  return {
    id: externalId, number: String(externalId), order_key: `wc_order_${externalId}`, status: o.status ?? 'pending', created_via: o.createdVia ?? 'checkout', currency: 'GBP',
    prices_include_tax: false, customer_note: '', customer_id: 0, payment_method: 'bacs', payment_method_title: 'Bank', transaction_id: '',
    date_paid_gmt: o.paidAt ?? null, date_created: o.created ?? '2026-11-02T09:00:00', date_created_gmt: o.created ?? '2026-11-02T09:00:00', date_modified: o.at, date_modified_gmt: o.at,
    billing: ADDRESS, shipping: ADDRESS, meta_data: [],
    line_items: lines, fee_lines: [],
    tax_lines: [{ id: 21, rate_code: 'GB-VAT-1', rate_id: wcRateId, label: 'VAT', compound: false, tax_total: two(lineTax), shipping_tax_total: two(shipTax), meta_data: [] }],
    shipping_lines: [{ id: 31, method_title: 'Flat', method_id: 'flat_rate', total: two(shipping), total_tax: two(shipTax), taxes: [{ id: wcRateId, total: two(shipTax) }], meta_data: [] }],
    coupon_lines: discount > 0 ? [{ id: 41, code: 'save', discount: two(discount), discount_tax: two(discount * 0.2), meta_data: [{ id: 1, key: 'coupon_info', value: JSON.stringify([5, 'save', 'fixed_cart', two(discount)]) }] }] : [], refunds: [],
    total: two(net + shipping + totalTax), total_tax: two(totalTax), discount_total: two(discount), discount_tax: two(discount * 0.2), shipping_total: two(shipping), shipping_tax: two(shipTax),
  }
}

const SWITCH = 'wc_release_unpaid_pending_reservations_enabled'
const CACHE = 'wc_hold_stock_minutes_cache'
const CURSOR = 'wc_unpaid_release_cursor'
const CREATED = '2026-11-02T09:00:00'
const minutesAfterCreated = (m: number) => new Date(Date.parse(`${CREATED}Z`) + m * 60_000)

async function fixture(t: { after: (fn: () => Promise<void>) => void }) {
  const db = await loadDb()
  await mockAccounting()
  await mockAuth()
  const mod = await import('@/lib/connectors/woocommerce/sync/order-import')
  const rel = await import('@/lib/connectors/woocommerce/sync/unpaid-reservation-release')
  const statusMod = await import('@/lib/connectors/woocommerce/sync/order-status')
  const tag = randomUUID().slice(0, 8).toUpperCase()
  const wcRateId = 900_000 + Math.floor(Math.random() * 90_000)
  const externalId = 1_000_000_000 + Math.floor(Math.random() * 1_000_000_000)
  const rate = await db.taxRate.create({ data: { name: `GB Standard ${randomUUID()}`, rate: 0.2, usedFor: 'SALES', accountingTaxType: 'OUTPUT2', countryCode: 'GB', taxCategory: 'STANDARD' } })
  await db.shoppingTaxRateMapping.create({ data: { connector: 'woocommerce', externalTaxRateId: String(wcRateId), externalName: 'GB VAT', externalCountry: 'GB', externalRatePct: 20, taxRateId: rate.id } })
  const warehouse = await db.warehouse.create({ data: { code: `UR-${tag}`, name: 'Unpaid release test warehouse', syncToStore: true, availableForSale: true } })
  const product = await db.product.create({ data: { sku: `UR-${tag}`, name: 'Unpaid release product', type: 'SIMPLE', oversellAllowed: false }, select: { id: true } })
  await db.stockLevel.create({ data: { productId: product.id, warehouseId: warehouse.id, quantity: '10', reservedQty: '0' } })
  const sku = `UR-${tag}`
  const flagsBefore = new Map<string, string | null>()
  let orderId: string | undefined
  t.after(async () => {
    orderId ??= (await db.shoppingOrderLink.findFirst({ where: { connector: 'woocommerce', externalOrderId: String(externalId) }, select: { orderId: true } }))?.orderId
    if (orderId) {
      await db.refusedAction.deleteMany({ where: { entityId: orderId } })
      await db.shoppingSyncLog.deleteMany({ where: { entityId: orderId } })
      await db.wmsOperatorTask.deleteMany({ where: { orderId } })
      await db.wcOrderDivergence.deleteMany({ where: { orderId } })
      await db.wcOrderDivergenceRecheck.deleteMany({ where: { orderId } })
      await db.orderAllocation.deleteMany({ where: { orderId } })
      await db.shipment.deleteMany({ where: { orderId } })
      await db.payment.deleteMany({ where: { orderId } })
      await db.accountingSyncLog.deleteMany({ where: { referenceId: orderId } })
      await db.activityLog.deleteMany({ where: { entityId: orderId } })
      await db.salesOrderLine.deleteMany({ where: { orderId } })
      await db.salesOrder.deleteMany({ where: { id: orderId } })
    }
    await db.shoppingOrderLink.deleteMany({ where: { connector: 'woocommerce', externalOrderId: String(externalId) } })
    await db.shoppingTaxRateMapping.deleteMany({ where: { taxRateId: rate.id } })
    await db.stockLevel.deleteMany({ where: { productId: product.id } }).catch(() => undefined)
    await db.product.deleteMany({ where: { id: product.id } }).catch(() => undefined)
    await db.warehouse.deleteMany({ where: { id: warehouse.id } })
    await db.taxRate.deleteMany({ where: { id: rate.id } })
    for (const [key, value] of flagsBefore) {
      if (value === null) await db.setting.deleteMany({ where: { key } })
      else await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
    }
  })
  const setSetting = async (key: string, value: string | null) => {
    if (!flagsBefore.has(key)) flagsBefore.set(key, (await db.setting.findUnique({ where: { key } }))?.value ?? null)
    if (value === null) await db.setting.deleteMany({ where: { key } })
    else await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  }
  const spec = { id: 1, sku, qty: 2, unit: 10 }
  const wcPayload = (over: Partial<Over> = {}) => payload(externalId, wcRateId, { specs: [spec], at: CREATED, ...over })
  const deliver = async (over: Partial<Over> = {}) => {
    const result = await mod.importWcOrder(wcPayload(over) as never, { createAdmission: 'preauthorised-by-status-query' })
    assert.equal(result.success, true, `delivery succeeded: ${JSON.stringify(result)}`)
    orderId ??= (await db.shoppingOrderLink.findFirstOrThrow({ where: { connector: 'woocommerce', externalOrderId: String(externalId) }, select: { orderId: true } })).orderId
    return orderId
  }
  // The store, stubbed: the hold-period setting and the order by id. `calls` records every path asked.
  const store = { hold: '60' as unknown, order: null as unknown, calls: [] as string[], settingFails: false, orderFails: false, orderError: null as string | null, orderQueue: [] as unknown[] }
  const deps = (now: Date) => ({
    now: () => now,
    fetch: async (path: string) => {
      store.calls.push(path)
      if (path === '/settings/products/woocommerce_hold_stock_minutes') {
        if (store.settingFails) return { data: null, error: 'boom' }
        return { data: { id: 'woocommerce_hold_stock_minutes', value: store.hold } }
      }
      if (path === `/orders/${externalId}`) {
        if (store.orderError) return { data: null, error: store.orderError }
        if (store.orderFails) return { data: null, error: 'boom' }
        return { data: store.orderQueue.length > 0 ? store.orderQueue.shift() : store.order }
      }
      return { data: null, error: `unexpected path ${path}` }
    },
  })
  const run = async (now: Date) => {
    await db.setting.deleteMany({ where: { key: CURSOR } })
    return rel.releaseExpiredUnpaidReservations(deps(now))
  }
  const order = () => db.salesOrder.findUniqueOrThrow({ where: { id: orderId! } })
  const allocations = () => db.orderAllocation.count({ where: { orderId: orderId! } })
  const reserved = async () => Number((await db.stockLevel.findUniqueOrThrow({ where: { productId_warehouseId: { productId: product.id, warehouseId: warehouse.id } } })).reservedQty)
  const releasedEntries = () => db.activityLog.count({ where: { entityId: orderId!, action: 'wc_unpaid_reservation_released' } })
  const importedHeld = async () => {
    await setSetting(SWITCH, 'true')
    await setSetting(CACHE, null)
    store.order = wcPayload()
    const id = await deliver()
    assert.equal(await allocations() > 0, true, 'imported pending: stock is reserved at import')
    assert.equal(await reserved(), 2)
    // An unpaid import keeps its reservation but is NOT advanced to ALLOCATED (it would read as ready to fulfil): it stays Pending payment.
    assert.equal((await order()).status, 'PENDING_PAYMENT')
    return id
  }
  return { db, rel, statusMod, mod, store, deps, run, order, allocations, reserved, releasedEntries, importedHeld, setSetting, deliver, wcPayload, product, get orderId() { return orderId! }, externalId }
}

test('[unpaid-release] a pending order past the hold period and still pending in the store is released once, with an activity entry, and stays open as Pending payment', { skip }, async (t) => {
  const f = await fixture(t)
  await f.importedHeld()
  const out = await f.run(minutesAfterCreated(60 + 10 + 1))
  assert.equal(out.released, 1, JSON.stringify(out))
  assert.equal(await f.allocations(), 0)
  assert.equal(await f.reserved(), 0, 'the stock is free again')
  const o = await f.order()
  assert.equal(o.status, 'PENDING_PAYMENT', 'not cancelled; back to the status it was imported in')
  assert.equal(await f.releasedEntries(), 1)
  // Once: a second run has nothing to release and writes nothing more.
  const again = await f.run(minutesAfterCreated(60 + 10 + 2))
  assert.equal(again.released, 0)
  assert.equal(again.scanned, 0, 'an order with no allocation is not a candidate')
  assert.equal(await f.releasedEntries(), 1)
})

test('[unpaid-release] the reallocation sweep does not take a released unpaid order back while it is unpaid', { skip }, async (t) => {
  const f = await fixture(t)
  await f.importedHeld()
  await f.run(minutesAfterCreated(100))
  const { sweepUnallocatedProcessingOrders } = await import('@/lib/fulfillment/reallocation-sweep')
  await sweepUnallocatedProcessingOrders()
  assert.equal(await f.allocations(), 0, 'PENDING_PAYMENT is outside the sweep')
  assert.equal(await f.reserved(), 0)
})

test('[unpaid-release] the store shows it paid: nothing is released', { skip }, async (t) => {
  const f = await fixture(t)
  await f.importedHeld()
  f.store.order = f.wcPayload({ status: 'processing', paidAt: '2026-11-02T09:30:00' })
  const out = await f.run(minutesAfterCreated(1000))
  assert.equal(out.released, 0)
  assert.equal(out.stillHeld.notUnpaid, 1, JSON.stringify(out))
  assert.equal(await f.reserved(), 2)
  assert.equal((await f.order()).status, 'PENDING_PAYMENT', 'only the release job ran: the order is left as it is')
  assert.equal(await f.releasedEntries(), 0)
})

test('[unpaid-release] the store shows it cancelled or the read fails: nothing is released here', { skip }, async (t) => {
  const f = await fixture(t)
  await f.importedHeld()
  f.store.order = f.wcPayload({ status: 'cancelled' })
  const cancelled = await f.run(minutesAfterCreated(1000))
  assert.equal(cancelled.released, 0)
  assert.equal(cancelled.stillHeld.cancelled, 1)
  f.store.orderFails = true
  const failed = await f.run(minutesAfterCreated(1000))
  assert.equal(failed.released, 0)
  assert.equal(failed.failed, 1)
  assert.equal(await f.reserved(), 2)
})

test('[unpaid-release] within the hold period (plus grace): nothing is released; the store clock restarts at its last modification', { skip }, async (t) => {
  const f = await fixture(t)
  await f.importedHeld()
  const early = await f.run(minutesAfterCreated(60 + 9))
  assert.equal(early.released, 0)
  assert.equal(await f.reserved(), 2)
  // The order's DB pre-filter lets it through (created long enough ago) but the store's last modification is recent.
  f.store.order = f.wcPayload({ at: '2026-11-02T11:00:00' })
  const edited = await f.run(minutesAfterCreated(150))
  assert.equal(edited.released, 0)
  assert.equal(edited.stillHeld.withinPeriod, 1, JSON.stringify(edited))
  assert.equal(await f.reserved(), 2)
})

test('[unpaid-release] the hold period blank / 0 or never readable: nothing is released and the store order is not even read', { skip }, async (t) => {
  const f = await fixture(t)
  await f.importedHeld()
  for (const blank of ['', '0']) {
    await f.setSetting(CACHE, null)
    f.store.hold = blank
    const out = await f.run(minutesAfterCreated(100_000))
    assert.equal(out.released, 0)
    assert.equal(out.skipped, 'store holds no stock for unpaid orders')
  }
  await f.setSetting(CACHE, null)
  f.store.settingFails = true
  const unknown = await f.run(minutesAfterCreated(100_000))
  assert.equal(unknown.released, 0)
  assert.equal(unknown.skipped, 'hold period never read')
  assert.equal(f.store.calls.some((c) => c.startsWith('/orders/')), false, 'no order was read without a known period')
  assert.equal(await f.reserved(), 2)
})

test('[unpaid-release] switch off (the default): nothing is read and nothing is released', { skip }, async (t) => {
  const f = await fixture(t)
  await f.importedHeld()
  await f.setSetting(SWITCH, 'false')
  const out = await f.run(minutesAfterCreated(100_000))
  assert.equal(out.skipped, 'switch off')
  assert.deepEqual(f.store.calls, [])
  assert.equal(await f.reserved(), 2)
  await f.setSetting(SWITCH, null)
  assert.equal((await f.run(minutesAfterCreated(100_000))).skipped, 'switch off', 'absent = off')
})

test('[unpaid-release] the period is cached with a timestamp, refreshed after the interval, and a failed refresh keeps the last known value', { skip }, async (t) => {
  const f = await fixture(t)
  await f.setSetting(CACHE, null)
  const t0 = minutesAfterCreated(0)
  const first = await f.rel.resolveHoldStockMinutes(f.deps(t0))
  assert.deepEqual(first, { minutes: 60, source: 'store' })
  const cached = JSON.parse((await f.db.setting.findUniqueOrThrow({ where: { key: CACHE } })).value)
  assert.deepEqual(cached, { minutes: 60, readAt: t0.toISOString() })
  f.store.calls.length = 0
  f.store.hold = '120'
  assert.deepEqual(await f.rel.resolveHoldStockMinutes(f.deps(new Date(t0.getTime() + 60 * 60_000))), { minutes: 60, source: 'cache' })
  assert.equal(f.store.calls.length, 0, 'a fresh cache is not re-read')
  const later = new Date(t0.getTime() + f.rel.HOLD_STOCK_CACHE_TTL_MS + 1)
  f.store.settingFails = true
  assert.deepEqual(await f.rel.resolveHoldStockMinutes(f.deps(later)), { minutes: 60, source: 'stale-cache' }, 'a failed read keeps the last known value')
  f.store.settingFails = false
  assert.deepEqual(await f.rel.resolveHoldStockMinutes(f.deps(later)), { minutes: 120, source: 'store' })
  f.store.hold = ''
  const muchLater = new Date(later.getTime() + f.rel.HOLD_STOCK_CACHE_TTL_MS + 1)
  assert.deepEqual(await f.rel.resolveHoldStockMinutes(f.deps(muchLater)), { minutes: null, source: 'store' }, 'a store that stops holding is honoured')
})

test('[unpaid-release] an order IMS has recorded as paid is never a candidate', { skip }, async (t) => {
  const f = await fixture(t)
  await f.importedHeld()
  await f.db.salesOrder.update({ where: { id: f.orderId }, data: { paidAt: new Date() } })
  const out = await f.run(minutesAfterCreated(100_000))
  assert.equal(out.scanned, 0)
  assert.equal(await f.reserved(), 2)
})

test('[unpaid-release] a later payment reserves the order again (ordinary status sync, then the reallocation sweep)', { skip }, async (t) => {
  const f = await fixture(t)
  await f.importedHeld()
  const out = await f.run(minutesAfterCreated(100))
  assert.equal(out.released, 1)
  assert.equal(await f.reserved(), 0)
  // WooCommerce now reports it paid: the order is re-delivered (paid time) and the status sync moves it to Processing.
  const paid = f.wcPayload({ status: 'processing', paidAt: '2026-11-02T12:00:00', at: '2026-11-02T12:00:00' })
  await f.deliver({ status: 'processing', paidAt: '2026-11-02T12:00:00', at: '2026-11-02T12:00:00' })
  const sync = await f.statusMod.syncWcOrderStatus(paid as never)
  assert.equal(sync.success, true, JSON.stringify(sync))
  // The sync releases it to PROCESSING and allocates it again at once, which takes the paid order to ALLOCATED; the reallocation sweep below is the backstop and finds nothing to do.
  assert.equal((await f.order()).status, 'ALLOCATED')
  const { sweepUnallocatedProcessingOrders } = await import('@/lib/fulfillment/reallocation-sweep')
  await f.db.setting.deleteMany({ where: { key: 'reallocation_sweep_cursor' } })
  await sweepUnallocatedProcessingOrders()
  assert.equal(await f.allocations() > 0, true, 'reserved again once paid')
  assert.equal(await f.reserved(), 2)
  assert.equal((await f.order()).status, 'ALLOCATED')
  // And it is never released again: it is paid.
  f.store.order = paid
  assert.equal((await f.run(minutesAfterCreated(100_000))).released, 0)
})

test('[unpaid-release] two sweeps racing on the same order release it exactly once', { skip }, async (t) => {
  const f = await fixture(t)
  await f.importedHeld()
  const now = minutesAfterCreated(100)
  const runs = await Promise.all([f.rel.releaseExpiredUnpaidReservations(f.deps(now)), f.rel.releaseExpiredUnpaidReservations(f.deps(now))])
  assert.equal(runs.reduce((n, r) => n + r.released, 0), 1, JSON.stringify(runs))
  assert.equal(await f.releasedEntries(), 1)
  assert.equal(await f.reserved(), 0, 'released once: reservation is 0, not negative')
  assert.equal((await f.order()).status, 'PENDING_PAYMENT')
})

test('[unpaid-release] a release racing the payment of the same order never leaves a paid order unreserved or a double release', { skip }, async (t) => {
  for (let round = 0; round < 3; round++) {
    const f = await fixture(t)
    await f.importedHeld()
    const paidAt = '2026-11-02T12:00:00'
    const paid = f.wcPayload({ status: 'processing', paidAt, at: paidAt })
    // The sweep read the store while it still showed pending (store.order stays unpaid), then the payment lands concurrently.
    const [released] = await Promise.all([
      f.rel.releaseExpiredUnpaidReservations(f.deps(minutesAfterCreated(100))),
      (async () => { await f.deliver({ status: 'processing', paidAt, at: paidAt }); await f.statusMod.syncWcOrderStatus(paid as never) })(),
    ])
    assert.equal(released.failed, 0, JSON.stringify(released))
    assert.equal(await f.releasedEntries(), released.released)
    assert.equal(released.released <= 1, true)
    const { sweepUnallocatedProcessingOrders } = await import('@/lib/fulfillment/reallocation-sweep')
    await f.db.setting.deleteMany({ where: { key: 'reallocation_sweep_cursor' } })
    await sweepUnallocatedProcessingOrders()
    const o = await f.order()
    assert.equal(o.paidAt !== null, true, 'the payment is recorded whichever won')
    assert.equal(await f.allocations() > 0, true, `paid order holds its reservation (round ${round}, released=${released.released})`)
    assert.equal(await f.reserved(), 2)
    assert.equal(o.status, 'ALLOCATED')
    // And it is never released after payment.
    f.store.order = paid
    assert.equal((await f.run(minutesAfterCreated(100_000))).released, 0)
  }
})

test('[unpaid-release] an order that was not created through the checkout keeps its reservation (WooCommerce never cancels it)', { skip }, async (t) => {
  const f = await fixture(t)
  await f.importedHeld()
  f.store.order = f.wcPayload({ createdVia: 'admin' })
  const out = await f.run(minutesAfterCreated(1000))
  assert.equal(out.released, 0)
  assert.equal(out.stillHeld.notCheckout, 1, JSON.stringify(out))
  assert.equal(await f.reserved(), 2)
})

test('[unpaid-release] a released order that WooCommerce then holds on-hold is reserved again by the status sync', { skip }, async (t) => {
  const f = await fixture(t)
  await f.importedHeld()
  assert.equal((await f.run(minutesAfterCreated(100))).released, 1)
  assert.equal(await f.reserved(), 0)
  const onHold = f.wcPayload({ status: 'on-hold', at: '2026-11-02T12:00:00' })
  await f.deliver({ status: 'on-hold', at: '2026-11-02T12:00:00' })
  const sync = await f.statusMod.syncWcOrderStatus(onHold as never)
  assert.equal(sync.success, true, JSON.stringify(sync))
  assert.equal((await f.order()).status, 'ON_HOLD')
  assert.equal(await f.allocations() > 0, true, 'allocated again, as an order imported on-hold is')
  assert.equal(await f.reserved(), 2)
})

test('[unpaid-release] an order with a shipment, or one a person allocated, is left alone', { skip }, async (t) => {
  const f = await fixture(t)
  await f.importedHeld()
  // A person allocated / processed it: the durable marker on the order (written by those actions; the activity log plays no part).
  await f.db.salesOrder.update({ where: { id: f.orderId }, data: { reservationKeptByOperatorAt: new Date() } })
  const out = await f.run(minutesAfterCreated(1000))
  assert.equal(out.released, 0)
  assert.equal(out.stillHeld.operatorDecision, 1, JSON.stringify(out))
  assert.equal(await f.reserved(), 2)
  // A person giving the reservation back revokes the decision (the marker is older than a release, so the order is a candidate again).
  await f.db.salesOrder.update({ where: { id: f.orderId }, data: { reservationKeptByOperatorAt: null } })
  assert.equal((await f.run(minutesAfterCreated(1000))).released, 1)
})

test('[unpaid-release] an order with a draft shipment is not a candidate', { skip }, async (t) => {
  const f = await fixture(t)
  await f.importedHeld()
  const alloc = await f.db.orderAllocation.findFirstOrThrow({ where: { orderId: f.orderId } })
  const existing = await f.db.shipment.count({ where: { orderId: f.orderId } })
  if (existing === 0) await f.db.shipment.create({ data: { orderId: f.orderId, warehouseId: alloc.warehouseId, status: 'PENDING' } })
  const out = await f.run(minutesAfterCreated(1000))
  assert.equal(out.scanned, 0, JSON.stringify(out))
  assert.equal(await f.reserved(), 2)
})

test('[unpaid-release] an order gone from the store (404 / 410) is counted as gone, keeps its reservation and is not a failure', { skip }, async (t) => {
  const f = await fixture(t)
  await f.importedHeld()
  for (const err of ['WC API error: 404 woocommerce_rest_shop_order_invalid_id: Invalid ID.', 'WC API error: 410 woocommerce_rest_shop_order_invalid_id: Gone']) {
    f.store.orderError = err
    const out = await f.run(minutesAfterCreated(1000))
    assert.equal(out.gone, 1, JSON.stringify(out))
    assert.equal(out.failed, 0)
    assert.equal(out.released, 0)
  }
  assert.equal(await f.reserved(), 2)
  assert.equal(await f.db.activityLog.count({ where: { entityId: f.orderId, action: 'wc_unpaid_order_gone_from_store' } }), 1, 'one warning per order, not one per run')
  f.store.orderError = 'WC API error: 404 rest_no_route: No route was found matching the URL and request method.'
  assert.equal((await f.run(minutesAfterCreated(1000))).failed, 1, 'a missing route is a failure, not a deleted order')
  assert.equal(await f.db.activityLog.count({ where: { entityId: f.orderId, action: 'wc_unpaid_order_gone_from_store' } }), 1)
  f.store.orderError = 'WC API error: 401 nope'
  assert.equal((await f.run(minutesAfterCreated(1000))).failed, 1, 'an auth error stays a failure')
})

test('[unpaid-release] a payment that lands between the read and the release is compensated: the order is reserved again at once', { skip }, async (t) => {
  const f = await fixture(t)
  await f.importedHeld()
  // First read: still pending (release). Second read, after the commit: the store now shows it processing.
  f.store.orderQueue.push(f.wcPayload(), f.wcPayload({ status: 'processing', paidAt: '2026-11-02T10:30:00', at: '2026-11-02T10:30:00' }))
  const out = await f.run(minutesAfterCreated(100))
  assert.equal(out.released, 1, JSON.stringify(out))
  assert.equal(out.compensated, 1)
  assert.equal(await f.allocations() > 0, true)
  assert.equal(await f.reserved(), 2, 'reserved again straight away')
})

test('[unpaid-release] switch on but the hold period unreadable is reported, and a stale cache older than 24 h releases nothing', { skip }, async (t) => {
  const f = await fixture(t)
  await f.importedHeld()
  f.store.settingFails = true
  const unknown = await f.run(minutesAfterCreated(1000))
  assert.equal(unknown.released, 0)
  assert.match(unknown.holdPeriodProblem ?? '', /never been read/)
  const t0 = minutesAfterCreated(0)
  await f.setSetting(CACHE, JSON.stringify({ minutes: 60, readAt: t0.toISOString() }))
  const expired = await f.rel.releaseExpiredUnpaidReservations(f.deps(new Date(t0.getTime() + 25 * 60 * 60_000)))
  assert.equal(expired.released, 0)
  assert.equal(expired.holdSource, 'expired-cache')
  assert.match(expired.holdPeriodProblem ?? '', /over 24 hours/)
  assert.equal(await f.reserved(), 2, 'nothing released on an expired cache')
  const within = await f.rel.releaseExpiredUnpaidReservations(f.deps(new Date(t0.getTime() + 20 * 60 * 60_000)))
  assert.equal(within.holdSource, 'stale-cache')
  assert.equal(within.holdPeriodProblem, null)
  assert.equal(within.released, 1, 'a cache under a day old is still trusted')
})

test('[unpaid-release] the release stamps the durable marker in its transaction and any allocation clears it; the audit entry plays no part', { skip }, async (t) => {
  const f = await fixture(t)
  await f.importedHeld()
  assert.equal((await f.order()).unpaidReservationReleasedAt, null)
  assert.equal((await f.run(minutesAfterCreated(100))).released, 1)
  assert.notEqual((await f.order()).unpaidReservationReleasedAt, null, 'stamped by the release')
  // The audit history is gone (retention): the marker alone drives the on-hold re-reservation.
  await f.db.activityLog.deleteMany({ where: { entityId: f.orderId, action: 'wc_unpaid_reservation_released' } })
  const onHold = f.wcPayload({ status: 'on-hold', at: '2026-11-02T12:00:00' })
  await f.deliver({ status: 'on-hold', at: '2026-11-02T12:00:00' })
  assert.equal((await f.statusMod.syncWcOrderStatus(onHold as never)).success, true)
  assert.equal(await f.reserved(), 2)
  assert.equal((await f.order()).unpaidReservationReleasedAt, null, 'cleared once reserved again')
})

test('[unpaid-release] the reallocation sweep retries a released on-hold order whose re-reservation failed; an on-hold order without the marker is left alone', { skip }, async (t) => {
  const f = await fixture(t)
  await f.importedHeld()
  assert.equal((await f.run(minutesAfterCreated(100))).released, 1)
  // On hold in IMS with no allocation and the marker still set (the status-sync re-reservation never happened or failed).
  await f.db.salesOrder.update({ where: { id: f.orderId }, data: { status: 'ON_HOLD' } })
  const { sweepUnallocatedProcessingOrders } = await import('@/lib/fulfillment/reallocation-sweep')
  await f.db.setting.deleteMany({ where: { key: 'reallocation_sweep_cursor' } })
  await sweepUnallocatedProcessingOrders()
  assert.equal(await f.allocations() > 0, true, 'reserved again by the sweep')
  assert.equal(await f.reserved(), 2)
  assert.equal((await f.order()).status, 'ON_HOLD', 'allocation does not un-hold it')
  assert.equal((await f.order()).unpaidReservationReleasedAt, null)
  // An operator hold (no marker) is not touched by the sweep.
  await f.db.orderAllocation.deleteMany({ where: { orderId: f.orderId } })
  await f.db.stockLevel.updateMany({ where: { productId: f.product.id }, data: { reservedQty: '0' } })
  await f.db.setting.deleteMany({ where: { key: 'reallocation_sweep_cursor' } })
  await sweepUnallocatedProcessingOrders()
  assert.equal(await f.allocations(), 0)
})

test('[unpaid-release] the marker writes never touch updatedAt: a person editing / deallocating a PUSHED unpaid order (switch OFF) leaves it unchanged for the push sweep', { skip }, async (t) => {
  const f = await fixture(t)
  await f.importedHeld()
  await f.setSetting(SWITCH, 'false')
  const user = await f.db.user.create({ data: { email: `ur-${randomUUID()}@example.test`, name: 'Operator', passwordHash: 'x' } })
  session.userId = user.id
  t.after(async () => { await f.db.activityLog.deleteMany({ where: { userId: user.id } }); await f.db.wmsOrderPushLink.deleteMany({ where: { orderId: f.orderId } }); await f.db.user.deleteMany({ where: { id: user.id } }) })
  const { updateAllocation, addAllocation, deallocateOrder, autoAllocateOrder } = await import('@/app/actions/allocation')
  // Pushed to the warehouse, and the push is newer than the order's last change: the sweep sees nothing to amend.
  await f.db.salesOrder.update({ where: { id: f.orderId }, data: { status: 'PROCESSING' } })
  await f.db.wmsOrderPushLink.create({ data: { orderId: f.orderId, connector: 'test-wms', externalOrderId: 'W1', state: 'SYNCED', pushedAt: new Date(Date.now() + 60_000) } })
  const stamp = async () => (await f.order()).updatedAt.getTime()
  const base = await stamp()
  const alloc = await f.db.orderAllocation.findFirstOrThrow({ where: { orderId: f.orderId } })
  assert.equal((await updateAllocation(alloc.id, alloc.warehouseId, 1)).success, true)
  assert.equal(await stamp(), base, 'updateAllocation left sales_orders.updatedAt alone')
  const line = await f.db.salesOrderLine.findFirstOrThrow({ where: { orderId: f.orderId } })
  assert.equal((await addAllocation(f.orderId, line.id, alloc.productId, alloc.warehouseId, 1)).success, true)
  assert.equal(await stamp(), base, 'addAllocation left sales_orders.updatedAt alone')
  assert.equal((await deallocateOrder(f.orderId)).success, true)
  assert.equal(await stamp(), base, 'deallocateOrder (no marker, no status change) left sales_orders.updatedAt alone')
  assert.equal((await f.order()).reservationKeptByOperatorAt, null, 'a pushed order is never marked: the release could not take it anyway')
  assert.equal(((await autoAllocateOrder(f.orderId)) as { success: boolean }).success, true)
  assert.equal((await f.order()).reservationKeptByOperatorAt, null)
  // The raw helpers themselves, set and cleared on a candidate-shaped order, never bump updatedAt either.
  const { clearReservationKeptByOperator, stampUnpaidReservationReleased, clearUnpaidReservationReleased } = await import('@/lib/domain/sales/unpaid-reservation-markers')
  const before = await stamp()
  await stampUnpaidReservationReleased(f.db, f.orderId)
  await clearUnpaidReservationReleased(f.db, f.orderId)
  await clearReservationKeptByOperator(f.db, f.orderId)
  assert.equal(await stamp(), before)
})

test('[unpaid-release] a person allocating an unpaid, storefront-linked, never-pushed order records the keep decision; the system (bypass) does not; a person deallocating revokes it', { skip }, async (t) => {
  const f = await fixture(t)
  await f.importedHeld()
  await f.setSetting(SWITCH, 'false')
  assert.equal((await f.order()).reservationKeptByOperatorAt, null, 'the import (bypass) records nothing')
  const user = await f.db.user.create({ data: { email: `ur-${randomUUID()}@example.test`, name: 'Operator', passwordHash: 'x' } })
  session.userId = user.id
  t.after(async () => { await f.db.activityLog.deleteMany({ where: { userId: user.id } }); await f.db.user.deleteMany({ where: { id: user.id } }) })
  const { deallocateOrder, autoAllocateOrder } = await import('@/app/actions/allocation')
  const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
  await autoAllocateOrder(f.orderId, { internalBypassToken: INTERNAL_ACTION_BYPASS })
  assert.equal((await f.order()).reservationKeptByOperatorAt, null, 'a bypass caller never records it')
  assert.equal(((await autoAllocateOrder(f.orderId)) as { success: boolean }).success, true)
  assert.notEqual((await f.order()).reservationKeptByOperatorAt, null, 'a person allocating records it')
  assert.equal((await deallocateOrder(f.orderId)).success, true)
  assert.equal((await f.order()).reservationKeptByOperatorAt, null, 'a person deallocating revokes it')
})

test('[hold evidence] only an unpaid bank-transfer order imported on hold is marked as held for its payment, and any change of status clears the mark', { skip }, async (t) => {
  const f = await fixture(t)
  f.store.order = f.wcPayload({ status: 'on-hold' })
  const id = await f.deliver({ status: 'on-hold' })
  const imported = await f.order()
  assert.deepEqual([imported.status, imported.holdAwaitsPaymentSince !== null], ['ON_HOLD', true])
  // A write that leaves the status alone keeps it; released and held again, it is gone.
  await f.db.salesOrder.update({ where: { id }, data: { status: 'ON_HOLD', paymentMethodTitle: 'x' } })
  assert.notEqual((await f.order()).holdAwaitsPaymentSince, null)
  await f.db.salesOrder.update({ where: { id }, data: { status: 'PENDING_PAYMENT' } })
  await f.db.salesOrder.update({ where: { id }, data: { status: 'ON_HOLD' } })
  assert.equal((await f.order()).holdAwaitsPaymentSince, null)

  const paid = await fixture(t)
  paid.store.order = paid.wcPayload({ status: 'on-hold', paidAt: CREATED })
  await paid.deliver({ status: 'on-hold', paidAt: CREATED })
  assert.equal((await paid.order()).holdAwaitsPaymentSince, null)
})
