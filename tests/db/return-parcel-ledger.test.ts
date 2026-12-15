import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

import { Prisma } from '../../app/generated/prisma/client'
import { splitReturnedProductsByProof } from '../../lib/domain/inventory/physical-return-proof'
import { createReturnExpectationTx } from '../../lib/domain/sales/return-expectation'
import { receiveReturnAgainstExpectationsTx } from '../../lib/domain/sales/return-expectation-receipt'
import { findRestockedInboxesToAdopt } from '../../lib/domain/sales/return-restock-cost'
import { restockWmsReturnInboxTx } from '../../lib/domain/inventory/wms-return-restock'
import { bookingKey, loadReturnParcelLedger, nextFirstClosedAt, stampFirstClose } from '../../lib/domain/inventory/return-parcel-ledger'
import { listReturnsInTransit, writeOffReturnExpectationTx } from '../../lib/domain/sales/return-expectation-writeoff'

/**
 * ONE PARCEL, ONE REFUND: every sequence the review rounds found where one logged Fulfillable return parcel proved two refunds, on a real database,
 * read through ALL THREE readers of the shared parcel ledger (lib/domain/inventory/return-parcel-ledger.ts):
 *   gate     splitReturnedProductsByProof        (the backorder release for a restock-at-once refund)
 *   panel    listReturnsInTransit / write-off    (loadProof)
 *   arrival  receiveReturnAgainstExpectationsTx  (a returns-inbox restock clears documents)
 * Switch states are named by the refunds they leave behind: switch OFF = restock-at-once refunds (a RETURN_INBOUND booking, no document), switch ON =
 * in-transit refunds (a return document, no booking). A switch turned over mid-order leaves both on one order.
 *
 * Every test is a transaction that rolls back. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/return-parcel-ledger.test.ts would have been skipped. Fix the invocation (npm run test:db).')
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
    }, { timeout: 120_000, maxWait: 30_000 })
  } catch (error) {
    if (!(error instanceof RollbackProbe)) throw error
  }
  return captured as T
}

const D = (v: string | number) => new Prisma.Decimal(String(v))
const OFF = { connector: null, syncEnabled: false } as const
const day = (n: number) => new Date(Date.UTC(2026, 10, n))

type Fx = Awaited<ReturnType<typeof seed>>

async function seed(tx: Tx, options: { kit?: boolean } = {}) {
  const suffix = randomUUID().slice(0, 8)
  const mkProduct = async (key: string, type = 'SIMPLE') => (await tx.product.create({ data: { sku: `RPL-${key}-${suffix}`, name: `rpl ${key} ${suffix}`, type }, select: { id: true } })).id as string
  const productId = await mkProduct('P')
  const kitId = options.kit ? await mkProduct('KIT', 'KIT') : null
  const wh = async (code: string, type: string) => (await tx.warehouse.create({ data: { code: `${code}${suffix}`, name: `${code} ${suffix}`, type }, select: { id: true } })).id as string
  const [standard, quarantine, restock] = [await wh('STD', 'STANDARD'), await wh('QUA', 'QUARANTINE'), await wh('RST', 'RESTOCK')]
  const order = await tx.salesOrder.create({
    data: { orderNumber: `RPL-${suffix}`, status: 'PROCESSING', currency: 'GBP', fxRateToBase: D(1), subtotalForeign: D(100), totalForeign: D(100), subtotalBase: D(100), taxBase: D(0), totalBase: D(100) },
    select: { id: true },
  })
  // A cost basis, so a plain restock (no refund's cost to book it at) can be valued like the real restock does.
  await tx.costLayer.create({ data: { productId, warehouseId: standard, receivedQty: D(10), remainingQty: D(10), unitCostBase: D(5) } })
  return { suffix, productId, kitId, standard, quarantine, restock, orderId: order.id as string, n: { v: 0 } }
}

/** A refund that restocked AT ONCE (the switch OFF): its RETURN_INBOUND booking against itself, no document. `at` is its creation time. */
async function restockAtOnce(tx: Tx, fx: Fx, at: Date, options: { qty?: number; warehouseId?: string; productId?: string; lineProductId?: string } = {}) {
  const qty = options.qty ?? 1
  const productId = options.productId ?? fx.productId
  const warehouseId = options.warehouseId ?? fx.standard
  const refund = await tx.salesOrderRefund.create({
    data: {
      orderId: fx.orderId, creditNoteNumber: `CN-RPL-${fx.suffix}-${++fx.n.v}`, totalForeign: D(10), totalBase: D(10), returnWarehouseId: warehouseId, createdAt: at,
      lines: { create: [{ productId: options.lineProductId ?? productId, description: 'line', qty: D(qty), unitPriceBase: D(10), totalBase: D(10) }] },
    },
    select: { id: true },
  })
  await tx.stockMovement.create({ data: { type: 'RETURN_INBOUND', productId, toWarehouseId: warehouseId, qty: D(qty), referenceType: 'SalesOrderRefund', referenceId: refund.id } })
  return refund.id as string
}

