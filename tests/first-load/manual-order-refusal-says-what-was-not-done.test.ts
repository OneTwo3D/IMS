/**
 * The shared invoice refusals do not say what became of the order, as they are also shown after an import, an edit and a webshop completion. The
 * callers of `app/actions/sales.ts` that return them bare say it, in front: creation ("The order was not saved") and draft finalisation
 * ("The draft was not finalised"), each only where nothing was written. Real scratch database, real actions (permission, cache and outbound hooks stubbed).
 */
import assert from 'node:assert/strict'
import test, { after, before, mock } from 'node:test'
import { startScratch, type Scratch } from './apply-scratch'

const admin = async () => ({ user: { id: 'test-user', role: 'ADMIN' } })
mock.module('@/lib/auth/server', { namedExports: { requirePermission: admin, requireInternalUser: admin, requireRole: admin, requireFreshPermission: admin } })
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })

// The finalisation builds the invoice twice: dry before anything moves, and again inside its transaction. A refusal of the second one only is made here.
let refuseInTransaction = false
let declineInTransaction: 'queue' | 'treatment' | null = null

let s: Scratch
let productId: string
let seq = 0

before(async () => {
  s = await startScratch('ims-refusal-prefix') // first: the application's database client is made from its address
  const queue = await import('@/lib/domain/sales/sales-invoice-queue')
  const { SalesInvoiceDiscountSplitError, SalesInvoiceNotQueuedError, SalesInvoiceTreatmentRefusedError } = await import('@/lib/domain/sales/sales-invoice-reconciliation')
  const real = queue.queueSalesInvoiceForOrder
  mock.module('@/lib/domain/sales/sales-invoice-queue', {
    namedExports: {
      ...queue,
      queueSalesInvoiceForOrder: async (...args: Parameters<typeof real>) => {
        if (refuseInTransaction && args[1]?.enqueueInTx) throw new SalesInvoiceDiscountSplitError(5, 'GBP')
        if (declineInTransaction === 'queue' && args[1]?.enqueueInTx) throw new SalesInvoiceNotQueuedError('refused')
        if (declineInTransaction === 'treatment' && args[1]?.enqueueInTx) throw new SalesInvoiceTreatmentRefusedError('no account', 'ioss')
        return real(...args)
      },
    },
  })
  for (const [key, value] of [['plugin_xero_enabled', 'true'], ['xero_sync_enabled', 'true'], ['xero_sync_sales_invoice', 'submitted'], ['xero_sales_account', '200']] as const) {
    await s.db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  }
  // No shipping account: an order with shipping cannot be invoiced.
  await s.db.setting.deleteMany({ where: { key: 'xero_shipping_account' } })
  productId = (await s.db.product.create({ data: { sku: 'REF-1', name: 'REF 1', type: 'SIMPLE' }, select: { id: true } })).id
  const warehouse = await s.db.warehouse.findFirstOrThrow({ where: { availableForSale: true }, select: { id: true } })
  await s.db.stockLevel.create({ data: { productId, warehouseId: warehouse.id, quantity: '50', reservedQty: '0' } })
})
after(async () => { await s?.stop() })

const input = (extra: Record<string, unknown> = {}) => ({
  customerName: `Refused ${++seq}`, currency: 'GBP', shippingForeign: 5, lines: [{ productId, sku: 'REF-1', description: 'x', qty: 1, unitPriceForeign: 10 }], ...extra,
})

// [mutation: return e.message bare again in createSalesOrder]
test('a new order whose invoice is refused says that the order was not saved, and it is not', async () => {
  const { createSalesOrder } = await import('@/app/actions/sales')
  const before = await s.db.salesOrder.count()
  const result = await createSalesOrder(input() as never)
  assert.equal(result.success, false)
  assert.match(String(result.error), /^The order was not saved: This order has shipping of 5\.00 GBP/)
  assert.equal(await s.db.salesOrder.count(), before)
})

