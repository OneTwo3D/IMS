import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import test, { after, before, mock } from 'node:test'

import { loadEnv, uid } from './po-landed-fixtures'

/**
 * A DRAFT SUPPLIER CREDIT NOTE CAN BE DISCARDED, AND ONLY A DRAFT THAT NEVER LEFT IMS. Discarding and posting the same draft at once must not
 * both succeed: the race is made deterministically (no sleeps) by a third transaction holding the row both writers need.
 *
 * [mutation: drop `status: 'DRAFT'` from the delete, or the sync-log / return-generated refusals, in discardSupplierCreditNote]
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const
const ROUNDS = 10

const gates: string[] = []
let denied = false
const session = async (permission?: string) => {
  if (permission) gates.push(permission)
  if (denied) throw new Error('Forbidden')
  return { user: { id: 'test-user', role: 'ADMIN' } }
}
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
  // The activity log names its actor, so the mocked session's user has to exist.
  await db.user.upsert({ where: { id: 'test-user' }, create: { id: 'test-user', email: 'discard-test-user@example.invalid', name: 'discard test', passwordHash: 'x', role: 'ADMIN' }, update: {} })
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
  await db.accountingSyncLog.deleteMany({ where: { type: 'PURCHASE_CREDIT_NOTE', referenceId: { in: draftIds } } })
  // A user row left behind would make the next file's scratch-database guard refuse.
  await db.user.deleteMany({ where: { id: 'test-user' } })
  if (fixtureRateIds.length === 0) return
  await db.supplier.updateMany({ where: { taxRateId: { in: fixtureRateIds } }, data: { taxRateId: null } })
  await db.taxRate.deleteMany({ where: { id: { in: fixtureRateIds } } })
})

/** A prepaid order of 10 at 12.00, billed in full: a bill worth 120.00. */
async function billedOrder() {
  const { db } = await import('@/lib/db')
  const { createPurchaseOrder, createInvoice } = await import('@/app/actions/purchase-orders')
  const tag = `${uid()}-scd`
  const product = await db.product.create({ data: { sku: tag, name: 'scd', type: 'SIMPLE' }, select: { id: true } })
  const warehouse = await db.warehouse.create({ data: { code: `${uid()}-W`, name: `${tag} wh`, type: 'STANDARD' }, select: { id: true } })
  const zeroRate = await db.taxRate.create({ data: { name: `${tag} zero`, rate: '0', usedFor: 'PURCHASE', accountingTaxType: 'ZERORATEDINPUT', active: true }, select: { id: true } })
  fixtureRateIds.push(zeroRate.id)
  const supplier = await db.supplier.create({ data: { name: `${tag} supplier`, currency: 'GBP', prepaid: true, taxRateId: zeroRate.id }, select: { id: true } })
  const created = await createPurchaseOrder({
    reference: tag, supplierId: supplier.id, currency: 'GBP', destinationWarehouseId: warehouse.id, pricesIncludeVat: false, taxRateValue: 0,
    lines: [{ productId: product.id, sku: tag, productName: 'scd', qty: 10, unitCostForeign: 12 }],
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

async function draft(order: Order, amount: number, onBill = true): Promise<string> {
  const { db } = await import('@/lib/db')
  const row = await db.supplierCreditNote.create({
    data: { poId: order.poId, purchaseInvoiceId: onBill ? order.invoiceId : null, supplierId: order.supplierId, reference: order.tag, amountForeign: amount, amountBase: amount, currency: 'GBP', fxRateToBase: 1, status: 'DRAFT' },
    select: { id: true },
  })
  draftIds.push(row.id)
  return row.id
}

async function actions() {
  return import('@/app/actions/purchase-orders')
}

async function noteCount(where: Record<string, unknown>): Promise<number> {
  const { db } = await import('@/lib/db')
  return db.supplierCreditNote.count({ where })
}

test('a draft the edited bill no longer covers is refused with the way out, discarded, logged, and replaced', SKIP, async () => {
  const { db } = await import('@/lib/db')
  const { postSupplierCreditNote, updateInvoice, recordSupplierFreightCreditNote, discardSupplierCreditNote } = await actions()
  const order = await billedOrder()
  const stuck = await draft(order, 120)
  const edited = await updateInvoice(order.invoiceId, { invoiceDate: '2026-11-01', invoiceNumber: order.tag, lines: [{ id: order.invoiceLineId, qtyBilled: 10, unitCostForeign: 8 }] } as never)
  assert.equal(edited.success, true, String(edited.error))
  const refused = await postSupplierCreditNote(stuck)
  assert.match(String(refused.error), /up to 80\.00.*[Dd]iscard/)
  const replace = () => recordSupplierFreightCreditNote({ poId: order.poId, purchaseInvoiceId: order.invoiceId, amountForeign: 80 })
  assert.equal((await replace()).success, false, 'the draft takes all the room')

  gates.length = 0
  const discarded = await discardSupplierCreditNote(order.poId, stuck)
  assert.equal(discarded.success, true, String(discarded.error))
  assert.deepEqual(gates, ['purchasing.invoice'])
  assert.equal(await noteCount({ purchaseInvoiceId: order.invoiceId }), 0, 'the bill has no credit note left, so it can be deleted')
  const log = await db.activityLog.findFirstOrThrow({ where: { entityId: order.poId, action: 'supplier_credit_note_discarded' } })
  assert.equal(log.userId, 'test-user')
  assert.match(log.description, /GBP 120\.00/)
  assert.ok(log.description.includes(order.tag), 'names the note and the bill')
  const metadata = log.metadata as Record<string, unknown>
  assert.equal(metadata.creditNoteId, stuck)
  assert.equal(metadata.purchaseInvoiceId, order.invoiceId)
  assert.equal(metadata.amountForeign, 120)

  const replacement = await replace()
  assert.equal(replacement.success, true, String(replacement.error))
  draftIds.push(replacement.id!)
  const posted = await postSupplierCreditNote(replacement.id!)
  assert.equal(posted.success, true, String(posted.error))
})

test('after a discard the automatic return credit has its room back', SKIP, async () => {
  const { db } = await import('@/lib/db')
  const { receivePurchaseOrder, returnPurchaseOrder, discardSupplierCreditNote } = await actions()
  const order = await billedOrder()
  await db.stockLevel.create({ data: { productId: order.productId, warehouseId: order.warehouseId, quantity: '0', reservedQty: '0' } })
  const received = await receivePurchaseOrder(order.poId, [{ poLineId: order.poLineId, qtyReceived: 10, warehouseId: order.warehouseId }])
  assert.equal(received.success, true, String(received.error))
  const manual = await draft(order, 120)
  assert.equal((await discardSupplierCreditNote(order.poId, manual)).success, true)
  const returned = await returnPurchaseOrder(order.poId, [{ poLineId: order.poLineId, qtyReturned: 5, warehouseId: order.warehouseId }], 'faulty')
  assert.equal(returned.success, true, String(returned.error))
  const returnDraft = await db.supplierCreditNote.findFirstOrThrow({ where: { poId: order.poId, isReturnGenerated: true }, select: { id: true, amountForeign: true } })
  assert.equal(Number(returnDraft.amountForeign), 60)

  // A return's draft cannot be recorded again as a return credit, so it cannot be discarded.
  const refused = await discardSupplierCreditNote(order.poId, returnDraft.id)
  assert.equal(refused.success, false)
  assert.match(String(refused.error), /supplier return/)
  assert.equal(await noteCount({ id: returnDraft.id }), 1)
})

test('a return draft that no longer fits is refused without offering a discard', SKIP, async () => {
  const { db } = await import('@/lib/db')
  const { postSupplierCreditNote } = await actions()
  const order = await billedOrder()
  const id = await draft(order, 120)
  await db.supplierCreditNote.update({ where: { id }, data: { isReturnGenerated: true } })
  assert.equal((await postSupplierCreditNote(await draft(order, 40))).success, true)
  const refused = await postSupplierCreditNote(id)
  assert.match(String(refused.error), /supplier return, so it cannot be discarded/)
})

test('only an unqueued draft of the named order can be discarded, by someone who may', SKIP, async () => {
  const { db } = await import('@/lib/db')
  const { postSupplierCreditNote, discardSupplierCreditNote } = await actions()
  const order = await billedOrder()
  const elsewhere = await billedOrder()

  const posted = await draft(order, 40)
  assert.equal((await postSupplierCreditNote(posted)).success, true)
  assert.match(String((await discardSupplierCreditNote(order.poId, posted)).error), /posted/)
  assert.equal(await noteCount({ id: posted }), 1)

  const queued = await draft(order, 10)
  await db.accountingSyncLog.create({ data: { type: 'PURCHASE_CREDIT_NOTE', referenceType: 'SupplierCreditNote', referenceId: queued, status: 'CANCELLED', connector: 'xero', payload: {} } })
  assert.match(String((await discardSupplierCreditNote(order.poId, queued)).error), /queued to accounting/)

  const other = await draft(order, 10)
  assert.match(String((await discardSupplierCreditNote(elsewhere.poId, other)).error), /not found/)
  denied = true
  try {
    assert.equal((await discardSupplierCreditNote(order.poId, other)).success, false)
  } finally {
    denied = false
  }
  assert.equal(await noteCount({ id: { in: [queued, other] } }), 2)
})

/**
 * Hold `hold`'s row lock, start `first`, start `second` only once `first` is waiting, and let go once both are: they are then served in
 * that order.
 */
async function queued<A, B>(hold: { table: 'purchase_orders' | 'supplier_credit_notes'; id: string }, first: () => Promise<A>, second: () => Promise<B>): Promise<[A, B]> {
  const { db } = await import('@/lib/db')
  const waiting = async (n: number) => {
    const deadline = Date.now() + 10_000
    for (;;) {
      const [row] = await db.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
      if (row!.n >= n) return
      if (Date.now() > deadline) throw new Error(`only ${row!.n} writer(s) waited for the lock`)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
  let a: Promise<A> | undefined
  let b: Promise<B> | undefined
  await db.$transaction(async (tx) => {
    if (hold.table === 'purchase_orders') await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${hold.id} FOR UPDATE`
    else await tx.$queryRaw`SELECT id FROM supplier_credit_notes WHERE id = ${hold.id} FOR UPDATE`
    a = first()
    await waiting(1)
    b = second()
    await waiting(2)
  }, { timeout: 30_000 })
  return Promise.all([a!, b!])
}

/** The expected writer won alone, and the row and the accounting queue agree with it. */
async function assertWinner(winner: 'post' | 'discard', id: string, post: { success: boolean }, discard: { success: boolean; error?: string }) {
  const { db } = await import('@/lib/db')
  assert.deepEqual([post.success, discard.success], [winner === 'post', winner === 'discard'], JSON.stringify({ post, discard }))
  const row = await db.supplierCreditNote.findUnique({ where: { id }, select: { status: true } })
  const sent = await db.accountingSyncLog.count({ where: { referenceType: 'SupplierCreditNote', referenceId: id } })
  assert.equal(row?.status ?? null, winner === 'post' ? 'POSTED' : null)
  assert.equal(sent, winner === 'post' ? 1 : 0)
}

async function race(onBill: boolean) {
  const { postSupplierCreditNote, discardSupplierCreditNote } = await actions()
  for (let round = 0; round < ROUNDS; round++) {
    const order = await billedOrder()
    const id = await draft(order, 80, onBill)
    const post = () => postSupplierCreditNote(id)
    const discard = () => discardSupplierCreditNote(order.poId, id)
    // Posting a draft with no bill takes no order lock, so there the two meet on the note's own row.
    const hold = onBill ? { table: 'purchase_orders', id: order.poId } as const : { table: 'supplier_credit_notes', id } as const
    if (round % 2 === 0) {
      const [p, d] = await queued(hold, post, discard)
      await assertWinner('post', id, p, d)
    } else {
      const [d, p] = await queued(hold, discard, post)
      await assertWinner('discard', id, p, d)
    }
  }
}

test('posting and discarding the same draft at once: only one succeeds, whichever is first', SKIP, async () => {
  await race(true)
})

test('the same for a draft with no bill, whose posting takes no order lock', SKIP, async () => {
  await race(false)
})