/** A refund routed in transit (the switch ON): a return document of `qty` units, no booking. Refund and document are created together at `at`. */
async function inTransit(tx: Tx, fx: Fx, at: Date, options: { qty?: number; warehouseId?: string; productId?: string; lineProductId?: string; docQty?: number } = {}) {
  const qty = options.qty ?? 1
  const productId = options.productId ?? fx.productId
  const refund = await tx.salesOrderRefund.create({
    data: {
      orderId: fx.orderId, creditNoteNumber: `CN-RPL-${fx.suffix}-${++fx.n.v}`, totalForeign: D(10), totalBase: D(10), returnWarehouseId: options.warehouseId ?? fx.standard, returnInTransit: true, createdAt: at,
      lines: { create: [{ productId: options.lineProductId ?? productId, description: 'line', qty: D(qty), unitPriceBase: D(10), totalBase: D(10) }] },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  const created = await createReturnExpectationTx(tx, {
    valued: true, refundId: refund.id, orderId: fx.orderId, creditNoteNumber: `RPL-${fx.suffix}-${fx.n.v}`,
    rows: [{ productId, qty: options.docQty ?? qty, refundLineId: refund.lines[0].id, unitCostBase: '10' }],
  })
  await tx.returnExpectation.update({ where: { id: created.expectationId }, data: { createdAt: at } })
  const line = await tx.returnExpectationLine.findFirstOrThrow({ where: { expectationId: created.expectationId, productId }, select: { id: true } })
  return { refundId: refund.id as string, expectationId: created.expectationId as string, lineId: line.id as string }
}

/** A logged returns-inbox row (a Fulfillable parcel), received at `at`. */
const parcel = (tx: Tx, fx: Fx, at: Date, options: { qty?: number; status?: string; productId?: string; resolvedAt?: Date } = {}) =>
  tx.wmsReturnsInbox.create({
    data: { connector: 'mintsoft', externalReturnId: `RPL-${randomUUID()}`, orderId: fx.orderId, productId: options.productId ?? fx.productId, qty: D(options.qty ?? 1), receivedAt: at, status: options.status ?? 'NEW', ...(options.resolvedAt ? { resolvedAt: options.resolvedAt } : {}) },
    select: { id: true },
  }) as Promise<{ id: string }>

// ---- the three readers -------------------------------------------------------------------------------------------------------------------------

/** GATE: is this restock-at-once refund's booking proven? (what retryRefundAccounting / the refund path asks before it offers the units to backorders). */
const gate = async (tx: Tx, fx: Fx, refundId: string, qty = 1, warehouseId = fx.standard, productId = fx.productId) =>
  (await splitReturnedProductsByProof(tx, { orderId: fx.orderId, warehouseId, productIds: [productId], quantities: new Map([[productId, qty]]), refundId })).unproven.length === 0

/** PANEL: the units the panel (and so the write-off refusal) counts as proven back on each document line. */
async function panel(tx: Tx): Promise<Map<string, number>> {
  const result = await listReturnsInTransit(tx, { includeProven: true, limit: 5000 })
  return new Map(result.rows.map((row) => [row.lineId, Number(row.qtyProvenReturned)]))
}

/** ARRIVAL, previewed: what restocking this parcel would clear on each document line (the work is rolled back to a savepoint). Per line id, in units. */
async function arrivalPreview(tx: Tx, fx: Fx, parcelId: string, productId = fx.productId): Promise<Map<string, number>> {
  const row = await tx.wmsReturnsInbox.findUniqueOrThrow({ where: { id: parcelId }, select: { qty: true } })
  const before = await tx.returnExpectationLine.findMany({ where: { expectation: { orderId: fx.orderId }, productId }, select: { id: true, qtyReceived: true } })
  const savepoint = `arr_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  await tx.$executeRawUnsafe(`SAVEPOINT ${savepoint}`)
  const out = new Map<string, number>()
  try {
    await receiveReturnAgainstExpectationsTx(tx, { inboxId: parcelId, orderId: fx.orderId, productId, qty: Number(row.qty), arrivedAt: day(28), accounting: OFF })
    const after = await tx.returnExpectationLine.findMany({ where: { expectation: { orderId: fx.orderId }, productId }, select: { id: true, qtyReceived: true } })
    const was = new Map<string, number>(before.map((line: { id: string; qtyReceived: Prisma.Decimal }): [string, number] => [line.id, Number(line.qtyReceived)]))
    for (const line of after as Array<{ id: string; qtyReceived: Prisma.Decimal }>) {
      const delta = Number(line.qtyReceived) - (was.get(line.id) ?? 0)
      if (delta > 0) out.set(line.id, delta)
    }
  } finally {
    await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${savepoint}`)
    await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${savepoint}`)
  }
  return out
}

/**
 * The returns-inbox restock through the REAL write path (lib/domain/inventory/wms-return-restock.ts, the transaction body of the Mintsoft restock
 * action): arrival, netting against what a refund already booked back, booking, and the row RESTOCKED with the lines it cleared. When the restock refuses the
 * parcel ("already booked back by a refund") it is rolled back to a savepoint, like the action's rolled-back transaction, and `refused` is true. `at` is the
 * restock's own date (the row's resolved time, the fence the claimants created later respect).
 */
async function restockParcel(tx: Tx, fx: Fx, parcelId: string, warehouseId = fx.standard, _productId = fx.productId, at = day(28)) {
  const savepoint = `rst_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  await tx.$executeRawUnsafe(`SAVEPOINT ${savepoint}`)
  try {
    await restockWmsReturnInboxTx(tx, { id: parcelId, warehouseId }, { receiptAccounting: OFF, conditionCheck: false, now: at, connector: 'mintsoft', connectorLabel: 'Mintsoft' })
  } catch (error) {
    if (!(error instanceof Error) || !/already booked back into stock by a refund/.test(error.message)) throw error
    await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${savepoint}`)
    await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${savepoint}`)
    return { cleared: [] as Array<{ lineId: string; qty: string }>, refused: true as const }
  }
  await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${savepoint}`)
  const row = await tx.wmsReturnsInbox.findUniqueOrThrow({ where: { id: parcelId }, select: { clearedLines: true } })
  return { cleared: (row.clearedLines ?? []) as Array<{ lineId: string; qty: string }>, refused: false as const }
}
/** Units booked into stock by RETURN_INBOUND against this order's refunds and returns-inbox rows (what the order's physical returns must never exceed). */
async function returnStockBooked(tx: Tx, fx: Fx): Promise<number> {
  const refundIds = (await tx.salesOrderRefund.findMany({ where: { orderId: fx.orderId }, select: { id: true } })).map((r: { id: string }) => r.id)
  const inboxIds = (await tx.wmsReturnsInbox.findMany({ where: { orderId: fx.orderId }, select: { id: true } })).map((r: { id: string }) => r.id)
  const sum = await tx.stockMovement.aggregate({ where: { type: 'RETURN_INBOUND', productId: fx.productId, OR: [{ referenceType: 'SalesOrderRefund', referenceId: { in: refundIds } }, { referenceType: 'WmsReturnsInbox', referenceId: { in: inboxIds } }] }, _sum: { qty: true } })
  return Number(sum._sum.qty ?? 0)
}
/** What updateMintsoftReturnInboxStatus writes (resolvedAt as before; firstClosedAt only by a first Replaced / Refunded only close, never cleared). */
async function closeRow(tx: Tx, id: string, status: string, at: Date) {
  const row = await tx.wmsReturnsInbox.findUniqueOrThrow({ where: { id }, select: { firstClosedAt: true } })
  const resolved = !['NEW', 'UNDER_REVIEW'].includes(status)
  await tx.wmsReturnsInbox.update({ where: { id }, data: { status, resolvedAt: resolved ? at : null, firstClosedAt: nextFirstClosedAt(status, row.firstClosedAt, at) } })
}
const total = (map: Map<string, number>) => [...map.values()].reduce((sum, value) => sum + value, 0)

// ---- #1441 ---------------------------------------------------------------------------------------------------------------------------------

test('[db] #1441 M1 (switch OFF then ON): a parcel logged BEFORE a later document existed proves the earlier restock-at-once refund; the arrival must NOT also receive the later document', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const r2 = await restockAtOnce(tx, fx, day(2))
    assert.equal(await gate(tx, fx, r2), false, 'switch OFF: R2 is held, no parcel yet')
    const p = await parcel(tx, fx, day(3))
    const r1 = await inTransit(tx, fx, day(4)) // the switch goes ON: R1 in transit, its document created after the parcel was logged
    assert.equal(await gate(tx, fx, r2), true, 'the parcel is R2\'s: logged before the later document existed')
    assert.equal((await panel(tx)).get(r1.lineId), 0, 'the panel agrees: the same parcel is not R1\'s proof')
    assert.equal(total(await arrivalPreview(tx, fx, p.id)), 0, 'the arrival agrees: restocking the parcel clears nothing of R1 (it was R2\'s)')
    const receipt = await restockParcel(tx, fx, p.id)
    assert.deepEqual(receipt.cleared, [])
    assert.equal(await gate(tx, fx, r2), true, 'still R2\'s after the restock (a retry of R2 agrees)')
    assert.equal((await panel(tx)).get(r1.lineId), 0)
    assert.equal((await tx.returnExpectation.findUniqueOrThrow({ where: { id: r1.expectationId } })).status, 'IN_TRANSIT', 'R1 stays open: it can still be written off')
    const written = await writeOffReturnExpectationTx(tx, { expectationId: r1.expectationId, requestKey: randomUUID(), userId: null, reason: 'parcel lost in the post', lines: [{ lineId: r1.lineId, qty: 1 }], accounting: OFF, now: day(29) })
    assert.equal(written.status, 'WRITTEN_OFF')
  })
})

test('[db] #1441 M2 (switch OFF): a restock-at-once refund booked into QUARANTINE leaves its own logged parcel claimed, so it cannot prove a second refund booked into Main', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const r0 = await restockAtOnce(tx, fx, day(1), { warehouseId: fx.quarantine })
    assert.equal(await gate(tx, fx, r0, 1, fx.quarantine), true, 'its own booking into quarantine proves R0')
    await parcel(tx, fx, day(2)) // P0, the parcel for R0
    const r2 = await restockAtOnce(tx, fx, day(3))
    assert.equal(await gate(tx, fx, r2), false, 'P0 is R0\'s: R2 stays held')
    await parcel(tx, fx, day(4))
    assert.equal(await gate(tx, fx, r2), true, 'a second parcel is R2\'s own')
    // The same with a RESTOCK-type warehouse.
    const r3 = await restockAtOnce(tx, fx, day(5), { warehouseId: fx.restock })
    assert.equal(await gate(tx, fx, r3, 1, fx.restock), true)
    const r4 = await restockAtOnce(tx, fx, day(6))
    assert.equal(await gate(tx, fx, r4), false, 'both logged parcels are R0\'s and R2\'s; R3 (RESTOCK-type) claims a third that is not there, and R4 is behind it')
  })
})

test('[db] #1441 L3/L4: a RESTOCKED row cannot be dismissed; erasure removes every row of the order at once, so a later refund\'s own parcel goes with it', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const r1 = await inTransit(tx, fx, day(1))
    const restocked = await parcel(tx, fx, day(2), { status: 'RESTOCKED', resolvedAt: day(2) })
    await tx.returnExpectationLine.update({ where: { id: r1.lineId }, data: { qtyReceived: D(1) } })
    await tx.returnExpectation.update({ where: { id: r1.expectationId }, data: { status: 'RECEIVED', closedAt: day(2) } })
    const r2 = await restockAtOnce(tx, fx, day(3))
    const own = await parcel(tx, fx, day(4))
    assert.equal(await gate(tx, fx, r2), true, 'R1\'s received parcel is the restocked row; the new parcel is R2\'s')
    // Order-wide erasure (the real shape: it erases EVERY row of the order, R2\'s parcel included).
    await tx.wmsReturnsInbox.updateMany({ where: { orderId: fx.orderId }, data: { erasedAt: day(10) } })
    assert.equal(await gate(tx, fx, r2), false, 'after erasure nothing proves R2: hold, never release')
    void restocked; void own
  })
})

// ---- #1437 ---------------------------------------------------------------------------------------------------------------------------------

test('[db] #1437 M1 (switch ON then OFF): an in-transit refund AIMED at quarantine claims its parcels (its arrival can be restocked into an ordinary warehouse)', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const r1 = await inTransit(tx, fx, day(1), { qty: 1, warehouseId: fx.quarantine })
    const p = await parcel(tx, fx, day(2))
    const r2 = await restockAtOnce(tx, fx, day(3))
    assert.equal(await gate(tx, fx, r2), false, 'the one parcel is R1\'s')
    assert.equal((await panel(tx)).get(r1.lineId), 1)
    assert.equal(total(await arrivalPreview(tx, fx, p.id)), 1, 'its arrival clears R1')
    await parcel(tx, fx, day(4))
    assert.equal(await gate(tx, fx, r2), true, 'a second parcel is R2\'s own')
  })
})

test('[db] #1437 M2 (switch OFF then ON): a retried EARLIER restock-at-once refund cannot take the parcel logged after a LATER document existed; the arrival clears the document', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const r2 = await restockAtOnce(tx, fx, day(2))
    assert.equal(await gate(tx, fx, r2), false)
    const r1 = await inTransit(tx, fx, day(4))
    const p = await parcel(tx, fx, day(5)) // logged after R1's document existed
    assert.equal(await gate(tx, fx, r2), false, 'the retry of R2 finds no parcel of its own: the parcel is the later document\'s')
    assert.equal((await panel(tx)).get(r1.lineId), 1)
    assert.deepEqual([...(await arrivalPreview(tx, fx, p.id)).entries()], [[r1.lineId, 1]], 'the arrival clears R1, and only R1')
    await restockParcel(tx, fx, p.id)
    assert.equal(await gate(tx, fx, r2), false, 'after the restock R1 is RECEIVED and R2 is still unproven')
    assert.equal((await tx.returnExpectation.findUniqueOrThrow({ where: { id: r1.expectationId } })).status, 'RECEIVED')
  })
})

test('[db] #1437 M3: a row ADOPTED by a refund is that refund\'s parcel: it proves nothing for another refund and clears no document', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const r0 = await restockAtOnce(tx, fx, day(1))
    const adopted = await parcel(tx, fx, day(2), { status: 'RESTOCKED', resolvedAt: day(2) })
    await tx.salesOrderRefundInboxAdoption.create({ data: { refundId: r0, inboxId: adopted.id, qty: D(1) } })
    const r3 = await restockAtOnce(tx, fx, day(3))
    assert.equal(await gate(tx, fx, r3), false)
    const r4 = await inTransit(tx, fx, day(4))
    assert.equal((await panel(tx)).get(r4.lineId), 0)
    assert.equal(total(await arrivalPreview(tx, fx, adopted.id)), 0, 'an adopted row clears no document')
    await parcel(tx, fx, day(5))
    assert.equal((await panel(tx)).get(r4.lineId) === 1 || (await gate(tx, fx, r3)), true, 'a real parcel proves exactly one of them')
  })
})

test('[db] #1437 L1: a RECEIVED document claims only the RESTOCKED rows still logged: once erased it stops holding a later refund', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const r1 = await inTransit(tx, fx, day(1), { qty: 2 })
    const p = await parcel(tx, fx, day(2), { qty: 2 })
    await restockParcel(tx, fx, p.id)
    assert.equal((await tx.returnExpectation.findUniqueOrThrow({ where: { id: r1.expectationId } })).status, 'RECEIVED')
    const r2 = await restockAtOnce(tx, fx, day(5))
    assert.equal(await gate(tx, fx, r2), false, 'both restocked units are R1\'s')
    await tx.wmsReturnsInbox.updateMany({ where: { orderId: fx.orderId }, data: { erasedAt: day(9) } })
    await parcel(tx, fx, day(10))
    assert.equal(await gate(tx, fx, r2), true, 'the erased row holds nothing: the new parcel is R2\'s')
  })
})

// ---- #1434 ---------------------------------------------------------------------------------------------------------------------------------

test('[db] #1434 M1 (switch ON then OFF): the parcel logged for an earlier in-transit refund cannot prove a later restock-at-once refund', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const r1 = await inTransit(tx, fx, day(1))
    const p = await parcel(tx, fx, day(2))
    await restockParcel(tx, fx, p.id)
    assert.equal((await tx.returnExpectation.findUniqueOrThrow({ where: { id: r1.expectationId } })).status, 'RECEIVED')
    const r2 = await restockAtOnce(tx, fx, day(5))
    assert.equal(await gate(tx, fx, r2), false, 'R1\'s parcel is spent on R1')
    await parcel(tx, fx, day(6))
    assert.equal(await gate(tx, fx, r2), true)
  })
})

// ---- kits, partial receipts, write-offs -------------------------------------------------------------------------------------------------

test('[db] KIT: refund lines name the kit, documents and bookings the COMPONENT; parcels are component units and one kit refund proves its components once', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx, { kit: true })
    // Kit of 2 x component P.
    const r1 = await restockAtOnce(tx, fx, day(1), { qty: 2, lineProductId: fx.kitId! })
    const r2 = await restockAtOnce(tx, fx, day(2), { qty: 2, lineProductId: fx.kitId! })
    await parcel(tx, fx, day(3), { qty: 2 })
    assert.equal(await gate(tx, fx, r1, 2), true)
    assert.equal(await gate(tx, fx, r2, 2), false, 'two component units are the first kit\'s; the second kit is held')
    const doc = await inTransit(tx, fx, day(4), { qty: 1, lineProductId: fx.kitId!, docQty: 2 })
    const first = await parcel(tx, fx, day(5), { qty: 1 })
    assert.equal(await gate(tx, fx, r2, 2), false, 'a parcel logged after the later document existed is the document\'s, not the earlier refund\'s')
    assert.equal((await panel(tx)).get(doc.lineId), 1)
    const second = await parcel(tx, fx, day(6), { qty: 1 })
    const spare = await parcel(tx, fx, day(7), { qty: 2 })
    assert.equal((await panel(tx)).get(doc.lineId), 2, 'the kit document\'s two component units are proven by two parcel units')
    assert.deepEqual([...(await arrivalPreview(tx, fx, first.id)).entries()], [[doc.lineId, 1]])
    assert.deepEqual([...(await arrivalPreview(tx, fx, second.id)).entries()], [[doc.lineId, 1]])
    assert.equal(total(await arrivalPreview(tx, fx, spare.id)), 0, 'the surplus parcel belongs to nobody: it is a plain restock')
    assert.equal(await gate(tx, fx, r2, 2), false, 'and it is not r2\'s either: it was logged after the later document existed')
  })
})

test('[db] PARTIAL RECEIPTS: a two-unit document is cleared by two one-unit parcels in turn, and a parcel the ledger gave to an older claimant clears nothing', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const r0 = await restockAtOnce(tx, fx, day(1))
    const doc = await inTransit(tx, fx, day(3), { qty: 2 })
    const p1 = await parcel(tx, fx, day(2)) // before the document: R0's
    const p2 = await parcel(tx, fx, day(4))
    const p3 = await parcel(tx, fx, day(5))
    assert.equal(await gate(tx, fx, r0), true)
    assert.equal(total(await arrivalPreview(tx, fx, p1.id)), 0, 'R0\'s parcel clears nothing')
    assert.equal((await panel(tx)).get(doc.lineId), 2)
    await restockParcel(tx, fx, p2.id)
    assert.equal((await tx.returnExpectation.findUniqueOrThrow({ where: { id: doc.expectationId } })).status, 'PARTIALLY_RECEIVED')
    assert.equal((await panel(tx)).get(doc.lineId), 1)
    await restockParcel(tx, fx, p3.id)
    assert.equal((await tx.returnExpectation.findUniqueOrThrow({ where: { id: doc.expectationId } })).status, 'RECEIVED')
    assert.equal(await gate(tx, fx, r0), true, 'R0 keeps its parcel throughout')
  })
})

test('[db] WRITE-OFF: units written off claim no parcel, so a parcel that turns up afterwards proves the next claimant; proven units cannot be written off', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const r1 = await inTransit(tx, fx, day(1), { qty: 2 })
    const r2 = await restockAtOnce(tx, fx, day(2))
    await parcel(tx, fx, day(3))
    assert.equal(await gate(tx, fx, r2), false, 'the one parcel is R1\'s (older claimant)')
    await assert.rejects(() => writeOffReturnExpectationTx(tx, { expectationId: r1.expectationId, requestKey: randomUUID(), userId: null, reason: 'parcel lost in the post', lines: [{ lineId: r1.lineId, qty: 2 }], accounting: OFF, now: day(9) }), /writeoff_already_proven_returned/)
    const part = await writeOffReturnExpectationTx(tx, { expectationId: r1.expectationId, requestKey: randomUUID(), userId: null, reason: 'one parcel lost in the post', lines: [{ lineId: r1.lineId, qty: 1 }], accounting: OFF, now: day(9) })
    assert.equal(part.status, 'PARTIALLY_WRITTEN_OFF')
    assert.equal(await gate(tx, fx, r2), false, 'R1 still has one open unit and it holds the parcel')
    await tx.returnExpectationLine.update({ where: { id: r1.lineId }, data: { qtyReceived: D(1) } })
    await tx.returnExpectation.update({ where: { id: r1.expectationId }, data: { status: 'RECEIVED' } })
    await parcel(tx, fx, day(10))
    assert.equal(await gate(tx, fx, r2), true, 'R1 is closed; the second parcel is R2\'s')
  })
})

test('[db] DISMISSED parcels never count; a dismissed parcel is not claimed by anyone', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const doc = await inTransit(tx, fx, day(1))
    const r2 = await restockAtOnce(tx, fx, day(2))
    const dismissed = await parcel(tx, fx, day(3), { status: 'DISMISSED' })
    assert.equal(await gate(tx, fx, r2), false)
    assert.equal((await panel(tx)).get(doc.lineId), 0)
    assert.equal(total(await arrivalPreview(tx, fx, dismissed.id)), 0)
  })
})

// ---- the property: random orderings, no double proof, three readers agree -----------------------------------------------------------------------

/** Small deterministic PRNG (mulberry32) so a failing seed can be replayed. */
function rng(seedValue: number) {
  let a = seedValue >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

async function randomScenario(tx: Tx, seedValue: number) {
  const random = rng(seedValue)
  const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)]
  const int = (lo: number, hi: number) => lo + Math.floor(random() * (hi - lo + 1))
  const fx = await seed(tx)
  type Event = { kind: 'atOnce' | 'inTransit' | 'parcel'; at: number; qty: number; warehouse: 'standard' | 'quarantine' | 'restock'; status: string; written: boolean }
  const events: Event[] = Array.from({ length: int(3, 8) }, () => ({
    kind: pick(['atOnce', 'inTransit', 'parcel', 'parcel'] as const),
    at: int(1, 20),
    qty: int(1, 2),
    warehouse: pick(['standard', 'standard', 'quarantine', 'restock'] as const),
    status: pick(['NEW', 'NEW', 'NEW', 'UNDER_REVIEW', 'DISMISSED', 'QUARANTINED'] as const),
    written: random() < 0.15,
  }))
  // Creation order is shuffled independently of the event times: ordering of the WRITES must not matter to the verdict.
  for (let i = events.length - 1; i > 0; i -= 1) {
    const j = int(0, i);
    [events[i], events[j]] = [events[j], events[i]]
  }
  const refunds: Array<{ id: string; qty: number; warehouseId: string }> = []
  const lines: string[] = []
  const parcels: Array<{ id: string; qty: number; counts: boolean }> = []
  for (const event of events) {
    const warehouseId = fx[event.warehouse]
    if (event.kind === 'atOnce') refunds.push({ id: await restockAtOnce(tx, fx, day(event.at), { qty: event.qty, warehouseId }), qty: event.qty, warehouseId })
    else if (event.kind === 'inTransit') {
      const doc = await inTransit(tx, fx, day(event.at), { qty: event.qty, warehouseId })
      if (event.written) await tx.returnExpectationLine.update({ where: { id: doc.lineId }, data: { qtyWrittenOff: D(1) } })
      lines.push(doc.lineId)
    } else {
      const row = await parcel(tx, fx, day(event.at), { qty: event.qty, status: event.status })
      parcels.push({ id: row.id, qty: event.qty, counts: event.status !== 'DISMISSED' })
    }
  }
  if (random() < 0.15) {
    await tx.wmsReturnsInbox.updateMany({ where: { orderId: fx.orderId }, data: { erasedAt: day(25) } })
    for (const row of parcels) row.counts = false
  }
  return { fx, refunds, lines, parcels, seedValue }
}

test('[db] PROPERTY: over random orderings no parcel unit is counted for two claimants, and gate, panel and arrival agree', { skip }, async () => {
  for (let seedValue = 1; seedValue <= 60; seedValue += 1) {
    await withRollback(async (tx) => {
      const scenario = await randomScenario(tx, seedValue)
      const { fx, refunds, lines, parcels } = scenario
      const where = `seed ${seedValue}`
      const supply = parcels.filter((row) => row.counts).reduce((sum, row) => sum + row.qty, 0)

      const panelProven = await panel(tx)
      const panelTotal = lines.reduce((sum, lineId) => sum + (panelProven.get(lineId) ?? 0), 0)
      // The gate, for every restock-at-once refund: proven when its own booking is in a proof warehouse, or its parcels cover it.
      let gateTotal = 0
      for (const refund of refunds) {
        const selfProving = refund.warehouseId === fx.quarantine || refund.warehouseId === fx.restock
        const verdict = await gate(tx, fx, refund.id, refund.qty, refund.warehouseId)
        if (verdict && !selfProving) gateTotal += refund.qty
      }
      // A parcel unit stands behind at most one claim: what the panel proves for documents plus what the gate proves from parcels cannot exceed the supply.
      assert.ok(panelTotal + gateTotal <= supply + 1e-9, `${where}: panel ${panelTotal} + gate ${gateTotal} exceeds the ${supply} logged units`)

      // The arrival, parcel by parcel, against the SAME pre-state (each preview is rolled back): the units it clears across all parcels are the panel's proof.
      const cleared = new Map<string, number>()
      for (const row of parcels) {
        const preview = await arrivalPreview(tx, fx, row.id)
        assert.ok(total(preview) <= row.qty + 1e-9, `${where}: the arrival of parcel ${row.id} clears ${total(preview)} of its ${row.qty} units`)
        if (!row.counts) assert.equal(total(preview), 0, `${where}: a dismissed or erased parcel clears nothing`)
        for (const [lineId, units] of preview) cleared.set(lineId, (cleared.get(lineId) ?? 0) + units)
      }
      for (const lineId of lines) assert.equal(cleared.get(lineId) ?? 0, panelProven.get(lineId) ?? 0, `${where}: arrival and panel disagree on line ${lineId}`)

      // And for real: restock every parcel in turn; the documents never receive more than the panel proved, and parcels are never spent twice.
      for (const row of parcels) {
        if (!row.counts) continue
        await restockParcel(tx, fx, row.id)
      }
      const receivedNow = (await tx.returnExpectationLine.findMany({ where: { id: { in: lines } }, select: { qtyReceived: true } })).reduce((sum: number, line: { qtyReceived: Prisma.Decimal }) => sum + Number(line.qtyReceived), 0)
      assert.ok(receivedNow <= panelTotal + 1e-9, `${where}: restocking cleared ${receivedNow} units, the panel had proven only ${panelTotal}`)
      assert.ok(receivedNow + gateTotal <= supply + 1e-9, `${where}: received ${receivedNow} + gate ${gateTotal} exceeds ${supply} logged units after the restocks`)
    })
  }
})

// ---- #1444 review round 1: M1 / M2 / L1 sequences -----------------------------------------------------------------------------------------------

/** The booking's assigned parcel units and, per document line, the parcels its open units sit on, straight from the ledger. */
async function ledgerView(tx: Tx, fx: Fx) {
  const ledger = await loadReturnParcelLedger(tx, { orderIds: [fx.orderId], productIds: [fx.productId] })
  const status = new Map<string, string>((await tx.wmsReturnsInbox.findMany({ where: { orderId: fx.orderId }, select: { id: true, status: true } })).map((row: { id: string; status: string }): [string, string] => [row.id, row.status]))
  return { ledger, status }
}
const bookingUnits = (view: Awaited<ReturnType<typeof ledgerView>>, refundId: string, productId: string) => Number(view.ledger.bookings.get(bookingKey(refundId, productId)) ?? 0)

test('[db] #1444 M1: a restock can no longer take back a parcel that already proved a released refund (received units are pinned to the parcel that cleared them)', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const r2 = await restockAtOnce(tx, fx, day(1)) // R2 restocked 1 unit at once into Main
    const p = await parcel(tx, fx, day(2), { qty: 2 }) // P, qty 2
    assert.equal(await gate(tx, fx, r2), true, 'R2 is proven by P')
    const r1 = await inTransit(tx, fx, day(3)) // R1 in transit, 1 unit
    const r3 = await inTransit(tx, fx, day(4)) // R3 in transit, 1 unit
    const q = await parcel(tx, fx, day(5), { qty: 1 }) // Q, qty 1
    assert.equal(await gate(tx, fx, r2), true)
    assert.deepEqual([(await panel(tx)).get(r1.lineId), (await panel(tx)).get(r3.lineId)], [1, 1], 'R1 sits on the second unit of P, R3 on Q')
    // Q restocked: clears R3. P restocked: clears R1, and the unit left over is R2's (already booked back).
    const restockQ = await restockParcel(tx, fx, q.id)
    assert.deepEqual(restockQ.cleared, [{ lineId: r3.lineId, qty: '1.000000' }])
    assert.equal(await gate(tx, fx, r2), true, 'still proven after Q is restocked')
    const restockP = await restockParcel(tx, fx, p.id)
    assert.equal(restockP.refused, false)
    assert.deepEqual(restockP.cleared, [{ lineId: r1.lineId, qty: '1.000000' }])
    assert.equal(Number((await tx.stockMovement.aggregate({ where: { type: 'RETURN_INBOUND', referenceType: 'WmsReturnsInbox', referenceId: p.id }, _sum: { qty: true } }))._sum.qty), 1, 'only R1\'s unit went into stock: the other unit of P is the one R2 already booked back')
    const view = await ledgerView(tx, fx)
    assert.equal(bookingUnits(view, r2, fx.productId), 1, 'R2 keeps its unit of P: a released booking is never un-proven by a later restock')
    assert.equal(await gate(tx, fx, r2), true, 'a retry of R2 agrees')
    for (const document of [r1, r3]) assert.equal((await tx.returnExpectation.findUniqueOrThrow({ where: { id: document.expectationId } })).status, 'RECEIVED')
    assert.equal(Number(view.ledger.parcelsLeft.get(q.id)), 0)
  })
})

test('[db] #1444 M1 (legacy): a RESTOCKED row with no pin falls back to the earliest legacy restocked parcels by date, deterministically', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const p = await parcel(tx, fx, day(2), { qty: 1, status: 'RESTOCKED', resolvedAt: day(9) }) // no clearedLines: restocked before the pin existed
    const q = await parcel(tx, fx, day(5), { qty: 1, status: 'RESTOCKED', resolvedAt: day(8) })
    const r1 = await inTransit(tx, fx, day(3))
    await tx.returnExpectationLine.update({ where: { id: r1.lineId }, data: { qtyReceived: D(1) } })
    await tx.returnExpectation.update({ where: { id: r1.expectationId }, data: { status: 'RECEIVED' } })
    const view = await ledgerView(tx, fx)
    assert.equal(Number(view.ledger.parcelsLeft.get(p.id)), 0, 'the received unit takes the earliest legacy restocked parcel')
    assert.equal(Number(view.ledger.parcelsLeft.get(q.id)), 1)
  })
})

test('[db] #1444 M2 (a): an open unit is never put on an already RESTOCKED parcel, so a document created before the real parcel stays writable', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const r2 = await restockAtOnce(tx, fx, day(1))
    const p = await parcel(tx, fx, day(2), { qty: 2 })
    const r1 = await inTransit(tx, fx, day(3))
    const r3 = await inTransit(tx, fx, day(4))
    const q = await parcel(tx, fx, day(5), { qty: 1 })
    const r4 = await inTransit(tx, fx, new Date(day(5).getTime() + 12 * 3_600_000)) // R4 in transit, created before Q's restock, no parcel of its own yet
    assert.equal((await panel(tx)).get(r4.lineId), 0)
    await restockParcel(tx, fx, q.id)
    await restockParcel(tx, fx, p.id)
    assert.equal((await panel(tx)).get(r4.lineId), 0, 'R4 is not given a spent parcel')
    const view = await ledgerView(tx, fx)
    for (const lineId of [r1.lineId, r3.lineId, r4.lineId]) for (const parcelId of view.ledger.documents.get(lineId)?.byParcel.keys() ?? []) assert.notEqual(view.status.get(parcelId), 'RESTOCKED', 'no open unit is assigned to a RESTOCKED parcel')
    assert.equal(await gate(tx, fx, r2), true)
    const written = await writeOffReturnExpectationTx(tx, { expectationId: r4.expectationId, requestKey: randomUUID(), userId: null, reason: 'parcel lost in the post', lines: [{ lineId: r4.lineId, qty: 1 }], accounting: OFF, now: day(29) })
    assert.equal(written.status, 'WRITTEN_OFF', 'R4 is not stuck IN_TRANSIT: the operator can write it off')
  })
})

test('[db] #1444 M2 (b) and L1: restocking the LATER parcel first books it as a plain restock, and dismissing the earlier parcel does not park the open unit on the restocked one', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const r1 = await inTransit(tx, fx, day(1))
    const p1 = await parcel(tx, fx, day(2), { qty: 1 })
    const p2 = await parcel(tx, fx, day(4), { qty: 2 })
    assert.equal((await panel(tx)).get(r1.lineId), 1, 'R1\'s unit is P1\'s')
    const early = await restockParcel(tx, fx, p2.id)
    assert.equal(early.refused, false, 'P2 is not refused ("already restocked by the refund"): R1 restocked nothing, so P2 is a plain restock')
    assert.deepEqual(early.cleared, [])
    assert.equal((await tx.wmsReturnsInbox.findUniqueOrThrow({ where: { id: p2.id } })).status, 'RESTOCKED')
    await tx.wmsReturnsInbox.update({ where: { id: p1.id }, data: { status: 'DISMISSED' } }) // P1 was a duplicate
    assert.equal((await panel(tx)).get(r1.lineId), 0, 'R1\'s open unit does not move onto the spent P2')
    const view = await ledgerView(tx, fx)
    assert.equal(view.ledger.documents.get(r1.lineId)?.byParcel.size, 0)
    const written = await writeOffReturnExpectationTx(tx, { expectationId: r1.expectationId, requestKey: randomUUID(), userId: null, reason: 'never came back', lines: [{ lineId: r1.lineId, qty: 1 }], accounting: OFF, now: day(29) })
    assert.equal(written.status, 'WRITTEN_OFF', 'the operator is not locked out')
  })
  await withRollback(async (tx) => {
    // And the real parcel still arrives: a later logged parcel is R1's, and its restock clears the document.
    const fx = await seed(tx)
    const r1 = await inTransit(tx, fx, day(1))
    const p2 = await parcel(tx, fx, day(4), { qty: 2, status: 'RESTOCKED', resolvedAt: day(5) })
    await tx.wmsReturnsInbox.update({ where: { id: p2.id }, data: { clearedLines: [] } })
    const p3 = await parcel(tx, fx, day(6), { qty: 1 })
    assert.equal((await panel(tx)).get(r1.lineId), 1)
    const arrived = await restockParcel(tx, fx, p3.id)
    assert.deepEqual(arrived.cleared, [{ lineId: r1.lineId, qty: '1.000000' }])
    assert.equal((await tx.returnExpectation.findUniqueOrThrow({ where: { id: r1.expectationId } })).status, 'RECEIVED')
  })
})

test('[db] #1444 L1: a parcel a restock-at-once refund already booked back is refused ("Mark the item Refunded only"); a parcel nobody owns is a plain restock', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    await restockAtOnce(tx, fx, day(1))
    const owned = await parcel(tx, fx, day(2), { qty: 1 })
    const refusal = await restockParcel(tx, fx, owned.id)
    assert.equal(refusal.refused, true)
    assert.equal((await tx.wmsReturnsInbox.findUniqueOrThrow({ where: { id: owned.id } })).status, 'NEW', 'refused: the row is untouched')
    const extra = await parcel(tx, fx, day(3), { qty: 1 })
    assert.equal((await restockParcel(tx, fx, extra.id)).refused, false, 'a second parcel is a genuine extra unit')
  })
})

// ---- #1447 review: a restock-at-once refund's units the ledger left WITHOUT a parcel still cover its own parcel ----------------------------------

test('[db] #1447 HIGH (two parcels): R1 restocks at once, R2 goes in transit, P1 and P2 arrive after: P1 clears R2, P2 is R1\'s own parcel and is NOT booked into stock a second time', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const r1 = await restockAtOnce(tx, fx, day(1)) // R1: 1 unit booked into stock at once
    const r2 = await inTransit(tx, fx, day(2)) // R2: in transit for 1 unit
    const p1 = await parcel(tx, fx, day(3))
    const p2 = await parcel(tx, fx, day(4))
    assert.equal(await gate(tx, fx, r1), false, 'the fence keeps R1 off both parcels: it stays held')
    assert.equal((await panel(tx)).get(r2.lineId), 1, 'P1 is R2\'s')
    const first = await restockParcel(tx, fx, p1.id)
    assert.deepEqual(first.cleared, [{ lineId: r2.lineId, qty: '1.000000' }])
    const second = await restockParcel(tx, fx, p2.id)
    assert.equal(second.refused, true, 'P2 is the parcel of the unit R1 already booked into stock')
    assert.equal((await tx.wmsReturnsInbox.findUniqueOrThrow({ where: { id: p2.id } })).status, 'NEW')
    assert.equal(await returnStockBooked(tx, fx), 2, '2 physical units, 2 in stock (R1\'s booking plus R2\'s document)')
    // R1's unit is still owed one parcel: until the operator closes P2 (Refunded only, as the refusal says), another arrival is refused too.
    const extra = await parcel(tx, fx, day(5))
    assert.equal((await restockParcel(tx, fx, extra.id)).refused, true)
    await tx.wmsReturnsInbox.update({ where: { id: p2.id }, data: { status: 'REFUNDED_ONLY', resolvedAt: day(6) } })
    // P2 now stands for R1's unit: a later genuine parcel is a real extra unit and is booked, once. 3 physical units, 3 in stock.
    assert.equal((await restockParcel(tx, fx, extra.id)).refused, false, 'the shortfall is used up by P2: a genuine parcel is no longer refused')
    assert.equal(await returnStockBooked(tx, fx), 3)
    const another = await parcel(tx, fx, day(7))
    assert.equal((await restockParcel(tx, fx, another.id)).refused, false)
    assert.equal(await returnStockBooked(tx, fx), 4, 'every further genuine unit is booked')
  })
})

test('[db] #1447 HIGH (one parcel): R2\'s document was written off, then R1\'s own parcel is logged after it: the parcel is refused, not booked a second time', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const r1 = await restockAtOnce(tx, fx, day(1))
    const r2 = await inTransit(tx, fx, day(2))
    const written = await writeOffReturnExpectationTx(tx, { expectationId: r2.expectationId, requestKey: randomUUID(), userId: null, reason: 'parcel lost in the post', lines: [{ lineId: r2.lineId, qty: 1 }], accounting: OFF, now: day(3) })
    assert.equal(written.status, 'WRITTEN_OFF')
    const p = await parcel(tx, fx, day(4))
    assert.equal(await gate(tx, fx, r1), false, 'the fence keeps R1 off a parcel logged after the (written-off) document')
    const refused = await restockParcel(tx, fx, p.id)
    assert.equal(refused.refused, true)
    assert.equal(await returnStockBooked(tx, fx), 1, 'one physical unit, one in stock')
  })
})

test('[db] #1447 LOW: adoption charges a document\'s receipt to the parcel pinned to it, so a refund can adopt the older plain restock but never the parcel that cleared the document', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const plain = await parcel(tx, fx, day(2))
    await restockParcel(tx, fx, plain.id, fx.standard, fx.productId, day(2)) // a plain restock: cleared nothing
    const doc = await inTransit(tx, fx, day(3))
    const cleared = await parcel(tx, fx, day(4))
    const restocked = await restockParcel(tx, fx, cleared.id, fx.standard, fx.productId, day(5))
    assert.deepEqual(restocked.cleared, [{ lineId: doc.lineId, qty: '1.000000' }])
    const adopted = await findRestockedInboxesToAdopt(tx, { orderId: fx.orderId, lines: [{ productId: fx.productId, qty: 1 }] })
    assert.deepEqual(adopted?.map((row) => row.inboxId), [plain.id], 'the pinned parcel belongs to the document; only the plain restock is free')
  })
})

test('[db] #1447 M1: a LEGACY row (restocked before the pin existed, cleared_lines NULL) that cleared a document is not a plain restock: R1\'s own parcel is still refused', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const r1 = await restockAtOnce(tx, fx, day(1))
    const doc = await inTransit(tx, fx, day(2))
    // Before the deploy: parcel L was restocked and cleared the document (1 unit booked at the refund's cost), recording no pin.
    const l = await parcel(tx, fx, day(3), { status: 'RESTOCKED', resolvedAt: day(4) })
    await tx.returnExpectationLine.update({ where: { id: doc.lineId }, data: { qtyReceived: D(1) } })
    await tx.returnExpectation.update({ where: { id: doc.expectationId }, data: { status: 'RECEIVED' } })
    await tx.stockMovement.create({ data: { type: 'RETURN_INBOUND', productId: fx.productId, toWarehouseId: fx.standard, qty: D(1), referenceType: 'WmsReturnsInbox', referenceId: l.id } })
    assert.equal((await tx.wmsReturnsInbox.findUniqueOrThrow({ where: { id: l.id } })).clearedLines, null)
    const p = await parcel(tx, fx, day(5)) // R1's own parcel, fenced from R1 by the document
    assert.equal(await gate(tx, fx, r1), false)
    assert.equal((await restockParcel(tx, fx, p.id)).refused, true, 'the legacy receipt is not a plain restock: the parcel is R1\'s')
    assert.equal(await returnStockBooked(tx, fx), 2, '2 physical units (R1\'s and the document\'s), 2 in stock')
  })
})

test('[db] #1447 M2: units a refund ADOPTED are not plain restocks: they do not use up the shortfall of a fenced restock-at-once refund', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const a = await parcel(tx, fx, day(1))
    assert.equal((await restockParcel(tx, fx, a.id, fx.standard, fx.productId, day(1))).refused, false, 'A: a plain restock')
    const r3 = await tx.salesOrderRefund.create({
      data: { orderId: fx.orderId, creditNoteNumber: `CN-RPL-${fx.suffix}-A`, totalForeign: D(10), totalBase: D(10), createdAt: day(2), lines: { create: [{ productId: fx.productId, description: 'line', qty: D(1), unitPriceBase: D(10), totalBase: D(10) }] } },
      select: { id: true },
    })
    await tx.salesOrderRefundInboxAdoption.create({ data: { refundId: r3.id, inboxId: a.id, qty: D(1) } }) // R3 adopts A: it booked nothing of its own
    const r1 = await restockAtOnce(tx, fx, day(3))
    const doc = await inTransit(tx, fx, day(4))
    await writeOffReturnExpectationTx(tx, { expectationId: doc.expectationId, requestKey: randomUUID(), userId: null, reason: 'parcel lost in the post', lines: [{ lineId: doc.lineId, qty: 1 }], accounting: OFF, now: day(5) })
    const p = await parcel(tx, fx, day(6)) // R1's own parcel
    assert.equal(await gate(tx, fx, r1), false)
    assert.equal((await restockParcel(tx, fx, p.id)).refused, true, 'A belongs to R3; P is R1\'s')
    assert.equal(await returnStockBooked(tx, fx), 2, 'A and R1\'s unit: 2 physical, 2 in stock')
  })
})

test('[db] #1447 M3: the shortfall is used up exactly once: a refused parcel closed as Refunded only stands for it, a later genuine parcel is booked, and a partly covered row counts once', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const r1 = await restockAtOnce(tx, fx, day(1))
    const doc = await inTransit(tx, fx, day(2))
    await writeOffReturnExpectationTx(tx, { expectationId: doc.expectationId, requestKey: randomUUID(), userId: null, reason: 'parcel lost in the post', lines: [{ lineId: doc.lineId, qty: 1 }], accounting: OFF, now: day(3) })
    const p = await parcel(tx, fx, day(4))
    assert.equal((await restockParcel(tx, fx, p.id)).refused, true)
    assert.equal(await returnStockBooked(tx, fx), 1)
    await tx.wmsReturnsInbox.update({ where: { id: p.id }, data: { status: 'REFUNDED_ONLY', resolvedAt: day(5) } })
    const later = await parcel(tx, fx, day(6))
    assert.equal((await restockParcel(tx, fx, later.id)).refused, false, 'a later genuine parcel is booked')
    assert.equal(await returnStockBooked(tx, fx), 2, '2 physical units (R1\'s and the new one), 2 in stock')
    void r1
  })
  await withRollback(async (tx) => {
    // Partly covered: two refunds each booked a unit at once, fenced by a written-off document; X (3 units) covers 2 and books 1, Y (1 unit) is a genuine unit too.
    const fx = await seed(tx)
    await restockAtOnce(tx, fx, day(1))
    await restockAtOnce(tx, fx, day(2))
    const doc = await inTransit(tx, fx, day(3))
    await writeOffReturnExpectationTx(tx, { expectationId: doc.expectationId, requestKey: randomUUID(), userId: null, reason: 'parcel lost in the post', lines: [{ lineId: doc.lineId, qty: 1 }], accounting: OFF, now: day(4) })
    const x = await parcel(tx, fx, day(5), { qty: 3 })
    assert.equal((await restockParcel(tx, fx, x.id)).refused, false)
    assert.equal(await returnStockBooked(tx, fx), 3, 'two booked at once, one extra unit from X')
    const y = await parcel(tx, fx, day(6), { qty: 1 })
    assert.equal((await restockParcel(tx, fx, y.id)).refused, false, 'the shortfall was used up by X\'s two covered units, once')
    assert.equal(await returnStockBooked(tx, fx), 4, '4 physical units, 4 in stock')
  })
})

test('[db] #1447 round 3 HIGH: a parcel closed as Refunded only BEFORE the restock-at-once refund existed does not stand for that refund: its own parcel is still refused', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    await parcel(tx, fx, day(1), { status: 'REFUNDED_ONLY', resolvedAt: day(1) }) // X: a defective unit refunded and closed as Refunded only, never stocked
    const r1 = await restockAtOnce(tx, fx, day(2))
    const doc = await inTransit(tx, fx, day(3))
    const p1 = await parcel(tx, fx, day(4))
    assert.deepEqual((await restockParcel(tx, fx, p1.id)).cleared, [{ lineId: doc.lineId, qty: '1.000000' }])
    const p = await parcel(tx, fx, day(5)) // R1's own unit
    assert.equal(await gate(tx, fx, r1), false)
    assert.equal((await restockParcel(tx, fx, p.id)).refused, true, 'X was resolved before R1 existed: it is not R1\'s parcel, so P still is')
    assert.equal(await returnStockBooked(tx, fx), 2, '2 sellable units (R1\'s and the document\'s), 2 in stock; X was never stocked')
  })
  await withRollback(async (tx) => {
    // The same with a written-off document and one parcel fewer.
    const fx = await seed(tx)
    await parcel(tx, fx, day(1), { status: 'REFUNDED_ONLY', resolvedAt: day(1) })
    await restockAtOnce(tx, fx, day(2))
    const doc = await inTransit(tx, fx, day(3))
    await writeOffReturnExpectationTx(tx, { expectationId: doc.expectationId, requestKey: randomUUID(), userId: null, reason: 'parcel lost in the post', lines: [{ lineId: doc.lineId, qty: 1 }], accounting: OFF, now: day(4) })
    const p = await parcel(tx, fx, day(5))
    assert.equal((await restockParcel(tx, fx, p.id)).refused, true)
    assert.equal(await returnStockBooked(tx, fx), 1)
  })
})

test('[db] #1447 round 4 LOW (close status): a refused parcel closed as Refunded only stands for the shortfall once; Replaced (no link to a refund), Inspect (still open) and Dismissed (no proof) spend nothing', { skip }, async () => {
  for (const [status, spends] of [['REFUNDED_ONLY', true], ['REPLACED', false], ['INSPECT', false], ['DISMISSED', false]] as const) {
    await withRollback(async (tx) => {
      const fx = await seed(tx)
      await restockAtOnce(tx, fx, day(1))
      const doc = await inTransit(tx, fx, day(2))
      await writeOffReturnExpectationTx(tx, { expectationId: doc.expectationId, requestKey: randomUUID(), userId: null, reason: 'parcel lost in the post', lines: [{ lineId: doc.lineId, qty: 1 }], accounting: OFF, now: day(3) })
      const p = await parcel(tx, fx, day(4))
      assert.equal((await restockParcel(tx, fx, p.id)).refused, true, `${status}: R1's own parcel is refused`)
      await tx.wmsReturnsInbox.update({ where: { id: p.id }, data: { status, resolvedAt: day(5) } })
      const later = await parcel(tx, fx, day(6))
      assert.equal((await restockParcel(tx, fx, later.id)).refused, !spends, `${status}: ${spends ? 'the next genuine parcel is booked' : 'the shortfall is not spent, the next parcel is refused again (never over-booked)'}`)
      assert.equal(await returnStockBooked(tx, fx), spends ? 2 : 1)
    })
  }
  await withRollback(async (tx) => {
    // One parcel spends at most its own units: a Refunded-only parcel of 1 unit stands for ONE of two shortfall units, so the second genuine parcel is still refused.
    const fx = await seed(tx)
    await restockAtOnce(tx, fx, day(1))
    await restockAtOnce(tx, fx, day(2))
    const doc = await inTransit(tx, fx, day(3))
    await writeOffReturnExpectationTx(tx, { expectationId: doc.expectationId, requestKey: randomUUID(), userId: null, reason: 'parcel lost in the post', lines: [{ lineId: doc.lineId, qty: 1 }], accounting: OFF, now: day(4) })
    const p = await parcel(tx, fx, day(5), { status: 'REFUNDED_ONLY', resolvedAt: day(6) })
    void p
    const a = await parcel(tx, fx, day(7))
    assert.equal((await restockParcel(tx, fx, a.id)).refused, true, 'the Refunded-only parcel stands for one booked unit, A for the other: A is refused')
    await tx.wmsReturnsInbox.update({ where: { id: a.id }, data: { status: 'REFUNDED_ONLY', resolvedAt: day(9) } })
    const b = await parcel(tx, fx, day(10))
    assert.equal((await restockParcel(tx, fx, b.id)).refused, false, 'both shortfall units are used up (one each by the first parcel and A, never twice): B is genuine')
    assert.equal(await returnStockBooked(tx, fx), 3)
  })
})

