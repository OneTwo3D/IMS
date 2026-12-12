import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

import { Prisma } from '../../app/generated/prisma/client'
import { sumCogsSubledgerMovement } from '../../lib/domain/accounting/cogs-gl-reconciliation'
import { applyReturnInboundStockTx } from '../../lib/domain/sales/refund-service'
import { createReturnExpectationTx } from '../../lib/domain/sales/return-expectation'
import { receiveReturnAgainstExpectationsTx } from '../../lib/domain/sales/return-expectation-receipt'
import {
  findOverdueReturnsInTransit,
  listReturnsInTransit,
  writeOffReturnExpectationTx,
} from '../../lib/domain/sales/return-expectation-writeoff'

/**
 * THE OPERATOR WRITE-OFF OF A RETURN THAT NEVER ARRIVES, against a real database: the journal amounts, the sub-ledger, idempotency,
 * partial write-offs (alone and with a later arrival), the owner's proof rule and the 30-day alert.
 *
 * GATED on RUN_DB_RETENTION_TESTS with the REQUIRE_DB_RETENTION_TESTS tripwire (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/return-expectation-writeoff.test.ts would have been skipped. Fix the invocation (npm run test:db).')
}

class RollbackProbe extends Error {}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tx = any

async function withRollback<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db')
  let captured: T | undefined
  try {
    await db.$transaction(async (tx: unknown) => {
      captured = await fn(tx as Tx)
      throw new RollbackProbe()
    }, { timeout: 60_000, maxWait: 30_000 })
  } catch (error) {
    if (!(error instanceof RollbackProbe)) throw error
  }
  return captured as T
}

// The enqueue resolves the active ledger over the POOL, so the settings that make Xero the active ledger are COMMITTED here (the scratch database
// is private) and removed again afterwards; every test body still runs in a transaction that rolls back.
const LEDGER_SETTINGS: Array<[string, string]> = [
  ['plugin_xero_enabled', 'true'], ['xero_sync_enabled', 'true'], ['xero_transit_account', '1250'], ['xero_cogs_account', '5000'], ['xero_inventory_account', '1200'],
]
test.before(async () => {
  if (skip) return
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('../../lib/db')
  for (const [key, value] of LEDGER_SETTINGS) await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
})
test.after(async () => {
  if (skip) return
  const { db } = await import('../../lib/db')
  await db.setting.deleteMany({ where: { key: { in: LEDGER_SETTINGS.map(([key]) => key) } } })
})

const LIVE = { connector: 'xero', syncEnabled: true } as const
const OFF = { connector: null, syncEnabled: false } as const
const NOW = new Date('2026-12-12T12:00:00Z')

async function setSetting(tx: Tx, key: string, value: string) {
  await tx.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
}

/** An order, one in-transit refund of 3 units at 10 each (transit debit 30), its valued document, and the refund's queued COGS reversal row. */
async function seed(tx: Tx, options: { ledger?: boolean; qty?: number } = {}) {
  const suffix = randomUUID().slice(0, 8)
  const qty = options.qty ?? 3
  const product = await tx.product.create({ data: { sku: `WO-${suffix}`, name: `wo ${suffix}`, type: 'SIMPLE' }, select: { id: true, sku: true } })
  const warehouse = await tx.warehouse.create({ data: { code: `WO${suffix}`, name: `wo ${suffix}` }, select: { id: true } })
  const order = await tx.salesOrder.create({
    data: {
      orderNumber: `WO-${suffix}`, status: 'SHIPPED', currency: 'GBP', fxRateToBase: new Prisma.Decimal('1'),
      subtotalForeign: new Prisma.Decimal('100'), totalForeign: new Prisma.Decimal('100'), subtotalBase: new Prisma.Decimal('100'), taxBase: new Prisma.Decimal('0'), totalBase: new Prisma.Decimal('100'),
    },
    select: { id: true },
  })
  const refund = await tx.salesOrderRefund.create({
    data: {
      orderId: order.id, creditNoteNumber: `CN-WO-${suffix}`, totalForeign: new Prisma.Decimal('50'), totalBase: new Prisma.Decimal('50'),
      returnWarehouseId: warehouse.id, returnInTransit: true,
      lines: { create: [{ productId: product.id, description: 'line', qty: new Prisma.Decimal(String(qty)), unitPriceBase: new Prisma.Decimal('25'), totalBase: new Prisma.Decimal('50') }] },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  const journalKey = `refund-cogs-reversal:${suffix}`
  const debit = qty * 10
  const created = await createReturnExpectationTx(tx, {
    valued: true, refundId: refund.id, orderId: order.id, creditNoteNumber: `WO-${suffix}`,
    rows: [{ productId: product.id, qty, refundLineId: refund.lines[0].id, unitCostBase: '10' }],
    ...(options.ledger === false ? {} : { transit: { journalKey, debitBase: String(debit) } }),
  })
  const expectation = await tx.returnExpectation.findUniqueOrThrow({ where: { id: created.expectationId }, include: { lines: true } })
  if (options.ledger !== false) {
    await tx.accountingSyncLog.create({ data: { connector: 'xero', type: 'COGS_REVERSAL', status: 'SYNCED', referenceType: 'SalesOrderRefund', referenceId: refund.id, payload: { _idempotencyKey: journalKey } } })
    // The refund's own sub-ledger row (what the real refund records when it queues the debit), so the document can be shown to net to zero.
    await tx.transitSubledgerMovement.create({ data: { sourceType: 'CUSTOMER_RETURN_IN_TRANSIT', sourceRef: refund.id, idempotencyKey: journalKey, baseDelta: new Prisma.Decimal(String(debit)), journalDate: new Date('2026-12-01T00:00:00Z') } })
  }
  return { suffix, product, warehouseId: warehouse.id, orderId: order.id, refundId: refund.id, expectationId: expectation.id, lineId: expectation.lines[0].id, journalKey, debit }
}
type Fx = Awaited<ReturnType<typeof seed>>

const writeOff = (tx: Tx, fx: Fx, qty: number | string, extra: Partial<{ requestKey: string; reason: string; accounting: typeof LIVE | typeof OFF; now: Date }> = {}) =>
  writeOffReturnExpectationTx(tx, {
    expectationId: fx.expectationId, requestKey: extra.requestKey ?? randomUUID(), userId: null, reason: extra.reason ?? 'parcel lost in the post',
    lines: [{ lineId: fx.lineId, qty }], accounting: extra.accounting ?? LIVE, now: extra.now ?? NOW,
  })

const journalsFor = (tx: Tx, _fx?: Fx) => tx.accountingSyncLog.findMany({ where: { type: 'INVENTORY_ADJUSTMENT', referenceType: 'ReturnExpectationWriteOff' }, orderBy: { createdAt: 'asc' } })
const transitNet = async (tx: Tx, fx: Fx) => Number((await tx.transitSubledgerMovement.aggregate({ where: { sourceType: 'CUSTOMER_RETURN_IN_TRANSIT', sourceRef: fx.refundId }, _sum: { baseDelta: true } }))._sum.baseDelta ?? 0)
const lines = (payload: unknown) => (payload as { lines: Array<{ accountCode: string; debit?: number; credit?: number }> }).lines

test('[db] a full write-off posts DR COGS / CR Stock in Transit at the in-transit cost, closes the document, and nets the transit sub-ledger to zero', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const result = await writeOff(tx, fx, 3)
    assert.equal(result.status, 'WRITTEN_OFF')
    assert.equal(result.journalAmount, '30.00')
    assert.equal(result.ledgerOutcome, 'journalled')
    const journals = await journalsFor(tx, fx)
    assert.equal(journals.length, 1)
    assert.deepEqual(lines(journals[0].payload), [
      { accountCode: '5000', description: `Return written off: RX-WO-${fx.suffix}`, debit: 30 },
      { accountCode: '1250', description: `Return written off: RX-WO-${fx.suffix}`, credit: 30 },
    ])
    assert.equal(await transitNet(tx, fx), 0, 'the refund debit and the write-off credit net to zero')
    const doc = await tx.returnExpectation.findUniqueOrThrow({ where: { id: fx.expectationId }, include: { lines: true, writeOffs: true } })
    assert.equal(doc.lines[0].qtyWrittenOff.toFixed(6), '3.000000')
    assert.equal(doc.transitWrittenOffAmount.toFixed(2), '30.00')
    assert.ok(doc.closedAt)
    assert.equal(doc.writeOffs.length, 1)
    assert.equal(doc.writeOffs[0].reason, 'parcel lost in the post')
    // Nothing is left in transit, so the panel no longer lists it.
    assert.equal((await listReturnsInTransit(tx, { now: NOW })).rows.length, 0)
  })
})

