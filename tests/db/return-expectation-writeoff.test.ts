import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

import { Prisma } from '../../app/generated/prisma/client'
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

test('[db] OWNER RULE: units booked into quarantine or a RESTOCK-type warehouse (any name) are proven back; a warehouse merely NAMED Restock but STANDARD, an ordinary warehouse and a DISMISSED return row are NOT', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx, { qty: 5 })
    const mk = async (data: { type?: 'STANDARD' | 'QUARANTINE' | 'RESTOCK'; name: string; code?: string }) =>
      (await tx.warehouse.create({ data: { code: data.code ?? `W${randomUUID().slice(0, 8)}`, name: data.name, type: data.type ?? 'STANDARD' }, select: { id: true } })).id
    const namedRestockButStandard = await mk({ name: 'Restock', code: `RESTOCK-${randomUUID().slice(0, 6)}` })
    const ordinary = await mk({ name: 'Main' })
    const inbox = (connector: string, warehouseId: string | null, status: 'RESTOCKED' | 'NEW' | 'DISMISSED') =>
      tx.wmsReturnsInbox.create({ data: { connector, externalReturnId: `X-${randomUUID()}`, orderId: fx.orderId, productId: fx.product.id, qty: new Prisma.Decimal('1'), status, warehouseId } })
    const inTransit = async () => (await listReturnsInTransit(tx, { now: NOW })).rows[0].qtyInTransit.toFixed(0)

    // Not proof: a booking into an ordinary warehouse, a booking into a STANDARD warehouse named Restock, a DISMISSED logged row.
    await tx.stockMovement.create({ data: { type: 'RETURN_INBOUND', productId: fx.product.id, toWarehouseId: ordinary, qty: new Prisma.Decimal('1'), referenceType: 'SalesOrder', referenceId: fx.orderId } })
    await tx.stockMovement.create({ data: { type: 'RETURN_INBOUND', productId: fx.product.id, toWarehouseId: namedRestockButStandard, qty: new Prisma.Decimal('1'), referenceType: 'SalesOrder', referenceId: fx.orderId } })
    await inbox('mintsoft', null, 'DISMISSED')
    assert.equal(await inTransit(), '5', 'nothing proven')
    assert.equal((await writeOff(tx, fx, 5)).journalAmount, '50.00', 'unproven units can be written off')
  })
})

test('[db] OWNER RULE: quarantine and RESTOCK-type bookings prove units back; a write-off of proven units is refused', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx, { qty: 4 })
    const mk = async (data: { type: 'QUARANTINE' | 'RESTOCK'; name: string }) =>
      (await tx.warehouse.create({ data: { code: `W${randomUUID().slice(0, 8)}`, name: data.name, type: data.type }, select: { id: true } })).id
    const quarantine = await mk({ type: 'QUARANTINE', name: 'Quarantine' })
    const restockByType = await mk({ type: 'RESTOCK', name: 'Returns bay' })
    const book = (toWarehouseId: string) => tx.stockMovement.create({ data: { type: 'RETURN_INBOUND', productId: fx.product.id, toWarehouseId, qty: new Prisma.Decimal('1'), referenceType: 'SalesOrder', referenceId: fx.orderId } })
    const inTransit = async () => (await listReturnsInTransit(tx, { now: NOW })).rows[0].qtyInTransit.toFixed(0)

    await book(quarantine)
    assert.equal(await inTransit(), '3', 'quarantine')
    await book(restockByType)
    assert.equal(await inTransit(), '2', 'RESTOCK-type warehouse under an arbitrary name')
    await tx.wmsReturnsInbox.create({ data: { connector: 'mintsoft', externalReturnId: `MS-${randomUUID()}`, orderId: fx.orderId, productId: fx.product.id, qty: new Prisma.Decimal('1'), status: 'NEW' } })
    assert.equal(await inTransit(), '1', 'a logged, not dismissed Fulfillable return')

    await assert.rejects(() => writeOff(tx, fx, 2), /writeoff_already_proven_returned/)
    assert.equal((await writeOff(tx, fx, 1)).journalAmount, '10.00')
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
