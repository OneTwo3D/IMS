import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const skip = !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1'

let mocked = false
async function loadDb() {
  if (!mocked) {
    const actual = await import('@/lib/auth/server')
    const session = { user: { id: undefined as unknown as string, role: 'ADMIN', name: 'Test Admin', email: 'admin@example.test' } }
    const guards = Object.fromEntries(Object.keys(actual).filter((k) => k.startsWith('require')).map((k) => [k, async () => session]))
    mock.module('@/lib/auth/server', { namedExports: { ...actual, ...guards } })
    mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
    mocked = true
  }
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  return db
}

const NAME = 'Zebediah Quillfeather'
const EMAIL = `zebediah.${randomUUID().slice(0, 8)}@example.test`

type Db = Awaited<ReturnType<typeof loadDb>>
async function seed(db: Db, opts: { accounting: boolean }) {
  const customer = await db.customer.create({ data: { firstName: 'Zebediah', lastName: 'Quillfeather', email: EMAIL } })
  const mk = (status: string) => db.salesOrder.create({ data: { orderNumber: `HON-${randomUUID().slice(0, 8)}`, status, currency: 'GBP', customerId: customer.id, customerName: NAME, customerEmail: EMAIL, subtotalForeign: 1, totalForeign: 1, subtotalBase: 1, totalBase: 1 } as never })
  const despatched = await mk('SHIPPED'); const open = await mk('PROCESSING'); const cancelled = await mk('PROCESSING')
  const merged = await mk('PROCESSING'); const noLink = await mk('DRAFT'); const withShipment = await mk('PROCESSING')
  const confirmedCancel = await mk('PROCESSING'); const notFoundCancel = await mk('PROCESSING'); const legacyNoId = await mk('PROCESSING')
  const validationAttempted = await mk('PROCESSING'); const holdEvent = await mk('PROCESSING'); const failedCancel = await mk('PROCESSING')
  const partial = await mk('PROCESSING'); const ambiguousA = await mk('PROCESSING'); const ambiguousB = await mk('PROCESSING'); const validationFailed = await mk('PROCESSING')
  const link = (orderId: string, state: string, ext: string | null, num: string | null) =>
    db.wmsOrderPushLink.create({ data: { orderId, connector: 'mintsoft', externalOrderId: ext, externalOrderNumber: num, state } as never })
  await link(despatched.id, 'SYNCED', 'm-1', 'MS-1'); await link(open.id, 'SYNCED', 'm-2', 'MS-2'); await link(cancelled.id, 'CANCELLED', 'm-3', 'MS-3')
  await link(merged.id, 'MERGED', 'm-5', 'MS-5+MS-6'); await link(withShipment.id, 'SYNCED', 'm-7', 'MS-7'); await link(partial.id, 'SYNCED', 'm-8', 'MS-8')
  // A create that was dispatched and whose outcome was never recorded: a state of its own, and a claimed create still in the queue state. Neither has a warehouse id.
  await link(ambiguousA.id, 'AMBIGUOUS_CREATE', null, null)
  await db.wmsOrderPushLink.create({ data: { orderId: ambiguousB.id, connector: 'mintsoft', state: 'PENDING_CREATE', lastAttemptAt: new Date(), firstClaimedAt: new Date() } as never })
  // Cancellations: one the warehouse CONFIRMED (the cancel's audit row says CANCELLED), one it only answered NOT_FOUND to. The plain `cancelled` link above has no audit evidence at all.
  await link(confirmedCancel.id, 'CANCELLED', 'm-10', 'MS-10'); await link(notFoundCancel.id, 'CANCELLED', 'm-11', 'MS-11')
  const cancelEvent = (entityId: string, status: string) => db.wmsMutationEvent.create({ data: { connector: 'mintsoft', direction: 'OUTBOUND', action: 'order_cancel', outcome: 'SUCCEEDED', entityType: 'SALES_ORDER', entityId, summary: 'cancel', after: { state: 'CANCELLED', wmsCancelStatus: status } } as never })
  await cancelEvent(confirmedCancel.id, 'CANCELLED'); await cancelEvent(notFoundCancel.id, 'NOT_FOUND')
  // A legacy or replayed link: no id, every attempt column cleared, in the plain create-queue state. IMS cannot prove nothing was sent.
  await link(legacyNoId.id, 'PENDING_CREATE', null, null)
  // A VALIDATION_FAILED link that already spent remote attempts is NOT the proven shape; a cancel audit that is a HOLD, and a cancel audit that FAILED, are not confirmations.
  await db.wmsOrderPushLink.create({ data: { orderId: validationAttempted.id, connector: 'mintsoft', state: 'VALIDATION_FAILED', attempts: 2, dispatchedCallFloor: 2 } as never })
  await link(holdEvent.id, 'CANCELLED', 'm-12', 'MS-12'); await link(failedCancel.id, 'CANCELLED', 'm-13', 'MS-13')
  await db.wmsMutationEvent.create({ data: { connector: 'mintsoft', direction: 'OUTBOUND', action: 'order_hold', outcome: 'SUCCEEDED', entityType: 'SALES_ORDER', entityId: holdEvent.id, summary: 'hold', after: { wmsCancelStatus: 'CANCELLED' } } as never })
  await db.wmsMutationEvent.create({ data: { connector: 'mintsoft', direction: 'OUTBOUND', action: 'order_cancel', outcome: 'FAILED', entityType: 'SALES_ORDER', entityId: failedCancel.id, summary: 'cancel failed', after: { wmsCancelStatus: 'CANCELLED' } } as never })
  // A payload that could not be built: provably never sent.
  await db.wmsOrderPushLink.create({ data: { orderId: validationFailed.id, connector: 'mintsoft', state: 'VALIDATION_FAILED', attempts: 0, lastAttemptAt: new Date() } as never })
  const warehouse = await db.warehouse.create({ data: { code: `HON-${randomUUID().slice(0, 8)}`, name: 'Honesty warehouse', syncToStore: true, availableForSale: true } })
  // A PENDING shipment is not despatch (it is the shape every open order has); a SHIPPED shipment on an order that is not yet SHIPPED is a partial dispatch.
  await db.shipment.create({ data: { orderId: withShipment.id, warehouseId: warehouse.id } })
  await db.shipment.create({ data: { orderId: partial.id, warehouseId: warehouse.id, status: 'SHIPPED', shippedAt: new Date() } as never })
  if (opts.accounting) await db.accountingSyncLog.create({ data: { connector: 'xero', type: 'SALES_INVOICE', referenceType: 'SalesOrder', referenceId: despatched.id, status: 'SYNCED', payload: { contactName: NAME } } as never })
  const orderIds = [validationAttempted.id, holdEvent.id, failedCancel.id, despatched.id, open.id, cancelled.id, merged.id, confirmedCancel.id, notFoundCancel.id, legacyNoId.id, noLink.id, withShipment.id, partial.id, ambiguousA.id, ambiguousB.id, validationFailed.id]
  return {
    customerId: customer.id, orderIds, ids: { despatched: despatched.id, open: open.id, merged: merged.id, pendingShipment: withShipment.id, partial: partial.id, ambiguousA: ambiguousA.id, ambiguousB: ambiguousB.id, notFoundCancel: notFoundCancel.id, legacyNoId: legacyNoId.id, cancelledNoEvidence: cancelled.id, validationAttempted: validationAttempted.id, holdEvent: holdEvent.id, failedCancel: failedCancel.id },
    async cleanup() {
      await db.notification.deleteMany({ where: { title: 'Personal data remains in the warehouse', createdAt: { gte: new Date(Date.now() - 600_000) } } })
      await db.wmsMutationEvent.deleteMany({ where: { entityId: { in: orderIds } } })
      await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: orderIds } } })
      await db.shipment.deleteMany({ where: { orderId: { in: orderIds } } })
      await db.wmsOrderPushLink.deleteMany({ where: { orderId: { in: orderIds } } })
      await db.activityLog.deleteMany({ where: { entityId: { in: [...orderIds, customer.id] } } })
      await db.salesOrder.deleteMany({ where: { id: { in: orderIds } } })
      await db.customer.deleteMany({ where: { id: customer.id } })
      await db.warehouse.deleteMany({ where: { id: warehouse.id } })
    },
  }
}

