import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { loadEnv, uid } from './po-landed-fixtures'

/**
 * An order imported on the rounding allowance keeps its "the ledger document must total this" figure when it is edited and its posted invoice is updated, even with
 * "round invoices to the order total" off. Through the real create and edit paths.
 */

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const

const permissionsAsked: string[] = []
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

async function enableXeroInvoicing(w: World) {
  const { db } = await import('@/lib/db')
  const settings: Array<[string, string]> = [['plugin_xero_enabled', 'true'], ['xero_sync_enabled', 'true'], ['xero_sync_sales_invoice', 'submitted'], ['xero_sales_account', '200'], ['xero_shipping_account', '260']]
  for (const [key, value] of settings) {
    await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
    w.settingKeys.push(key)
  }
}

async function postInvoice(w: World, orderId: string): Promise<void> {
  const { db } = await import('@/lib/db')
  const invoiceId = `XERO-${w.tag}-${orderId.slice(-6)}`
  await db.accountingSyncLog.updateMany({ where: { referenceId: orderId, type: 'SALES_INVOICE' }, data: { status: 'SYNCED', externalTransactionId: invoiceId, syncedAt: new Date() } })
  await db.salesOrder.update({ where: { id: orderId }, data: { accountingInvoiceId: invoiceId, accountingInvoiceConnector: 'xero', invoiceNumber: `INV-${invoiceId}`, invoicedAt: new Date('2026-09-30T00:00:00Z') } })
}

async function updatePayloadOf(orderId: string) {
  const { db } = await import('@/lib/db')
  const row = await db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: orderId, type: 'SALES_INVOICE_UPDATE', status: 'PENDING' }, orderBy: { createdAt: 'desc' } })
  return row.payload as { lines: Array<{ taxType: string; taxRateId?: string; quantity: number }>; shippingTaxType?: string }
}

test('the update of a marked order carries the order total (plus its store credit), required, with rounding to the order total off; an unmarked one carries neither', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  const { db } = await import('@/lib/db')
  t.after(async () => { await w.teardown() })
  await enableXeroInvoicing(w)
  const { updateSalesOrder, createSalesOrder } = await import('@/app/actions/sales')
  const { queueSalesInvoiceForOrder } = await import('@/lib/domain/sales/sales-invoice-queue')
  const rate = await db.taxRate.findFirstOrThrow({ where: { name: w.rateName }, select: { id: true } })
  const input = (qty: number) => {
    const i = inputFor(w, [{ p: 'p1', qty }])
    return { ...i, lines: i.lines.map((l) => ({ ...l, taxRateId: rate.id })) }
  }
  for (const [pinned, credit] of [[true, 0], [true, 4.69], [false, 0]] as const) {
    const created = await createSalesOrder(input(1) as never)
    assert.equal(created.success, true, created.error)
    const id = created.order!.id
    w.orderIds.push(id)
    await postInvoice(w, id)
    // As the importer and a checkout store an order paid partly with credit: `totalForeign` is what is left after it, and the lines state the full value.
    const full = Number((await db.salesOrder.findUniqueOrThrow({ where: { id }, select: { totalForeign: true } })).totalForeign)
    await db.salesOrder.update({ where: { id }, data: { ledgerTotalPinned: pinned, storeCreditForeign: credit, ...(credit ? { totalForeign: (full - credit).toFixed(2) } : {}) } })
    // An edit of an order with credit on it is refused where it would price the total anew, so its update is queued as the queue builds it.
    if (credit) {
      await queueSalesInvoiceForOrder(id)
    } else {
      const edit = input(2)
      const r = await updateSalesOrder(id, { ...edit, lines: edit.lines.map((l) => ({ ...l, description: 'Reworded' })) } as never, await versionOf(id))
      assert.equal(r.success, true, r.error)
    }
    const total = Number((await db.salesOrder.findUniqueOrThrow({ where: { id }, select: { totalForeign: true } })).totalForeign)
    const payload = (await updatePayloadOf(id)) as { orderTotal?: number; orderTotalRequired?: boolean }
    if (pinned) {
      assert.equal(payload.orderTotal, Number((total + credit).toFixed(2)))
      assert.equal(payload.orderTotalRequired, true)
    } else {
      assert.equal(payload.orderTotal, undefined)
      assert.equal(payload.orderTotalRequired, undefined)
    }
  }
})
