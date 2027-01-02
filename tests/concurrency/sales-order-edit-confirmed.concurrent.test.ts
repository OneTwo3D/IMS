import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { loadEnv, uid } from './po-landed-fixtures'

/**
 * EDITING A CONFIRMED SALES ORDER, against a real database (owner ruling 2026-11-10: confirmed orders are editable after a WooCommerce-desync warning; after dispatch only addresses and notes).
 *
 *  1. A confirmed manual order is edited: lines and totals are recomputed by the create builder, the stock reservations are released and re-made (reservedQty == the allocation rows), the order keeps its identity and status, an audit
 *     entry and an activity entry are written, and the order's updatedAt moves.
 *  2. A Woo-linked order is refused without `acknowledgeShopDesync: true` (nothing is written; a truthy non-boolean does not count), and edited with it; a manual order needs no acknowledgement.
 *  3. An order with a posted invoice queues an update of it in the same transaction: with the producer-side hold ENFORCED nothing is queued (a shadow is recorded), without it a SALES_INVOICE_UPDATE row is PENDING and carries the
 *     new amounts. Nothing is sent either way (no outbound network in this tier).
 *  4. A dispatched order: its addresses and notes can be edited, its lines cannot; a partly shipped order counts as dispatched; a cancelled or delivered order refuses both.
 *  5. The edit is an amendment candidate of the warehouse push sweep (the order's updatedAt is newer than the link's push), and the candidate carries the NEW lines.
 *  6. The order lock: an edit waits for a holder of the order row lock and, after it, refuses because the order moved; edits racing the allocator leave reservedQty equal to the allocation rows.
 *  7. An edit that cannot re-reserve its stock, or cannot keep a paid order's total, changes nothing.
 * Mutations: skip the release (the line delete hits the allocation FK or the reservation doubles); skip the ack check; drop the updatedAt bump; queue the invoice update outside the transaction (arm 3 loses its atomicity).
 */

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const

let permissionsAsked: string[] = []
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async (permission: string) => {
      permissionsAsked.push(permission)
      return { user: { id: 'test-user', role: 'ADMIN' } }
    },
    requireInternalUser: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireRole: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireFreshPermission: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
const stockSyncs: string[][] = []
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async (ids: string[]) => { stockSyncs.push(ids) } } })
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })

// A waiting refund cannot reach this caller today (its own gate refuses any refunded order first), so the guard inside the allocator is driven by forcing its lookup.
let refundWaiting = false
mock.module('@/lib/domain/sales/refund-staging-pending', {
  namedExports: { findWaitingRefund: async () => (refundWaiting ? { id: 'forced' } : null), isWaitingRefund: () => false, WAITING_REFUND_WHERE: { id: 'no-refund-in-this-file' } },
})

type World = {
  tag: string
  warehouseId: string
  p1: { id: string; sku: string }
  p2: { id: string; sku: string }
  rateName: string
  orderIds: string[]
  settingKeys: string[]
  teardown: () => Promise<void>
}

async function seedWorld(stock = 20): Promise<World> {
  loadEnv()
  const { db } = await import('@/lib/db')
  const tag = uid()
  // The shared CI database may carry accounting settings an earlier file left (Xero switched on without its shipping account refuses every create). The world starts with none and puts them back at teardown; tests that need invoicing set their own.
  const leftover = await db.setting.findMany({ where: { OR: [{ key: { startsWith: 'xero_' } }, { key: 'plugin_xero_enabled' }] } })
  await db.setting.deleteMany({ where: { key: { in: leftover.map((r) => r.key) } } })
  await db.user.upsert({ where: { id: 'test-user' }, create: { id: 'test-user', email: 'test-user@example.invalid', name: 'test user', passwordHash: 'x' }, update: {} })
  const rate = await db.taxRate.create({ data: { name: `ZQEC Std 20 ${tag}`, rate: '0.2', usedFor: 'SALES', taxCategory: 'STANDARD', accountingTaxType: 'OUTPUT2', active: true }, select: { id: true } })
  // syncToStore so a shop-linked order can allocate from it; the only warehouse the orders name.
  const warehouse = await db.warehouse.create({ data: { code: `EC${tag.slice(0, 8)}`, name: `Edit confirmed ${tag}`, active: true, availableForSale: true, syncToStore: true }, select: { id: true } })
  const mk = async (k: string) => db.product.create({ data: { sku: `EC-${k}-${tag}`, name: `Edit confirmed ${k}`, type: 'SIMPLE', taxCategory: 'STANDARD', oversellAllowed: false }, select: { id: true, sku: true } })
  const p1 = await mk('P1')
  const p2 = await mk('P2')
  for (const p of [p1, p2]) await db.stockLevel.create({ data: { productId: p.id, warehouseId: warehouse.id, quantity: stock } })
  const world: World = {
    tag, warehouseId: warehouse.id, p1, p2, rateName: `ZQEC Std 20 ${tag}`, orderIds: [], settingKeys: [],
    teardown: async () => {
      const ids = world.orderIds
      await db.wmsOrderPushLink.deleteMany({ where: { orderId: { in: ids } } })
      await db.shoppingOrderLink.deleteMany({ where: { orderId: { in: ids } } })
      await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: ids } } })
      await db.shipment.deleteMany({ where: { orderId: { in: ids } } })
      await db.activityLog.deleteMany({ where: { entityId: { in: ids } } })
      await db.salesOrderLine.deleteMany({ where: { orderId: { in: ids } } })
      await db.salesOrder.deleteMany({ where: { id: { in: ids } } })
      await db.stockLevel.deleteMany({ where: { warehouseId: warehouse.id } })
      await db.product.deleteMany({ where: { id: { in: [p1.id, p2.id] } } })
      await db.warehouse.deleteMany({ where: { id: warehouse.id } })
      await db.taxRate.deleteMany({ where: { id: rate.id } })
      await db.setting.deleteMany({ where: { key: { in: [...world.settingKeys, ...leftover.map((r) => r.key)] } } })
      for (const r of leftover) await db.setting.create({ data: { key: r.key, value: r.value } })
      // The guard refuses a database holding users, so the acting user the mocked session names is removed again.
      await db.user.deleteMany({ where: { id: 'test-user' } })
    },
  }
  return world
}

type Line = { p: 'p1' | 'p2'; qty: number; price?: number }

function inputFor(w: World, lines: Line[], extra: Record<string, unknown> = {}) {
  return {
    customerName: 'Edit Confirmed Customer',
    customerEmail: 'ec@example.test',
    billingAddress: { line1: '1 Bill St', country: 'GB' },
    shippingAddress: { line1: '2 Ship St', country: 'GB' },
    currency: 'GBP',
    shipFromWarehouseId: w.warehouseId,
    taxRateName: w.rateName,
    taxRateValue: 0.2,
    pricesIncludeVat: false,
    shippingForeign: 5,
    notes: 'n',
    isDraft: false,
    lines: lines.map((l) => ({ productId: w[l.p].id, sku: w[l.p].sku, description: `Desc ${l.p}`, qty: l.qty, unitPriceForeign: l.price ?? 10 })),
    ...extra,
  }
}

async function versionOf(orderId: string): Promise<string> {
  const { db } = await import('@/lib/db')
  return (await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { updatedAt: true } })).updatedAt.toISOString()
}

async function createConfirmed(w: World, lines: Line[], extra: Record<string, unknown> = {}): Promise<string> {
  const { createSalesOrder } = await import('@/app/actions/sales')
  const r = await createSalesOrder(inputFor(w, lines, extra) as never)
  assert.equal(r.success, true, r.error)
  w.orderIds.push(r.order!.id)
  return r.order!.id
}

/** reservedQty per product at the warehouse, and the allocation rows per product: the two must always agree. */
async function reservation(w: World, orderId: string) {
  const { db } = await import('@/lib/db')
  const levels = await db.stockLevel.findMany({ where: { warehouseId: w.warehouseId, productId: { in: [w.p1.id, w.p2.id] } } })
  const reserved = Object.fromEntries(levels.map((l) => [l.productId === w.p1.id ? 'p1' : 'p2', Number(l.reservedQty)]))
  const allocs = await db.orderAllocation.findMany({ where: { orderId } })
  // reservedQty is the warehouse's, shared by every order of the world: this order's share is what the other orders' allocation rows do not account for.
  const others = await db.orderAllocation.findMany({ where: { orderId: { in: w.orderIds.filter((o) => o !== orderId) } } })
  for (const o of others) reserved[o.productId === w.p1.id ? 'p1' : 'p2'] -= Number(o.qty)
  const allocated: Record<string, number> = { p1: 0, p2: 0 }
  for (const a of allocs) allocated[a.productId === w.p1.id ? 'p1' : 'p2'] += Number(a.qty)
  return { reserved: { p1: reserved.p1 ?? 0, p2: reserved.p2 ?? 0 }, allocated, rows: allocs.length }
}

async function snapshot(orderId: string) {
  const { db } = await import('@/lib/db')
  const so = await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, include: { lines: { orderBy: { sku: 'asc' } } } })
  return JSON.stringify({ ...so, lines: so.lines.map((l) => ({ ...l, id: undefined })) })
}

/** What the Edit order form sends when Save is pressed and nothing was touched: the figures it opens with, read back from getSalesOrder (so-form.tsx). */
async function unchangedSave(orderId: string) {
  const { getSalesOrder } = await import('@/app/actions/sales')
  const { orderFormShipping } = await import('@/lib/domain/sales/order-form-shipping')
  const { db } = await import('@/lib/db')
  const so = (await getSalesOrder(orderId))!
  const named = so.taxRateName ? await db.taxRate.findFirst({ where: { name: so.taxRateName, active: true }, select: { rate: true } }) : null
  const input = {
    customerId: so.customerId || undefined,
    customerName: so.customerName ?? '',
    customerEmail: so.customerEmail || undefined,
    billingAddress: so.billingAddress ?? undefined,
    shippingAddress: so.shippingAddress ?? undefined,
    currency: so.currency,
    shipFromWarehouseId: so.shipFromWarehouseId || undefined,
    salesRep: so.salesRep || undefined,
    notes: so.notes || undefined,
    internalNotes: so.internalNotes || undefined,
    shippingService: so.shippingService || undefined,
    shippingForeign: orderFormShipping(so),
    taxRateName: named ? so.taxRateName! : undefined,
    taxRateValue: named ? Number(named.rate) : 0,
    shippingRateFromProducts: false,
    pricesIncludeVat: so.amountsIncludeVat,
    fees: [],
    orderDiscountForeign: so.discountAmount,
    orderDiscountStr: so.discountStr ?? undefined,
    isDraft: false,
    lines: so.lines.map((l) => ({ orderLineId: l.id, productId: l.productId ?? '', sku: l.sku, description: l.description, qty: l.qty, unitPriceForeign: l.unitPriceForeign, discountStr: l.discountStr ?? undefined, discountAmount: l.discountAmount, taxRateId: null })),
  }
  return { input, version: so.updatedAt }
}

