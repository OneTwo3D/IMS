import assert from 'node:assert/strict'
import test from 'node:test'
import {
  loggedWmsReturnUnitsAvailable,
  splitReturnedProductsByProof,
  isRestockWarehouse,
  physicalReturnProof,
  warehouseBookingProofBasis,
} from '../../../lib/domain/inventory/physical-return-proof'

const standard = { code: 'CBG', name: 'Cambridge', type: 'STANDARD' }
const quarantine = { code: 'QUA', name: 'Quarantine', type: 'QUARANTINE' }
const restockTyped = { code: 'RESTOCK', name: 'Restock', type: 'RESTOCK' }
const restockTypedOtherNames = { code: 'RS1', name: 'Anything', type: 'RESTOCK' }
const namedRestockButStandard = { code: 'RESTOCK', name: ' Restock ', type: 'STANDARD' }

test('restock warehouse: by TYPE only; a warehouse named or coded Restock but typed Standard is not it', () => {
  assert.equal(isRestockWarehouse(restockTyped), true)
  assert.equal(isRestockWarehouse(restockTypedOtherNames), true, 'type is the flag, code and name play no part')
  assert.equal(isRestockWarehouse(namedRestockButStandard), false)
  assert.equal(isRestockWarehouse({ code: 'RES', name: 'Restock', type: null }), false)
  assert.equal(isRestockWarehouse(standard), false)
  assert.equal(isRestockWarehouse(quarantine), false)
})

test('a booking proves a return only into quarantine or a Restock-type warehouse', () => {
  assert.equal(warehouseBookingProofBasis(quarantine), 'quarantine_booking')
  assert.equal(warehouseBookingProofBasis(restockTyped), 'restock_warehouse_booking')
  assert.equal(warehouseBookingProofBasis(namedRestockButStandard), null)
  assert.equal(warehouseBookingProofBasis(standard), null)
})

test('physicalReturnProof: refund alone, other warehouse, quarantine, restock, Mintsoft return', () => {
  assert.deepEqual(physicalReturnProof({ bookedInto: null, wmsReturnLogged: false }), { proven: false, basis: null })
  assert.deepEqual(physicalReturnProof({ bookedInto: standard, wmsReturnLogged: false }), { proven: false, basis: null })
  assert.deepEqual(physicalReturnProof({ bookedInto: namedRestockButStandard, wmsReturnLogged: false }), { proven: false, basis: null })
  assert.deepEqual(physicalReturnProof({ bookedInto: quarantine, wmsReturnLogged: false }), { proven: true, basis: 'quarantine_booking' })
  assert.deepEqual(physicalReturnProof({ bookedInto: restockTyped, wmsReturnLogged: false }), { proven: true, basis: 'restock_warehouse_booking' })
  assert.deepEqual(physicalReturnProof({ bookedInto: null, wmsReturnLogged: true }), { proven: true, basis: 'wms_return_logged' })
  assert.deepEqual(physicalReturnProof({ bookedInto: standard, wmsReturnLogged: true }), { proven: true, basis: 'wms_return_logged' })
})

type Inbox = { id?: string; orderId: string; productId: string; qty: number | null; status?: string; erasedAt?: Date | null; adopted?: boolean; receivedAt?: Date | null; createdAt?: Date; resolvedAt?: Date | null }
type DocLine = { id?: string; refundId: string; productId: string; qty: number; qtyReceived?: number; qtyWrittenOff?: number; status?: string; createdAt: Date }

/**
 * An in-memory client whose finders HONOUR every where clause the ledger sends (a double that ignored them would pass vacuously). A finder that
 * receives a clause shape it does not understand THROWS, so a new filter in the reader cannot slip past the double.
 */