// [mutation: return checkError.message bare again in the dry check, or e.message in the catch of the finalisation]
test('a draft whose invoice is refused says that it was not finalised, by the dry check and by the transaction, and it stays a draft', async () => {
  const { createSalesOrder, updateSalesOrderStatus } = await import('@/app/actions/sales')
  const draftOf = async (extra: Record<string, unknown> = {}) => {
    const draft = await createSalesOrder(input({ isDraft: true, ...extra }) as never)
    assert.equal(draft.success, true, draft.error)
    return draft.order!.id
  }
  const stillDraft = async (id: string) => {
    assert.equal((await s.db.salesOrder.findUniqueOrThrow({ where: { id } })).status, 'DRAFT')
    assert.equal(await s.db.accountingSyncLog.count({ where: { referenceId: id } }), 0)
    assert.equal(await s.db.orderAllocation.count({ where: { orderId: id } }), 0)
  }

  const dry = await draftOf()
  const refused = await updateSalesOrderStatus(dry, 'PENDING_PAYMENT')
  assert.equal(refused.success, false)
  assert.match(String(refused.error), /^The draft was not finalised: This order has shipping of 5\.00 GBP/)
  await stillDraft(dry)

  const late = await draftOf({ shippingForeign: 0 })
  refuseInTransaction = true
  try {
    const answer = await updateSalesOrderStatus(late, 'PENDING_PAYMENT')
    assert.equal(answer.success, false)
    assert.match(String(answer.error), /^The draft was not finalised: This order's discount of 5\.00 GBP/)
    await stillDraft(late)
  } finally {
    refuseInTransaction = false
  }
})

// Finalising a draft commits a new exchange rate first, so "nothing was saved" would not be true there.
// [mutation: answer e.message for a SalesInvoiceNotQueuedError in the catch of the finalisation]
test('a draft whose invoice the queue declines says that it was not finalised, and not that nothing was saved', async () => {
  const { createSalesOrder, updateSalesOrderStatus } = await import('@/app/actions/sales')
  for (const [kind, sentence] of [
    ['queue', 'The draft was not finalised: its sales invoice could not be queued (the accounting queue declined it: refused).'],
    ['treatment', 'The draft was not finalised: its sales invoice needs its EU VAT treatment and cannot be built with it: no account.'],
  ] as const) {
    const draft = await createSalesOrder(input({ isDraft: true, shippingForeign: 0 }) as never)
    assert.equal(draft.success, true, draft.error)
    declineInTransaction = kind
    try {
      const answer = await updateSalesOrderStatus(draft.order!.id, 'PENDING_PAYMENT')
      assert.deepEqual([answer.success, answer.error], [false, sentence])
      assert.equal((await s.db.salesOrder.findUniqueOrThrow({ where: { id: draft.order!.id } })).status, 'DRAFT')
    } finally {
      declineInTransaction = null
    }
  }
})

// [mutation: answer the allocator's text bare in the catch of the finalisation]
test('a draft whose stock cannot be allocated says that it was not finalised', async () => {
  const { createSalesOrder, updateSalesOrderStatus } = await import('@/app/actions/sales')
  const draft = await createSalesOrder(input({ isDraft: true, shippingForeign: 0 }) as never)
  assert.equal(draft.success, true, draft.error)
  const open = await s.db.warehouse.findMany({ where: { availableForSale: true }, select: { id: true } })
  await s.db.warehouse.updateMany({ where: { id: { in: open.map((w) => w.id) } }, data: { availableForSale: false } })
  try {
    const answer = await updateSalesOrderStatus(draft.order!.id, 'PENDING_PAYMENT')
    assert.deepEqual([answer.success, answer.error], [false, 'The draft was not finalised: No warehouses available for sale'])
    assert.equal((await s.db.salesOrder.findUniqueOrThrow({ where: { id: draft.order!.id } })).status, 'DRAFT')
  } finally {
    await s.db.warehouse.updateMany({ where: { id: { in: open.map((w) => w.id) } }, data: { availableForSale: true } })
  }
})

// Order creation: the queue's refusals already say that nothing was saved, so nothing is put in front of them.
test('a declined enqueue keeps its own sentence', async () => {
  const { createSalesOrder } = await import('@/app/actions/sales')
  await s.sql(`create or replace function ref_block_sync() returns trigger language plpgsql as $$ begin raise exception 'forced'; end $$`)
  await s.sql('create trigger ref_block_sync before insert on accounting_sync_logs for each row execute function ref_block_sync()')
  try {
    const result = await createSalesOrder(input({ shippingForeign: 0 }) as never)
    assert.equal(result.success, false)
    assert.doesNotMatch(String(result.error), /^The order was not saved: /)
  } finally {
    await s.sql('drop trigger if exists ref_block_sync on accounting_sync_logs')
  }
})