test('[db] the same confirmation is idempotent (nothing posted twice); a new confirmation finds the units consumed and is refused', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const requestKey = randomUUID()
    const first = await writeOff(tx, fx, 3, { requestKey })
    const again = await writeOff(tx, fx, 3, { requestKey })
    assert.equal(again.replayed, true)
    assert.equal(again.writeOffId, first.writeOffId)
    assert.equal((await journalsFor(tx, fx)).length, 1)
    assert.equal(await tx.transitSubledgerMovement.count({ where: { sourceRef: fx.refundId, sourceType: 'CUSTOMER_RETURN_IN_TRANSIT' } }), 2)

    await tx.$executeRaw`SAVEPOINT again`
    await assert.rejects(() => writeOff(tx, fx, 1), /writeoff_document_closed/)
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT again`
    // The same key against ANOTHER document is refused, not answered with the first one's result.
    const other = await seed(tx)
    await assert.rejects(() => writeOffReturnExpectationTx(tx, { expectationId: other.expectationId, requestKey, userId: null, reason: 'parcel lost in the post', lines: [{ lineId: other.lineId, qty: 1 }], accounting: LIVE, now: NOW }), /writeoff_request_key_reused/)
  })
})

test('[db] a partial write-off takes the units from the END of the cost snapshot and a later arrival closes the document, the transit sub-ledger netting to zero', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    // Make the snapshot uneven so the front and the back differ: 1 unit at 10, then 2 units at 20 (total 50).
    await tx.returnExpectationLine.update({ where: { id: fx.lineId }, data: { costSnapshot: [{ qty: '1.000000', unitCostBase: '10' }, { qty: '2.000000', unitCostBase: '20' }] } })
    await tx.returnExpectation.update({ where: { id: fx.expectationId }, data: { transitDebitBase: new Prisma.Decimal('50') } })
    await tx.transitSubledgerMovement.updateMany({ where: { sourceRef: fx.refundId }, data: { baseDelta: new Prisma.Decimal('50') } })

    const one = await writeOff(tx, fx, 1)
    assert.equal(one.status, 'PARTIALLY_WRITTEN_OFF')
    assert.equal(one.valueBase, '20.000000', 'the last unit costs 20')
    assert.equal(one.journalAmount, '20.00')

    // 2 left: the first unit (10) and one at 20. An arrival of both closes the document and clears what is left of the 50: 30.
    const arrival = await receiveReturnAgainstExpectationsTx(tx, { inboxId: randomUUID(), orderId: fx.orderId, productId: fx.product.id, qty: 2, arrivedAt: NOW, accounting: LIVE })
    assert.equal(arrival.matchedQty.toFixed(0), '2')
    const doc = await tx.returnExpectation.findUniqueOrThrow({ where: { id: fx.expectationId } })
    assert.equal(doc.status, 'RECEIVED')
    assert.equal(doc.transitClearedAmount.toFixed(2), '30.00', 'the closing arrival does not clear the written-off 20 a second time')
    assert.equal(await transitNet(tx, fx), 0)
  })
})

test('[db] a partial write-off then a second one that closes clears exactly the remainder', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const a = await writeOff(tx, fx, 1)
    assert.equal(a.journalAmount, '10.00')
    const b = await writeOff(tx, fx, 2)
    assert.equal(b.status, 'WRITTEN_OFF')
    assert.equal(b.journalAmount, '20.00')
    assert.equal((await journalsFor(tx, fx)).length, 2)
    assert.equal(await transitNet(tx, fx), 0)
  })
})

test('[db] refused: more than is in transit, an empty reason, no quantity, an unvalued document', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    for (const [attempt, pattern] of [
      [() => writeOff(tx, fx, 4), /writeoff_exceeds_in_transit/],
      [() => writeOff(tx, fx, 0), /writeoff_quantity_invalid/],
      [() => writeOff(tx, fx, '1.0000001'), /writeoff_quantity_invalid/],
      [() => writeOff(tx, fx, 1, { reason: ' ab ' }), /writeoff_reason_required/],
    ] as const) {
      await tx.$executeRaw`SAVEPOINT refuse`
      await assert.rejects(attempt, pattern)
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT refuse`
    }
    assert.equal((await journalsFor(tx, fx)).length, 0)
    await tx.returnExpectation.update({ where: { id: fx.expectationId }, data: { valuedAt: null } })
    await assert.rejects(() => writeOff(tx, fx, 1), /writeoff_document_not_valued/)
  })
})