test('[db] #1462 L1: a Replaced row (an unrelated exchange of the same product, logged after the write-off) does not stand for the refund\'s unit: its late parcel is refused, never booked a second time', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    await restockAtOnce(tx, fx, day(1)) // R1 refunds unit A and restocks it at once
    const doc = await inTransit(tx, fx, day(2)) // R2 goes in transit for unit B (document D)
    await writeOffReturnExpectationTx(tx, { expectationId: doc.expectationId, requestKey: randomUUID(), userId: null, reason: 'parcel lost in the post', lines: [{ lineId: doc.lineId, qty: 1 }], accounting: OFF, now: day(3) })
    // Unit C is faulty and comes back as parcel Z, logged after D; the operator ships a new unit and closes Z as Replaced. It is not the refunded unit.
    const z = await parcel(tx, fx, day(4))
    await tx.wmsReturnsInbox.update({ where: { id: z.id }, data: { status: 'REPLACED', resolvedAt: day(5) } })
    // A's real parcel P arrives: R1 already booked that unit, so P is refused and stock holds 1 unit for the 1 physical unit.
    const p = await parcel(tx, fx, day(6))
    assert.equal((await restockParcel(tx, fx, p.id)).refused, true, 'Z (Replaced) does not stand for R1\'s unit: P is refused')
    assert.equal(await returnStockBooked(tx, fx), 1, '1 physical unit (A), 1 in stock, never 2')
  })
})

