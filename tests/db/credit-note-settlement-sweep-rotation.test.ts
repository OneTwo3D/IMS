import '../helpers/xero-attested.ts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * The sales credit-note settlement sweep must not starve. Refunds that are not owed yet (here: a cash refund no one recorded against a PAID invoice) stay
 * candidates, and the sweep used to take the OLDEST window every tick, so once more than a window of them was stuck, a newer refund that WAS owed was never
 * reached. It now walks the candidates by (createdAt, id), resuming after the last one it evaluated. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
const FLAG = 'xero_credit_note_allocation_enabled'
const CURSOR = 'xero_credit_note_settlement_sweep_cursor'
const WINDOW = 3 // limit => page size 3, five pages => 15 candidates per tick
const STUCK = WINDOW * 5 + 4 // more than one tick can scan

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const [{ db }, processor] = await Promise.all([
    import('../../lib/db/index.ts'),
    import('../../lib/connectors/xero/sync-processor.ts'),
  ])
  return { db, processor }
}
type Deps = Awaited<ReturnType<typeof load>>

async function seedRefund(d: Deps, tag: string, opts: { paid: boolean; createdAt: Date }) {
  const invoiceId = `inv-${tag}`
  const creditNoteId = `cn-${tag}`
  const order = await d.db.salesOrder.create({
    data: {
      orderNumber: tag, status: 'PROCESSING', currency: 'GBP', fxRateToBase: 1,
      subtotalForeign: 100, totalForeign: 120, subtotalBase: 100, totalBase: 120, taxForeign: 20, taxBase: 20,
      paymentMethod: 'stripe', accountingInvoiceId: invoiceId, accountingInvoiceConnector: 'xero',
      paidAt: opts.paid ? new Date() : null,
    } as never,
    select: { id: true },
  })
  const refund = await d.db.salesOrderRefund.create({
    data: { orderId: order.id, totalForeign: 20, totalBase: 20, accountingCreditNoteId: creditNoteId, accountingCreditNoteConnector: 'xero', createdAt: opts.createdAt } as never,
    select: { id: true },
  })
  await d.db.accountingSyncLog.create({
    data: { connector: 'xero', type: 'SALES_INVOICE', status: 'SYNCED', referenceType: 'SalesOrder', referenceId: order.id, externalTransactionId: invoiceId, payload: {}, attemptStampingCustodyAt: new Date() } as never,
  })
  await d.db.accountingSyncLog.create({
    data: { connector: 'xero', type: 'CREDIT_NOTE', status: 'SYNCED', referenceType: 'SalesOrderRefund', referenceId: refund.id, externalTransactionId: creditNoteId, payload: { date: '2026-11-02' }, attemptStampingCustodyAt: new Date() } as never,
  })
  if (opts.paid) await d.db.payment.create({ data: { orderId: order.id, amount: 120, currency: 'GBP', method: 'stripe' } })
  return { orderId: order.id, refundId: refund.id }
}