/** Every stored figure of the order and its lines, and the reservation rows themselves (ids included: a released and re-made reservation is a change). */
async function moneyAndStock(orderId: string) {
  const { db } = await import('@/lib/db')
  const so = await db.salesOrder.findUniqueOrThrow({
    where: { id: orderId },
    select: {
      status: true, currency: true, fxRateToBase: true, taxRateName: true, taxRatePercent: true, pricesIncludeVat: true, salesRep: true, shipFromWarehouseId: true,
      subtotalForeign: true, subtotalBase: true, shippingForeign: true, shippingBase: true, taxForeign: true, taxBase: true, totalForeign: true, totalBase: true, discountAmount: true, discountStr: true, storeCreditForeign: true,
      lines: { orderBy: { sku: 'asc' }, select: { id: true, productId: true, qty: true, unitPriceForeign: true, unitPriceBase: true, discountAmount: true, discountStr: true, taxRateId: true, taxForeign: true, taxBase: true, totalForeign: true, totalBase: true } },
      allocations: { orderBy: { id: 'asc' }, select: { id: true, lineId: true, productId: true, warehouseId: true, qty: true } },
      shipments: { orderBy: { id: 'asc' }, select: { id: true, status: true } },
    },
  })
  return JSON.stringify(so)
}

test('an unchanged save of a confirmed order changes nothing in its money or its reservations (prices incl. VAT, discounts, shipping)', SKIP, async (t) => {
  const w = await seedWorld()
  t.after(() => w.teardown())
  const { updateSalesOrder } = await import('@/app/actions/sales')
  const base = inputFor(w, [{ p: 'p1', qty: 3, price: 9.99 }, { p: 'p2', qty: 1, price: 7 }], { pricesIncludeVat: true, shippingForeign: 4.95, orderDiscountForeign: 1.11, orderDiscountStr: '1.11' })
  const id = await createConfirmed(w, [], { ...base, lines: base.lines.map((l, i) => (i === 0 ? { ...l, discountStr: '10%', discountAmount: 2.997 } : l)) })
  const before = await moneyAndStock(id)

  const { input, version } = await unchangedSave(id)
  const saved = await updateSalesOrder(id, input as never, version)
  assert.equal(saved.success, true, saved.error)
  assert.equal(await moneyAndStock(id), before)
})

test('an unchanged save of a paid WooCommerce order keeps the shop\'s own VAT, four-decimal shipping, display flag, reservations and draft shipment; a change of quantity re-prices and re-reserves', SKIP, async (t) => {
  const w = await seedWorld()
  t.after(() => w.teardown())
  const { updateSalesOrder } = await import('@/app/actions/sales')
  const { db } = await import('@/lib/db')
  const id = await createConfirmed(w, [{ p: 'p1', qty: 2 }])
  await db.shoppingOrderLink.create({ data: { orderId: id, connector: 'woocommerce', externalOrderId: `ecu-${w.tag}` } })
  // The figures as a shop sends them: VAT rounded by the shop (not net x rate), shipping with four decimals, the display flag on though the stored amounts are net.
  const line = await db.salesOrderLine.findFirstOrThrow({ where: { orderId: id }, select: { id: true } })
  await db.salesOrderLine.update({ where: { id: line.id }, data: { unitPriceForeign: '8.333333', unitPriceBase: '8.333333', totalForeign: '16.6667', totalBase: '16.6667', taxForeign: '3.34', taxBase: '3.34' } })
  await db.salesOrder.update({ where: { id }, data: { pricesIncludeVat: true, subtotalForeign: '16.6667', subtotalBase: '16.6667', shippingForeign: '4.1667', shippingBase: '4.1667', taxForeign: '4.17', taxBase: '4.17', totalForeign: '25.0034', totalBase: '25.0034', paidAt: new Date() } })
  const allocation = await db.orderAllocation.findFirstOrThrow({ where: { orderId: id }, select: { warehouseId: true } })
  await db.shipment.create({ data: { orderId: id, warehouseId: allocation.warehouseId, status: 'PENDING' } })
  const before = await moneyAndStock(id)

  const { input, version } = await unchangedSave(id)
  assert.equal(input.shippingForeign, 4.1667)
  const saved = await updateSalesOrder(id, { ...input, notes: 'Leave at the side door' } as never, version, { acknowledgeShopDesync: true })
  assert.equal(saved.success, true, saved.error)
  assert.equal(await moneyAndStock(id), before)
  assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id }, select: { notes: true } })).notes, 'Leave at the side door')

  await db.shipment.deleteMany({ where: { orderId: id } })
  await db.salesOrder.update({ where: { id }, data: { paidAt: null } })
  const again = await unchangedSave(id)
  const changed = await updateSalesOrder(id, { ...again.input, lines: again.input.lines.map((l) => ({ ...l, qty: 3 })) } as never, again.version, { acknowledgeShopDesync: true })
  assert.equal(changed.success, true, changed.error)
  const after = await db.salesOrder.findUniqueOrThrow({ where: { id }, select: { subtotalForeign: true, pricesIncludeVat: true } })
  assert.equal(Number(after.subtotalForeign), 25)
  assert.equal(after.pricesIncludeVat, true, 'the shop\'s display flag is left')
  assert.deepEqual((await reservation(w, id)).reserved, { p1: 3, p2: 0 })
})

test('a confirmed order is edited: lines and totals recomputed, stock released and re-reserved, audit and activity written, identity and status kept', SKIP, async (t) => {
  const w = await seedWorld()
  t.after(() => w.teardown())
  const { updateSalesOrder } = await import('@/app/actions/sales')
  const { db } = await import('@/lib/db')
  const id = await createConfirmed(w, [{ p: 'p1', qty: 2 }])
  const before = await db.salesOrder.findUniqueOrThrow({ where: { id }, select: { status: true, orderNumber: true, totalForeign: true, updatedAt: true } })
  assert.equal(before.status, 'ALLOCATED')
  assert.deepEqual((await reservation(w, id)).reserved, { p1: 2, p2: 0 })

  permissionsAsked = []
  const edited = await updateSalesOrder(id, inputFor(w, [{ p: 'p1', qty: 1 }, { p: 'p2', qty: 3, price: 4 }]) as never, await versionOf(id))
  assert.equal(edited.success, true, edited.error)
  assert.ok(permissionsAsked.includes('sales.create') && permissionsAsked.includes('sales.process'), 'a confirmed edit needs the permission to allocate as well')

  const after = await db.salesOrder.findUniqueOrThrow({ where: { id }, include: { lines: true } })
  assert.equal(after.orderNumber, before.orderNumber, 'the order number is kept')
  assert.equal(after.status, 'ALLOCATED', 'the order is re-reserved, so it is ALLOCATED again')
  assert.equal(after.lines.length, 2)
  // net 1*10 + 3*4 + 5 shipping = 27, VAT 20% = 5.4, total 32.4: recomputed by the same builder create uses.
  assert.equal(Number(after.subtotalForeign), 22)
  assert.equal(Number(after.shippingForeign), 5)
  assert.equal(Number(after.totalForeign), 32.4)
  assert.ok(after.updatedAt > before.updatedAt, 'updatedAt moved: the order is an amendment candidate')
  assert.equal(after.editedInImsAt, null, 'a manual order is not marked edited-in-IMS (no shop copy to protect)')

  const r = await reservation(w, id)
  assert.deepEqual(r.reserved, { p1: 1, p2: 3 }, 'the old reservation was released and the new one made')
  assert.deepEqual(r.allocated, { p1: 1, p2: 3 }, 'reservedQty equals the allocation rows')

  const audit = await db.activityLog.findMany({ where: { entityId: id, action: 'confirmed_order_edited' } })
  assert.equal(audit.length, 1, 'one audit entry')
  assert.equal(audit[0].tag, 'audit')
  assert.equal(audit[0].userId, 'test-user')
  assert.equal(Number((audit[0].metadata as { previousTotalForeign: number }).previousTotalForeign), Number(before.totalForeign))
  assert.equal((await db.activityLog.count({ where: { entityId: id, action: 'updated' } })), 1, 'and one activity row')
  // Nothing outbound was produced (no accounting is configured in this world).
  assert.equal(await db.accountingSyncLog.count({ where: { referenceId: id } }), 0)
})

test('the desync acknowledgement: a Woo-linked order is refused without it and writes nothing; a manual order needs none', SKIP, async (t) => {
  const w = await seedWorld()
  t.after(() => w.teardown())
  const { updateSalesOrder } = await import('@/app/actions/sales')
  const { db } = await import('@/lib/db')
  const manual = await createConfirmed(w, [{ p: 'p1', qty: 1 }])
  const linked = await createConfirmed(w, [{ p: 'p1', qty: 1 }])
  await db.shoppingOrderLink.create({ data: { orderId: linked, connector: 'woocommerce', externalOrderId: `ec-${w.tag}` } })

  const before = await snapshot(linked)
  const reservationBefore = await reservation(w, linked)
  for (const [label, options] of [['absent', undefined], ['false', { acknowledgeShopDesync: false }], ['truthy string', { acknowledgeShopDesync: 'true' as unknown as boolean }], ['empty options', {}]] as const) {
    const refused = await updateSalesOrder(linked, inputFor(w, [{ p: 'p2', qty: 2 }]) as never, await versionOf(linked), options)
    assert.equal(refused.success, false, label)
    assert.match(String(refused.error), /WooCommerce keeps the original/, label)
    assert.equal(await snapshot(linked), before, `${label}: nothing was written`)
    assert.deepEqual(await reservation(w, linked), reservationBefore, `${label}: the reservation is untouched`)
  }

  const ok = await updateSalesOrder(linked, inputFor(w, [{ p: 'p2', qty: 2 }]) as never, await versionOf(linked), { acknowledgeShopDesync: true })
  assert.equal(ok.success, true, ok.error)
  const row = await db.salesOrder.findUniqueOrThrow({ where: { id: linked }, include: { lines: true } })
  assert.equal(row.lines[0].sku, w.p2.sku)
  assert.notEqual(row.editedInImsAt, null, 'a shop order edited in IMS is marked, so a later shop delivery does not overwrite the edit')
  const audit = await db.activityLog.findFirstOrThrow({ where: { entityId: linked, action: 'confirmed_order_edited' } })
  assert.equal((audit.metadata as { shopDesyncAcknowledged: boolean }).shopDesyncAcknowledged, true)

  const manualOk = await updateSalesOrder(manual, inputFor(w, [{ p: 'p2', qty: 1 }]) as never, await versionOf(manual))
  assert.equal(manualOk.success, true, manualOk.error)
  assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: manual }, select: { editedInImsAt: true } })).editedInImsAt, null)
})