function proofClient(data: {
  inbox: Inbox[]
  refunds: Array<{ id: string; orderId: string; createdAt: Date; returnWarehouseId: string | null; deletedAt?: Date | null }>
  /** The RETURN_INBOUND movements the refunds booked (COMPONENT units: a kit refund's line names the kit, its movements the components). */
  movements?: Array<{ referenceId: string; productId: string; qty: number; toWarehouseId: string | null; type?: string; referenceType?: string }>
  documents?: DocLine[]
  warehouses: Array<{ id: string; code: string; name: string; type: string }>
}) {
  const known = (where: Record<string, unknown>, allowed: string[]) => {
    for (const key of Object.keys(where)) if (!allowed.includes(key)) throw new Error(`proofClient: unsupported where key ${key}`)
  }
  const inIds = (clause: unknown) => (clause as { in: string[] }).in
  const documents = (data.documents ?? []).map((doc, index) => ({ ...doc, id: doc.id ?? `l${index}` }))
  const docOf = (doc: (typeof documents)[number]) => ({ id: `e-${doc.refundId}`, orderId: data.refunds.find((refund) => refund.id === doc.refundId)?.orderId ?? 'o', refundId: doc.refundId, status: doc.status ?? 'IN_TRANSIT', createdAt: doc.createdAt })
  return {
    wmsReturnsInbox: {
      findMany: async ({ where }: { where: Record<string, unknown> }) => {
        known(where, ['orderId', 'productId', 'refundAdoptions', 'erasedAt', 'status'])
        return data.inbox
          .filter((row) => inIds(where.orderId).includes(row.orderId) && inIds(where.productId).includes(row.productId)
            && (row.erasedAt ?? null) === where.erasedAt && (row.status ?? 'NEW') !== (where.status as { not: string }).not && !row.adopted)
          .map((row, index) => ({ id: row.id ?? `i${index}`, orderId: row.orderId, productId: row.productId, qty: row.qty, status: row.status ?? 'NEW', receivedAt: row.receivedAt ?? null, createdAt: row.createdAt ?? new Date(0), resolvedAt: row.resolvedAt ?? null }))
      },
    },
    warehouse: {
      findUnique: async ({ where }: { where: { id: string } }) => data.warehouses.find((warehouse) => warehouse.id === where.id) ?? null,
    },
    salesOrderRefund: {
      findMany: async ({ where }: { where: Record<string, unknown> }) => {
        known(where, ['orderId', 'deletedAt'])
        return data.refunds
          .filter((refund) => inIds(where.orderId).includes(refund.orderId) && (refund.deletedAt ?? null) === where.deletedAt)
          .map((refund) => ({ id: refund.id, orderId: refund.orderId, createdAt: refund.createdAt, returnWarehouseId: refund.returnWarehouseId, returnExpectation: documents.some((doc) => doc.refundId === refund.id) ? { id: `e-${refund.id}` } : null }))
      },
    },
    returnExpectationLine: {
      findMany: async ({ where }: { where: { expectation: { orderId: { in: string[] } }; productId: { in: string[] } } }) => {
        known(where, ['expectation', 'productId'])
        return documents
          .filter((doc) => where.expectation.orderId.in.includes(docOf(doc).orderId) && where.productId.in.includes(doc.productId))
          .map((doc) => ({ id: doc.id, productId: doc.productId, qty: doc.qty, qtyReceived: doc.qtyReceived ?? 0, qtyWrittenOff: doc.qtyWrittenOff ?? 0, createdAt: doc.createdAt, expectation: docOf(doc) }))
      },
    },
    stockMovement: {
      findMany: async ({ where }: { where: Record<string, unknown> }) => {
        known(where, ['type', 'referenceType', 'referenceId', 'productId'])
        return (data.movements ?? [])
          .filter((m) => (m.type ?? 'RETURN_INBOUND') === where.type && (m.referenceType ?? 'SalesOrderRefund') === where.referenceType
            && inIds(where.referenceId).includes(m.referenceId) && inIds(where.productId).includes(m.productId))
          .map((m) => ({ productId: m.productId, qty: m.qty, referenceId: m.referenceId }))
      },
    },
  }
}
const std = { id: 'W-STD', code: 'STD', name: 'Main', type: 'STANDARD' }
const qua = { id: 'W-QUA', code: 'QUA', name: 'Quarantine', type: 'QUARANTINE' }
const d = (n: number) => new Date(Date.UTC(2026, 11, n))
const judge = (client: unknown, refundId: string, qty: number, productId = 'p', warehouseId = std.id) =>
  splitReturnedProductsByProof(client as never, { orderId: 'o', warehouseId, productIds: [productId], quantities: new Map([[productId, qty]]), refundId })

