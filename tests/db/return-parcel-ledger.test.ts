import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

import { Prisma } from '../../app/generated/prisma/client'
import { splitReturnedProductsByProof } from '../../lib/domain/inventory/physical-return-proof'
import { applyReturnInboundStockTx } from '../../lib/domain/sales/refund-service'
import { createReturnExpectationTx } from '../../lib/domain/sales/return-expectation'
import { receiveReturnAgainstExpectationsTx } from '../../lib/domain/sales/return-expectation-receipt'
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

/** The returns-inbox restock exactly as the action writes it: arrival, booking, row RESTOCKED. */
async function restockParcel(tx: Tx, fx: Fx, parcelId: string, warehouseId = fx.standard, productId = fx.productId) {
  const row = await tx.wmsReturnsInbox.findUniqueOrThrow({ where: { id: parcelId }, select: { qty: true } })
  const qty = Number(row.qty)
  const receipt = await receiveReturnAgainstExpectationsTx(tx, { inboxId: parcelId, orderId: fx.orderId, productId, qty, arrivedAt: day(28), accounting: OFF })
  const rows = receipt.expectationIds.length > 0 ? receipt.rows : [{ productId, qty }]
  await applyReturnInboundStockTx(tx, { referenceType: 'WmsReturnsInbox', referenceId: parcelId, warehouseId, rows, note: 'test restock' })
  await tx.wmsReturnsInbox.update({ where: { id: parcelId }, data: { status: 'RESTOCKED', warehouseId, resolvedAt: day(28) } })
  return receipt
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
    assert.deepEqual(receipt.expectationIds, [])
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