test('[db] owner rule 2026-12-14 (unfenced): a row closed Replaced or Inspect after a restock-at-once booking never takes that booking: R1\'s real parcel P is the proof, stock ends 1, not 2', { skip }, async () => {
  for (const status of ['REPLACED', 'INSPECT'] as const) {
    await withRollback(async (tx) => {
      const fx = await seed(tx)
      const r1 = await restockAtOnce(tx, fx, day(1)) // R1 refunds unit A and restocks it at once; no return document exists, so nothing fences
      const z = await parcel(tx, fx, day(2)) // an unrelated unit Z of the same product on the same order comes back
      await tx.wmsReturnsInbox.update({ where: { id: z.id }, data: { status, resolvedAt: day(3) } })
      assert.equal(await gate(tx, fx, r1), false, `${status}: Z does not prove R1's unit`)
      assert.equal(bookingUnits(await ledgerView(tx, fx), r1, fx.productId), 0, `${status}: Z is not given R1's booking`)
      const p = await parcel(tx, fx, day(4)) // A's real parcel
      assert.equal(await gate(tx, fx, r1), true, `${status}: P proves R1's unit`)
      const view = await ledgerView(tx, fx)
      assert.equal(bookingUnits(view, r1, fx.productId), 1)
      assert.equal(Number(view.ledger.bookingsByParcel.get(p.id) ?? 0), 1, `${status}: the booking sits on P`)
      assert.equal((await restockParcel(tx, fx, p.id)).refused, true, `${status}: P is refused, A is already in stock`)
      assert.equal(await returnStockBooked(tx, fx), 1, `${status}: 1 physical unit (A), 1 in stock, never 2`)
    })
  }
})