async function proof(db: Db, customerId: string) {
  const row = await db.activityLog.findFirstOrThrow({ where: { entityType: 'CUSTOMER', entityId: customerId, action: 'gdpr_erasure_recorded' } })
  return row.metadata as { systems: Record<string, string>; warehouse: { linkedOrders: number; despatched: number; open: number; cancelled: number; notPushed: number; ambiguous: number; merged: number; openOrders: Array<{ orderId: string; warehouseOrderNumber: string | null }>; ambiguousOrders: Array<{ orderId: string; warehouseOrderNumber: string | null }> }; trigger: string }
}

function noNetwork() {
  const original = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async () => { calls += 1; throw new Error('an erasure test must make no network call') }) as typeof fetch
  return { calls: () => calls, restore: () => { globalThis.fetch = original } }
}

test('[erasure record] the per-system verdicts and the warehouse enumeration are real, and nothing is written to any external system', { skip }, async (t) => {
  const db = await loadDb()
  const fx = await seed(db, { accounting: true })
  const net = noNetwork()
  t.after(async () => { net.restore(); await fx.cleanup() })
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const since = new Date()
  const result = await eraseCustomerPersonalData(fx.customerId, { trigger: 'ON_REQUEST', userId: null })
  assert.equal(result.success, true, JSON.stringify(result))
  const p = await proof(db, fx.customerId)
  // The warehouse's copy, order by order: only the SHIPPED order is despatched. The plain processing order, the MERGED one, the order with a PENDING shipment and the
  // partly shipped order (a SHIPPED shipment, order not yet SHIPPED) are all OPEN and listed. The cancelled link is closed. A link that provably never sent holds nothing
  // (never claimed, and the one whose payload could not be built). Two creates whose outcome was never recorded are AMBIGUOUS and listed. The order with no link is not counted.
  assert.deepEqual({ ...p.warehouse, openOrders: undefined, ambiguousOrders: undefined }, { linkedOrders: 10, despatched: 1, open: 4, cancelled: 1, notPushed: 1, ambiguous: 8, merged: 1, openOrders: undefined, ambiguousOrders: undefined })
  assert.deepEqual(p.warehouse.openOrders.map((o) => o.warehouseOrderNumber).sort(), ['MS-2', 'MS-5+MS-6', 'MS-7', 'MS-8'])
  assert.deepEqual(p.warehouse.openOrders.map((o) => o.orderId).sort(), [fx.ids.open, fx.ids.merged, fx.ids.pendingShipment, fx.ids.partial].sort())
  assert.deepEqual(p.warehouse.ambiguousOrders.map((o) => o.orderId).sort(), [fx.ids.ambiguousA, fx.ids.ambiguousB, fx.ids.notFoundCancel, fx.ids.legacyNoId, fx.ids.cancelledNoEvidence, fx.ids.validationAttempted, fx.ids.holdEvent, fx.ids.failedCancel].sort())
  assert.ok(p.warehouse.ambiguousOrders.some((o) => o.orderId === fx.ids.notFoundCancel && o.warehouseOrderNumber === 'MS-11'), 'a NOT_FOUND cancellation is listed with its warehouse number')
  assert.equal(p.systems.warehouse, 'refused', 'open orders: IMS wrote nothing to the live warehouse')
  assert.equal(p.systems.accounting, 'retained-legal-obligation', 'the Xero contact is left as it is, pending the accountant')
  assert.equal(p.systems.storefront, 'not-attempted', 'an operator-requested erasure does not touch the storefront')
  assert.equal(p.systems.carrierPortal, 'not-attempted')
  assert.equal(net.calls(), 0, 'no external call of any kind')
  // The proof carries no identity.
  assert.doesNotMatch(JSON.stringify(p), new RegExp(`${NAME}|${EMAIL.replace(/[+.]/g, '\\$&')}`))
  // The operator is told at once, with a count and the request id and nothing about the person; the result carries the same count.
  if (result.success) { assert.equal(result.warehouse.open, 4); assert.equal(result.warehouse.ambiguous, 8) }
  const notes = await db.notification.findMany({ where: { title: 'Personal data remains in the warehouse', createdAt: { gte: since } } })
  assert.equal(notes.length, 1)
  assert.match(notes[0]!.message, /^4 open warehouse orders still hold.*8 warehouse orders may exist there/)
  assert.doesNotMatch(JSON.stringify(notes), new RegExp(`${NAME}|${EMAIL.replace(/[+.]/g, '\\$&')}`))
  // THE READ-ONLY VIEW shows the record and carries no erased value.
  const { listErasureRecords } = await import('@/lib/domain/erasure/erasure-record-view')
  const rows = (await listErasureRecords({ onlyObligations: true, limit: 200 })).rows
  const mine = rows.find((r) => r.warehouse?.openOrders.some((o) => o.orderId === fx.ids.open))
  assert.ok(mine, 'the record is listed')
  assert.equal(mine!.systems.accounting, 'retained-legal-obligation')
  assert.equal(mine!.warehouse!.open, 4)
  assert.equal(mine!.warehouse!.ambiguousOrders.length, 8)
  assert.equal(mine!.orderCount, 16)
  assert.doesNotMatch(JSON.stringify(rows), new RegExp(`${NAME}|${EMAIL.replace(/[+.]/g, '\\$&')}`), 'the view shows no erased value')
  // The erased orders' own push guard is untouched: the link of an open order is still there and still not sent anywhere.
  assert.equal(await db.wmsOrderPushLink.count({ where: { orderId: { in: fx.orderIds } } }), 15)
})

