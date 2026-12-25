import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import test, { after, before, mock } from 'node:test'

import { loadEnv, uid } from './po-landed-fixtures'

/**
 * A SUPPLIER BILL CANNOT BE CREDITED FOR MORE THAN IT IS WORTH. The room left on a bill is re-read under the purchase order's lock when a credit
 * note is recorded and again when a draft is posted. The race is made deterministically (no sleeps): a third transaction holds the purchase order
 * row until BOTH writers are blocked on it, so both have already made their unlocked reads.
 *
 * [mutation: delete the in-transaction cap in recordSupplierFreightCreditNote, or in postSupplierCreditNote]
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const
const ROUNDS = 10

const session = async () => ({ user: { id: 'test-user', role: 'ADMIN' } })
mock.module('@/lib/auth/server', {
  namedExports: { requirePermission: session, requireInternalUser: session, requireRole: session, requireFreshPermission: session },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })
if (RUN) loadEnv()

const SETTINGS = [
  ['plugin_xero_enabled', 'true'],
  ['xero_sync_enabled', 'true'],
  ['xero_sync_purchase_credit_note', 'submitted'],
  ['xero_transit_account', '631'],
  ['xero_inventory_account', '630'],
] as const
let priorSettings: Array<{ key: string; value: string }> = []
const fixtureRateIds: string[] = []
const draftIds: string[] = []

before(async () => {
  if (!RUN) return
  const { db } = await import('@/lib/db')
  priorSettings = await db.setting.findMany({ where: { key: { in: SETTINGS.map(([k]) => k) } } })
  for (const [key, value] of SETTINGS) await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
})

after(async () => {
  if (!RUN) return
  const { db } = await import('@/lib/db')
  for (const [key] of SETTINGS) {
    const was = priorSettings.find((r) => r.key === key)
    if (was) await db.setting.update({ where: { key }, data: { value: was.value } })
    else await db.setting.deleteMany({ where: { key } })
  }
  // Nothing this file queued is left for a later file's sync run to pick up.
  await db.accountingSyncLog.deleteMany({ where: { type: 'PURCHASE_CREDIT_NOTE', referenceId: { in: draftIds } } })
  if (fixtureRateIds.length === 0) return
  await db.supplier.updateMany({ where: { taxRateId: { in: fixtureRateIds } }, data: { taxRateId: null } })
  await db.taxRate.deleteMany({ where: { id: { in: fixtureRateIds } } })
})

/** A prepaid order of 10 at 12.00, billed in full: a bill worth 120.00. */
async function billedOrder() {
  const { db } = await import('@/lib/db')
  const { createPurchaseOrder, createInvoice } = await import('@/app/actions/purchase-orders')
  const tag = `${uid()}-scc`
  const product = await db.product.create({ data: { sku: tag, name: 'scc', type: 'SIMPLE' }, select: { id: true } })
  const warehouse = await db.warehouse.create({ data: { code: `${uid()}-W`, name: `${tag} wh`, type: 'STANDARD' }, select: { id: true } })
  const zeroRate = await db.taxRate.create({ data: { name: `${tag} zero`, rate: '0', usedFor: 'PURCHASE', accountingTaxType: 'ZERORATEDINPUT', active: true }, select: { id: true } })
  fixtureRateIds.push(zeroRate.id)
  const supplier = await db.supplier.create({ data: { name: `${tag} supplier`, currency: 'GBP', prepaid: true, taxRateId: zeroRate.id }, select: { id: true } })
  const created = await createPurchaseOrder({
    reference: tag, supplierId: supplier.id, currency: 'GBP', destinationWarehouseId: warehouse.id, pricesIncludeVat: false, taxRateValue: 0,
    lines: [{ productId: product.id, sku: tag, productName: 'scc', qty: 10, unitCostForeign: 12 }],
  } as never)
  assert.equal(created.success, true, String(created.error))
  const po = await db.purchaseOrder.findUniqueOrThrow({ where: { reference: tag }, select: { id: true, lines: { select: { id: true } } } })
  await db.purchaseOrder.update({ where: { id: po.id }, data: { status: 'PO_SENT' } })
  const bill = await createInvoice(po.id, { invoiceDate: '2026-11-01', invoiceNumber: tag, lines: [{ kind: 'product', poLineId: po.lines[0]!.id, qtyBilled: 10, unitCostForeign: 12 }] } as never)
  assert.equal(bill.success, true, String(bill.error))
  const invoice = await db.purchaseInvoice.findFirstOrThrow({ where: { poId: po.id }, select: { id: true, lines: { select: { id: true } } } })
  return { tag, poId: po.id, poLineId: po.lines[0]!.id, supplierId: supplier.id, warehouseId: warehouse.id, productId: product.id, invoiceId: invoice.id, invoiceLineId: invoice.lines[0]!.id }
}

type Order = Awaited<ReturnType<typeof billedOrder>>

async function draft(order: Order, amount: number): Promise<string> {
  const { db } = await import('@/lib/db')
  const row = await db.supplierCreditNote.create({
    data: { poId: order.poId, purchaseInvoiceId: order.invoiceId, supplierId: order.supplierId, reference: order.tag, amountForeign: amount, amountBase: amount, currency: 'GBP', fxRateToBase: 1, status: 'DRAFT' },
    select: { id: true },
  })
  draftIds.push(row.id)
  return row.id
}