test('the double honours its where clauses: an unknown filter throws, other orders and erased rows are filtered', async () => {
  const client = proofClient({ inbox: [{ orderId: 'x', productId: 'p', qty: 1 }, { orderId: 'o', productId: 'p', qty: 1, erasedAt: new Date() }], refunds: [], warehouses: [std] })
  assert.deepEqual(await (client.wmsReturnsInbox as { findMany: (a: unknown) => Promise<unknown[]> }).findMany({ where: { orderId: { in: ['o'] }, productId: { in: ['p'] }, refundAdoptions: { none: {} }, erasedAt: null, status: { not: 'DISMISSED' } } }), [])
  await assert.rejects(() => (client.wmsReturnsInbox as { findMany: (a: unknown) => Promise<unknown[]> }).findMany({ where: { somethingNew: 1 } }), /unsupported where key/)
})

test('quantity-aware rule (c): one logged unit proves ONE refunded unit, not every later refunded unit of the product on the order', async () => {
  const client = proofClient({
    inbox: [{ orderId: 'o', productId: 'p', qty: 1 }],
    refunds: [{ id: 'r1', orderId: 'o', createdAt: d(1), returnWarehouseId: std.id }, { id: 'r2', orderId: 'o', createdAt: d(2), returnWarehouseId: std.id }],
    movements: [{ referenceId: 'r1', productId: 'p', qty: 1, toWarehouseId: std.id }, { referenceId: 'r2', productId: 'p', qty: 1, toWarehouseId: std.id }],
    warehouses: [std, qua],
  })
  assert.deepEqual((await judge(client, 'r1', 1)).unproven, [], 'the first refunded unit is covered by the logged return')
  assert.deepEqual((await judge(client, 'r2', 1)).unproven, ['p'], 'the logged unit was already drawn on by the earlier refund')
  assert.deepEqual((await judge(client, 'r1', 2)).unproven, ['p'], 'two units refunded, one logged')
  assert.equal((await loggedWmsReturnUnitsAvailable(client as never, { orderId: 'o', productIds: ['p'], refundId: 'r2', quantities: new Map([['p', 1]]) })).get('p')?.toFixed(0), '0')
  assert.equal((await loggedWmsReturnUnitsAvailable(client as never, { orderId: 'o', productIds: ['p'], refundId: 'r1', quantities: new Map([['p', 1]]) })).get('p')?.toFixed(0), '1')
})

test('#1441 M2: a booking into QUARANTINE proves its own refund but still uses up a parcel, so that parcel cannot prove another refund; dismissed and erased rows never count', async () => {
  const client = proofClient({
    inbox: [{ orderId: 'o', productId: 'p', qty: 2 }, { orderId: 'o', productId: 'p', qty: 5, status: 'DISMISSED' }, { orderId: 'o', productId: 'p', qty: 5, erasedAt: new Date() }],
    refunds: [
      { id: 'r1', orderId: 'o', createdAt: d(1), returnWarehouseId: qua.id },
      { id: 'r3', orderId: 'o', createdAt: d(3), returnWarehouseId: std.id },
    ],
    movements: [{ referenceId: 'r1', productId: 'p', qty: 1, toWarehouseId: qua.id }, { referenceId: 'r3', productId: 'p', qty: 1, toWarehouseId: std.id }],
    warehouses: [std, qua],
  })
  assert.equal((await judge(client, 'r1', 1, 'p', qua.id)).proven.get('p'), 'quarantine_booking', 'a quarantine booking proves its own refund')
  assert.deepEqual((await judge(client, 'r3', 1)).unproven, [], 'two logged units: one is the quarantine refund\'s, one is r3\'s')
  assert.deepEqual((await judge(client, 'r3', 2)).unproven, ['p'], 'r3 cannot have both: the quarantine refund took one')
  const one = proofClient({ inbox: [{ orderId: 'o', productId: 'p', qty: 1 }], refunds: [{ id: 'r1', orderId: 'o', createdAt: d(1), returnWarehouseId: qua.id }, { id: 'r3', orderId: 'o', createdAt: d(3), returnWarehouseId: std.id }], movements: [{ referenceId: 'r1', productId: 'p', qty: 1, toWarehouseId: qua.id }, { referenceId: 'r3', productId: 'p', qty: 1, toWarehouseId: std.id }], warehouses: [std, qua] })
  assert.deepEqual((await judge(one, 'r3', 1)).unproven, ['p'], 'one parcel, and it is behind the quarantine booking: r3 is held')
})