async function enableXeroInvoicing(w: World) {
  const { db } = await import('@/lib/db')
  const settings: Array<[string, string]> = [['plugin_xero_enabled', 'true'], ['xero_sync_enabled', 'true'], ['xero_sync_sales_invoice', 'submitted'], ['xero_sales_account', '200'], ['xero_shipping_account', '260']]
  for (const [key, value] of settings) {
    await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
    w.settingKeys.push(key)
  }
}

test('a posted invoice: the edit queues an update of it in the same transaction; under the producer-side hold nothing is queued; nothing is sent', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(async () => { delete process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS; await w.teardown() })
  const { updateSalesOrder } = await import('@/app/actions/sales')
  const { db } = await import('@/lib/db')
  await enableXeroInvoicing(w)

  // A confirmed order whose invoice has posted (the column the Xero poster writes). Created BEFORE the accounting switches are read by the create path, so the create queued nothing we have to clean.
  const id = await createConfirmed(w, [{ p: 'p1', qty: 2 }])
  await db.accountingSyncLog.deleteMany({ where: { referenceId: id } })
  await db.salesOrder.update({ where: { id }, data: { accountingInvoiceId: `XERO-${w.tag}`, accountingInvoiceConnector: 'xero', invoiceNumber: `INV-${w.tag}`, invoicedAt: new Date('2026-09-30T00:00:00Z') } })

  // HELD: the producer-side hold is enforced and no grant is given, so the update is recorded as a shadow and nothing is on the queue.
  process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS = 'xero'
  const held = await updateSalesOrder(id, inputFor(w, [{ p: 'p1', qty: 3 }]) as never, await versionOf(id))
  assert.equal(held.success, true, held.error)
  const heldRows = await db.accountingSyncLog.findMany({ where: { referenceId: id, type: 'SALES_INVOICE_UPDATE' } })
  assert.ok(heldRows.every((r) => r.status === 'CANCELLED' && /held on this installation/.test(String(r.errorMessage))), 'held: only a shadow record exists (CANCELLED, "Not sent by IMS"); no row is PENDING or claimable')
  assert.equal(await db.accountingSyncLog.count({ where: { referenceId: id, status: { in: ['PENDING', 'PROCESSING'] } } }), 0, 'held: nothing is queued')
  const shadow = await db.activityLog.findFirst({ where: { entityId: id, action: 'sales_invoice_update_shadowed' } })
  assert.ok(shadow, 'held: the helper recorded that the hold shadowed the update')
  // 3 x 10 + 5 shipping = 35 net, +20% VAT = 42: the edit itself committed.
  assert.equal(Number((await db.salesOrder.findUniqueOrThrow({ where: { id }, select: { totalForeign: true } })).totalForeign), 42)

  // NOT HELD (legacy: the hold is not enforced for the destination): the update is queued PENDING in the edit's transaction, carrying the new amounts.
  delete process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS
  const live = await updateSalesOrder(id, inputFor(w, [{ p: 'p1', qty: 4 }]) as never, await versionOf(id))
  assert.equal(live.success, true, live.error)
  const rows = await db.accountingSyncLog.findMany({ where: { referenceId: id, type: 'SALES_INVOICE_UPDATE', status: 'PENDING' } })
  assert.equal(rows.length, 1, 'one update is queued')
  assert.equal(rows[0].status, 'PENDING', 'queued, not sent (the drain is a separate process and the tier has no network)')
  const payload = rows[0].payload as { accountingInvoiceId: string; lines: Array<{ quantity: number }> }
  assert.equal(payload.accountingInvoiceId, `XERO-${w.tag}`)
  assert.equal(payload.lines[0].quantity, 4)
})

test('sales_order_discount_tax_apportion_enabled ON: a mixed-rate order with a discount queues its invoice with the discount split by tax code and reconciles; OFF queues the single header-rate line', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  const { db } = await import('@/lib/db')
  const KEY = 'sales_order_discount_tax_apportion_enabled'
  const extraRates: string[] = []
  t.after(async () => { await db.setting.deleteMany({ where: { key: KEY } }); await db.taxRate.deleteMany({ where: { id: { in: extraRates } } }); await w.teardown() })
  await enableXeroInvoicing(w)
  for (const [key, value] of [['xero_discount_account', '270']] as const) { await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } }); w.settingKeys.push(key) }
  // Country-bound, so only the lines that name them use them: as GENERAL rates the lower ones would take the line the resolver prices.
  const mkRate = async (name: string, rate: string, code: string) => { const r = await db.taxRate.create({ data: { name: `${name} ${w.tag}`, rate, usedFor: 'SALES', countryCode: 'ZZ', taxCategory: 'STANDARD', accountingTaxType: code, active: true }, select: { id: true } }); extraRates.push(r.id); return r.id }
  const five = await mkRate('ZQEC Red 5', '0.05', 'ADRED5')
  const zero = await mkRate('ZQEC Zero', '0', 'ADZERO')
  const { createSalesOrder } = await import('@/app/actions/sales')
  const input = (extra: Record<string, unknown>) => inputFor(w, [{ p: 'p1', qty: 1, price: 100 }, { p: 'p2', qty: 1, price: 100 }, { p: 'p1', qty: 1, price: 100 }], { orderDiscountForeign: 60, ...extra })
  const withRates = (i: ReturnType<typeof inputFor>) => ({ ...i, lines: i.lines.map((l, idx) => ({ ...l, taxRateId: [undefined, five, zero][idx] })) })
  const payloadOf = async (id: string) => (await db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: id, type: 'SALES_INVOICE' } })).payload as { discountAmount: number; discountTaxType: string; discountParts?: Array<{ amount: number; taxType: string }> }

  const off = await createSalesOrder(withRates(input({})) as never)
  assert.equal(off.success, true, off.error)
  w.orderIds.push(off.order!.id)
  const offPayload = await payloadOf(off.order!.id)
  assert.equal(offPayload.discountParts, undefined, 'switch off: the payload carries no parts')
  assert.equal(offPayload.discountAmount, 60)

  await db.setting.upsert({ where: { key: KEY }, create: { key: KEY, value: 'true' }, update: { value: 'true' } })
  const on = await createSalesOrder(withRates(input({})) as never)
  assert.equal(on.success, true, `the order reconciles with its parts: ${on.error}`)
  w.orderIds.push(on.order!.id)
  const payload = await payloadOf(on.order!.id)
  assert.equal(payload.discountAmount, 60)
  assert.deepEqual(payload.discountParts!.map((p) => [p.taxType, p.amount]), [['OUTPUT2', 20], ['ADRED5', 20], ['ADZERO', 20]])
  // The invoice payload ITSELF, asserted directly for a split order: each part names the rate its code was read from (the binding a credit note later prices by), the lines carry the same codes and rate ids,
  // and the parts add up to the one discount the document carries (the header fields stay the order default's, as the single-line treatment would send them).
  const standardId = (await db.taxRate.findFirstOrThrow({ where: { name: w.rateName }, select: { id: true } })).id
  const full = payload as unknown as { discountParts: Array<Record<string, unknown>>; lines: Array<Record<string, unknown>> }
  assert.deepEqual(full.discountParts, [
    { amount: 20, taxType: 'OUTPUT2', taxRateId: standardId, taxRateBasis: 'sales_line' },
    { amount: 20, taxType: 'ADRED5', taxRateId: five, taxRateBasis: 'sales_line' },
    { amount: 20, taxType: 'ADZERO', taxRateId: zero, taxRateBasis: 'sales_line' },
  ])
  assert.deepEqual(full.lines.map((l) => [l.taxType, l.taxRateId, l.unitAmount]), [['OUTPUT2', standardId, 100], ['ADRED5', five, 100], ['ADZERO', zero, 100]])
  assert.equal(full.discountParts.reduce((sum, p) => sum + Number(p.amount), 0), payload.discountAmount, 'the parts add up to the discount')
  const stored = await db.salesOrder.findUniqueOrThrow({ where: { id: on.order!.id }, select: { taxForeign: true, discountTaxSplit: true } })
  assert.equal(Number(stored.taxForeign), 25 + 1 - 5, 'lines 20 + 5 + 0, shipping 1, less 4 + 1 + 0 of discount VAT')
  assert.equal((stored.discountTaxSplit as unknown[]).length, 3)
})

/**
 * A discounted order with a line that has NO tax rate (an EXEMPT product: no rate is configured for its category) priced with the per-rate split on. The no-rate line's group of the split is posted
 * on the order default rate's code; `orderRateName` names that rate (created by the caller, or none).
 */
async function noRateWorld(w: World, t: { after: (fn: () => Promise<void>) => void }) {
  const { db } = await import('@/lib/db')
  const KEY = 'sales_order_discount_tax_apportion_enabled'
  const extraRates: string[] = []
  const exempt = await db.product.create({ data: { sku: `EC-EXM-${w.tag}`, name: 'Edit confirmed exempt', type: 'SIMPLE', taxCategory: 'EXEMPT', oversellAllowed: false }, select: { id: true, sku: true } })
  await db.stockLevel.create({ data: { productId: exempt.id, warehouseId: w.warehouseId, quantity: 20 } })
  t.after(async () => {
    await db.setting.deleteMany({ where: { key: KEY } })
    await db.orderAllocation.deleteMany({ where: { orderId: { in: w.orderIds } } })
    await w.teardown()
    await db.product.deleteMany({ where: { id: exempt.id } })
    await db.taxRate.deleteMany({ where: { id: { in: extraRates } } })
  })
  await enableXeroInvoicing(w)
  for (const [key, value] of [['xero_discount_account', '270']] as const) { await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } }); w.settingKeys.push(key) }
  await db.setting.upsert({ where: { key: KEY }, create: { key: KEY, value: 'true' }, update: { value: 'true' } })
  const input = (orderRateName: string, isDraft: boolean) => ({
    ...inputFor(w, [{ p: 'p1', qty: 1, price: 100 }], { taxRateName: orderRateName, taxRateValue: 0, shippingForeign: 0, orderDiscountForeign: 20, isDraft }),
    lines: [
      { productId: w.p1.id, sku: w.p1.sku, description: 'Standard', qty: 1, unitPriceForeign: 100 },
      { productId: exempt.id, sku: exempt.sku, description: 'Exempt', qty: 1, unitPriceForeign: 100 },
    ],
  })
  return { db, exempt, extraRates, input }
}