test('[db] OWNER RULE: a logged Fulfillable (Mintsoft) return proves the units back, in any status: the panel leaves them out and a write-off of them is refused', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    await tx.wmsReturnsInbox.create({ data: { connector: 'mintsoft', externalReturnId: `MS-${fx.suffix}`, orderId: fx.orderId, productId: fx.product.id, qty: new Prisma.Decimal('1'), status: 'NEW' } })
    const panel = await listReturnsInTransit(tx, { now: NOW })
    assert.equal(panel.rows[0].qtyInTransit.toFixed(0), '2', 'one of three is proven back')
    assert.equal(panel.rows[0].qtyProvenReturned.toFixed(0), '1')
    assert.equal(panel.rows[0].valueInTransit.toFixed(2), '20.00')
    await assert.rejects(() => writeOff(tx, fx, 3), /writeoff_already_proven_returned/)
    assert.equal((await journalsFor(tx, fx)).length, 0, 'refused: nothing posted')
    const ok = await writeOff(tx, fx, 2)
    assert.equal(ok.journalAmount, '20.00')
    assert.equal(ok.status, 'PARTIALLY_WRITTEN_OFF', 'the proven unit is still owed its booking-in')
    // Nothing left to write off: the third unit is proven.
    await assert.rejects(() => writeOff(tx, fx, 1), /writeoff_already_proven_returned/)
    assert.equal((await listReturnsInTransit(tx, { now: NOW })).rows.length, 0)
    assert.equal((await listReturnsInTransit(tx, { now: NOW, includeProven: true })).rows.length, 1, 'visible on request')
  })
})

/** Book returned units the way a refund's return booking is recorded in production: RETURN_INBOUND, referenceType SalesOrderRefund, the refund's id. */
const bookByRefund = (tx: Tx, fx: Fx, refundId: string, warehouseId: string, qty: number) =>
  applyReturnInboundStockTx(tx, { referenceType: 'SalesOrderRefund', referenceId: refundId, warehouseId, rows: [{ productId: fx.product.id, qty, unitCostBase: 10 }], note: 'test return booking' })
const mkWarehouse = async (tx: Tx, data: { type?: 'STANDARD' | 'QUARANTINE' | 'RESTOCK'; name: string; code?: string }) =>
  (await tx.warehouse.create({ data: { code: data.code ?? `W${randomUUID().slice(0, 8)}`, name: data.name, type: data.type ?? 'STANDARD' }, select: { id: true } })).id