test('[erasure record] anonymiseCustomer returns the count and a warning for open warehouse orders, and no warning when there are none', { skip }, async (t) => {
  const db = await loadDb()
  const withOpen = await seed(db, { accounting: false })
  t.after(() => withOpen.cleanup())
  const { anonymiseCustomer } = await import('@/app/actions/customers')
  const first = await anonymiseCustomer(withOpen.customerId, [withOpen.customerId])
  assert.equal(first.success, true)
  assert.equal(first.openWarehouseOrders, 4)
  assert.equal(first.ambiguousWarehouseOrders, 8)
  assert.match(first.warning ?? '', /4 open warehouse orders/)
  assert.match(first.warning ?? '', /8 warehouse orders may exist there/)
  assert.match(first.warning ?? '', /by hand in the warehouse system/)
  assert.doesNotMatch(JSON.stringify(first), new RegExp(`${NAME}|${EMAIL.replace(/[+.]/g, '\\$&')}`))
  assert.equal((await proof(db, withOpen.customerId)).systems.accounting, 'not-applicable', 'no ledger rows: nothing held there')
  // CONTROL: a customer whose orders are all despatched gets no warning and no notification.
  const customer = await db.customer.create({ data: { firstName: 'Zebediah', lastName: 'Quillfeather', email: `${randomUUID().slice(0, 8)}@example.test` } })
  const order = await db.salesOrder.create({ data: { orderNumber: `HON-${randomUUID().slice(0, 8)}`, status: 'DELIVERED', currency: 'GBP', customerId: customer.id, customerName: NAME, subtotalForeign: 1, totalForeign: 1, subtotalBase: 1, totalBase: 1 } as never })
  await db.wmsOrderPushLink.create({ data: { orderId: order.id, connector: 'mintsoft', externalOrderId: 'm-9', externalOrderNumber: 'MS-9', state: 'SYNCED' } as never })
  // A COMPLETED order is despatched too.
  const completed = await db.salesOrder.create({ data: { orderNumber: `HON-${randomUUID().slice(0, 8)}`, status: 'COMPLETED', currency: 'GBP', customerId: customer.id, customerName: NAME, subtotalForeign: 1, totalForeign: 1, subtotalBase: 1, totalBase: 1 } as never })
  await db.wmsOrderPushLink.create({ data: { orderId: completed.id, connector: 'mintsoft', externalOrderId: 'm-9c', externalOrderNumber: 'MS-9C', state: 'SYNCED' } as never })
  t.after(async () => { await db.wmsOrderPushLink.deleteMany({ where: { orderId: { in: [order.id, completed.id] } } }); await db.activityLog.deleteMany({ where: { entityId: { in: [order.id, completed.id, customer.id] } } }); await db.salesOrder.deleteMany({ where: { id: { in: [order.id, completed.id] } } }); await db.customer.deleteMany({ where: { id: customer.id } }) })
  const before = await db.notification.count({ where: { title: 'Personal data remains in the warehouse' } })
  const second = await anonymiseCustomer(customer.id, [customer.id])
  assert.deepEqual(second, { success: true, erasedRecords: 1 })
  const control = await proof(db, customer.id)
  assert.equal(control.systems.warehouse, 'not-technically-possible', 'despatched only: the warehouse cannot be made to erase it')
  assert.equal(control.warehouse.despatched, 2, 'DELIVERED and COMPLETED are both despatched')
  assert.equal(control.warehouse.open, 0)
  assert.equal(await db.notification.count({ where: { title: 'Personal data remains in the warehouse' } }), before)
})