test('counts are in COMPONENT terms: an earlier KIT refund draws on the log through its component movements', async () => {
  const client = proofClient({
    inbox: [{ orderId: 'o', productId: 'c', qty: 2 }],
    refunds: [{ id: 'r1', orderId: 'o', createdAt: d(1), returnWarehouseId: std.id }, { id: 'r2', orderId: 'o', createdAt: d(2), returnWarehouseId: std.id }],
    movements: [{ referenceId: 'r1', productId: 'c', qty: 2, toWarehouseId: std.id }, { referenceId: 'r2', productId: 'c', qty: 2, toWarehouseId: std.id }],
    warehouses: [std, qua],
  })
  assert.deepEqual((await judge(client, 'r1', 2, 'c')).unproven, [], 'the logged component units cover the first kit refund')
  assert.deepEqual((await judge(client, 'r2', 2, 'c')).unproven, ['c'], 'the first kit refund already drew on them: the second kit is not proven')
})

test('units a refund never booked back (no movement) draw nothing; a refund unknown to the order (deleted) is never proven', async () => {
  const client = proofClient({
    inbox: [{ orderId: 'o', productId: 'p', qty: 2 }],
    refunds: [{ id: 'r1', orderId: 'o', createdAt: d(1), returnWarehouseId: std.id }, { id: 'r2', orderId: 'o', createdAt: d(2), returnWarehouseId: std.id }, { id: 'gone', orderId: 'o', createdAt: d(0), returnWarehouseId: std.id, deletedAt: new Date() }],
    movements: [{ referenceId: 'r2', productId: 'p', qty: 2, toWarehouseId: std.id }, { referenceId: 'gone', productId: 'p', qty: 9, toWarehouseId: std.id }],
    warehouses: [std, qua],
  })
  assert.deepEqual((await judge(client, 'r2', 2)).unproven, [])
  assert.deepEqual((await judge(client, 'gone', 1)).unproven, ['p'], 'a deleted refund is not in the ledger: hold')
})

test('an in-transit document claims its open units whatever warehouse it was aimed at; written-off units claim nothing; a later document fences an earlier booking', async () => {
  const doc = (qty: number, extra: Partial<DocLine> = {}): DocLine => ({ refundId: 'r1', productId: 'p', qty, createdAt: d(2), ...extra })
  const base = { refunds: [{ id: 'r1', orderId: 'o', createdAt: d(2), returnWarehouseId: qua.id }, { id: 'r3', orderId: 'o', createdAt: d(3), returnWarehouseId: std.id }], movements: [{ referenceId: 'r3', productId: 'p', qty: 1, toWarehouseId: std.id }], warehouses: [std, qua] }
  const parcels = (n: number, receivedAt = d(5)): Inbox[] => Array.from({ length: n }, () => ({ orderId: 'o', productId: 'p', qty: 1, receivedAt }))
  assert.deepEqual((await judge(proofClient({ ...base, inbox: parcels(2), documents: [doc(2)] }), 'r3', 1)).unproven, ['p'], 'both parcels are the document\'s two units')
  assert.deepEqual((await judge(proofClient({ ...base, inbox: parcels(3), documents: [doc(2)] }), 'r3', 1)).unproven, [], 'a third parcel is r3\'s own')
  assert.deepEqual((await judge(proofClient({ ...base, inbox: parcels(1), documents: [doc(2, { qtyWrittenOff: 2, status: 'WRITTEN_OFF' })] }), 'r3', 1)).unproven, [], 'a written-off document claims nothing')
  // Fence: r0 restocked at once on day 1; the document came into being on day 4; a parcel logged day 5 is the document's.
  const fenced = { refunds: [{ id: 'r0', orderId: 'o', createdAt: d(1), returnWarehouseId: std.id }, { id: 'r1', orderId: 'o', createdAt: d(4), returnWarehouseId: std.id }], movements: [{ referenceId: 'r0', productId: 'p', qty: 1, toWarehouseId: std.id }], warehouses: [std, qua] }
  assert.deepEqual((await judge(proofClient({ ...fenced, inbox: parcels(1, d(5)), documents: [doc(1, { createdAt: d(4) })] }), 'r0', 1)).unproven, ['p'], 'logged after the later document existed: it is the document\'s')
  assert.deepEqual((await judge(proofClient({ ...fenced, inbox: parcels(1, d(3)), documents: [doc(1, { createdAt: d(4) })] }), 'r0', 1)).unproven, [], 'logged before: it is r0\'s')
})