/** A further refund of the same order and product. `inTransit` gives it a (valued) return document; otherwise it is a restock-at-once refund. */
async function addRefund(tx: Tx, fx: Fx, options: { inTransit: boolean; qty?: number; ageDays?: number }) {
  const suffix = randomUUID().slice(0, 8)
  const qty = options.qty ?? 1
  const refund = await tx.salesOrderRefund.create({
    data: {
      orderId: fx.orderId, creditNoteNumber: `CN-X-${suffix}`, totalForeign: new Prisma.Decimal('10'), totalBase: new Prisma.Decimal('10'),
      returnWarehouseId: fx.warehouseId, returnInTransit: options.inTransit,
      lines: { create: [{ productId: fx.product.id, description: 'line', qty: new Prisma.Decimal(String(qty)), unitPriceBase: new Prisma.Decimal('25'), totalBase: new Prisma.Decimal(String(qty * 25)) }] },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  if (!options.inTransit) return { refundId: refund.id, expectationId: null as string | null, lineId: null as string | null }
  const created = await createReturnExpectationTx(tx, {
    valued: true, refundId: refund.id, orderId: fx.orderId, creditNoteNumber: `X-${suffix}`,
    rows: [{ productId: fx.product.id, qty, refundLineId: refund.lines[0].id, unitCostBase: '10' }],
  })
  if (options.ageDays != null) await tx.returnExpectation.update({ where: { id: created.expectationId }, data: { createdAt: new Date(NOW.getTime() - options.ageDays * 86_400_000) } })
  const doc = await tx.returnExpectation.findUniqueOrThrow({ where: { id: created.expectationId }, include: { lines: true } })
  return { refundId: refund.id, expectationId: doc.id as string, lineId: doc.lines[0].id as string }
}
const ageDoc = (tx: Tx, expectationId: string, days: number) => tx.returnExpectation.update({ where: { id: expectationId }, data: { createdAt: new Date(NOW.getTime() - days * 86_400_000) } })
const logRow = (tx: Tx, fx: Fx, qty: number, data: { ageDays?: number; status?: 'NEW' | 'RESTOCKED' | 'DISMISSED'; warehouseId?: string | null } = {}) =>
  tx.wmsReturnsInbox.create({
    data: {
      connector: 'mintsoft', externalReturnId: `X-${randomUUID()}`, orderId: fx.orderId, productId: fx.product.id, qty: new Prisma.Decimal(String(qty)),
      status: data.status ?? 'NEW', warehouseId: data.warehouseId ?? null, ...(data.ageDays != null ? { receivedAt: new Date(NOW.getTime() - data.ageDays * 86_400_000) } : {}),
    },
  })
const panelRow = async (tx: Tx, expectationId: string) => (await listReturnsInTransit(tx, { now: NOW, includeProven: true })).rows.find((row) => row.expectationId === expectationId)

test('[db] OWNER RULE (production data): a refund booking its own returned units into quarantine or a RESTOCK-type warehouse (any name) proves them back; an ordinary warehouse, a STANDARD warehouse merely NAMED Restock and a DISMISSED row do not', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx, { qty: 5 })
    const quarantine = await mkWarehouse(tx, { type: 'QUARANTINE', name: 'Quarantine' })
    const restockByType = await mkWarehouse(tx, { type: 'RESTOCK', name: 'Returns bay' })
    const namedRestockButStandard = await mkWarehouse(tx, { name: 'Restock', code: `RESTOCK-${randomUUID().slice(0, 6)}` })
    const ordinary = await mkWarehouse(tx, { name: 'Main' })
    const inTransit = async () => (await panelRow(tx, fx.expectationId))!.qtyInTransit.toFixed(0)

    // The booking is a RETURN_INBOUND by the SalesOrderRefund, exactly what the refund's return booking writes.
    const booked = await bookByRefund(tx, fx, fx.refundId, ordinary, 1)
    assert.equal(booked[0].qty, 1)
    assert.equal(await tx.stockMovement.count({ where: { type: 'RETURN_INBOUND', referenceType: 'SalesOrderRefund', referenceId: fx.refundId } }), 1)
    await bookByRefund(tx, fx, fx.refundId, namedRestockButStandard, 1)
    await logRow(tx, fx, 1, { status: 'DISMISSED' })
    assert.equal(await inTransit(), '5', 'nothing proven by an ordinary warehouse, a STANDARD warehouse named Restock or a dismissed row')

    await bookByRefund(tx, fx, fx.refundId, quarantine, 1)
    assert.equal(await inTransit(), '4', 'quarantine')
    await bookByRefund(tx, fx, fx.refundId, restockByType, 1)
    assert.equal(await inTransit(), '3', 'RESTOCK-type warehouse under an arbitrary name')
    await assert.rejects(() => writeOff(tx, fx, 4), /writeoff_already_proven_returned/)
    assert.equal((await writeOff(tx, fx, 3)).journalAmount, '30.00')
  })
})