/** Run both calls while the order row is held, and let go only once both are waiting for it. */
async function bothBehindTheOrderLock<T>(poId: string, first: () => Promise<T>, second: () => Promise<T>): Promise<[T, T]> {
  const { db } = await import('@/lib/db')
  let both: Promise<[T, T]> | undefined
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${poId} FOR UPDATE`
    both = Promise.all([first(), second()])
    const deadline = Date.now() + 10_000
    for (;;) {
      const [row] = await db.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%purchase_orders%FOR UPDATE%'`
      if (row!.n >= 2) return
      if (Date.now() > deadline) throw new Error(`only ${row!.n} writer(s) waited for the purchase order lock`)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }, { timeout: 20_000 })
  return both!
}

async function queuedCredits(ids: string[]): Promise<number> {
  const { db } = await import('@/lib/db')
  return db.accountingSyncLog.count({ where: { type: 'PURCHASE_CREDIT_NOTE', referenceId: { in: ids } } })
}

test('two people recording at once cannot credit a bill for more than it is worth', SKIP, async () => {
  const { db } = await import('@/lib/db')
  const { recordSupplierFreightCreditNote } = await import('@/app/actions/purchase-orders')
  for (let round = 0; round < ROUNDS; round++) {
    const order = await billedOrder()
    const record = () => recordSupplierFreightCreditNote({ poId: order.poId, purchaseInvoiceId: order.invoiceId, amountForeign: 80 })
    const results = await bothBehindTheOrderLock(order.poId, record, record)
    assert.equal(results.filter((r) => r.success).length, 1, JSON.stringify(results))
    assert.match(String(results.find((r) => !r.success)!.error), /exceeds the remaining creditable amount on this bill \(40\.00\)/)
    const total = await db.supplierCreditNote.aggregate({ where: { purchaseInvoiceId: order.invoiceId }, _sum: { amountForeign: true } })
    assert.equal(Number(total._sum.amountForeign), 80)
  }
})

test('two drafts that together exceed the bill cannot both be posted; the refused one stays a draft with nothing queued', SKIP, async () => {
  const { db } = await import('@/lib/db')
  const { postSupplierCreditNote } = await import('@/app/actions/purchase-orders')
  for (let round = 0; round < ROUNDS; round++) {
    const order = await billedOrder()
    const ids = [await draft(order, 80), await draft(order, 80)]
    const results = await bothBehindTheOrderLock(order.poId, () => postSupplierCreditNote(ids[0]!), () => postSupplierCreditNote(ids[1]!))
    assert.equal(results.filter((r) => r.success).length, 1, JSON.stringify(results))
    assert.match(String(results.find((r) => !r.success)!.error), /40\.00 more can be posted/)
    const rows = await db.supplierCreditNote.findMany({ where: { id: { in: ids } }, select: { status: true } })
    assert.deepEqual(rows.map((r) => r.status).sort(), ['DRAFT', 'POSTED'])
    assert.equal(await queuedCredits(ids), 1)
  }
})

test('a draft for the whole bill posts (it is not counted against itself), and another unposted draft does not block it', SKIP, async () => {
  const { postSupplierCreditNote } = await import('@/app/actions/purchase-orders')
  const order = await billedOrder()
  const whole = await draft(order, 120)
  const other = await draft(order, 120)
  const first = await postSupplierCreditNote(whole)
  assert.equal(first.success, true, String(first.error))
  const second = await postSupplierCreditNote(other)
  assert.equal(second.success, false)
  assert.equal(await queuedCredits([whole, other]), 1)
})

test('a bill cannot be edited below the credit already posted against it, and can be edited down to it', SKIP, async () => {
  const { db } = await import('@/lib/db')
  const { postSupplierCreditNote, updateInvoice } = await import('@/app/actions/purchase-orders')
  const order = await billedOrder()
  const posted = await postSupplierCreditNote(await draft(order, 80))
  assert.equal(posted.success, true, String(posted.error))
  const edit = (unitCostForeign: number) => updateInvoice(order.invoiceId, { invoiceDate: '2026-11-01', invoiceNumber: order.tag, lines: [{ id: order.invoiceLineId, qtyBilled: 10, unitCostForeign }] } as never)
  const refused = await edit(7)
  assert.equal(refused.success, false)
  assert.match(String(refused.error), /already been posted against this bill/)
  const stored = await db.purchaseInvoice.findUniqueOrThrow({ where: { id: order.invoiceId }, select: { totalForeign: true } })
  assert.equal(Number(stored.totalForeign), 120, 'nothing was saved')
  const allowed = await edit(8)
  assert.equal(allowed.success, true, String(allowed.error))
})

test('a supplier return after a posted credit still books, drafts only what is left on the bill, and that draft posts', SKIP, async () => {
  const { db } = await import('@/lib/db')
  const { postSupplierCreditNote, receivePurchaseOrder, returnPurchaseOrder } = await import('@/app/actions/purchase-orders')
  const order = await billedOrder()
  await db.stockLevel.create({ data: { productId: order.productId, warehouseId: order.warehouseId, quantity: '0', reservedQty: '0' } })
  const received = await receivePurchaseOrder(order.poId, [{ poLineId: order.poLineId, qtyReceived: 10, warehouseId: order.warehouseId }])
  assert.equal(received.success, true, String(received.error))
  assert.equal((await postSupplierCreditNote(await draft(order, 100))).success, true)
  const returned = await returnPurchaseOrder(order.poId, [{ poLineId: order.poLineId, qtyReturned: 5, warehouseId: order.warehouseId }], 'faulty')
  assert.equal(returned.success, true, String(returned.error))
  const returnDraft = await db.supplierCreditNote.findFirstOrThrow({ where: { poId: order.poId, isReturnGenerated: true }, select: { id: true, amountForeign: true } })
  assert.equal(Number(returnDraft.amountForeign), 20, '60 was returned but only 20 is left on the bill')
  const result = await postSupplierCreditNote(returnDraft.id)
  assert.equal(result.success, true, String(result.error))
})