test('[db] owner rule 2026-12-14 (L2): the refusal names the earlier rows closed Replaced or Inspect, so the operator can re-close the refunded unit as Refunded only', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    await restockAtOnce(tx, fx, day(1))
    const doc = await inTransit(tx, fx, day(2))
    await writeOffReturnExpectationTx(tx, { expectationId: doc.expectationId, requestKey: randomUUID(), userId: null, reason: 'parcel lost in the post', lines: [{ lineId: doc.lineId, qty: 1 }], accounting: OFF, now: day(3) })
    const w = await parcel(tx, fx, day(0)) // an older exchange, closed Replaced BEFORE R1 existed: it was an earlier return's and can never be R1's unit
    await tx.wmsReturnsInbox.update({ where: { id: w.id }, data: { status: 'REPLACED', resolvedAt: day(0) } })
    const wRow = await tx.wmsReturnsInbox.findUniqueOrThrow({ where: { id: w.id }, select: { externalReturnId: true } })
    const z = await parcel(tx, fx, day(4)) // the refunded unit really came back as Z, closed Replaced because a replacement was also sent
    await tx.wmsReturnsInbox.update({ where: { id: z.id }, data: { status: 'REPLACED', resolvedAt: day(5) } })
    const zRow = await tx.wmsReturnsInbox.findUniqueOrThrow({ where: { id: z.id }, select: { externalReturnId: true } })
    const q = await parcel(tx, fx, day(6))
    const savepoint = 'l2_msg'
    await tx.$executeRawUnsafe(`SAVEPOINT ${savepoint}`)
    let message = ''
    try {
      await restockWmsReturnInboxTx(tx, { id: q.id, warehouseId: fx.standard }, { receiptAccounting: OFF, conditionCheck: false, now: day(28), connector: 'mintsoft', connectorLabel: 'Mintsoft' })
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${savepoint}`)
    assert.match(message, /already booked back into stock/, 'Q is refused')
    assert.ok(message.includes(`${zRow.externalReturnId}, closed Replaced`), `the refusal names the Replaced row: ${message}`)
    assert.ok(!message.includes(wRow.externalReturnId), 'W was resolved before the booking existed: the fence never lets it stand for R1, so the hint does not name it')
    assert.match(message, /Only if you know that an earlier parcel/, 'the safe default is Refunded only on the current parcel; the re-close is conditional')
    assert.match(message, /Never do that for a genuine exchange/)
    // Following it (the operator knows Z was the refunded unit): Z re-closed as Refunded only keeps its first close time (day 5) and stands for the refund's unit, so Q is booked.
    await tx.wmsReturnsInbox.update({ where: { id: z.id }, data: { status: 'REFUNDED_ONLY', resolvedAt: day(7) } })
    assert.equal((await restockParcel(tx, fx, q.id)).refused, false, 'Z re-closed as Refunded only spends the shortfall: Q is booked')
    assert.equal(await returnStockBooked(tx, fx), 2, '2 physical units (A, Q), 2 in stock')
  })
})

test('[db] owner rule 2026-12-14 (documents): a Replaced or Inspect row logged before an open document existed never proves its unit, and the document\'s real parcel P still clears it', { skip }, async () => {
  for (const status of ['REPLACED', 'INSPECT'] as const) {
    await withRollback(async (tx) => {
      const fx = await seed(tx)
      const r1 = await restockAtOnce(tx, fx, day(1)) // day 1: R1 restocks unit A at once
      const z = await parcel(tx, fx, day(2)) // day 2: an unrelated unit Z is logged
      const doc = await inTransit(tx, fx, day(3)) // day 3: R2 goes in transit (document D, one open unit)
      await tx.wmsReturnsInbox.update({ where: { id: z.id }, data: { status, resolvedAt: day(4) } }) // day 4: Z closed Replaced / Inspect
      assert.equal((await panel(tx)).get(doc.lineId) ?? 0, 0, `${status}: Z does not prove D's open unit`)
      assert.equal(await gate(tx, fx, r1), false, `${status}: nor R1's booking`)
      const p = await parcel(tx, fx, day(5)) // day 5: R2's real parcel P arrives
      assert.equal((await panel(tx)).get(doc.lineId) ?? 0, 1, `${status}: P proves D's unit`)
      assert.equal(total(await arrivalPreview(tx, fx, p.id)), 1, `${status}: P clears D`)
      const restocked = await restockParcel(tx, fx, p.id)
      assert.equal(restocked.refused, false, `${status}: P is not refused`)
      assert.equal(restocked.cleared.reduce((sum, line) => sum + Number(line.qty), 0), 1, `${status}: P cleared D's unit`)
      assert.equal(await returnStockBooked(tx, fx), 2, `${status}: A (R1) and B (P) are 2 physical units, 2 in stock`)
    })
  }
})