test('[db] OWNER RULE: quarantine, RESTOCK-type bookings and a logged return prove units back together; a write-off of proven units is refused', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx, { qty: 4 })
    const quarantine = await mkWarehouse(tx, { type: 'QUARANTINE', name: 'Quarantine' })
    const restockByType = await mkWarehouse(tx, { type: 'RESTOCK', name: 'Returns bay' })
    const inTransit = async () => (await panelRow(tx, fx.expectationId))!.qtyInTransit.toFixed(0)
    await bookByRefund(tx, fx, fx.refundId, quarantine, 1)
    assert.equal(await inTransit(), '3', 'quarantine')
    await bookByRefund(tx, fx, fx.refundId, restockByType, 1)
    assert.equal(await inTransit(), '2', 'RESTOCK-type warehouse under an arbitrary name')
    await logRow(tx, fx, 1)
    assert.equal(await inTransit(), '1', 'a logged, not dismissed Fulfillable return')
    await assert.rejects(() => writeOff(tx, fx, 2), /writeoff_already_proven_returned/)
    assert.equal((await writeOff(tx, fx, 1)).journalAmount, '10.00')
  })
})

test('[db] STALE PROOF: a return restocked at once by another refund (booking and logged row) does not prove a later in-transit refund of the same order', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx, { qty: 1 })
    // Unit 1 came back and was restocked at once by a restock-at-once refund (no return document): a RESTOCK-type booking plus its logged row.
    const restockByType = await mkWarehouse(tx, { type: 'RESTOCK', name: 'Returns bay' })
    const atOnce = await addRefund(tx, fx, { inTransit: false })
    await bookByRefund(tx, fx, atOnce.refundId, restockByType, 1)
    await logRow(tx, fx, 1, { status: 'RESTOCKED', warehouseId: restockByType })
    // Unit 2 is refunded in transit and never comes.
    const doc = await addRefund(tx, fx, { inTransit: true, qty: 1 })
    const position = (await panelRow(tx, doc.expectationId!))!
    assert.equal(position.qtyProvenReturned.toFixed(0), '0', 'the restocked unit is not proof for the later document')
    assert.equal(position.qtyInTransit.toFixed(0), '1')
    assert.equal((await writeOffReturnExpectationTx(tx, { expectationId: doc.expectationId!, requestKey: randomUUID(), userId: null, reason: 'lost in the post', lines: [{ lineId: doc.lineId!, qty: 1 }], accounting: OFF, now: NOW })).status, 'WRITTEN_OFF')
  })
})

test('[db] STALE PROOF: a parcel received before the refund existed, and an adopted row, prove nothing; a parcel logged after the refund does', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx, { qty: 3 })
    await ageDoc(tx, fx.expectationId, 10)
    await logRow(tx, fx, 1, { ageDays: 20 })
    const adopted = await logRow(tx, fx, 1, { ageDays: 5 })
    await tx.salesOrderRefundInboxAdoption.create({ data: { refundId: fx.refundId, inboxId: adopted.id, qty: new Prisma.Decimal('1') } })
    assert.equal((await panelRow(tx, fx.expectationId))!.qtyProvenReturned.toFixed(0), '0')
    await logRow(tx, fx, 1, { ageDays: 5 })
    assert.equal((await panelRow(tx, fx.expectationId))!.qtyProvenReturned.toFixed(0), '1')
  })
})

test('[db] STALE PROOF: rows that cleared or covered an older document, and over-returns, do not prove a later document', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx, { qty: 2, ledger: false })
    await ageDoc(tx, fx.expectationId, 30)
    const later = await addRefund(tx, fx, { inTransit: true, qty: 2, ageDays: 20 })
    const inbox = (qty: number, ageDays: number) => logRow(tx, fx, qty, { ageDays })

    // The older document's two units are received by two restocked rows: they are spent on it and prove nothing for the later one.
    const a = await inbox(1, 15)
    const b = await inbox(1, 14)
    for (const row of [a, b]) {
      await tx.wmsReturnsInbox.update({ where: { id: row.id }, data: { status: 'RESTOCKED' } })
      await receiveReturnAgainstExpectationsTx(tx, { inboxId: row.id, orderId: fx.orderId, productId: fx.product.id, qty: 1, arrivedAt: NOW, accounting: OFF })
    }
    assert.equal((await tx.returnExpectation.findUniqueOrThrow({ where: { id: fx.expectationId } })).status, 'RECEIVED')
    assert.equal((await panelRow(tx, later.expectationId!))!.qtyProvenReturned.toFixed(0), '0', 'rows that cleared the older document')

    // An OVER-return (three units logged for the older document's two, then a restock): the surplus unit belongs to the older return.
    await inbox(1, 12)
    assert.equal((await panelRow(tx, later.expectationId!))!.qtyProvenReturned.toFixed(0), '1', 'a row logged AFTER the later refund is its own proof')
  })
})