// [mutation: the save and finalise refusal (discountSplitTaxCodeRefusalFor) removed, and the backstop in queueSalesInvoiceForOrder with it]
test('sales_order_discount_tax_apportion_enabled ON: a discounted order whose no-rate line has NO tax code (no order default rate) is refused live and at FINALISATION, not left for the sync processor; the draft saves', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  const { db, exempt, input } = await noRateWorld(w, t)
  const { createSalesOrder, updateSalesOrderStatus } = await import('@/app/actions/sales')
  const missing = `ZQEC No such rate ${w.tag}`

  // LIVE: refused at the save, nothing written, nothing queued.
  const before = await db.salesOrder.count()
  const live = await createSalesOrder(input(missing, false) as never)
  assert.equal(live.success, false)
  assert.match(live.error ?? '', /the lines with no tax rate \(0%\) have no accounting tax code/)
  assert.match(live.error ?? '', /and try again\. A draft can still be saved\.$/, 'the live-save ending')
  assert.equal(await db.salesOrder.count(), before, 'nothing was written')

  // DRAFT: saves, the no-rate line carries no rate and the split has its group.
  const draft = await createSalesOrder(input(missing, true) as never)
  assert.equal(draft.success, true, draft.error)
  const id = draft.order!.id
  w.orderIds.push(id)
  const stored = await db.salesOrder.findUniqueOrThrow({ where: { id }, select: { discountTaxSplit: true, lines: { select: { productId: true, taxRateId: true } } } })
  assert.equal(stored.lines.find((l) => l.productId === exempt.id)!.taxRateId, null)
  assert.ok((stored.discountTaxSplit as Array<{ taxRateId: string | null }>).some((e) => e.taxRateId === null))

  // FINALISED: refused with the reason, the order is still the draft it was, nothing is queued and nothing is allocated.
  const finalised = await updateSalesOrderStatus(id, 'PROCESSING')
  assert.equal(finalised.success, false, 'without the refusal the invoice is queued here and refused later by the sync processor')
  // The EXACT finalisation wording: the backstop in the invoice build (checked next, and carrying "It was not queued ...") would also say "no accounting tax code", so a bare match passes with the finalisation guard removed.
  const { discountSplitTaxCodeRefusal } = await import('@/lib/domain/sales/discount-tax-split')
  const group = { taxRateId: null, accountingTaxType: null, reverseCharge: false, rate: 0, netForeign: 10, taxForeign: 0, netBase: 10, taxBase: 0 }
  assert.equal(finalised.error, discountSplitTaxCodeRefusal([group], { orderDefaultTaxType: null, reverseChargeSalesTaxType: '' }, 'finalise'))
  assert.match(finalised.error ?? '', /then finalise it again\.$/)
  assert.doesNotMatch(finalised.error ?? '', /It was not queued/, 'the finalisation guard answered, not the invoice build')
  assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id }, select: { status: true } })).status, 'DRAFT')
  assert.equal(await db.accountingSyncLog.count({ where: { referenceId: id } }), 0, 'no invoice was queued')
  assert.equal(await db.orderAllocation.count({ where: { orderId: id } }), 0)
})

test('sales_order_discount_tax_apportion_enabled ON: a no-rate line that DOES resolve through the order default rate at finalisation finalises, and the queued invoice passes salesDocumentTaxTypeRefusal', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  const { db, exempt, extraRates, input } = await noRateWorld(w, t)
  const { createSalesOrder, updateSalesOrderStatus } = await import('@/app/actions/sales')
  const { salesDocumentTaxTypeRefusal } = await import('@/lib/domain/accounting/sales-document-tax-types')
  // The order's default rate is a 0% rate with a code, INACTIVE when the draft is saved (so the exempt line resolves to no rate) and active when it is finalised: the check reads the rates as the invoice does, then.
  const noVat = await db.taxRate.create({ data: { name: `ZQEC No VAT ${w.tag}`, rate: '0', usedFor: 'SALES', taxCategory: 'ZERO', accountingTaxType: 'ADNOVAT', active: false }, select: { id: true } })
  extraRates.push(noVat.id)
  const draft = await createSalesOrder(input(`ZQEC No VAT ${w.tag}`, true) as never)
  assert.equal(draft.success, true, draft.error)
  const id = draft.order!.id
  w.orderIds.push(id)
  const lines = await db.salesOrderLine.findMany({ where: { orderId: id }, select: { productId: true, taxRateId: true } })
  assert.equal(lines.find((l) => l.productId === exempt.id)!.taxRateId, null, 'the exempt line was saved with no rate')

  await db.taxRate.update({ where: { id: noVat.id }, data: { active: true } })
  const finalised = await updateSalesOrderStatus(id, 'PROCESSING')
  assert.equal(finalised.success, true, finalised.error)
  const row = await db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: id, type: 'SALES_INVOICE' } })
  const payload = row.payload as { invoiceNumber?: string; discountAmount: number; discountParts?: Array<{ amount: number; taxType?: string }>; lines: Array<{ taxType?: string }> }
  assert.deepEqual(payload.discountParts!.map((p) => [p.taxType, p.amount]).sort(), [['ADNOVAT', 10], ['OUTPUT2', 10]], 'the no-rate group is posted on the order default code')
  assert.deepEqual(payload.lines.map((l) => l.taxType).sort(), ['ADNOVAT', 'OUTPUT2'])
  assert.equal(salesDocumentTaxTypeRefusal('Sales invoice', payload as never), null, 'the sync processor would accept it')
})

// [mutation: the code refresh removed from the finalisation check / from the invoice build; the sync-off skip removed]
test('sales_order_discount_tax_apportion_enabled ON: a draft saved while its rate had NO accounting tax code finalises once the rate is mapped, without a re-save (codes are read from the rates at finalisation); refused with the finalisation wording until then; nothing is refused while accounting sync is off', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  const { db, extraRates } = await noRateWorld(w, t)
  const { createSalesOrder, updateSalesOrderStatus } = await import('@/app/actions/sales')
  const { salesDocumentTaxTypeRefusal } = await import('@/lib/domain/accounting/sales-document-tax-types')
  const { discountSplitTaxCodeRefusal } = await import('@/lib/domain/sales/discount-tax-split')
  // The order's only line carries a rate that nobody has mapped yet, and the order default rate does not resolve (so no code to fall back on).
  const unmapped = await db.taxRate.create({ data: { name: `ZQEC Unmapped ${w.tag}`, rate: '0.2', usedFor: 'SALES', taxCategory: 'STANDARD', accountingTaxType: null, active: true }, select: { id: true } })
  extraRates.push(unmapped.id)
  const draftInput = () => ({
    ...inputFor(w, [{ p: 'p1', qty: 1, price: 100 }], { taxRateName: `ZQEC No such rate ${w.tag}`, taxRateValue: 0.2, shippingForeign: 0, orderDiscountForeign: 20, isDraft: true }),
    lines: [{ productId: w.p1.id, sku: w.p1.sku, description: 'Standard', qty: 1, unitPriceForeign: 100, taxRateId: unmapped.id }],
  })
  const saved = async () => {
    const draft = await createSalesOrder(draftInput() as never)
    assert.equal(draft.success, true, draft.error)
    w.orderIds.push(draft.order!.id)
    return draft.order!.id
  }
  const id = await saved()
  const stored = await db.salesOrder.findUniqueOrThrow({ where: { id }, select: { discountTaxSplit: true } })
  assert.deepEqual((stored.discountTaxSplit as Array<{ taxRateId: string | null; accountingTaxType: string | null }>).map((e) => [e.taxRateId, e.accountingTaxType]), [[unmapped.id, null]], 'the snapshot holds no code')

  // Unmapped: refused at finalisation with the finalisation wording (the finalisation guard, not the invoice build's backstop).
  const refused = await updateSalesOrderStatus(id, 'PROCESSING')
  assert.equal(refused.success, false)
  const entry = { taxRateId: unmapped.id, accountingTaxType: null, reverseCharge: false, rate: 0.2, netForeign: 20, taxForeign: 4, netBase: 20, taxBase: 4 }
  assert.equal(refused.error, discountSplitTaxCodeRefusal([entry], { orderDefaultTaxType: null, reverseChargeSalesTaxType: '' }, 'finalise'))
  assert.match(refused.error ?? '', /the lines at 20% have no accounting tax code/)
  assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id }, select: { status: true } })).status, 'DRAFT')

  // Accounting sync OFF (R-LOW-1): no invoice is queued, so there is nothing to refuse; another draft of the same shape finalises.
  const otherId = await saved()
  // The switch goes back to the value it HAD (not a hard-coded 'true'), and also when the finalisation throws.
  const priorSync = await db.setting.findUnique({ where: { key: 'xero_sync_enabled' }, select: { value: true } })
  let syncOff: Awaited<ReturnType<typeof updateSalesOrderStatus>>
  try {
    await db.setting.upsert({ where: { key: 'xero_sync_enabled' }, create: { key: 'xero_sync_enabled', value: 'false' }, update: { value: 'false' } })
    syncOff = await updateSalesOrderStatus(otherId, 'PROCESSING')
  } finally {
    if (priorSync) await db.setting.update({ where: { key: 'xero_sync_enabled' }, data: { value: priorSync.value } })
    else await db.setting.deleteMany({ where: { key: 'xero_sync_enabled' } })
  }
  assert.equal((await db.setting.findUnique({ where: { key: 'xero_sync_enabled' }, select: { value: true } }))?.value, priorSync?.value, 'the switch is back to its prior value')
  assert.equal(syncOff.success, true, syncOff.error)
  assert.equal(await db.accountingSyncLog.count({ where: { referenceId: otherId } }), 0, 'nothing was queued while sync was off')

  // The operator maps the rate; the SAME draft (not re-saved) now finalises, and the invoice posts the discount on the mapped code.
  await db.taxRate.update({ where: { id: unmapped.id }, data: { accountingTaxType: 'ZQMAPPED' } })
  const unchanged = await db.salesOrder.findUniqueOrThrow({ where: { id }, select: { discountTaxSplit: true } })
  assert.equal((unchanged.discountTaxSplit as Array<{ accountingTaxType: string | null }>)[0]!.accountingTaxType, null, 'the draft was not re-saved: its stored snapshot still holds no code')
  const finalised = await updateSalesOrderStatus(id, 'PROCESSING')
  assert.equal(finalised.success, true, finalised.error)
  const row = await db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: id, type: 'SALES_INVOICE' } })
  const payload = row.payload as { discountParts?: Array<{ amount: number; taxType?: string }>; lines: Array<{ taxType?: string }> }
  assert.deepEqual(payload.discountParts!.map((p) => [p.taxType, p.amount]), [['ZQMAPPED', 20]], 'the discount part is on the code the rate has now')
  assert.deepEqual(payload.lines.map((l) => l.taxType), ['ZQMAPPED'])
  assert.equal(salesDocumentTaxTypeRefusal('Sales invoice', payload as never), null, 'the sync processor would accept it')
})