test('[db] owner rule 2026-12-14 (documents): a Replaced row never proves a document unit; an Inspect row that is being restocked clears its own document', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const doc = await inTransit(tx, fx, day(1))
    const z = await parcel(tx, fx, day(2))
    await tx.wmsReturnsInbox.update({ where: { id: z.id }, data: { status: 'REPLACED', resolvedAt: day(3) } })
    assert.equal((await panel(tx)).get(doc.lineId) ?? 0, 0, 'a Replaced row proves nothing: the write-off is not blocked by it')
  })
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const doc = await inTransit(tx, fx, day(1))
    const z = await parcel(tx, fx, day(2))
    await tx.wmsReturnsInbox.update({ where: { id: z.id }, data: { status: 'INSPECT', resolvedAt: day(3) } })
    assert.equal((await panel(tx)).get(doc.lineId) ?? 0, 0, 'an Inspect row proves nothing while it is only under inspection')
    assert.equal(total(await arrivalPreview(tx, fx, z.id)), 1, 'restocking that very row clears its document')
    const restocked = await restockParcel(tx, fx, z.id)
    assert.equal(restocked.refused, false)
    assert.equal(restocked.cleared.reduce((sum, line) => sum + Number(line.qty), 0), 1)
  })
})

test('[db] owner rule 2026-12-14 (re-close keeps the first resolve time): re-closing Replaced as Refunded only does not move the row past a later refund, so R3 is not falsely proven by it', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const z = await parcel(tx, fx, day(2)) // day 3: Z is closed Replaced, before restock-at-once refund R3 exists (day 5): an earlier return's
    await closeRow(tx, z.id, 'REPLACED', day(3))
    const r3 = await restockAtOnce(tx, fx, day(5))
    assert.equal(await gate(tx, fx, r3), false, 'no parcel of R3\'s own yet: unproven')
    // Day 10: the operator re-closes Z as Refunded only. The resolve time stays day 3 (updateMintsoftReturnInboxStatus keeps the first one).
    await closeRow(tx, z.id, 'REFUNDED_ONLY', day(10))
    assert.equal(await gate(tx, fx, r3), false, 'Z was resolved before R3 existed: it is still not R3\'s unit')
    assert.equal(bookingUnits(await ledgerView(tx, fx), r3, fx.productId), 0)
    const q = await parcel(tx, fx, day(6)) // R3's real parcel
    assert.equal(await gate(tx, fx, r3), true, 'Q proves R3')
    assert.equal(Number((await ledgerView(tx, fx)).ledger.bookingsByParcel.get(q.id) ?? 0), 1, 'Q, not Z, holds the booking')
    assert.equal((await restockParcel(tx, fx, q.id)).refused, true, 'Q is R3\'s own unit: not booked twice')
    assert.equal(await returnStockBooked(tx, fx), 1)
  })
  assert.equal(nextFirstClosedAt('REFUNDED_ONLY', day(3), day(10))?.getTime(), day(3).getTime())
  assert.equal(nextFirstClosedAt('REFUNDED_ONLY', null, day(10))?.getTime(), day(10).getTime())
  assert.equal(nextFirstClosedAt('INSPECT', null, day(10)), null, 'Inspect is not a close')
  assert.equal(nextFirstClosedAt('NEW', day(3), day(10))?.getTime(), day(3).getTime(), 'never cleared')
})

test('[db] owner rule 2026-12-14 (re-close LOW): Replaced -> New -> Refunded only does not re-stamp the fence time, so the row still is not R3\'s unit', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const z = await parcel(tx, fx, day(2))
    await closeRow(tx, z.id, 'REPLACED', day(3))
    const r3 = await restockAtOnce(tx, fx, day(5))
    await closeRow(tx, z.id, 'NEW', day(8))
    await closeRow(tx, z.id, 'REFUNDED_ONLY', day(10))
    assert.equal((await tx.wmsReturnsInbox.findUniqueOrThrow({ where: { id: z.id }, select: { firstClosedAt: true } })).firstClosedAt?.getTime(), day(3).getTime())
    assert.equal(await gate(tx, fx, r3), false, 'Z was first closed before R3 existed: never its unit, whatever the operator clicked since')
    const q = await parcel(tx, fx, day(11))
    assert.equal((await restockParcel(tx, fx, q.id)).refused, true, 'Q is R3\'s own parcel: not booked twice')
    assert.equal(await returnStockBooked(tx, fx), 1)
  })
})

test('[db] owner rule 2026-12-14 (re-close from a non-Replaced status): a row marked Inspect / Quarantined / Under review / Dismissed and later closed Refunded only is closed from THAT close, so a refund made in between is proven by it and the chain ends', { skip }, async () => {
  for (const before of ['INSPECT', 'QUARANTINED', 'UNDER_REVIEW', 'DISMISSED'] as const) {
    await withRollback(async (tx) => {
      const fx = await seed(tx)
      const p = await parcel(tx, fx, day(1))
      await closeRow(tx, p.id, before, day(2))
      const r3 = await restockAtOnce(tx, fx, day(3))
      if (before !== 'DISMISSED') assert.equal((await restockParcel(tx, fx, p.id, fx.standard, fx.productId, day(4))).refused, true, `${before}: P is R3's own parcel, refused`)
      await closeRow(tx, p.id, 'REFUNDED_ONLY', day(4))
      assert.equal(await gate(tx, fx, r3), true, `${before}: P, closed Refunded only after R3 existed, proves R3`)
      const next = await parcel(tx, fx, day(6))
      assert.equal((await restockParcel(tx, fx, next.id)).refused, false, `${before}: the next genuine parcel is booked, not refused again`)
      assert.equal(await returnStockBooked(tx, fx), 2, `${before}: 2 physical units, 2 in stock`)
    })
  }
})

test('[db] owner rule 2026-12-14 (Inspect is not fenced): an Inspect row marked before the return document existed still clears that document when it is restocked', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    const p = await parcel(tx, fx, day(1))
    await closeRow(tx, p.id, 'INSPECT', day(2))
    const doc = await inTransit(tx, fx, day(3))
    assert.equal((await panel(tx)).get(doc.lineId) ?? 0, 0, 'an Inspect row proves nothing while under inspection')
    const restocked = await restockParcel(tx, fx, p.id, fx.standard, fx.productId, day(4))
    assert.equal(restocked.refused, false)
    assert.equal(restocked.cleared.reduce((sum, line) => sum + Number(line.qty), 0), 1, 'restocking the Inspect row clears D')
  })
})