test('a RECEIVED document claims only the RESTOCKED parcels still logged: once its row is erased it stops holding later refunds', async () => {
  const received: DocLine = { refundId: 'r1', productId: 'p', qty: 2, qtyReceived: 2, status: 'RECEIVED', createdAt: d(1) }
  const base = { refunds: [{ id: 'r1', orderId: 'o', createdAt: d(1), returnWarehouseId: std.id }, { id: 'r2', orderId: 'o', createdAt: d(3), returnWarehouseId: std.id }], movements: [{ referenceId: 'r2', productId: 'p', qty: 1, toWarehouseId: std.id }], warehouses: [std, qua], documents: [received] }
  const restocked: Inbox = { orderId: 'o', productId: 'p', qty: 2, status: 'RESTOCKED', receivedAt: d(2), resolvedAt: d(2) }
  assert.deepEqual((await judge(proofClient({ ...base, inbox: [restocked, { orderId: 'o', productId: 'p', qty: 1, receivedAt: d(4) }] }), 'r2', 1)).unproven, [], 'the received document took its own two restocked units; the new parcel is r2\'s')
  assert.deepEqual((await judge(proofClient({ ...base, inbox: [restocked] }), 'r2', 1)).unproven, ['p'], 'the restocked row is the received document\'s')
  assert.deepEqual((await judge(proofClient({ ...base, inbox: [{ ...restocked, erasedAt: new Date() }, { orderId: 'o', productId: 'p', qty: 1, receivedAt: d(4) }] }), 'r2', 1)).unproven, [], 'an erased row no longer holds r2\'s own parcel')
})

test('a row ADOPTED by a refund is that refund\'s parcel: it is never available to another refund', async () => {
  const client = proofClient({ inbox: [{ orderId: 'o', productId: 'p', qty: 1, adopted: true, status: 'RESTOCKED' }], refunds: [{ id: 'r3', orderId: 'o', createdAt: d(3), returnWarehouseId: std.id }], movements: [{ referenceId: 'r3', productId: 'p', qty: 1, toWarehouseId: std.id }], warehouses: [std] })
  assert.deepEqual((await judge(client, 'r3', 1)).unproven, ['p'])
})

test('a storefront refund sync booking into the default return warehouse is NOT proof, whatever its type; a person booking into it, or a logged return, still is', async () => {
  const restock = { id: 'W-RES', code: 'RES', name: 'Restock', type: 'RESTOCK' }
  const client = proofClient({ inbox: [], refunds: [{ id: 'r1', orderId: 'o', createdAt: d(1), returnWarehouseId: qua.id }], movements: [{ referenceId: 'r1', productId: 'p', qty: 1, toWarehouseId: qua.id }], warehouses: [std, qua, restock] })
  const auto = (warehouseId: string) => splitReturnedProductsByProof(client as never, { orderId: 'o', warehouseId, productIds: ['p'], quantities: new Map([['p', 1]]), refundId: 'r1', automaticBooking: true })
  assert.deepEqual((await auto(qua.id)).unproven, ['p'], 'refund sync into quarantine: a refund quantity is not proof')
  assert.deepEqual((await auto(restock.id)).unproven, ['p'], 'nor into a Restock warehouse: the booking was automatic')
  assert.equal((await judge(client, 'r1', 1, 'p', qua.id)).proven.get('p'), 'quarantine_booking', 'an operator booking into quarantine still proves (rule a)')
  assert.equal((await judge(client, 'r1', 1, 'p', restock.id)).proven.get('p'), 'restock_warehouse_booking', 'a separate booking into Restock proves (rule b)')
  const logged = proofClient({ inbox: [{ orderId: 'o', productId: 'p', qty: 1 }], refunds: [{ id: 'r1', orderId: 'o', createdAt: d(1), returnWarehouseId: qua.id }], movements: [{ referenceId: 'r1', productId: 'p', qty: 1, toWarehouseId: qua.id }], warehouses: [std, qua, restock] })
  assert.equal((await splitReturnedProductsByProof(logged as never, { orderId: 'o', warehouseId: qua.id, productIds: ['p'], quantities: new Map([['p', 1]]), refundId: 'r1', automaticBooking: true })).proven.get('p'), 'wms_return_logged')
})