// [mutation: the isNoTaxType check removed]
test('sales_order_discount_tax_apportion_enabled ON: a group whose rate carries the explicit NONE code is refused like an unmapped one', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  const { db, extraRates } = await noRateWorld(w, t)
  const { createSalesOrder } = await import('@/app/actions/sales')
  const none = await db.taxRate.create({ data: { name: `ZQEC None ${w.tag}`, rate: '0', usedFor: 'SALES', taxCategory: 'ZERO', accountingTaxType: 'NONE', active: true }, select: { id: true } })
  extraRates.push(none.id)
  const live = await createSalesOrder({
    ...inputFor(w, [{ p: 'p1', qty: 1, price: 100 }], { taxRateName: `ZQEC No such rate ${w.tag}`, taxRateValue: 0, shippingForeign: 0, orderDiscountForeign: 20, isDraft: false }),
    lines: [{ productId: w.p1.id, sku: w.p1.sku, description: 'Standard', qty: 1, unitPriceForeign: 100, taxRateId: none.id }],
  } as never)
  assert.equal(live.success, false)
  assert.match(live.error ?? '', /the lines at 0% have no accounting tax code/)
})

test('an invoice that is queued but not posted refuses the edit and writes nothing', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  const { updateSalesOrder } = await import('@/app/actions/sales')
  const { db } = await import('@/lib/db')
  const id = await createConfirmed(w, [{ p: 'p1', qty: 1 }])
  await db.accountingSyncLog.create({ data: { type: 'SALES_INVOICE', referenceType: 'SalesOrder', referenceId: id, connector: 'xero', status: 'PENDING', payload: {} } as never })
  const before = await snapshot(id)
  const refused = await updateSalesOrder(id, inputFor(w, [{ p: 'p1', qty: 2 }]) as never, await versionOf(id))
  assert.equal(refused.success, false)
  assert.match(String(refused.error), /queued for the accounting system but has not been posted yet/)
  assert.equal(await snapshot(id), before)
})

test('dispatched: addresses and notes can be edited, lines cannot; partly shipped counts as dispatched; cancelled and delivered refuse both', SKIP, async (t) => {
  const w = await seedWorld()
  t.after(() => w.teardown())
  const { updateSalesOrder, updateSalesOrderAddressesAndNotes } = await import('@/app/actions/sales')
  const { db } = await import('@/lib/db')

  const shipped = await createConfirmed(w, [{ p: 'p1', qty: 1 }])
  await db.shipment.create({ data: { orderId: shipped, warehouseId: w.warehouseId, status: 'SHIPPED' } })
  await db.salesOrder.update({ where: { id: shipped }, data: { status: 'SHIPPED' } })
  const reservationBefore = await reservation(w, shipped)
  const linesBefore = JSON.stringify((await db.salesOrderLine.findMany({ where: { orderId: shipped }, orderBy: { id: 'asc' } })))

  const lineEdit = await updateSalesOrder(shipped, inputFor(w, [{ p: 'p1', qty: 5 }]) as never, await versionOf(shipped))
  assert.equal(lineEdit.success, false)
  assert.match(String(lineEdit.error), /dispatched, so its lines can no longer be edited/)

  const addr = await updateSalesOrderAddressesAndNotes(shipped, { billingAddress: { line1: '9 New Bill Rd', country: 'GB' }, shippingAddress: { line1: '9 New Ship Rd', country: 'GB' }, notes: 'left with neighbour', internalNotes: 'check' }, await versionOf(shipped))
  assert.equal(addr.success, true, addr.error)
  const row = await db.salesOrder.findUniqueOrThrow({ where: { id: shipped } })
  assert.deepEqual(row.shippingAddress, { line1: '9 New Ship Rd', country: 'GB' })
  assert.equal(row.notes, 'left with neighbour')
  assert.equal(JSON.stringify((await db.salesOrderLine.findMany({ where: { orderId: shipped }, orderBy: { id: 'asc' } }))), linesBefore, 'the lines are untouched')
  assert.deepEqual(await reservation(w, shipped), reservationBefore, 'stock is untouched')
  assert.equal(await db.activityLog.count({ where: { entityId: shipped, action: 'order_addresses_edited', tag: 'audit' } }), 1, 'audited')

  // Partly shipped: not SHIPPED yet, but a shipment has left.
  const partly = await createConfirmed(w, [{ p: 'p1', qty: 1 }, { p: 'p2', qty: 1 }])
  await db.shipment.create({ data: { orderId: partly, warehouseId: w.warehouseId, status: 'SHIPPED' } })
  await db.salesOrder.update({ where: { id: partly }, data: { status: 'PICKING' } })
  const partlyLines = await updateSalesOrder(partly, inputFor(w, [{ p: 'p1', qty: 3 }]) as never, await versionOf(partly))
  assert.equal(partlyLines.success, false)
  assert.match(String(partlyLines.error), /dispatched/)
  assert.equal((await updateSalesOrderAddressesAndNotes(partly, { shippingAddress: { line1: 'x', country: 'GB' } }, await versionOf(partly))).success, true)

  // Cancelled and delivered: both refuse, with their own reason.
  for (const [status, reason] of [['CANCELLED', /cancelled/], ['DELIVERED', /closed/]] as const) {
    const id = await createConfirmed(w, [{ p: 'p1', qty: 1 }])
    await db.salesOrder.update({ where: { id }, data: { status } })
    const before = await snapshot(id)
    const lines = await updateSalesOrder(id, inputFor(w, [{ p: 'p1', qty: 2 }]) as never, await versionOf(id))
    assert.equal(lines.success, false, status)
    assert.match(String(lines.error), reason, status)
    const addrs = await updateSalesOrderAddressesAndNotes(id, { shippingAddress: { line1: 'y', country: 'GB' } }, await versionOf(id))
    assert.equal(addrs.success, false, status)
    assert.match(String(addrs.error), reason, status)
    assert.equal(await snapshot(id), before, `${status}: nothing was written`)
  }
})

/** The warehouse's answer to the amend gate, supplied without a network: the real gate reads the link and asks the connector; here only the connector's answer is replaced. */
async function warehouseAnswers(t: { after: (fn: () => void) => void }, answer: { amendable: true } | { amendable: false; status: string } | 'throw'): Promise<unknown[][]> {
  const gate = await import('@/lib/domain/sales/order-edit-wms-gate')
  const real = gate.orderEditWmsGateDeps.current
  const asked: unknown[][] = []
  gate.orderEditWmsGateDeps.current = { ...real, probe: async (...args) => { asked.push(args); if (answer === 'throw') throw new Error('warehouse unreachable'); return answer } }
  t.after(() => { gate.orderEditWmsGateDeps.current = real })
  return asked
}

test('the edited order is a warehouse amendment candidate carrying the new lines; the edit writes no warehouse comment', SKIP, async (t) => {
  const w = await seedWorld()
  t.after(() => w.teardown())
  await warehouseAnswers(t, { amendable: true })
  const { updateSalesOrder } = await import('@/app/actions/sales')
  const { db } = await import('@/lib/db')
  const { createPrismaWmsOrderPushPort, buildPushInput } = await import('@/lib/domain/wms/order-push-sweep')
  const id = await createConfirmed(w, [{ p: 'p1', qty: 2 }])
  // Pushed to the warehouse after the order was last touched: not due.
  await db.wmsOrderPushLink.create({ data: { orderId: id, connector: 'mintsoft', state: 'SYNCED', externalOrderId: `MS-${w.tag}`, pushedAt: new Date(Date.now() + 1000) } as never })
  const port = createPrismaWmsOrderPushPort()
  const dueBefore = (await port.updatableLinks('mintsoft', 500)).filter((l) => l.order.id === id)
  assert.equal(dueBefore.length, 0, 'nothing changed since the push')

  await new Promise((resolve) => setTimeout(resolve, 1200))
  const edited = await updateSalesOrder(id, inputFor(w, [{ p: 'p2', qty: 5 }]) as never, await versionOf(id))
  assert.equal(edited.success, true, edited.error)
  const due = (await port.updatableLinks('mintsoft', 500)).filter((l) => l.order.id === id)
  assert.equal(due.length, 1, 'the edit makes the order an amendment candidate (status PROCESSING/ALLOCATED, updatedAt after the push)')
  const input = buildPushInput({ ...due[0].order } as never, '301')
  const skus = JSON.stringify(input)
  assert.ok(skus.includes(w.p2.sku) && !skus.includes(w.p1.sku), 'the amendment is built from the new lines')
})

test('the order lock: an edit waits for a holder of the order row lock and then refuses because the order moved; edits racing the allocator keep reservedQty equal to the allocation rows', SKIP, async (t) => {
  const w = await seedWorld()
  t.after(() => w.teardown())
  const { updateSalesOrder } = await import('@/app/actions/sales')
  const { autoAllocateOrder } = await import('@/app/actions/allocation')
  const { lockSalesOrder } = await import('@/lib/domain/sales/allocation-service')
  const { db } = await import('@/lib/db')

  // (a) the holder keeps the lock, changes the order (notes), and only then releases it.
  const id = await createConfirmed(w, [{ p: 'p1', qty: 2 }])
  const version = await versionOf(id)
  let editSettledWhileHeld = false
  let editPromise: Promise<{ success: boolean; error?: string }> | null = null
  await db.$transaction(async (tx) => {
    await lockSalesOrder(tx, id)
    editPromise = updateSalesOrder(id, inputFor(w, [{ p: 'p1', qty: 3 }]) as never, version).then((r) => { editSettledWhileHeld = true; return r })
    await new Promise((resolve) => setTimeout(resolve, 700))
    assert.equal(editSettledWhileHeld, false, 'the edit is parked on the order lock')
    await tx.salesOrder.update({ where: { id }, data: { notes: 'changed by the holder' } })
  })
  const stale = await editPromise!
  assert.equal(stale.success, false)
  assert.match(String(stale.error), /changed by someone else/)
  assert.deepEqual((await reservation(w, id)).reserved, { p1: 2, p2: 0 }, 'the refused edit left the reservation alone')

  // (b) edits racing the allocator, each round. Whatever order they interleave in, the reservation equals the rows and the order holds exactly its lines' quantity.
  const race = await createConfirmed(w, [{ p: 'p1', qty: 1 }])
  for (let round = 1; round <= 6; round += 1) {
    const qty = round
    const [edit] = await Promise.all([
      updateSalesOrder(race, inputFor(w, [{ p: round % 2 ? 'p1' : 'p2', qty }]) as never, await versionOf(race)),
      autoAllocateOrder(race),
      autoAllocateOrder(race),
    ])
    // The edit may lose its version race to nothing here (the allocator does not bump updatedAt when it changes nothing); if it did lose, the next round still starts from a consistent order.
    assert.ok(edit.success || /changed by someone else/.test(String(edit.error)), edit.error)
    const r = await reservation(w, race)
    assert.deepEqual(r.reserved, r.allocated, `round ${round}: reservedQty equals the allocation rows`)
    const lines = await db.salesOrderLine.findMany({ where: { orderId: race } })
    assert.equal(lines.reduce((a, l) => a + Number(l.qty), 0), r.allocated.p1 + r.allocated.p2, `round ${round}: every line is reserved in full`)
  }
})