test('[db] #1447 round 4 LOW (adopted partly covered row): a RESTOCKED row a refund later adopted still counts the units it covered, so a later genuine parcel is booked', { skip }, async () => {
  await withRollback(async (tx) => {
    const fx = await seed(tx)
    await restockAtOnce(tx, fx, day(1))
    await restockAtOnce(tx, fx, day(2))
    const doc = await inTransit(tx, fx, day(3))
    await writeOffReturnExpectationTx(tx, { expectationId: doc.expectationId, requestKey: randomUUID(), userId: null, reason: 'parcel lost in the post', lines: [{ lineId: doc.lineId, qty: 1 }], accounting: OFF, now: day(4) })
    const x = await parcel(tx, fx, day(5), { qty: 3 })
    assert.equal((await restockParcel(tx, fx, x.id)).refused, false, 'X covers the two booked units and books one extra')
    assert.equal(await returnStockBooked(tx, fx), 3)
    const r3 = await tx.salesOrderRefund.create({
      data: { orderId: fx.orderId, creditNoteNumber: `CN-RPL-${fx.suffix}-A`, totalForeign: D(10), totalBase: D(10), createdAt: day(6), lines: { create: [{ productId: fx.productId, description: 'line', qty: D(1), unitPriceBase: D(10), totalBase: D(10) }] } },
      select: { id: true },
    })
    await tx.salesOrderRefundInboxAdoption.create({ data: { refundId: r3.id, inboxId: x.id, qty: D(1) } }) // R3 adopts the one unit X booked
    const y = await parcel(tx, fx, day(7))
    assert.equal((await restockParcel(tx, fx, y.id)).refused, false, 'X\'s two covered units still stand for the two bookings: Y is a genuine unit')
    assert.equal(await returnStockBooked(tx, fx), 4, '4 physical units, 4 in stock')
  })
})

test('[db] PROPERTY (fenced shortfall): restock-at-once refunds fenced off by later documents; parcels arrive and are restocked, refused ones closed as Refunded only; stock always equals the physical units', { skip }, async () => {
  for (let seedValue = 201; seedValue <= 260; seedValue += 1) {
    await withRollback(async (tx) => {
      const random = rng(seedValue)
      const int = (lo: number, hi: number) => lo + Math.floor(random() * (hi - lo + 1))
      const fx = await seed(tx)
      const where = `seed ${seedValue}`
      let booked = 0
      for (let i = 0, n = int(1, 3); i < n; i += 1) { const qty = int(1, 2); await restockAtOnce(tx, fx, day(1 + i), { qty }); booked += qty }
      // Refunded-only rows that were never refused parcels: some closed BEFORE the bookings existed (never theirs), one closed after them (it stands for a booking's unit).
      let standingUnits = 0
      for (let i = 0, n = int(0, 2); i < n; i += 1) await parcel(tx, fx, day(0), { qty: int(1, 2), status: 'REFUNDED_ONLY', resolvedAt: day(0) })
      if (random() < 0.4) { await parcel(tx, fx, day(0), { qty: 1, status: 'REFUNDED_ONLY', resolvedAt: day(4) }); standingUnits = 1 }
      const docs: Array<{ lineId: string; expectationId: string }> = []
      for (let i = 0, n = int(1, 2); i < n; i += 1) {
        const doc = await inTransit(tx, fx, day(5 + i))
        if (random() < 0.5) await writeOffReturnExpectationTx(tx, { expectationId: doc.expectationId, requestKey: randomUUID(), userId: null, reason: 'parcel lost in the post', lines: [{ lineId: doc.lineId, qty: 1 }], accounting: OFF, now: day(8) })
        else docs.push(doc)
      }
      // Parcels logged after every document (so every one is fenced from the bookings), restocked in a random order one by one.
      const parcels: Array<{ id: string; qty: number }> = []
      for (let i = 0, n = int(1, 5); i < n; i += 1) { const qty = int(1, 2); parcels.push({ id: (await parcel(tx, fx, day(10 + i), { qty })).id, qty }) }
      for (let i = parcels.length - 1; i > 0; i -= 1) { const j = int(0, i); [parcels[i], parcels[j]] = [parcels[j], parcels[i]] }
      let logged = standingUnits
      for (const row of parcels) {
        logged += row.qty
        const result = await restockParcel(tx, fx, row.id, fx.standard, fx.productId, day(20))
        if (result.refused) await tx.wmsReturnsInbox.update({ where: { id: row.id }, data: { status: 'REFUNDED_ONLY', resolvedAt: day(20) } })
        const received = Number((await tx.returnExpectationLine.aggregate({ where: { expectation: { orderId: fx.orderId } }, _sum: { qtyReceived: true } }))._sum.qtyReceived ?? 0)
        assert.ok(await returnStockBooked(tx, fx) <= Math.max(booked + received, logged) + 1e-9, `${where}: ${await returnStockBooked(tx, fx)} units in stock for ${booked} booked + ${received} received, ${logged} arrived`)
      }
      const received = Number((await tx.returnExpectationLine.aggregate({ where: { expectation: { orderId: fx.orderId } }, _sum: { qtyReceived: true } }))._sum.qtyReceived ?? 0)
      assert.equal(await returnStockBooked(tx, fx), Math.max(booked + received, logged), `${where}: stock equals the physical units once every parcel is resolved`)
      void docs
    })
  }
})

// ---- the property, interleaved (#1444 review L2) --------------------------------------------------------------------------------------------------