test('[db] the settlement sweep reaches an owed refund behind more stuck not-yet-owed refunds than one tick scans, and queues nothing twice', { skip }, async (t) => {
  const d = await load()
  await d.db.setting.upsert({ where: { key: FLAG }, create: { key: FLAG, value: 'true' }, update: { value: 'true' } })
  await d.db.setting.deleteMany({ where: { key: CURSOR } })
  const seeded: Array<{ orderId: string; refundId: string }> = []
  t.after(async () => {
    const refundIds = seeded.map((s) => s.refundId)
    const orderIds = seeded.map((s) => s.orderId)
    const logs = await d.db.accountingSyncLog.findMany({ where: { referenceId: { in: [...refundIds, ...orderIds] } }, select: { id: true } })
    await d.db.integrationOutbox.deleteMany({ where: { OR: logs.map((l) => ({ idempotencyKey: { contains: l.id } })) } }).catch(() => undefined)
    await d.db.activityLog.deleteMany({ where: { entityId: { in: [...refundIds, ...orderIds] } } })
    await d.db.accountingSyncLog.deleteMany({ where: { id: { in: logs.map((l) => l.id) } } })
    await d.db.payment.deleteMany({ where: { orderId: { in: orderIds } } })
    await d.db.salesOrderRefund.deleteMany({ where: { id: { in: refundIds } } })
    await d.db.salesOrder.deleteMany({ where: { id: { in: orderIds } } })
    await d.db.setting.deleteMany({ where: { key: { in: [FLAG, CURSOR] } } })
  })

  // Stuck: a PAID invoice, a cash refund nobody recorded -> not owed. They are the OLDEST candidates.
  const stuckIds: string[] = []
  for (let i = 0; i < STUCK; i++) {
    const s = await seedRefund(d, `swp${randomUUID().slice(0, 8)}`, { paid: true, createdAt: new Date(Date.UTC(2020, 0, 1, 0, i)) })
    seeded.push(s)
    stuckIds.push(s.refundId)
  }
  // Owed: an UNPAID invoice's credit note is allocated to it. The NEWEST candidate.
  const owed = await seedRefund(d, `swp${randomUUID().slice(0, 8)}`, { paid: false, createdAt: new Date() })
  seeded.push(owed)

  const rowsFor = (id: string) => d.db.accountingSyncLog.findMany({ where: { type: 'CREDIT_NOTE_ALLOCATION' as never, referenceId: id }, select: { id: true } })
  const bound = Math.ceil((STUCK + 1) / (WINDOW * 5)) + 1
  let reachedAt = 0
  for (let tick = 1; tick <= bound; tick++) {
    await d.processor.reenqueueMissingSalesCreditNoteSettlements(WINDOW)
    if (!reachedAt && (await rowsFor(owed.refundId)).length > 0) reachedAt = tick
  }
  assert.ok(reachedAt > 0 && reachedAt <= bound, `the owed refund was reached within ${bound} ticks (reached at ${reachedAt})`)

  // Never twice: further full rotations leave exactly one row.
  for (let tick = 0; tick < bound * 2; tick++) await d.processor.reenqueueMissingSalesCreditNoteSettlements(WINDOW)
  assert.equal((await rowsFor(owed.refundId)).length, 1, 'the owed refund is queued exactly once')
  for (const id of stuckIds) assert.equal((await rowsFor(id)).length, 0, 'a refund that is not owed is never queued')
})

test('[db] the settlement sweep queues several owed refunds across ticks without skipping any when the per-tick cap stops it mid-window', { skip }, async (t) => {
  const d = await load()
  await d.db.setting.upsert({ where: { key: FLAG }, create: { key: FLAG, value: 'true' }, update: { value: 'true' } })
  await d.db.setting.deleteMany({ where: { key: CURSOR } })
  const seeded: Array<{ orderId: string; refundId: string }> = []
  t.after(async () => {
    const refundIds = seeded.map((s) => s.refundId)
    const orderIds = seeded.map((s) => s.orderId)
    const logs = await d.db.accountingSyncLog.findMany({ where: { referenceId: { in: [...refundIds, ...orderIds] } }, select: { id: true } })
    await d.db.integrationOutbox.deleteMany({ where: { OR: logs.map((l) => ({ idempotencyKey: { contains: l.id } })) } }).catch(() => undefined)
    await d.db.activityLog.deleteMany({ where: { entityId: { in: [...refundIds, ...orderIds] } } })
    await d.db.accountingSyncLog.deleteMany({ where: { id: { in: logs.map((l) => l.id) } } })
    await d.db.payment.deleteMany({ where: { orderId: { in: orderIds } } })
    await d.db.salesOrderRefund.deleteMany({ where: { id: { in: refundIds } } })
    await d.db.salesOrder.deleteMany({ where: { id: { in: orderIds } } })
    await d.db.setting.deleteMany({ where: { key: { in: [FLAG, CURSOR] } } })
  })
  const owedIds: string[] = []
  for (let i = 0; i < 4; i++) {
    const s = await seedRefund(d, `swq${randomUUID().slice(0, 8)}`, { paid: false, createdAt: new Date(Date.UTC(2020, 1, 1, 0, i)) })
    seeded.push(s)
    owedIds.push(s.refundId)
  }
  // limit 1: each tick queues one owed refund and stops; the mark must not jump past the ones not yet evaluated.
  for (let tick = 0; tick < 8; tick++) await d.processor.reenqueueMissingSalesCreditNoteSettlements(1)
  for (const id of owedIds) {
    const rows = await d.db.accountingSyncLog.findMany({ where: { type: 'CREDIT_NOTE_ALLOCATION' as never, referenceId: id }, select: { id: true } })
    assert.equal(rows.length, 1, `refund ${id} was queued exactly once`)
  }
})