test('an edit that cannot re-reserve its stock changes nothing; a paid order keeps its total', SKIP, async (t) => {
  const w = await seedWorld(3)
  t.after(() => w.teardown())
  const { updateSalesOrder } = await import('@/app/actions/sales')
  const { db } = await import('@/lib/db')
  const id = await createConfirmed(w, [{ p: 'p1', qty: 2 }])
  const before = await snapshot(id)
  const reservationBefore = await reservation(w, id)
  const tooMany = await updateSalesOrder(id, inputFor(w, [{ p: 'p1', qty: 50 }]) as never, await versionOf(id))
  // p1 is not oversellable: 50 cannot be reserved from 3, so the re-reservation fails and the whole edit (the release, the new lines) is rolled back.
  assert.equal(tooMany.success, false)
  assert.match(String(tooMany.error), /nothing was changed/)
  assert.equal(await snapshot(id), before, 'nothing was written')
  assert.deepEqual(await reservation(w, id), reservationBefore, 'the reservation is back as it was')

  const paid = await createConfirmed(w, [{ p: 'p1', qty: 1 }])
  await db.salesOrder.update({ where: { id: paid }, data: { paidAt: new Date(), unregisteredPaidAt: new Date() } })
  const paidBefore = await snapshot(paid)
  const dearer = await updateSalesOrder(paid, inputFor(w, [{ p: 'p1', qty: 1, price: 99 }]) as never, await versionOf(paid))
  assert.equal(dearer.success, false)
  assert.match(String(dearer.error), /leave its total/)
  assert.equal(await snapshot(paid), paidBefore)
  // Same total, different lines: allowed (a swap at the same price).
  const swap = await updateSalesOrder(paid, inputFor(w, [{ p: 'p2', qty: 1 }]) as never, await versionOf(paid))
  assert.equal(swap.success, true, swap.error)
})


// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// CODEX ROUND 1 (PR 975): Woo line identity, the invoice update, the warehouse gate.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------

test('a Woo order keeps the storefront line id of every line the edit continues; only a line added in IMS has none; a later storefront refund of a removed line is quarantined, one of a kept line is linked', SKIP, async (t) => {
  const w = await seedWorld()
  t.after(() => w.teardown())
  const { updateSalesOrder } = await import('@/app/actions/sales')
  const { syncWcRefund } = await import('@/lib/connectors/woocommerce/sync/refund-sync')
  const { db } = await import('@/lib/db')
  const id = await createConfirmed(w, [{ p: 'p1', qty: 3 }, { p: 'p2', qty: 2 }])
  await db.shoppingOrderLink.create({ data: { orderId: id, connector: 'woocommerce', externalOrderId: `${900000 + Math.floor(Math.random() * 99999)}` } })
  const saved = await db.salesOrderLine.findMany({ where: { orderId: id } })
  const l1 = saved.find((l) => l.productId === w.p1.id)!
  const l2 = saved.find((l) => l.productId === w.p2.id)!
  const woo1 = 710000 + Math.floor(Math.random() * 9999)
  await db.salesOrderLine.update({ where: { id: l1.id }, data: { externalLineItemId: woo1 } })
  await db.salesOrderLine.update({ where: { id: l2.id }, data: { externalLineItemId: woo1 + 1 } })
  const link = await db.shoppingOrderLink.findFirstOrThrow({ where: { orderId: id } })

  // The edit changes p1's quantity and REMOVES p2.
  const lineA = { ...inputFor(w, [{ p: 'p1', qty: 4 }]).lines[0], orderLineId: l1.id }
  const edited = await updateSalesOrder(id, { ...inputFor(w, [{ p: 'p1', qty: 4 }]), lines: [lineA] } as never, await versionOf(id), { acknowledgeShopDesync: true })
  assert.equal(edited.success, true, edited.error)
  const after = await db.salesOrderLine.findMany({ where: { orderId: id } })
  assert.equal(after.length, 1)
  assert.equal(after[0].id, l1.id, 'the continued line keeps its row')
  assert.equal(after[0].externalLineItemId, woo1, 'and its storefront line item id')
  assert.equal(Number(after[0].qty), 4, 'with the edited quantity')

  // A line added by the edit has no storefront id; a line without an orderLineId continues the saved line of its product (the id is not lost because a client omitted it).
  const added = await updateSalesOrder(id, inputFor(w, [{ p: 'p1', qty: 5 }, { p: 'p2', qty: 1 }]) as never, await versionOf(id), { acknowledgeShopDesync: true })
  assert.equal(added.success, true, added.error)
  const after2 = await db.salesOrderLine.findMany({ where: { orderId: id } })
  assert.equal(after2.find((l) => l.productId === w.p1.id)!.externalLineItemId, woo1, 'id kept without a client-supplied orderLineId')
  assert.equal(after2.find((l) => l.productId === w.p2.id)!.externalLineItemId, null, 'a line added in IMS has no storefront id (the removed line\'s id is not reused)')
  assert.equal(after2.find((l) => l.productId === w.p2.id)!.id === l2.id, false)

  // LATER STOREFRONT REFUNDS, through the same per-refund path syncRefundsForOrder runs. The stock and the refund rows are the evidence of "no mis-match, no double cost reversal".
  const stockBefore = JSON.stringify(await db.stockLevel.findMany({ where: { warehouseId: w.warehouseId }, orderBy: { productId: 'asc' } }))
  const refundLine = (orderItemId: number, name: string) => ({ id: orderItemId + 1000, name, product_id: 1, variation_id: 0, quantity: -1, tax_class: '', subtotal: '-10.00', subtotal_tax: '-2.00', total: '-10.00', total_tax: '-2.00', taxes: [], meta_data: [{ id: 1, key: '_refunded_item_id', value: String(orderItemId) }], sku: '', price: 10 })
  const wcRefund = (refundId: number, lineItems: unknown[]) => ({ id: refundId, date_created: '2026-11-17T00:00:00', date_created_gmt: '2026-11-17T00:00:00', amount: '12.00', reason: 'r', refunded_by: 1, refunded_payment: true, meta_data: [], line_items: lineItems }) as never
  const created: unknown[][] = []
  const fakeCreate = (async (...args: unknown[]) => { created.push(args); return { success: true } }) as never

  const removedRefundId = 810000 + Math.floor(Math.random() * 9999)
  const removed = await syncWcRefund(Number(link.externalOrderId), wcRefund(removedRefundId, [refundLine(woo1 + 1, 'Desc p2')]), { createRefund: fakeCreate })
  assert.equal(removed.outcome, 'quarantined-refusal', 'a refund of a line the edit removed is not written unlinked')
  assert.match(String(removed.error), /no longer has because it was edited in IMS/)
  assert.equal(created.length, 0, 'no refund was created, so no stock return and no cost reversal can be booked (let alone twice)')
  assert.equal(await db.salesOrderRefund.count({ where: { orderId: id } }), 0)
  assert.equal(JSON.stringify(await db.stockLevel.findMany({ where: { warehouseId: w.warehouseId }, orderBy: { productId: 'asc' } })), stockBefore, 'stock untouched')
  // Delivered again, it is the same answer (a quarantined park is not re-opened, nothing is written twice).
  const again = await syncWcRefund(Number(link.externalOrderId), wcRefund(removedRefundId, [refundLine(woo1 + 1, 'Desc p2')]), { createRefund: fakeCreate })
  assert.notEqual(again.outcome, 'applied')
  assert.equal(created.length, 0)

  const keptRefundId = removedRefundId + 1
  const kept = await syncWcRefund(Number(link.externalOrderId), wcRefund(keptRefundId, [refundLine(woo1, 'Desc p1')]), { createRefund: fakeCreate })
  assert.notEqual(kept.outcome, 'quarantined-refusal', String(kept.error))
  assert.equal(created.length, 1, 'a refund of a continued line is written')
  const [, lines] = created[0] as [string, Array<{ lineId?: string; productId: string | null; qty: number }>]
  assert.equal(lines[0].lineId, l1.id, 'linked to the continued line')
  assert.equal(lines[0].productId, w.p1.id, 'with its product, so the stock return and the cost reversal are made once, for the right goods')
  await db.shoppingSyncLog.deleteMany({ where: { entityId: id } })
})

test('an invoice update that cannot be queued (the posted invoice belongs to another connector than the active one) refuses the edit and rolls everything back', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  const { updateSalesOrder } = await import('@/app/actions/sales')
  const { db } = await import('@/lib/db')
  await enableXeroInvoicing(w)
  const id = await createConfirmed(w, [{ p: 'p1', qty: 2 }])
  await db.accountingSyncLog.deleteMany({ where: { referenceId: id } })
  // The invoice was posted by ANOTHER accounting connector: the update helper declines without asking the queue, which used to commit the edit with the invoice left at the old lines.
  await db.salesOrder.update({ where: { id }, data: { accountingInvoiceId: `OTHER-${w.tag}`, accountingInvoiceConnector: 'retired-ledger', invoiceNumber: `INV-${w.tag}`, invoicedAt: new Date('2026-09-30T00:00:00Z') } })
  const before = await snapshot(id)
  const reservationBefore = await reservation(w, id)
  const refused = await updateSalesOrder(id, inputFor(w, [{ p: 'p1', qty: 3 }]) as never, await versionOf(id))
  assert.equal(refused.success, false, 'the edit does not report success')
  assert.match(String(refused.error), /out of step with its total, so nothing was changed/)
  assert.match(String(refused.error), /not attempted/)
  assert.equal(await snapshot(id), before, 'the order, its lines and its totals are as they were')
  assert.deepEqual(await reservation(w, id), reservationBefore, 'the reservation is as it was')
  assert.equal(await db.accountingSyncLog.count({ where: { referenceId: id, type: 'SALES_INVOICE_UPDATE' } }), 0)
  assert.equal(await db.activityLog.count({ where: { entityId: id, action: 'confirmed_order_edited' } }), 0, 'no audit entry for an edit that did not happen')
})