test('[db] PROPERTY (interleaved): restocks and dismissals between claimant creations keep every reader consistent, a released booking is never un-proven by a restock, and no document is stuck', { skip }, async () => {
  // 533: the adoption-after-pinned-receipt sequence (a partly adopted row) the per-unit supply bound must accept.
  const partlyAdoptedSeen = new Set<number>()
  for (const seedValue of [...Array.from({ length: 80 }, (_, i) => 101 + i), 533]) {
    await withRollback(async (tx) => {
      const random = rng(seedValue)
      const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)]
      const int = (lo: number, hi: number) => lo + Math.floor(random() * (hi - lo + 1))
      const fx = await seed(tx)
      const where = `seed ${seedValue}`
      const refunds: Array<{ id: string; qty: number; warehouseId: string }> = []
      const lines: Array<{ lineId: string; expectationId: string }> = []
      const parcels: string[] = []
      let clock = 0
      // The documented limit (a refund adopts only when ALL its units are covered, otherwise it books at once while part of them already sit in stock as a restocked
      // arrival) may leave stock over the physical bound, but ONLY in the step that makes that refund: `stepAllowance` is set by that step and reset for the next.
      // The overshoot is a ratchet (`ceiling` = the overshoot after the last step), so it can never grow again in a later step and hide a real double booking.
      let stepAllowance = 0
      let ceiling = 0
      const verdicts = async () => {
        const out = new Map<string, boolean>()
        for (const refund of refunds) out.set(refund.id, await gate(tx, fx, refund.id, refund.qty, refund.warehouseId))
        return out
      }
      const check = async (after: string, previous?: Map<string, boolean>) => {
        const allowance = stepAllowance
        stepAllowance = 0
        const view = await ledgerView(tx, fx)
        const proven = await panel(tx)
        const panelTotal = lines.reduce((sum, line) => sum + (proven.get(line.lineId) ?? 0), 0)
        const now = await verdicts()
        let gateTotal = 0
        for (const refund of refunds) {
          const selfProving = refund.warehouseId === fx.quarantine || refund.warehouseId === fx.restock
          if (now.get(refund.id) && !selfProving) gateTotal += refund.qty
        }
        // Supply per UNIT, bounded by what the READERS can use: the units of every logged (non-dismissed) row no refund adopted, plus, for a row a refund adopted
        // (production's loader drops a partly adopted row entirely), only its remaining units that are pinned receipts (`received` counts those).
        const rows = (await tx.wmsReturnsInbox.findMany({ where: { orderId: fx.orderId, erasedAt: null, status: { not: 'DISMISSED' } }, select: { qty: true, clearedLines: true, refundAdoptions: { select: { qty: true } } } })) as Array<{ qty: Prisma.Decimal; clearedLines: unknown; refundAdoptions: Array<{ qty: Prisma.Decimal }> }>
        let supply = 0
        let adoptedUnits = 0
        let loggedAll = 0
        for (const row of rows) {
          const qty = Number(row.qty ?? 0)
          loggedAll += qty
          const adopted = row.refundAdoptions.reduce((sum, adoption) => sum + Number(adoption.qty), 0)
          adoptedUnits += adopted
          if (row.refundAdoptions.length === 0) {
            supply += qty
            continue
          }
          const pinned = Array.isArray(row.clearedLines) ? (row.clearedLines as Array<{ qty?: unknown }>).reduce((sum, pin) => sum + Number(pin.qty ?? 0), 0) : 0
          supply += Math.max(0, Math.min(qty - adopted, pinned))
          if (qty - adopted > 0) partlyAdoptedSeen.add(seedValue)
        }
        const received = (await tx.returnExpectationLine.findMany({ where: { expectation: { orderId: fx.orderId } }, select: { qtyReceived: true } })).reduce((sum: number, line: { qtyReceived: Prisma.Decimal }) => sum + Number(line.qtyReceived), 0)
        assert.ok(received + panelTotal + gateTotal <= supply + 1e-9, `${where} after ${after}: received ${received} + panel ${panelTotal} + gate ${gateTotal} exceeds the ${supply} logged units`)
        // NO DOUBLE BOOKING: stock booked by returns never exceeds the physical units: the larger of (restock-at-once units + units the documents received) and every
        // logged parcel's units (a parcel that stands behind a refund that already booked its unit must not be booked again).
        const bookingUnits = Number((await tx.stockMovement.aggregate({ where: { type: 'RETURN_INBOUND', referenceType: 'SalesOrderRefund', referenceId: { in: refunds.map((r) => r.id) }, productId: fx.productId }, _sum: { qty: true } }))._sum.qty ?? 0)
        // Rows a refund ADOPTED are physical units that book nothing for any refund: counted apart from the rest (loggedAll, adoptedUnits above).
        const loggedUnits = Math.max(0, loggedAll - adoptedUnits)
        const booked = await returnStockBooked(tx, fx)
        const overshoot = booked - (adoptedUnits + Math.max(bookingUnits + received, loggedUnits))
        assert.ok(overshoot <= ceiling + allowance + 1e-9, `${where} after ${after}: ${booked} units booked into stock for ${bookingUnits} booked + ${received} received, ${loggedUnits} logged parcel units (overshoot ${overshoot}, allowed ${ceiling} + ${allowance} for this step)`)
        ceiling = Math.max(0, overshoot)
        for (const line of lines) for (const parcelId of view.ledger.documents.get(line.lineId)?.byParcel.keys() ?? []) assert.notEqual(view.status.get(parcelId), 'RESTOCKED', `${where} after ${after}: an open unit of ${line.lineId} sits on the RESTOCKED parcel ${parcelId}`)
        if (previous) for (const [refundId, was] of previous) if (was) assert.equal(now.get(refundId), true, `${where} after ${after}: a restock un-proved the released refund ${refundId}`)
        return now
      }
      let state = await verdicts()
      const operations = int(5, 11)
      for (let step = 0; step < operations; step += 1) {
        const kind = pick(['atOnce', 'inTransit', 'parcel', 'parcel', 'restock', 'restock', 'dismiss', 'adopt', 'refundedOnly'] as const)
        // The clock only moves forward: a claimant is created, and a parcel restocked, at the step's own date (a restock never happens BEFORE a claimant that exists
        // already); a parcel's own arrival date is anywhere up to now (the warehouse logs it late).
        clock += int(1, 2)
        const at = kind === 'parcel' ? int(1, clock) : clock
        const qty = int(1, 2)
        const label = `${kind}#${step}`
        if (kind === 'atOnce') {
          const warehouseId = pick([fx.standard, fx.standard, fx.quarantine, fx.restock])
          // The refund service adopts an already restocked arrival when its units are free (the refund books no stock of its own); only otherwise does it book at once.
          const adopted = await findRestockedInboxesToAdopt(tx, { orderId: fx.orderId, lines: [{ productId: fx.productId, qty }] })
          if (adopted) {
            const refund = await tx.salesOrderRefund.create({
              data: { orderId: fx.orderId, creditNoteNumber: `CN-RPL-${fx.suffix}-${++fx.n.v}`, totalForeign: D(10), totalBase: D(10), createdAt: day(clock), lines: { create: [{ productId: fx.productId, description: 'line', qty: D(qty), unitPriceBase: D(10), totalBase: D(10) }] } },
              select: { id: true },
            })
            for (const adoption of adopted) await tx.salesOrderRefundInboxAdoption.create({ data: { refundId: refund.id, inboxId: adoption.inboxId, qty: D(adoption.qty) } })
          } else {
            // The documented limit: a refund only adopts when ALL its units are covered, otherwise it books at once even when part of its units already sit in stock as a restocked arrival.
            const inboxMoved = Number((await tx.stockMovement.aggregate({ where: { type: 'RETURN_INBOUND', referenceType: 'WmsReturnsInbox', referenceId: { in: (await tx.wmsReturnsInbox.findMany({ where: { orderId: fx.orderId, status: 'RESTOCKED' }, select: { id: true } })).map((row: { id: string }) => row.id) } }, _sum: { qty: true } }))._sum.qty ?? 0)
            const alreadyAdopted = Number((await tx.salesOrderRefundInboxAdoption.aggregate({ where: { inbox: { orderId: fx.orderId } }, _sum: { qty: true } }))._sum.qty ?? 0)
            const sitting = Math.max(0, inboxMoved - alreadyAdopted)
            stepAllowance = Math.min(qty, sitting)
            refunds.push({ id: await restockAtOnce(tx, fx, day(at), { qty, warehouseId }), qty, warehouseId })
          }
        } else if (kind === 'inTransit') {
          const doc = await inTransit(tx, fx, day(at), { qty, warehouseId: pick([fx.standard, fx.quarantine]) })
          lines.push({ lineId: doc.lineId, expectationId: doc.expectationId })
        } else if (kind === 'parcel') {
          const status = pick(['NEW', 'NEW', 'NEW', 'UNDER_REVIEW', 'QUARANTINED', 'RESTOCKED', 'REPLACED', 'REFUNDED_ONLY', 'INSPECT'] as const)
          const resolvedAt = status === 'NEW' || status === 'UNDER_REVIEW' || status === 'QUARANTINED' ? undefined : day(int(at, clock))
          const row = await parcel(tx, fx, day(at), { qty, status, ...(resolvedAt ? { resolvedAt } : {}) })
          // A pre-restocked row is either legacy (no pin) or restocked since the pin existed (cleared nothing).
          if (status === 'RESTOCKED' && random() < 0.5) await tx.wmsReturnsInbox.update({ where: { id: row.id }, data: { clearedLines: [] } })
          parcels.push(row.id)
        } else if (kind === 'refundedOnly') {
          // An operator closes a random open parcel as Refunded only (or Replaced), whether or not it was ever refused: it is never stocked, and it may stand for a booking's unit.
          const open = (await tx.wmsReturnsInbox.findMany({ where: { orderId: fx.orderId, status: { in: ['NEW', 'UNDER_REVIEW', 'QUARANTINED'] }, erasedAt: null, refundAdoptions: { none: {} } }, select: { id: true }, orderBy: { id: 'asc' } })) as Array<{ id: string }>
          if (open.length === 0) continue
          await tx.wmsReturnsInbox.update({ where: { id: pick(open).id }, data: { status: pick(['REFUNDED_ONLY', 'REFUNDED_ONLY', 'REPLACED'] as const), resolvedAt: day(clock) } })
        } else if (kind === 'restock' || kind === 'dismiss') {
          const open = (await tx.wmsReturnsInbox.findMany({ where: { orderId: fx.orderId, status: { in: ['NEW', 'UNDER_REVIEW', 'QUARANTINED'] }, erasedAt: null, refundAdoptions: { none: {} } }, select: { id: true }, orderBy: { id: 'asc' } })) as Array<{ id: string }>
          if (open.length === 0) continue
          const target = pick(open).id
          if (kind === 'dismiss') {
            // A dismissed parcel leaves the physical supply the bound reads: that step (only) may sit that many units above it.
            const dismissed = await tx.wmsReturnsInbox.findUniqueOrThrow({ where: { id: target }, select: { qty: true } })
            await tx.wmsReturnsInbox.update({ where: { id: target }, data: { status: 'DISMISSED' } })
            stepAllowance = Number(dismissed.qty ?? 0)
            state = await check(`${label} (dismiss)`)
            continue
          }
          const before = await verdicts()
          const restockAt = day(clock)
          await restockParcel(tx, fx, target, fx.standard, fx.productId, restockAt)
          state = await check(`${label} (restock)`, before)
          continue
        } else {
          // The REAL adoption: a refund of one unit adopts an already restocked arrival when its units are free (it books no stock of its own).
          const adopted = await findRestockedInboxesToAdopt(tx, { orderId: fx.orderId, lines: [{ productId: fx.productId, qty: 1 }] })
          if (!adopted) continue
          const refund = await tx.salesOrderRefund.create({
            data: { orderId: fx.orderId, creditNoteNumber: `CN-RPL-${fx.suffix}-${++fx.n.v}`, totalForeign: D(10), totalBase: D(10), createdAt: day(clock), lines: { create: [{ productId: fx.productId, description: 'line', qty: D(1), unitPriceBase: D(10), totalBase: D(10) }] } },
            select: { id: true },
          })
          for (const adoption of adopted) await tx.salesOrderRefundInboxAdoption.create({ data: { refundId: refund.id, inboxId: adoption.inboxId, qty: D(adoption.qty) } })
        }
        state = await check(label)
      }
      void state
      // NO STUCK DOCUMENT: whatever is in transit on an open document can be written off, however the sequence went.
      const final = await listReturnsInTransit(tx, { includeProven: true, limit: 5000 })
      for (const row of final.rows) {
        if (!lines.some((line) => line.lineId === row.lineId) || !(Number(row.qtyInTransit) > 0)) continue
        const savepoint = `wo_${randomUUID().replace(/-/g, '').slice(0, 12)}`
        await tx.$executeRawUnsafe(`SAVEPOINT ${savepoint}`)
        try {
          await writeOffReturnExpectationTx(tx, { expectationId: row.expectationId, requestKey: randomUUID(), userId: null, reason: 'property check write-off', lines: [{ lineId: row.lineId, qty: Number(row.qtyInTransit) }], accounting: OFF, now: day(29) })
        } finally {
          await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${savepoint}`)
          await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${savepoint}`)
        }
      }
      assert.ok(parcels.length >= 0)
    })
  }
  // Seed 533 is the committed example of a partly adopted row (a refund adopted some units of a restocked arrival, the rest stay pinned to a document): if a change to the operation mix stops it getting there, the bound above is no longer exercised on that path.
  assert.ok(partlyAdoptedSeen.has(533), 'seed 533 must reach a partly adopted row (units remaining after an adoption)')
})

// ---- first-close lows (concurrent edits, backfill correction) -------------------------------------------------------------------------------------

test('[db] stampFirstClose: the first close wins, a second edit never moves it, and a non-close stamps nothing', { skip }, async () => {
  await withRollback(async (tx) => {
    const row = await tx.wmsReturnsInbox.create({ data: { connector: 'mintsoft', externalReturnId: `RPL-${randomUUID()}` }, select: { id: true } })
    assert.equal(await stampFirstClose(tx, row.id, 'INSPECT', day(2)), false, 'Inspect is not a close')
    assert.equal(await stampFirstClose(tx, row.id, 'REPLACED', day(3)), true)
    assert.equal(await stampFirstClose(tx, row.id, 'REFUNDED_ONLY', day(10)), false, 'a re-close does not move it')
    assert.equal((await tx.wmsReturnsInbox.findUniqueOrThrow({ where: { id: row.id }, select: { firstClosedAt: true } })).firstClosedAt?.getTime(), day(3).getTime())
  })
})

test('[db] stampFirstClose under real concurrency: two edits at the same moment, the earlier stamp survives whichever commits last', { skip }, async () => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('../../lib/db')
  const row = await db.wmsReturnsInbox.create({ data: { connector: 'mintsoft', externalReturnId: `RPL-CONC-${randomUUID()}` }, select: { id: true } })
  try {
    for (let round = 0; round < 5; round++) {
      await db.wmsReturnsInbox.update({ where: { id: row.id }, data: { firstClosedAt: null, status: 'NEW' } })
      const edit = (status: 'REPLACED' | 'REFUNDED_ONLY', at: Date) => db.$transaction(async (tx) => {
        const written = await tx.wmsReturnsInbox.updateMany({ where: { id: row.id, status: { not: 'RESTOCKED' } }, data: { status, resolvedAt: at } })
        if (written.count > 0) await stampFirstClose(tx, row.id, status, at)
      })
      await Promise.all([edit('REPLACED', day(3)), edit('REFUNDED_ONLY', day(10))])
      const after = await db.wmsReturnsInbox.findUniqueOrThrow({ where: { id: row.id }, select: { firstClosedAt: true, resolvedAt: true, status: true } })
      assert.ok(after.firstClosedAt, 'a first close was recorded')
      // The transaction that wrote the row first stamped it; the other found it set. Its stamp is the one of whichever edit's status write came first, never a later overwrite.
      assert.ok([day(3).getTime(), day(10).getTime()].includes(after.firstClosedAt.getTime()))
      const second = after.status === 'REPLACED' ? day(3) : day(10)
      const first = second.getTime() === day(3).getTime() ? day(10) : day(3)
      assert.equal(after.firstClosedAt.getTime(), first.getTime(), 'the first writer stamped, the last writer did not overwrite')
    }
  } finally {
    await db.wmsReturnsInbox.delete({ where: { id: row.id } })
  }
})

test('[db] backfill correction migration: a re-closed row takes the earliest close in the activity log, never later, rows without a log are untouched', { skip }, async () => {
  const sql = readFileSync('prisma/migrations/20261215110000_wms_returns_inbox_first_closed_at_from_log/migration.sql', 'utf8')
  await withRollback(async (tx) => {
    const mk = (status: string, firstClosedAt: Date | null) => tx.wmsReturnsInbox.create({ data: { connector: 'mintsoft', externalReturnId: `RPL-${randomUUID()}`, status, resolvedAt: firstClosedAt, firstClosedAt }, select: { id: true } }) as Promise<{ id: string }>
    const log = (id: string, nextStatus: string, at: Date) => tx.activityLog.create({ data: { entityType: 'SYNC', entityId: id, tag: 'sync', action: 'mintsoft_return_inbox_updated', description: 'x', metadata: { nextStatus }, createdAt: at } })
    const reclosed = await mk('REFUNDED_ONLY', day(10)) // backfilled from the LAST status change
    await log(reclosed.id, 'INSPECT', day(1))
    await log(reclosed.id, 'REPLACED', day(3))
    await log(reclosed.id, 'REFUNDED_ONLY', day(10))
    const noLog = await mk('REPLACED', day(10))
    const logLater = await mk('REPLACED', day(3)) // already earlier than its log entry: never moved later
    await log(logLater.id, 'REPLACED', day(5))
    const backToNew = await mk('NEW', day(10)) // not a close any more: untouched
    await log(backToNew.id, 'REPLACED', day(3))
    await tx.$executeRawUnsafe(sql)
    const at = async (id: string) => (await tx.wmsReturnsInbox.findUniqueOrThrow({ where: { id }, select: { firstClosedAt: true } })).firstClosedAt?.getTime()
    assert.equal(await at(reclosed.id), day(3).getTime())
    assert.equal(await at(noLog.id), day(10).getTime())
    assert.equal(await at(logLater.id), day(3).getTime())
    assert.equal(await at(backToNew.id), day(10).getTime())
  })
})