test('[erasure record] the trigger decides the storefront verdict: a mirrored erasure is erased-at-source', { skip }, async (t) => {
  const db = await loadDb()
  const fx = await seed(db, { accounting: false })
  t.after(() => fx.cleanup())
  const { eraseOrderPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const result = await eraseOrderPersonalData(fx.ids.open, { trigger: 'MIRRORED_FROM_STOREFRONT', userId: null })
  assert.equal(result.success, true)
  const row = await db.activityLog.findFirstOrThrow({ where: { entityType: 'SALES_ORDER', entityId: fx.ids.open, action: 'gdpr_erasure_recorded' } })
  const meta = row.metadata as { systems: Record<string, string>; warehouse: { open: number } }
  assert.equal(meta.systems.storefront, 'erased-at-source')
  assert.equal(meta.systems.warehouse, 'refused')
  assert.equal(meta.warehouse.open, 1)
  // The mirror path tells the operator too.
  assert.ok(await db.notification.count({ where: { title: 'Personal data remains in the warehouse', createdAt: { gte: new Date(Date.now() - 60_000) } } }) >= 1)
})

test('[erasure record] an ambiguous create alone is never "nothing held"; a retained credit-note id alone is "retained-legal-obligation"', { skip }, async (t) => {
  const db = await loadDb()
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const customer = await db.customer.create({ data: { firstName: 'Zebediah', lastName: 'Quillfeather', email: `${randomUUID().slice(0, 8)}@example.test` } })
  const order = await db.salesOrder.create({ data: { orderNumber: `HON-${randomUUID().slice(0, 8)}`, status: 'PROCESSING', currency: 'GBP', customerId: customer.id, customerName: NAME, subtotalForeign: 1, totalForeign: 1, subtotalBase: 1, totalBase: 1 } as never })
  await db.wmsOrderPushLink.create({ data: { orderId: order.id, connector: 'mintsoft', state: 'AMBIGUOUS_CREATE' } as never })
  // The ledger holds only a retained credit note id (the sync rows are long purged).
  const refund = await db.salesOrderRefund.create({ data: { orderId: order.id, reason: 'damaged', totalForeign: 1, totalBase: 1, accountingCreditNoteId: `cn-${randomUUID()}` } as never })
  t.after(async () => { await db.wmsOrderPushLink.deleteMany({ where: { orderId: order.id } }); await db.salesOrderRefund.deleteMany({ where: { id: refund.id } }); await db.notification.deleteMany({ where: { title: 'Personal data remains in the warehouse', createdAt: { gte: new Date(Date.now() - 600_000) } } }); await db.activityLog.deleteMany({ where: { entityId: { in: [order.id, customer.id] } } }); await db.salesOrder.deleteMany({ where: { id: order.id } }); await db.customer.deleteMany({ where: { id: customer.id } }) })
  assert.equal((await eraseCustomerPersonalData(customer.id, { trigger: 'ON_REQUEST', userId: null })).success, true)
  const p = await proof(db, customer.id)
  assert.equal(p.warehouse.ambiguous, 1)
  assert.deepEqual(p.warehouse.ambiguousOrders, [{ orderId: order.id, warehouseOrderNumber: null }])
  assert.equal(p.systems.warehouse, 'refused', 'an ambiguous create is never read as "nothing held"')
  assert.equal(p.systems.accounting, 'retained-legal-obligation', 'a retained credit note id alone still means the ledger holds the document and its contact')
  // An ambiguous-only erasure still raises the operator notice (it is an obligation to verify).
  const notes = await db.notification.findMany({ where: { title: 'Personal data remains in the warehouse', message: { contains: '1 warehouse order may exist there' } } })
  assert.ok(notes.length >= 1, 'the notice is raised for an ambiguous-only erasure')
})

test('[erasure record] anonymiseCustomer warns for an ambiguous-only customer, and a retained invoice id alone is retained-legal-obligation', { skip }, async (t) => {
  const db = await loadDb()
  const { anonymiseCustomer } = await import('@/app/actions/customers')
  const customer = await db.customer.create({ data: { firstName: 'Zebediah', lastName: 'Quillfeather', email: `${randomUUID().slice(0, 8)}@example.test` } })
  const order = await db.salesOrder.create({ data: { orderNumber: `HON-${randomUUID().slice(0, 8)}`, status: 'PROCESSING', currency: 'GBP', customerId: customer.id, customerName: NAME, subtotalForeign: 1, totalForeign: 1, subtotalBase: 1, totalBase: 1, accountingInvoiceId: `inv-${randomUUID()}` } as never })
  await db.wmsOrderPushLink.create({ data: { orderId: order.id, connector: 'mintsoft', state: 'AMBIGUOUS_CREATE' } as never })
  t.after(async () => { await db.wmsOrderPushLink.deleteMany({ where: { orderId: order.id } }); await db.notification.deleteMany({ where: { title: 'Personal data remains in the warehouse', createdAt: { gte: new Date(Date.now() - 600_000) } } }); await db.activityLog.deleteMany({ where: { entityId: { in: [order.id, customer.id] } } }); await db.salesOrder.deleteMany({ where: { id: order.id } }); await db.customer.deleteMany({ where: { id: customer.id } }) })
  const result = await anonymiseCustomer(customer.id, [customer.id])
  assert.equal(result.success, true)
  assert.equal(result.openWarehouseOrders, 0)
  assert.equal(result.ambiguousWarehouseOrders, 1)
  assert.match(result.warning ?? '', /1 warehouse order may exist there/)
  assert.equal((await proof(db, customer.id)).systems.accounting, 'retained-legal-obligation', 'an invoice id alone means the ledger holds the document')
})

test('[erasure record] an order erasure whose customer stays live still sees the customer\'s ledger contact: contact-only is retained-legal-obligation', { skip }, async (t) => {
  const db = await loadDb()
  const { eraseOrderPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const customer = await db.customer.create({ data: { firstName: 'Zebediah', lastName: 'Quillfeather', email: `${randomUUID().slice(0, 8)}@example.test`, accountingContactId: `contact-${randomUUID()}` } as never })
  const mk = () => db.salesOrder.create({ data: { orderNumber: `HON-${randomUUID().slice(0, 8)}`, status: 'DELIVERED', currency: 'GBP', customerId: customer.id, customerName: NAME, subtotalForeign: 1, totalForeign: 1, subtotalBase: 1, totalBase: 1 } as never })
  const target = await mk(); const other = await mk()
  t.after(async () => { await db.activityLog.deleteMany({ where: { entityId: { in: [target.id, other.id, customer.id] } } }); await db.salesOrder.deleteMany({ where: { id: { in: [target.id, other.id] } } }); await db.customer.deleteMany({ where: { id: customer.id } }) })
  const result = await eraseOrderPersonalData(target.id, { trigger: 'ON_REQUEST', userId: null })
  assert.equal(result.success, true)
  if (result.success && !result.already) assert.equal(result.customerErased, false, 'PRECONDITION: the customer stays live (another live order)')
  const row = await db.activityLog.findFirstOrThrow({ where: { entityType: 'SALES_ORDER', entityId: target.id, action: 'gdpr_erasure_recorded' } })
  assert.equal((row.metadata as { systems: Record<string, string> }).systems.accounting, 'retained-legal-obligation', 'a contact the ledger holds for the live customer is never "nothing held"')
})

test('[erasure record view] a record beyond 200 newer ones is reachable by paging, by the obligations filter and by request id; it lists the IMS order numbers', { skip }, async (t) => {
  const db = await loadDb()
  const fx = await seed(db, { accounting: false })
  const uid = randomUUID().slice(0, 8)
  t.after(async () => { await db.activityLog.deleteMany({ where: { id: { startsWith: `pgrec-${uid}-` } } }); await fx.cleanup() })
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const { listErasureRecords } = await import('@/lib/domain/erasure/erasure-record-view')
  assert.equal((await eraseCustomerPersonalData(fx.customerId, { trigger: 'ON_REQUEST', userId: null })).success, true)
  const real = await db.activityLog.findFirstOrThrow({ where: { entityType: 'CUSTOMER', entityId: fx.customerId, action: 'gdpr_erasure_recorded' } })
  const realRequestId = (real.metadata as { requestId: string }).requestId
  // 210 NEWER records (nothing outstanding in them): the real one is now the 211th, past any 200-row list.
  const N = 210
  await db.$executeRaw`
    INSERT INTO "activity_logs" ("id", "entityType", "entityId", "action", "tag", "level", "description", "metadata", "createdAt")
    SELECT ${`pgrec-${uid}-`} || g, 'CUSTOMER', 'pgrec-' || g, 'gdpr_erasure_recorded', 'sales', 'INFO', 'Personal data erased (see metadata for the request, scope and per-system verdicts)',
           jsonb_build_object('requestId', ${`pgrec-${uid}-`} || g, 'erasedAt', now(), 'trigger', 'ON_REQUEST', 'orderIds', '[]'::jsonb, 'counts', '{}'::jsonb, 'systems', '{}'::jsonb,
                              'warehouse', jsonb_build_object('linkedOrders', 0, 'open', 0, 'ambiguous', 0, 'despatched', 0, 'cancelled', 0, 'notPushed', 0, 'merged', 0, 'openOrders', '[]'::jsonb, 'ambiguousOrders', '[]'::jsonb)),
           now() + (g || ' seconds')::interval
      FROM generate_series(1, ${N}) g`
  // PAGING: the real record is reached by following the cursor, and only after more than 200 newer rows.
  // Two more records that leave something outstanding: one with a single OPEN order, one with a single AMBIGUOUS order (the filter must show both).
  for (const [k, w] of [['open', { open: 1, ambiguous: 0 }], ['ambiguous', { open: 0, ambiguous: 1 }]] as const) {
    await db.$executeRaw`
      INSERT INTO "activity_logs" ("id", "entityType", "entityId", "action", "tag", "level", "description", "metadata", "createdAt")
      VALUES (${`pgrec-${uid}-${k}`}, 'CUSTOMER', ${`pgrec-${k}`}, 'gdpr_erasure_recorded', 'sales', 'INFO', 'Personal data erased (see metadata for the request, scope and per-system verdicts)',
              ${JSON.stringify({ requestId: `pgrec-${uid}-${k}`, erasedAt: new Date().toISOString(), trigger: 'ON_REQUEST', orderIds: [], counts: {}, systems: {}, warehouse: { linkedOrders: 1, despatched: 0, cancelled: 0, notPushed: 0, merged: 0, openOrders: [], ambiguousOrders: [], ...w } })}::jsonb, now() + interval '1000 seconds')`
  }
  let cursor: string | undefined
  let seen = 0; let pages = 0; let found = false
  const allIds: string[] = []
  for (let i = 0; i < 20 && !found; i += 1) {
    const page = await listErasureRecords({ cursor, limit: 50 })
    pages += 1
    assert.ok(page.rows.length <= 50, 'a page never exceeds its limit')
    for (const r of page.rows) { allIds.push(r.requestId); if (r.requestId === realRequestId) found = true; else seen += 1 }
    if (!page.nextCursor) break
    cursor = page.nextCursor
  }
  assert.ok(found, 'the record is reachable by paging')
  assert.equal(new Set(allIds).size, allIds.length, 'paging never repeats a record')
  assert.ok(seen >= N + 2, `it sits beyond ${N + 2} newer rows (saw ${seen} first, in ${pages} pages)`)
  // FILTER: the obligations filter shows it on the first page.
  const filtered = await listErasureRecords({ onlyObligations: true, limit: 50 })
  const mine = filtered.rows.find((r) => r.requestId === realRequestId)
  assert.ok(mine, 'the obligations filter shows it on the first page')
  for (const k of ['open', 'ambiguous']) assert.ok(filtered.rows.some((r) => r.requestId === `pgrec-${uid}-${k}`), `the filter shows a record with a single ${k} order`)
  assert.ok(filtered.rows.every((r) => (r.warehouse?.open ?? 0) > 0 || (r.warehouse?.ambiguous ?? 0) > 0), 'the filter shows only records with something outstanding')
  // LOOKUP: by request id, exactly that record.
  const looked = await listErasureRecords({ requestId: realRequestId })
  assert.deepEqual(looked.rows.map((r) => r.requestId), [realRequestId])
  assert.equal(looked.nextCursor, null)
  // The IMS order numbers of the listed warehouse orders come with the record, so an order with no warehouse number is still identifiable by its IMS order.
  const open = await db.salesOrder.findUniqueOrThrow({ where: { id: fx.ids.open }, select: { orderNumber: true } })
  assert.equal(mine!.orderNumbers[fx.ids.open], open.orderNumber)
  assert.doesNotMatch(JSON.stringify([...filtered.rows, ...looked.rows]), new RegExp(`${NAME}|${EMAIL.replace(/[+.]/g, '\\$&')}`), 'identity-free')
})

test('[erasure record] a cancellation the warehouse confirmed is NOT proof once a reconcile found the order still active: open finding = ambiguous, resolved = closed', { skip }, async (t) => {
  const db = await loadDb()
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const make = async (resolved: boolean) => {
    const customer = await db.customer.create({ data: { firstName: 'Zebediah', lastName: 'Quillfeather', email: `${randomUUID().slice(0, 8)}@example.test` } })
    const order = await db.salesOrder.create({ data: { orderNumber: `HON-${randomUUID().slice(0, 8)}`, status: 'CANCELLED', currency: 'GBP', customerId: customer.id, customerName: NAME, subtotalForeign: 1, totalForeign: 1, subtotalBase: 1, totalBase: 1 } as never })
    await db.wmsOrderPushLink.create({ data: { orderId: order.id, connector: 'mintsoft', externalOrderId: 'm-20', externalOrderNumber: 'MS-20', state: 'CANCELLED' } as never })
    await db.wmsMutationEvent.create({ data: { connector: 'mintsoft', direction: 'OUTBOUND', action: 'order_cancel', outcome: 'SUCCEEDED', entityType: 'SALES_ORDER', entityId: order.id, summary: 'cancel', after: { state: 'CANCELLED', wmsCancelStatus: 'CANCELLED' } } as never })
    await db.wmsOrderDiscrepancy.create({ data: { connector: 'mintsoft', orderId: order.id, category: 'ACTIVE_AFTER_CANCEL', status: resolved ? 'RESOLVED' : 'OPEN', externalOrderNumber: 'MS-20', resolvedAt: resolved ? new Date() : null } as never })
    t.after(async () => { await db.wmsOrderDiscrepancy.deleteMany({ where: { orderId: order.id } }); await db.wmsMutationEvent.deleteMany({ where: { entityId: order.id } }); await db.wmsOrderPushLink.deleteMany({ where: { orderId: order.id } }); await db.notification.deleteMany({ where: { title: 'Personal data remains in the warehouse', createdAt: { gte: new Date(Date.now() - 600_000) } } }); await db.activityLog.deleteMany({ where: { entityId: { in: [order.id, customer.id] } } }); await db.salesOrder.deleteMany({ where: { id: order.id } }); await db.customer.deleteMany({ where: { id: customer.id } }) })
    return { customerId: customer.id, orderId: order.id }
  }
  const active = await make(false)
  assert.equal((await eraseCustomerPersonalData(active.customerId, { trigger: 'ON_REQUEST', userId: null })).success, true)
  const a = await proof(db, active.customerId)
  assert.equal(a.warehouse.cancelled, 0)
  assert.equal(a.warehouse.ambiguous, 1)
  assert.deepEqual(a.warehouse.ambiguousOrders, [{ orderId: active.orderId, warehouseOrderNumber: 'MS-20' }])
  assert.equal(a.systems.warehouse, 'refused')
  // CONTROL: the same order with the finding RESOLVED is closed.
  const resolved = await make(true)
  assert.equal((await eraseCustomerPersonalData(resolved.customerId, { trigger: 'ON_REQUEST', userId: null })).success, true)
  const r = await proof(db, resolved.customerId)
  assert.equal(r.warehouse.cancelled, 1)
  assert.equal(r.warehouse.ambiguous, 0)
  assert.equal(r.systems.warehouse, 'not-technically-possible')
})

test('[erasure record] the operator notice commits WITH the erasure: a failed notice insert rolls the erasure back; the normal path writes exactly one notice per erasure', { skip }, async (t) => {
  const db = await loadDb()
  const fx = await seed(db, { accounting: false })
  t.after(async () => { await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS zz_fail_notice ON "notifications"`); await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS zz_fail_notice()`); await fx.cleanup() })
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const since = new Date()
  await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION zz_fail_notice() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."title" = 'Personal data remains in the warehouse' THEN RAISE EXCEPTION 'injected notice failure'; END IF; RETURN NEW; END $$`)
  await db.$executeRawUnsafe(`CREATE TRIGGER zz_fail_notice BEFORE INSERT ON "notifications" FOR EACH ROW EXECUTE FUNCTION zz_fail_notice()`)
  const failed = await eraseCustomerPersonalData(fx.customerId, { trigger: 'ON_REQUEST', userId: null })
  assert.equal(failed.success, false, 'the erasure fails rather than committing without its alert')
  assert.equal((await db.customer.findUniqueOrThrow({ where: { id: fx.customerId } })).gdprAnonymisedAt, null, 'rolled back: the customer is not erased')
  assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: fx.ids.open } })).erasedAt, null)
  assert.equal(await db.activityLog.count({ where: { entityType: 'CUSTOMER', entityId: fx.customerId, action: 'gdpr_erasure_recorded' } }), 0, 'no record without the alert')
  assert.equal(await db.notification.count({ where: { title: 'Personal data remains in the warehouse', createdAt: { gte: since } } }), 0)
  // The failure is visible (an ERROR activity row for the failed erasure).
  assert.ok(await db.activityLog.count({ where: { entityType: 'CUSTOMER', entityId: fx.customerId, action: 'gdpr_erasure_failed', level: 'ERROR' } }) >= 1)
  // The fault is removed: the retry commits the erasure and exactly ONE notice.
  await db.$executeRawUnsafe(`DROP TRIGGER zz_fail_notice ON "notifications"`)
  const ok = await eraseCustomerPersonalData(fx.customerId, { trigger: 'ON_REQUEST', userId: null })
  assert.equal(ok.success, true)
  const notes = await db.notification.findMany({ where: { title: 'Personal data remains in the warehouse', createdAt: { gte: since } } })
  assert.equal(notes.length, 1)
  assert.equal(notes[0]!.userId, null, 'a broadcast: every user sees it')
  assert.equal(notes[0]!.actionUrl, '/settings/erasure?filter=obligations')
  if (ok.success) assert.match(notes[0]!.message, new RegExp(ok.requestId))
})

test('[erasure record] an upstream order number that carries a name or an email never reaches the record or the view; a plain token does', { skip }, async (t) => {
  const db = await loadDb()
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const { listErasureRecords } = await import('@/lib/domain/erasure/erasure-record-view')
  const dirtyNumber = `${NAME} ${EMAIL}`
  const customer = await db.customer.create({ data: { firstName: 'Zebediah', lastName: 'Quillfeather', email: `${randomUUID().slice(0, 8)}@example.test` } })
  // The IMS order number can derive from the storefront's (a person can set it): it carries the name here.
  const badImsNumber = `${NAME.replace(' ', '-')}-${randomUUID().slice(0, 4)}@x.test`
  const mk = (orderNumber: string) => db.salesOrder.create({ data: { orderNumber, status: 'PROCESSING', currency: 'GBP', customerId: customer.id, customerName: NAME, subtotalForeign: 1, totalForeign: 1, subtotalBase: 1, totalBase: 1 } as never })
  const dirty = await mk(badImsNumber); const clean = await mk(`HON-${randomUUID().slice(0, 8)}`)
  await db.wmsOrderPushLink.create({ data: { orderId: dirty.id, connector: 'mintsoft', externalOrderId: 'm-30', externalOrderNumber: dirtyNumber, state: 'SYNCED' } as never })
  await db.wmsOrderPushLink.create({ data: { orderId: clean.id, connector: 'mintsoft', externalOrderId: 'm-31', externalOrderNumber: 'MS-31', state: 'SYNCED' } as never })
  t.after(async () => { await db.notification.deleteMany({ where: { title: 'Personal data remains in the warehouse', createdAt: { gte: new Date(Date.now() - 600_000) } } }); await db.wmsOrderPushLink.deleteMany({ where: { orderId: { in: [dirty.id, clean.id] } } }); await db.activityLog.deleteMany({ where: { entityId: { in: [dirty.id, clean.id, customer.id] } } }); await db.salesOrder.deleteMany({ where: { id: { in: [dirty.id, clean.id] } } }); await db.customer.deleteMany({ where: { id: customer.id } }) })
  assert.equal((await eraseCustomerPersonalData(customer.id, { trigger: 'ON_REQUEST', userId: null })).success, true)
  const p = await proof(db, customer.id)
  const byId = Object.fromEntries(p.warehouse.openOrders.map((o) => [o.orderId, o as { warehouseOrderNumber: string | null; numberWithheld?: boolean }]))
  assert.deepEqual(byId[dirty.id], { orderId: dirty.id, warehouseOrderNumber: null, numberWithheld: true })
  assert.equal(byId[clean.id]!.warehouseOrderNumber, 'MS-31', 'a plain token is kept')
  const raw = JSON.stringify(await db.activityLog.findMany({ where: { entityId: customer.id, action: 'gdpr_erasure_recorded' } }))
  assert.doesNotMatch(raw, /Zebediah|Quillfeather|example\.test|x\.test/, 'the retained record carries neither the name nor the email')
  const view = JSON.stringify((await listErasureRecords({ onlyObligations: true, limit: 200 })).rows.filter((r) => r.customerId === customer.id))
  assert.ok(view.includes(dirty.id), 'PRECONDITION: the record is in the view')
  assert.doesNotMatch(view, /Zebediah|Quillfeather|example\.test|x\.test/, 'the view carries neither')
  // A hand-written legacy record with a free-text number is re-validated on READ.
  const { readErasureRecord } = await import('@/lib/domain/erasure/erasure-record-view')
  const legacy = readErasureRecord({ requestId: 'r', warehouse: { open: 1, openOrders: [{ orderId: 'o1', warehouseOrderNumber: dirtyNumber }], ambiguousOrders: [{ orderId: 'o2', warehouseOrderNumber: 'a b' }] } }, new Date())
  assert.doesNotMatch(JSON.stringify(legacy), /Zebediah|Quillfeather|example\.test/)
  assert.equal(legacy!.warehouse!.openOrders[0]!.numberWithheld, true)
})

test('[erasure record] a Xeroom-only customer (linked storefront orders, no IMS accounting id or contact) is retained-legal-obligation, dated from the order, not the erasure date', { skip }, async (t) => {
  const db = await loadDb()
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const mkCustomer = (email: string) => db.customer.create({ data: { firstName: 'Zebediah', lastName: 'Quillfeather', email } })
  const mkOrder = (customerId: string, status: string, extra: Record<string, unknown> = {}) => db.salesOrder.create({ data: { orderNumber: `XRM-${randomUUID().slice(0, 8)}`, status, currency: 'GBP', customerId, customerName: NAME, subtotalForeign: 1, totalForeign: 1, subtotalBase: 1, totalBase: 1, ...extra } as never })
  const linked = await mkCustomer(`x1.${randomUUID().slice(0, 8)}@example.test`)
  const control = await mkCustomer(`x2.${randomUUID().slice(0, 8)}@example.test`)
  // An ON_HOLD, unpaid, unfulfilled order linked to the storefront: Xeroom may have invoiced it.
  const onHold = await mkOrder(linked.id, 'ON_HOLD', { createdAt: new Date('2025-02-01T10:00:00Z') })
  await db.shoppingOrderLink.create({ data: { orderId: onHold.id, connector: 'woocommerce', externalOrderId: `wc-${randomUUID().slice(0, 8)}` } })
  // The control: an order with no storefront link and no IMS accounting id.
  const plain = await mkOrder(control.id, 'PROCESSING')
  const ids = [onHold.id, plain.id]
  t.after(async () => {
    await db.shoppingOrderLink.deleteMany({ where: { orderId: { in: ids } } })
    await db.activityLog.deleteMany({ where: { entityId: { in: [...ids, linked.id, control.id] } } })
    await db.salesOrder.deleteMany({ where: { id: { in: ids } } })
    await db.customer.deleteMany({ where: { id: { in: [linked.id, control.id] } } })
  })
  assert.equal((await eraseCustomerPersonalData(linked.id, { trigger: 'ON_REQUEST', userId: null })).success, true)
  assert.equal((await eraseCustomerPersonalData(control.id, { trigger: 'ON_REQUEST', userId: null })).success, true)
  const pl = await db.activityLog.findFirstOrThrow({ where: { entityType: 'CUSTOMER', entityId: linked.id, action: 'gdpr_erasure_recorded' } })
  const ml = pl.metadata as { systems: Record<string, string>; retention?: { accounting?: { retainUntil: string } } }
  assert.equal(ml.systems.accounting, 'retained-legal-obligation')
  assert.ok(ml.retention?.accounting?.retainUntil && ml.retention.accounting.retainUntil.startsWith('2031'), `dated from the order (2025) plus six years, got ${JSON.stringify(ml.retention)}`)
  const pc = await db.activityLog.findFirstOrThrow({ where: { entityType: 'CUSTOMER', entityId: control.id, action: 'gdpr_erasure_recorded' } })
  assert.equal((pc.metadata as { systems: Record<string, string> }).systems.accounting, 'not-applicable')
})

test('[erasure record] a customer with a storefront id is retained-legal-obligation dated from the ERASURE date, even beside an older imported posted order; an order-only erasure follows the order storefront id', { skip }, async (t) => {
  const db = await loadDb()
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const uniq = () => Math.floor(Math.random() * 1_000_000_000) + 1_000_000
  const mkCustomer = (extra: Record<string, unknown> = {}) => db.customer.create({ data: { firstName: 'Zebediah', lastName: 'Quillfeather', email: `sf.${randomUUID().slice(0, 8)}@example.test`, ...extra } })
  const mkOrder = (customerId: string, extra: Record<string, unknown> = {}) => db.salesOrder.create({ data: { orderNumber: `SFH-${randomUUID().slice(0, 8)}`, status: 'PROCESSING', currency: 'GBP', customerId, customerName: NAME, subtotalForeign: 1, totalForeign: 1, subtotalBase: 1, totalBase: 1, ...extra } as never })
  const onlyId = await mkCustomer({ externalCustomerId: uniq() })
  const idOnlyOrder = await mkOrder(onlyId.id)
  const withOld = await mkCustomer({ externalCustomerId: uniq() })
  const oldOrder = await mkOrder(withOld.id, { createdAt: new Date('2025-01-10T10:00:00Z') })
  await db.shoppingOrderLink.create({ data: { orderId: oldOrder.id, connector: 'woocommerce', externalOrderId: `wc-${randomUUID().slice(0, 8)}` } })
  const none = await mkCustomer()
  const noneOrder = await mkOrder(none.id)
  const keeper = await mkCustomer()
  const keeperOrder = await mkOrder(keeper.id, { externalCustomerId: uniq() })
  const keeperOther = await mkOrder(keeper.id) // keeps the customer live, so the erasure of keeperOrder is order-only
  // a customer with no id and no link whose ORDER carries a storefront id, beside an older Woo-linked 2025 order: the order id is the only signal
  const orderOnlyCust = await mkCustomer()
  const orderOnlyId = await mkOrder(orderOnlyCust.id, { externalCustomerId: uniq() })
  const orderOnlyOld = await mkOrder(orderOnlyCust.id, { createdAt: new Date('2025-01-10T10:00:00Z') })
  await db.shoppingOrderLink.create({ data: { orderId: orderOnlyOld.id, connector: 'woocommerce', externalOrderId: `wc-${randomUUID().slice(0, 8)}` } })
  const ids = [idOnlyOrder.id, oldOrder.id, noneOrder.id, keeperOrder.id, keeperOther.id, orderOnlyId.id, orderOnlyOld.id]
  const custs = [onlyId.id, withOld.id, none.id, keeper.id, orderOnlyCust.id]
  t.after(async () => {
    await db.shoppingOrderLink.deleteMany({ where: { orderId: { in: ids } } })
    await db.activityLog.deleteMany({ where: { entityId: { in: [...ids, ...custs] } } })
    await db.salesOrder.deleteMany({ where: { id: { in: ids } } })
    await db.customer.deleteMany({ where: { id: { in: custs } } })
  })
  for (const c of [onlyId, withOld, none, orderOnlyCust]) assert.equal((await eraseCustomerPersonalData(c.id, { trigger: 'ON_REQUEST', userId: null })).success, true)
  const rec = async (entityType: 'CUSTOMER' | 'SALES_ORDER', entityId: string) => (await db.activityLog.findFirstOrThrow({ where: { entityType, entityId, action: 'gdpr_erasure_recorded' } })).metadata as { systems: Record<string, string>; retention?: { accounting?: { retainUntil: string } } }
  const year = new Date().getUTCFullYear()
  const a = await rec('CUSTOMER', onlyId.id)
  assert.equal(a.systems.accounting, 'retained-legal-obligation')
  assert.ok(Number(a.retention!.accounting!.retainUntil.slice(0, 4)) >= year + 6, `from the erasure date, got ${JSON.stringify(a.retention)}`)
  const b = await rec('CUSTOMER', withOld.id)
  assert.equal(b.systems.accounting, 'retained-legal-obligation')
  assert.ok(Number(b.retention!.accounting!.retainUntil.slice(0, 4)) >= year + 6, `not from the 2025 order, got ${JSON.stringify(b.retention)}`)
  assert.equal((await rec('CUSTOMER', none.id)).systems.accounting, 'not-applicable')
  const oo = await rec('CUSTOMER', orderOnlyCust.id)
  assert.equal(oo.systems.accounting, 'retained-legal-obligation')
  assert.ok(Number(oo.retention!.accounting!.retainUntil.slice(0, 4)) >= year + 6, `order-only id dates from the erasure date, not the 2025 order, got ${JSON.stringify(oo.retention)}`)
  // an order-only erasure (the customer stays live): the order's own storefront customer id is the signal
  const { eraseOrderPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  assert.equal((await eraseOrderPersonalData(keeperOrder.id, { trigger: 'ON_REQUEST', userId: null })).success, true)
  const ko = await rec('SALES_ORDER', keeperOrder.id)
  assert.equal(ko.systems.accounting, 'retained-legal-obligation')
  assert.ok(Number(ko.retention!.accounting!.retainUntil.slice(0, 4)) >= year + 6, `order-only erasure dated from the erasure date, got ${JSON.stringify(ko.retention)}`)
})

test('[erasure record] the storefront signal from a customer\'s WooCommerce LINK alone counts; a non-WooCommerce link does not; an order-only erasure of a legacy order reads the live customer', { skip }, async (t) => {
  const db = await loadDb()
  const { eraseCustomerPersonalData, eraseOrderPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const uniq = () => String(Math.floor(Math.random() * 1_000_000_000) + 1_000_000)
  const mkCustomer = (extra: Record<string, unknown> = {}) => db.customer.create({ data: { firstName: 'Zebediah', lastName: 'Quillfeather', email: `lk.${randomUUID().slice(0, 8)}@example.test`, ...extra } })
  const created: string[] = []
  const mkOrder = async (customerId: string, extra: Record<string, unknown> = {}) => { const o = await db.salesOrder.create({ data: { orderNumber: `LKH-${randomUUID().slice(0, 8)}`, status: 'PROCESSING', currency: 'GBP', customerId, customerName: NAME, subtotalForeign: 1, totalForeign: 1, subtotalBase: 1, totalBase: 1, ...extra } as never }); created.push(o.id); return o }
  const old = new Date('2025-01-10T10:00:00Z')
  const wooOrderLink = (orderId: string) => db.shoppingOrderLink.create({ data: { orderId, connector: 'woocommerce', externalOrderId: uniq() } })
  // (a) no id on the row, only a WooCommerce link, an old Woo-linked order: the link is the signal
  const linkOnly = await mkCustomer()
  await db.shoppingCustomerLink.create({ data: { customerId: linkOnly.id, connector: 'woocommerce', externalCustomerId: uniq() } })
  const linkOnlyOrder = await mkOrder(linkOnly.id, { createdAt: old })
  await wooOrderLink(linkOnlyOrder.id)
  // (b) only a link of ANOTHER connector, an old order with no Woo link: no signal and no ledger trace
  const otherLink = await mkCustomer()
  await db.shoppingCustomerLink.create({ data: { customerId: otherLink.id, connector: 'other-shop', externalCustomerId: uniq() } })
  await mkOrder(otherLink.id, { createdAt: old })
  // (c) order-only erasure of a legacy order (no order-level id), the live customer has a WooCommerce link: dated from the erasure date
  const liveLink = await mkCustomer()
  await db.shoppingCustomerLink.create({ data: { customerId: liveLink.id, connector: 'woocommerce', externalCustomerId: uniq() } })
  const liveLinkOrder = await mkOrder(liveLink.id, { createdAt: old })
  await wooOrderLink(liveLinkOrder.id)
  await mkOrder(liveLink.id)
  // (d) same, but the live customer's only link is another connector's: still dated from the order (today's behaviour)
  const liveOther = await mkCustomer()
  await db.shoppingCustomerLink.create({ data: { customerId: liveOther.id, connector: 'other-shop', externalCustomerId: uniq() } })
  const liveOtherOrder = await mkOrder(liveOther.id, { createdAt: old })
  await wooOrderLink(liveOtherOrder.id)
  await mkOrder(liveOther.id)
  // (e) order-only erasure of a legacy order, the live customer carries its OWN storefront id on the row and no link at all
  const liveRow = await mkCustomer({ externalCustomerId: Number(uniq()) })
  const liveRowOrder = await mkOrder(liveRow.id, { createdAt: old })
  await wooOrderLink(liveRowOrder.id)
  await mkOrder(liveRow.id)
  const custs = [linkOnly.id, otherLink.id, liveLink.id, liveOther.id, liveRow.id]
  t.after(async () => {
    // by the ids recorded at creation: an order-only erasure sets the order's customerId to null, so a lookup by customer would miss it
    const orders = created
    await db.shoppingOrderLink.deleteMany({ where: { orderId: { in: orders } } })
    await db.activityLog.deleteMany({ where: { entityId: { in: [...orders, ...custs] } } })
    await db.salesOrder.deleteMany({ where: { id: { in: orders } } })
    await db.customer.deleteMany({ where: { id: { in: custs } } })
  })
  const year = new Date().getUTCFullYear()
  type Rec = { systems: Record<string, string>; retention?: { accounting?: { retainUntil: string } } }
  const rec = async (entityType: 'CUSTOMER' | 'SALES_ORDER', entityId: string) => (await db.activityLog.findFirstOrThrow({ where: { entityType, entityId, action: 'gdpr_erasure_recorded' } })).metadata as Rec
  const until = (r: Rec) => Number(r.retention!.accounting!.retainUntil.slice(0, 4))
  for (const c of [linkOnly, otherLink]) assert.equal((await eraseCustomerPersonalData(c.id, { trigger: 'ON_REQUEST', userId: null })).success, true)
  const a = await rec('CUSTOMER', linkOnly.id)
  assert.equal(a.systems.accounting, 'retained-legal-obligation')
  assert.ok(until(a) >= year + 6, `a WooCommerce link alone dates from the erasure date, got ${JSON.stringify(a.retention)}`)
  assert.equal((await rec('CUSTOMER', otherLink.id)).systems.accounting, 'not-applicable', 'a non-WooCommerce link is not a storefront signal')
  assert.equal((await eraseOrderPersonalData(liveLinkOrder.id, { trigger: 'ON_REQUEST', userId: null })).success, true)
  assert.equal((await eraseOrderPersonalData(liveOtherOrder.id, { trigger: 'ON_REQUEST', userId: null })).success, true)
  const c = await rec('SALES_ORDER', liveLinkOrder.id)
  assert.equal(c.systems.accounting, 'retained-legal-obligation')
  assert.ok(until(c) >= year + 6, `legacy order, live customer with a WooCommerce link: floored at the erasure date, got ${JSON.stringify(c.retention)}`)
  assert.equal((await eraseOrderPersonalData(liveRowOrder.id, { trigger: 'ON_REQUEST', userId: null })).success, true)
  const e = await rec('SALES_ORDER', liveRowOrder.id)
  assert.equal(e.systems.accounting, 'retained-legal-obligation')
  assert.ok(until(e) >= year + 6, `legacy order, live customer with its own storefront id on the row: floored at the erasure date, got ${JSON.stringify(e.retention)}`)
  const d = await rec('SALES_ORDER', liveOtherOrder.id)
  assert.equal(d.systems.accounting, 'retained-legal-obligation')
  assert.ok(until(d) < year + 6, `a non-WooCommerce link does not floor the date; dated from the 2025 order, got ${JSON.stringify(d.retention)}`)
})