test('the warehouse gate: an order pushed to the warehouse is edited only while the warehouse order is amendable; past NEW or unknown refuses lines and addresses, and writes nothing', SKIP, async (t) => {
  const w = await seedWorld()
  t.after(() => w.teardown())
  const { updateSalesOrder, updateSalesOrderAddressesAndNotes } = await import('@/app/actions/sales')
  const { db } = await import('@/lib/db')
  const id = await createConfirmed(w, [{ p: 'p1', qty: 2 }])
  await db.wmsOrderPushLink.create({ data: { orderId: id, connector: 'mintsoft', state: 'SYNCED', externalOrderId: `MS-${w.tag}`, pushedAt: new Date() } as never })
  const before = await snapshot(id)
  const reservationBefore = await reservation(w, id)

  for (const [label, answer] of [['past NEW', { amendable: false, status: 'NOT_NEW' }], ['unreadable', 'throw']] as const) {
    const asked = await warehouseAnswers(t, answer as never)
    const lines = await updateSalesOrder(id, inputFor(w, [{ p: 'p1', qty: 5 }]) as never, await versionOf(id))
    assert.equal(lines.success, false, label)
    assert.match(String(lines.error), /^AMENDMENT_NOT_APPLIED:/, label)
    const addr = await updateSalesOrderAddressesAndNotes(id, { shippingAddress: { line1: 'x', country: 'GB' }, notes: 'late' }, await versionOf(id))
    assert.equal(addr.success, false, label)
    assert.match(String(addr.error), /^AMENDMENT_NOT_APPLIED:/, label)
    assert.deepEqual(asked.map((a) => a.slice(0, 2)), [['mintsoft', `MS-${w.tag}`], ['mintsoft', `MS-${w.tag}`]], `${label}: the warehouse was asked about its order`)
    assert.equal(await snapshot(id), before, `${label}: nothing was written`)
    assert.deepEqual(await reservation(w, id), reservationBefore, `${label}: the reservation is untouched`)
  }

  // Amendable: the edit goes through.
  await warehouseAnswers(t, { amendable: true })
  const ok = await updateSalesOrder(id, inputFor(w, [{ p: 'p1', qty: 5 }]) as never, await versionOf(id))
  assert.equal(ok.success, true, ok.error)
  assert.equal((await updateSalesOrderAddressesAndNotes(id, { notes: 'on time' }, await versionOf(id))).success, true)

  // A dispatched order is not amended by the warehouse: its address edit does not ask the gate (and is allowed even though the warehouse is past NEW).
  const shipped = await createConfirmed(w, [{ p: 'p2', qty: 1 }])
  await db.wmsOrderPushLink.create({ data: { orderId: shipped, connector: 'mintsoft', state: 'SYNCED', externalOrderId: `MS2-${w.tag}`, pushedAt: new Date() } as never })
  await db.shipment.create({ data: { orderId: shipped, warehouseId: w.warehouseId, status: 'SHIPPED' } })
  await db.salesOrder.update({ where: { id: shipped }, data: { status: 'SHIPPED' } })
  const asked = await warehouseAnswers(t, { amendable: false, status: 'NOT_NEW' })
  const addr = await updateSalesOrderAddressesAndNotes(shipped, { shippingAddress: { line1: 'after dispatch', country: 'GB' } }, await versionOf(shipped))
  assert.equal(addr.success, true, addr.error)
  assert.equal(asked.length, 0)
})


test('storefront stock sync after an edit covers the product the edit REMOVED (its released reservation), not only the re-reserved ones', SKIP, async (t) => {
  const w = await seedWorld()
  t.after(() => w.teardown())
  const { updateSalesOrder } = await import('@/app/actions/sales')
  const id = await createConfirmed(w, [{ p: 'p1', qty: 2 }, { p: 'p2', qty: 1 }])
  stockSyncs.length = 0
  // p1 is removed; only p2 stays.
  const edited = await updateSalesOrder(id, inputFor(w, [{ p: 'p2', qty: 1 }]) as never, await versionOf(id))
  assert.equal(edited.success, true, edited.error)
  const synced = new Set(stockSyncs.flat())
  assert.ok(synced.has(w.p1.id), 'the removed product\'s freed stock is queued for the storefront')
  assert.ok(synced.has(w.p2.id), 'and the kept product')
})

test('WooCommerce drift stays visible after an IMS line edit: the edit itself raises nothing, a later WooCommerce change does; an address-only edit hides nothing', SKIP, async (t) => {
  const w = await seedWorld()
  t.after(async () => { const { db: d } = await import('@/lib/db'); await d.shoppingSyncLog.deleteMany({ where: { entityId: { in: w.orderIds } } }); await w.teardown() })
  const { updateSalesOrder, updateSalesOrderAddressesAndNotes } = await import('@/app/actions/sales')
  const { surfaceWcOrderEditDrift, wcOrderEditDriftWhere } = await import('@/lib/connectors/woocommerce/sync/order-edit-drift')
  const { db } = await import('@/lib/db')
  const wooOf = (n: number) => 6_000_000 + n
  const mk = async (n: number) => {
    const id = await createConfirmed(w, [{ p: 'p1', qty: 3 }, { p: 'p2', qty: 2 }])
    await db.shoppingOrderLink.create({ data: { orderId: id, connector: 'woocommerce', externalOrderId: `${wooOf(n) + Math.floor(Math.random() * 1e6)}` } })
    const lines = await db.salesOrderLine.findMany({ where: { orderId: id } })
    for (const l of lines) await db.salesOrderLine.update({ where: { id: l.id }, data: { externalLineItemId: (l.productId === w.p1.id ? 100 : 200) + n } })
    return { id, l1: 100 + n, l2: 200 + n, sku1: w.p1.sku, sku2: w.p2.sku, lines }
  }
  // Each delivery is one step newer than the last (an open row is fenced by the store's modification time).
  let tick = 0
  const payload = (o: { l1: number; l2: number; sku1: string; sku2: string }, q1: number, q2: number, total: string) => ({
    id: 1, total, date_modified_gmt: new Date(Date.UTC(2026, 10, 16, 10, 0, ++tick)).toISOString().slice(0, 19), line_items: [{ id: o.l1, quantity: q1, sku: o.sku1 }, { id: o.l2, quantity: q2, sku: o.sku2 }],
  }) as never
  const rows = (id: string) => db.shoppingSyncLog.count({ where: { ...wcOrderEditDriftWhere(), entityId: id } })
  const totalBefore = async (id: string) => Number((await db.salesOrder.findUniqueOrThrow({ where: { id }, select: { totalForeign: true } })).totalForeign).toFixed(2)

  // LINE EDIT: p1 3 -> 5, p2 removed.
  const a = await mk(1)
  const origTotal = await totalBefore(a.id)
  const lineA = { ...inputFor(w, [{ p: 'p1', qty: 5 }]).lines[0], orderLineId: a.lines.find((l) => l.productId === w.p1.id)!.id }
  const ed = await updateSalesOrder(a.id, { ...inputFor(w, [{ p: 'p1', qty: 5 }]), lines: [lineA] } as never, await versionOf(a.id), { acknowledgeShopDesync: true })
  assert.equal(ed.success, true, ed.error)
  // The store still holds its ORIGINAL order: that is the IMS edit, not a store change, so no row.
  await surfaceWcOrderEditDrift(a.id, payload(a, 3, 2, origTotal))
  assert.equal(await rows(a.id), 0, 'the IMS edit alone raises nothing')
  // The store then changes a line: raised, although the order is marked as edited in IMS.
  await surfaceWcOrderEditDrift(a.id, payload(a, 4, 2, origTotal))
  assert.equal(await rows(a.id), 1, 'a WooCommerce-side quantity change after the IMS edit is reported')
  // And the store changes back: the row clears.
  await surfaceWcOrderEditDrift(a.id, payload(a, 3, 2, origTotal))
  assert.equal(await rows(a.id), 0)
  // A second IMS edit keeps the FIRST baseline (the store never saw either edit).
  const lineA2 = { ...inputFor(w, [{ p: 'p1', qty: 6 }]).lines[0], orderLineId: a.lines.find((l) => l.productId === w.p1.id)!.id }
  assert.equal((await updateSalesOrder(a.id, { ...inputFor(w, [{ p: 'p1', qty: 6 }]), lines: [lineA2] } as never, await versionOf(a.id), { acknowledgeShopDesync: true })).success, true)
  await surfaceWcOrderEditDrift(a.id, payload(a, 3, 2, origTotal))
  assert.equal(await rows(a.id), 0, 'still the original baseline after a second edit')
  await surfaceWcOrderEditDrift(a.id, payload(a, 3, 1, origTotal))
  assert.equal(await rows(a.id), 1, 'a removed WooCommerce line is reported')

  // ADDRESS-ONLY EDIT: marks the order but takes no baseline, so the lines are compared as always.
  const b = await mk(2)
  const addr = await updateSalesOrderAddressesAndNotes(b.id, { shippingAddress: { line1: 'new', country: 'GB' } }, await versionOf(b.id), { acknowledgeShopDesync: true })
  assert.equal(addr.success, true, addr.error)
  assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: b.id }, select: { wcLineBaseline: true } })).wcLineBaseline, null, 'an address edit takes no baseline')
  await surfaceWcOrderEditDrift(b.id, payload(b, 3, 2, await totalBefore(b.id)))
  assert.equal(await rows(b.id), 0)
  await surfaceWcOrderEditDrift(b.id, payload(b, 9, 2, await totalBefore(b.id)))
  assert.equal(await rows(b.id), 1, 'a WooCommerce line change after an address-only IMS edit is reported')
})


test('an order cannot be moved off, or onto, a customer that is a member, spared or held-back record of an OPEN person erasure; after the request is cancelled the move works', SKIP, async (t) => {
  const w = await seedWorld()
  const { updateSalesOrder } = await import('@/app/actions/sales')
  const { db } = await import('@/lib/db')
  const a = await db.customer.create({ data: { firstName: 'Erasure', lastName: `Member ${w.tag}`, email: `member-${w.tag}@example.invalid` }, select: { id: true } })
  const b = await db.customer.create({ data: { firstName: 'Other', lastName: `Person ${w.tag}`, email: `other-${w.tag}@example.invalid` }, select: { id: true } })
  const held = await db.customer.create({ data: { firstName: 'Held', lastName: `Back ${w.tag}`, email: `held-${w.tag}@example.invalid` }, select: { id: true } })
  let requestId = ''
  t.after(async () => {
    await w.teardown()
    if (requestId) await db.customerClusterErasure.deleteMany({ where: { id: requestId } })
    await db.customer.deleteMany({ where: { id: { in: [a.id, b.id, held.id] } } })
  })
  const id = await createConfirmed(w, [{ p: 'p1', qty: 1 }], { customerId: a.id })
  const request = await db.customerClusterErasure.create({ data: { requestedCustomerId: a.id, memberIds: [a.id], memberIdentityKeys: { [`heldEmail:${held.id}`]: 'x' } } })
  requestId = request.id
  const before = await snapshot(id)
  const off = await updateSalesOrder(id, inputFor(w, [{ p: 'p1', qty: 1 }], { customerId: b.id }) as never, await versionOf(id))
  assert.equal(off.success, false)
  assert.match(String(off.error), /part of an open person erasure request/)
  assert.equal(await snapshot(id), before, 'nothing changed')
  // a record HELD BACK is the new customer: refused too
  await db.customerClusterErasure.update({ where: { id: requestId }, data: { memberIds: [b.id] } })
  const onto = await updateSalesOrder(id, inputFor(w, [{ p: 'p1', qty: 1 }], { customerId: held.id }) as never, await versionOf(id))
  assert.equal(onto.success, false)
  assert.match(String(onto.error), /part of an open person erasure request/)
  // an edit that keeps the customer is not affected
  await db.customerClusterErasure.update({ where: { id: requestId }, data: { memberIds: [a.id] } })
  const same = await updateSalesOrder(id, inputFor(w, [{ p: 'p1', qty: 2 }], { customerId: a.id }) as never, await versionOf(id))
  assert.equal(same.success, true, same.error)
  // closed request: the move works
  await db.customerClusterErasure.update({ where: { id: requestId }, data: { status: 'CANCELLED', cancelledAt: new Date(), cancelledByUserId: 'test-user' } })
  const moved = await updateSalesOrder(id, inputFor(w, [{ p: 'p1', qty: 2 }], { customerId: b.id }) as never, await versionOf(id))
  assert.equal(moved.success, true, moved.error)
  assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id }, select: { customerId: true } })).customerId, b.id)
})