test('[db] STALE PROOF: a parcel that turns up after an older document was written off covers that document, not a later refund', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx, { qty: 2 })
    await ageDoc(tx, fx.expectationId, 30)
    const later = await addRefund(tx, fx, { inTransit: true, qty: 2, ageDays: 20 })
    await writeOff(tx, fx, 2, { now: new Date(NOW.getTime() - 15 * 86_400_000) })
    // The two lost units turn up late, logged after BOTH documents exist.
    await logRow(tx, fx, 2, { ageDays: 5 })
    const position = (await panelRow(tx, later.expectationId!))!
    assert.equal(position.qtyProvenReturned.toFixed(0), '0')
    assert.equal(position.qtyInTransit.toFixed(0), '2', 'the later refund is still in transit')
    // Four units logged would cover both.
    await logRow(tx, fx, 2, { ageDays: 4 })
    assert.equal((await panelRow(tx, later.expectationId!))!.qtyProvenReturned.toFixed(0), '2')
  })
})

test('[db] COGS SUB-LEDGER: a write-off records a RETURN_WRITE_OFF row for exactly the journal amount, date and key, so the COGS reconciliation ties', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const day = (ymd: string) => new Date(`${ymd}T00:00:00.000Z`)
    const before = await sumCogsSubledgerMovement(day('2026-12-11'), day('2026-12-12'), tx)

    const first = await writeOff(tx, fx, 1)
    const second = await writeOff(tx, fx, 2)
    assert.equal(first.journalAmount, '10.00')
    assert.equal(second.journalAmount, '20.00')
    const journals = await journalsFor(tx, fx)
    assert.equal(journals.length, 2)
    const rows = await tx.cogsSubledgerMovement.findMany({ where: { sourceType: 'RETURN_WRITE_OFF', sourceRef: fx.refundId }, orderBy: { baseDelta: 'asc' } })
    assert.equal(rows.length, 2)
    assert.deepEqual(rows.map((row: { baseDelta: Prisma.Decimal }) => row.baseDelta.toFixed(2)), ['10.00', '20.00'])
    assert.equal(rows[0].journalDate.toISOString(), '2026-12-12T00:00:00.000Z', 'dated like the journal')
    for (const journal of journals) {
      assert.ok(rows.some((row: { idempotencyKey: string }) => row.idempotencyKey === (journal.payload as { _idempotencyKey?: string })._idempotencyKey), 'same key as its journal')
    }
    // The GL COGS movement the journals make (DR 5000) equals the sub-ledger movement over the window.
    const glCogs = journals.reduce((sum: number, journal: { payload: unknown }) => sum + lines(journal.payload).filter((line) => line.accountCode === '5000').reduce((acc, line) => acc + (line.debit ?? 0) - (line.credit ?? 0), 0), 0)
    const after = await sumCogsSubledgerMovement(day('2026-12-11'), day('2026-12-12'), tx)
    assert.equal(glCogs, 30)
    assert.equal(Math.round((after - before) * 100) / 100, glCogs, 'COGS sub-ledger movement equals the GL COGS movement')
    // A replay writes nothing more.
    await writeOffReturnExpectationTx(tx, { expectationId: fx.expectationId, requestKey: (await tx.returnExpectationWriteOff.findFirstOrThrow({ where: { id: first.writeOffId } })).requestKey, userId: null, reason: 'parcel lost in the post', lines: [{ lineId: fx.lineId, qty: 1 }], accounting: LIVE, now: NOW })
    assert.equal(await tx.cogsSubledgerMovement.count({ where: { sourceType: 'RETURN_WRITE_OFF', sourceRef: fx.refundId } }), 2)
  })
})

test('[db] a write-off with no journal (the refund debit never reached the ledger) writes no COGS sub-ledger row; one too small to move a cent says nothing_to_post, not journalled', { skip }, async () => {
  await withRollback(async (tx) => {
    const none = await seed(tx, { ledger: false })
    assert.equal((await writeOff(tx, none, 3, { accounting: OFF })).ledgerOutcome, 'no_ledger_effect')
    assert.equal(await tx.cogsSubledgerMovement.count({ where: { sourceRef: none.refundId } }), 0)

    const tiny = await seed(tx)
    await tx.returnExpectationLine.update({ where: { id: tiny.lineId }, data: { costSnapshot: [{ qty: '3.000000', unitCostBase: '0.001' }] } })
    await tx.returnExpectation.update({ where: { id: tiny.expectationId }, data: { transitDebitBase: new Prisma.Decimal('0.003') } })
    const result = await writeOff(tx, tiny, 1)
    assert.equal(result.journalAmount, '0.00')
    assert.equal(result.ledgerOutcome, 'nothing_to_post')
    assert.equal(await tx.cogsSubledgerMovement.count({ where: { sourceRef: tiny.refundId } }), 0)
    const audit = await tx.returnExpectationWriteOff.findUniqueOrThrow({ where: { id: result.writeOffId } })
    assert.equal(audit.ledgerOutcome, 'nothing_to_post')
    assert.equal(audit.journalKey, null)
  })
})

async function withCommittedSetting<T>(key: string, value: string, fn: () => Promise<T>): Promise<T> {
  const { db } = await import('../../lib/db')
  const prior = await db.setting.findUnique({ where: { key } })
  await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  try { return await fn() } finally {
    if (prior) await db.setting.update({ where: { key }, data: { value: prior.value } })
    else await db.setting.delete({ where: { key } })
  }
}
const receiptJournals = (tx: Tx) => tx.accountingSyncLog.findMany({ where: { type: 'STOCK_RECEIPT', referenceType: 'ReturnExpectation' }, orderBy: { createdAt: 'asc' } })
const accountNet = (rows: Array<{ payload: unknown }>, account: string) =>
  rows.reduce((sum, row) => sum + lines(row.payload).filter((line) => line.accountCode === account).reduce((acc, line) => acc + (line.debit ?? 0) - (line.credit ?? 0), 0), 0)