test('the email of an order of a member, spared or held-back record of an OPEN person erasure cannot be edited; the other fields can; after the request is cancelled the email changes', SKIP, async (t) => {
  const w = await seedWorld()
  const { updateSalesOrder } = await import('@/app/actions/sales')
  const { db } = await import('@/lib/db')
  const held = await db.customer.create({ data: { firstName: 'Held', lastName: `Mail ${w.tag}`, email: `held-mail-${w.tag}@example.invalid` }, select: { id: true } })
  const member = await db.customer.create({ data: { firstName: 'Member', lastName: `Mail ${w.tag}`, email: `member-mail-${w.tag}@example.invalid` }, select: { id: true } })
  let requestId = ''
  t.after(async () => {
    await w.teardown()
    if (requestId) await db.customerClusterErasure.deleteMany({ where: { id: requestId } })
    await db.customer.deleteMany({ where: { id: { in: [held.id, member.id] } } })
  })
  const id = await createConfirmed(w, [{ p: 'p1', qty: 1 }], { customerId: held.id, customerEmail: `guest-${w.tag}@example.invalid` })
  const request = await db.customerClusterErasure.create({ data: { requestedCustomerId: member.id, memberIds: [member.id], memberIdentityKeys: { [`heldEmail:${held.id}`]: 'x' } } })
  requestId = request.id
  const before = await snapshot(id)
  const refused = await updateSalesOrder(id, inputFor(w, [{ p: 'p1', qty: 1 }], { customerId: held.id, customerEmail: `moved-${w.tag}@example.invalid` }) as never, await versionOf(id))
  assert.equal(refused.success, false)
  assert.match(String(refused.error), /email address of this order cannot be changed/)
  assert.equal(await snapshot(id), before, 'nothing changed')
  // the same email in other capitals / with spaces is not a change; other fields still save
  const same = await updateSalesOrder(id, inputFor(w, [{ p: 'p1', qty: 2 }], { customerId: held.id, customerEmail: ` GUEST-${w.tag}@example.invalid ` }) as never, await versionOf(id))
  assert.equal(same.success, true, same.error)
  await db.customerClusterErasure.update({ where: { id: requestId }, data: { status: 'CANCELLED', cancelledAt: new Date(), cancelledByUserId: 'test-user' } })
  const moved = await updateSalesOrder(id, inputFor(w, [{ p: 'p1', qty: 2 }], { customerId: held.id, customerEmail: `moved-${w.tag}@example.invalid` }) as never, await versionOf(id))
  assert.equal(moved.success, true, moved.error)
  assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id }, select: { customerEmail: true } })).customerEmail, `moved-${w.tag}@example.invalid`)
})

test('an order edit that changes the email waits for an erasure that holds the CRM lock, then sees the request it created and refuses (no unlocked read of the open requests)', SKIP, async (t) => {
  const w = await seedWorld()
  const { updateSalesOrder } = await import('@/app/actions/sales')
  const { db } = await import('@/lib/db')
  const { lockCrmIdentity } = await import('@/lib/domain/crm/identity-lock')
  const held = await db.customer.create({ data: { firstName: 'Held', lastName: `Race ${w.tag}`, email: `held-race-${w.tag}@example.invalid` }, select: { id: true } })
  const member = await db.customer.create({ data: { firstName: 'Member', lastName: `Race ${w.tag}`, email: `member-race-${w.tag}@example.invalid` }, select: { id: true } })
  let requestId = ''
  t.after(async () => {
    await w.teardown()
    if (requestId) await db.customerClusterErasure.deleteMany({ where: { id: requestId } })
    await db.customer.deleteMany({ where: { id: { in: [held.id, member.id] } } })
  })
  const id = await createConfirmed(w, [{ p: 'p1', qty: 1 }], { customerId: held.id, customerEmail: `guest-race-${w.tag}@example.invalid` })
  let emailSettled = false
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  let locked!: () => void
  const lockedIn = new Promise<void>((resolve) => { locked = resolve })
  // the erasure's planning transaction: the exclusive CRM lock, then the request that holds the record back is created, then commit
  const planning = db.$transaction(async (tx) => {
    await lockCrmIdentity(tx)
    locked()
    await gate
    const created = await tx.customerClusterErasure.create({ data: { requestedCustomerId: member.id, memberIds: [member.id], memberIdentityKeys: { [`heldEmail:${held.id}`]: 'x' } }, select: { id: true } })
    requestId = created.id
  }, { maxWait: 10_000, timeout: 30_000 })
  await lockedIn
  // an edit that moves neither the customer nor the email takes no CRM lock: it finishes while the lock is held (it used to wait for it, because every edit took the lock)
  const plain = await updateSalesOrder(id, inputFor(w, [{ p: 'p1', qty: 2 }], { customerId: held.id, customerEmail: `guest-race-${w.tag}@example.invalid` }) as never, await versionOf(id))
  assert.equal(plain.success, true, plain.error)
  // the email edit starts while the lock is held: it reads the open requests only after the planning transaction committed
  const edit = updateSalesOrder(id, inputFor(w, [{ p: 'p1', qty: 2 }], { customerId: held.id, customerEmail: `race-${w.tag}@example.invalid` }) as never, await versionOf(id))
  void edit.finally(() => { emailSettled = true })
  await new Promise((resolve) => setTimeout(resolve, 800))
  assert.equal(emailSettled, false, 'the email edit is waiting for the CRM lock')
  release()
  await planning
  const result = await edit
  assert.equal(result.success, false, 'it ran after the request committed, saw it and refused')
  assert.match(String(result.error), /email address of this order cannot be changed/)
  assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id }, select: { customerEmail: true } })).customerEmail, `guest-race-${w.tag}@example.invalid`)
})

test('a refund waiting for its accounting stops the re-reservation: the edit is refused with the waiting text and writes nothing', SKIP, async (t) => {
  const w = await seedWorld()
  t.after(async () => { refundWaiting = false; await w.teardown() })
  const { updateSalesOrder } = await import('@/app/actions/sales')
  const { WAITING_REFUND_RESERVATIONS_REFUSAL } = await import('@/lib/domain/sales/waiting-refund-text')
  const id = await createConfirmed(w, [{ p: 'p1', qty: 2 }])
  const before = await snapshot(id)
  const reserved = await reservation(w, id)

  refundWaiting = true
  const refused = await updateSalesOrder(id, inputFor(w, [{ p: 'p2', qty: 1 }]) as never, await versionOf(id))
  assert.equal(refused.success, false)
  assert.equal(refused.error, `Stock could not be re-reserved for the edited order, so nothing was changed: ${WAITING_REFUND_RESERVATIONS_REFUSAL}`)
  assert.equal(await snapshot(id), before)
  assert.deepEqual(await reservation(w, id), reserved)
})

test('a return case on a line: a confirmed edit that removes it, and a draft edit that replaces it, are refused under the order lock and write nothing', SKIP, async (t) => {
  const w = await seedWorld()
  const { db } = await import('@/lib/db')
  const { updateSalesOrder } = await import('@/app/actions/sales')
  const { lockSalesOrder } = await import('@/lib/domain/sales/allocation-service')
  const caseIds: string[] = []
  t.after(async () => {
    await db.returnCase.deleteMany({ where: { id: { in: caseIds } } })
    await w.teardown()
  })
  const caseData = (orderId: string, lineId: string) => {
    const tag = randomUUID()
    return { number: `RMA-ZZ-${tag}`, orderId, kind: 'RETURN' as const, source: 'SUPPORT' as const, receivedAt: new Date(), idempotencyKey: tag, requestFingerprint: tag, lines: { create: [{ salesOrderLineId: lineId, requestedQty: '1' }] } }
  }
  const lineOf = async (orderId: string, productId: string) => (await db.salesOrderLine.findFirstOrThrow({ where: { orderId, productId } })).id

  const id = await createConfirmed(w, [{ p: 'p1', qty: 2 }, { p: 'p2', qty: 1 }])
  const held = await lineOf(id, w.p1.id)
  const version = await versionOf(id)
  const before = await snapshot(id)
  // Another transaction holds the order lock and has not yet committed its case: the edit must wait for it, then see it.
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  let locked!: () => void
  const ready = new Promise<void>((resolve) => { locked = resolve })
  const opening = db.$transaction(async (tx) => {
    await lockSalesOrder(tx, id)
    const row = await tx.returnCase.create({ data: caseData(id, held), select: { id: true, number: true } })
    locked()
    await gate
    return row
  }, { timeout: 30_000 })
  await ready
  const editing = updateSalesOrder(id, inputFor(w, [{ p: 'p2', qty: 1 }]) as never, version)
  await new Promise((resolve) => setTimeout(resolve, 750))
  release()
  const row = await opening
  caseIds.push(row.id)
  const refused = await editing
  assert.equal(refused.success, false)
  assert.match(refused.error ?? '', new RegExp(`Return case ${row.number} .*Nothing was changed`))
  assert.equal(await snapshot(id), before)
  assert.equal((await reservation(w, id)).rows > 0, true, 'the reservation was not released')

  const draft = await createConfirmed(w, [{ p: 'p1', qty: 1 }], { isDraft: true })
  const draftCase = await db.returnCase.create({ data: caseData(draft, await lineOf(draft, w.p1.id)), select: { id: true, number: true } })
  caseIds.push(draftCase.id)
  const draftRefused = await updateSalesOrder(draft, inputFor(w, [{ p: 'p1', qty: 1 }], { isDraft: true }) as never, await versionOf(draft))
  assert.match(draftRefused.error ?? '', new RegExp(`Return case ${draftCase.number} `))
  await db.returnCase.delete({ where: { id: draftCase.id } })
  const allowed = await updateSalesOrder(draft, inputFor(w, [{ p: 'p1', qty: 2 }], { isDraft: true }) as never, await versionOf(draft))
  assert.equal(allowed.success, true, allowed.error)
})