test('[db] MIXED: an arrival whose own journal was not posted (stock receipt journal off), then a write-off that closes: Inventory gets the arrived unit, COGS the written-off units, nothing stays in transit', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    // The arrival's journal type is switched off: the arrival is accepted, nothing is journalled, nothing is cleared.
    await withCommittedSetting('xero_sync_stock_receipt', 'off', async () => {
      await receiveReturnAgainstExpectationsTx(tx, { inboxId: randomUUID(), orderId: fx.orderId, productId: fx.product.id, qty: 1, arrivedAt: NOW, accounting: LIVE })
    })
    assert.equal((await tx.returnExpectation.findUniqueOrThrow({ where: { id: fx.expectationId } })).transitClearedAmount.toFixed(2), '0.00')
    assert.equal((await receiptJournals(tx)).length, 0)

    const closing = await writeOff(tx, fx, 2)
    assert.equal(closing.status, 'RECEIVED')
    const doc = await tx.returnExpectation.findUniqueOrThrow({ where: { id: fx.expectationId } })
    assert.equal(doc.transitClearedAmount.toFixed(2), '10.00', 'the arrived unit is cleared to Inventory by the closing write-off')
    assert.equal(doc.transitWrittenOffAmount.toFixed(2), '20.00', 'only the written-off units go to COGS')
    assert.equal(accountNet(await receiptJournals(tx), '1200'), 10)
    assert.equal(accountNet(await journalsFor(tx, fx), '5000'), 20)
    assert.equal(await transitNet(tx, fx), 0, 'nothing is left in Stock in Transit')
    assert.equal(Number((await tx.cogsSubledgerMovement.aggregate({ where: { sourceRef: fx.refundId }, _sum: { baseDelta: true } }))._sum.baseDelta), 20)
  })
})

test('[db] MIXED: a write-off whose journal was held back, then an arrival that closes: Inventory gets only the arrived units, COGS the written-off unit, nothing stays in transit', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    // The state a held-back (shadowed) write-off journal leaves: the unit is written off, nothing journalled.
    await tx.returnExpectationLine.update({ where: { id: fx.lineId }, data: { qtyWrittenOff: new Prisma.Decimal('1') } })
    await tx.returnExpectation.update({ where: { id: fx.expectationId }, data: { status: 'PARTIALLY_WRITTEN_OFF' } })
    await receiveReturnAgainstExpectationsTx(tx, { inboxId: randomUUID(), orderId: fx.orderId, productId: fx.product.id, qty: 2, arrivedAt: NOW, accounting: LIVE })
    const doc = await tx.returnExpectation.findUniqueOrThrow({ where: { id: fx.expectationId } })
    assert.equal(doc.status, 'RECEIVED')
    assert.equal(doc.transitClearedAmount.toFixed(2), '20.00', 'Inventory gets the two arrived units, not the written-off one')
    assert.equal(doc.transitWrittenOffAmount.toFixed(2), '10.00', 'the closing arrival posts the written-off unit to COGS')
    assert.equal(accountNet(await receiptJournals(tx), '1200'), 20)
    assert.equal(accountNet(await journalsFor(tx, fx), '5000'), 10)
    assert.equal(await transitNet(tx, fx), 0)
    assert.equal(Number((await tx.cogsSubledgerMovement.aggregate({ where: { sourceRef: fx.refundId }, _sum: { baseDelta: true } }))._sum.baseDelta), 10)
  })
})

test('[db] with the inventory adjustment journal switched off a write-off is refused (nothing written), so no value can be stranded in Stock in Transit', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    await withCommittedSetting('xero_sync_inventory_adjustment', 'off', async () => {
      await tx.$executeRaw`SAVEPOINT notcfg`
      await assert.rejects(() => writeOff(tx, fx, 3), /writeoff_journal_not_configured/)
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT notcfg`
    })
    assert.equal((await tx.returnExpectationLine.findUniqueOrThrow({ where: { id: fx.lineId } })).qtyWrittenOff.toFixed(0), '0')
    assert.equal(await tx.cogsSubledgerMovement.count({ where: { sourceRef: fx.refundId } }), 0)
  })
})

test('[db] the COGS account is read for the active connector: a write-off whose COGS account is unmapped is refused with nothing written', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    await setSetting(tx, 'xero_cogs_account', '')
    await tx.$executeRaw`SAVEPOINT nocogs`
    await assert.rejects(() => writeOff(tx, fx, 3), /writeoff_accounts_not_configured/)
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT nocogs`
    assert.equal(await tx.cogsSubledgerMovement.count({ where: { sourceRef: fx.refundId } }), 0)
  })
})

test('[db] units an arrival already cleared are not counted as proven twice', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx, { ledger: false })
    const inboxId = randomUUID()
    // The warehouse logs the return and an operator books it in: the arrival clears one unit AND the logged row exists.
    await tx.wmsReturnsInbox.create({ data: { id: inboxId, connector: 'mintsoft', externalReturnId: `MS-${fx.suffix}`, orderId: fx.orderId, productId: fx.product.id, qty: new Prisma.Decimal('1'), status: 'RESTOCKED' } })
    await receiveReturnAgainstExpectationsTx(tx, { inboxId, orderId: fx.orderId, productId: fx.product.id, qty: 1, arrivedAt: NOW, accounting: OFF })
    const panel = await listReturnsInTransit(tx, { now: NOW })
    assert.equal(panel.rows[0].qtyOutstanding.toFixed(0), '2')
    assert.equal(panel.rows[0].qtyInTransit.toFixed(0), '2', 'received units are not subtracted a second time')
    assert.equal((await writeOff(tx, fx, 2, { accounting: OFF })).status, 'RECEIVED')
  })
})

test('[db] with no transit debit in the ledger (accounting was off at the refund) the units close and no journal is queued', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx, { ledger: false })
    const result = await writeOff(tx, fx, 3, { accounting: OFF })
    assert.equal(result.status, 'WRITTEN_OFF')
    assert.equal(result.ledgerOutcome, 'no_ledger_effect')
    assert.equal((await journalsFor(tx, fx)).length, 0)
  })
})

test('[db] a write-off is held (nothing written) while accounting is off for a refund whose debit is in the ledger', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    await assert.rejects(() => writeOff(tx, fx, 1, { accounting: OFF }), /awaiting_accounting/)
  })
})

test('[db] a missing COGS account refuses the write-off and writes nothing', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    await setSetting(tx, 'xero_cogs_account', '')
    await tx.$executeRaw`SAVEPOINT noacct`
    await assert.rejects(() => writeOff(tx, fx, 1), /writeoff_accounts_not_configured/)
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT noacct`
    assert.equal((await tx.returnExpectationLine.findUniqueOrThrow({ where: { id: fx.lineId } })).qtyWrittenOff.toFixed(0), '0')
  })
})

test('[db] ALERT: a return still in transit raises at 30 days old and not at 29; proven returns do not alert; the threshold setting is honoured', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const ageTo = (days: number) => tx.returnExpectation.update({ where: { id: fx.expectationId }, data: { createdAt: new Date(NOW.getTime() - days * 86_400_000) } })
    await ageTo(29)
    assert.equal((await findOverdueReturnsInTransit(tx, { now: NOW })).length, 0, '29 days: no alert')
    await ageTo(30)
    const overdue = await findOverdueReturnsInTransit(tx, { now: NOW })
    assert.equal(overdue.length, 1, '30 days: alert')
    assert.equal(overdue[0].expectationId, fx.expectationId)
    assert.equal(overdue[0].ageDays, 30)
    assert.equal(overdue[0].qtyInTransit, '3.000000')
    assert.equal(overdue[0].valueInTransit, '30.000000')

    // Proven back by a logged Fulfillable return: no longer in transit, so no alert.
    const logged = await tx.wmsReturnsInbox.create({ data: { connector: 'mintsoft', externalReturnId: `MS-${fx.suffix}`, orderId: fx.orderId, productId: fx.product.id, qty: new Prisma.Decimal('3'), status: 'NEW' } })
    assert.equal((await findOverdueReturnsInTransit(tx, { now: NOW })).length, 0)
    await tx.wmsReturnsInbox.delete({ where: { id: logged.id } })

    // The threshold is configurable.
    await setSetting(tx, 'return_in_transit_alert_days', '45')
    assert.equal((await findOverdueReturnsInTransit(tx, { now: NOW })).length, 0)
    await ageTo(45)
    assert.equal((await findOverdueReturnsInTransit(tx, { now: NOW })).length, 1)
    await setSetting(tx, 'return_in_transit_alert_days', 'garbage')
    await ageTo(29)
    assert.equal((await findOverdueReturnsInTransit(tx, { now: NOW })).length, 0, 'unreadable setting reads as the default 30')
  })
})

test('[db] the panel filters by order, SKU and age and shows the in-transit value at cost', { skip }, async () => {
  await withRollback(async (tx) => {
    const a = await seed(tx)
    const b = await seed(tx)
    await tx.returnExpectation.update({ where: { id: b.expectationId }, data: { createdAt: new Date(NOW.getTime() - 40 * 86_400_000) } })
    const all = await listReturnsInTransit(tx, { now: NOW })
    assert.equal(all.rows.length >= 2, true)
    const bySku = await listReturnsInTransit(tx, { now: NOW, query: a.product.sku })
    assert.deepEqual(bySku.rows.map((r) => r.expectationId), [a.expectationId])
    assert.equal(bySku.rows[0].valueInTransit.toFixed(2), '30.00')
    assert.deepEqual((await listReturnsInTransit(tx, { now: NOW, query: b.product.sku, overdueOnly: true })).rows.map((r) => r.expectationId), [b.expectationId])
    assert.equal((await listReturnsInTransit(tx, { now: NOW, query: a.product.sku, overdueOnly: true })).rows.length, 0)
    assert.equal((await listReturnsInTransit(tx, { now: NOW, query: a.product.sku, minAgeDays: 10 })).rows.length, 0)
  })
})
