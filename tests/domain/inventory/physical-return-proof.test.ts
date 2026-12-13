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

/** An in-memory client whose finders HONOUR the where clauses the proof reader sends (a double that ignored them would pass vacuously). */
function proofClient(data: {
  inbox: Array<{ orderId: string; productId: string; qty: number | null; status?: string; erasedAt?: Date | null; adopted?: boolean }>
  refunds: Array<{ id: string; orderId: string; createdAt: Date; returnWarehouseId: string | null; returnInTransit?: boolean; chargeback?: boolean; deletedAt?: Date | null; lines?: Array<{ productId: string; qty: number }> }>
  /** The RETURN_INBOUND movements the refunds booked (COMPONENT units: a kit refund's line names the kit, its movements the components). */
  movements?: Array<{ referenceId: string; productId: string; qty: number; toWarehouseId: string | null; type?: string; referenceType?: string }>
  warehouses: Array<{ id: string; code: string; name: string; type: string }>
}) {
  return {
    wmsReturnsInbox: {
      findMany: async ({ where }: { where: { orderId: string; productId: { in: string[] }; erasedAt: null; status: { not: string } } }) =>
        data.inbox
          .filter((row) => row.orderId === where.orderId && where.productId.in.includes(row.productId) && (row.erasedAt ?? null) === where.erasedAt && (row.status ?? 'NEW') !== where.status.not && !row.adopted)
          .map((row) => ({ productId: row.productId, qty: row.qty, status: row.status ?? 'NEW', receivedAt: null, createdAt: new Date(0) })),
    },
    warehouse: {
      findUnique: async ({ where }: { where: { id: string } }) => data.warehouses.find((warehouse) => warehouse.id === where.id) ?? null,
      findMany: async ({ where }: { where: { id: { in: string[] } } }) => data.warehouses.filter((warehouse) => where.id.in.includes(warehouse.id)),
    },
    salesOrderRefund: {
      findUnique: async ({ where }: { where: { id: string } }) => data.refunds.find((refund) => refund.id === where.id) ?? null,
      findMany: async ({ where }: { where: { orderId: string; deletedAt: null; returnWarehouseId: { not: null }; chargeback: boolean; id?: { not: string }; createdAt?: { lt: Date } } }) =>
        data.refunds
          .filter((refund) => refund.orderId === where.orderId && (refund.deletedAt ?? null) === where.deletedAt && refund.returnWarehouseId !== null
            && (refund.chargeback ?? false) === where.chargeback && (!where.id || refund.id !== where.id.not) && (!where.createdAt || refund.createdAt < where.createdAt.lt))
          .map((refund) => ({ id: refund.id, returnWarehouseId: refund.returnWarehouseId, returnInTransit: refund.returnInTransit ?? false })),
    },
    // These tests carry no return documents: the real-database tests drive the in-transit claims.
    returnExpectationLine: { findMany: async () => [] },
    stockMovement: {
      findMany: async ({ where }: { where: { type: string; referenceType: string; referenceId: { in: string[] }; productId: { in: string[] } } }) =>
        (data.movements ?? [])
          .filter((m) => (m.type ?? 'RETURN_INBOUND') === where.type && (m.referenceType ?? 'SalesOrderRefund') === where.referenceType
            && where.referenceId.in.includes(m.referenceId) && where.productId.in.includes(m.productId))
          .map((m) => ({ productId: m.productId, qty: m.qty, toWarehouseId: m.toWarehouseId, referenceId: m.referenceId })),
    },
  }
}
const std = { id: 'W-STD', code: 'STD', name: 'Main', type: 'STANDARD' }
const qua = { id: 'W-QUA', code: 'QUA', name: 'Quarantine', type: 'QUARANTINE' }
const d = (n: number) => new Date(Date.UTC(2026, 11, n))

test('quantity-aware rule (c): one logged unit proves ONE refunded unit, not every later refunded unit of the product on the order', async () => {
  const client = proofClient({
    inbox: [{ orderId: 'o', productId: 'p', qty: 1 }],
    refunds: [
      { id: 'r1', orderId: 'o', createdAt: d(1), returnWarehouseId: std.id, lines: [{ productId: 'p', qty: 1 }] },
      { id: 'r2', orderId: 'o', createdAt: d(2), returnWarehouseId: std.id, lines: [{ productId: 'p', qty: 1 }] },
    ],
    movements: [{ referenceId: 'r1', productId: 'p', qty: 1, toWarehouseId: std.id }, { referenceId: 'r2', productId: 'p', qty: 1, toWarehouseId: std.id }],
    warehouses: [std, qua],
  })
  const judge = (refundId: string, qty: number) => splitReturnedProductsByProof(client as never, { orderId: 'o', warehouseId: std.id, productIds: ['p'], quantities: new Map([['p', qty]]), refundId })
  assert.deepEqual((await judge('r1', 1)).unproven, [], 'the first refunded unit is covered by the logged return')
  assert.deepEqual((await judge('r2', 1)).unproven, ['p'], 'the logged unit was already drawn on by the earlier refund')
  assert.deepEqual((await judge('r1', 2)).unproven, ['p'], 'two units refunded, one logged')
  assert.equal((await loggedWmsReturnUnitsAvailable(client as never, { orderId: 'o', productIds: ['p'], excludeRefundId: 'r2' })).get('p')?.toFixed(0), '0')
  // Without quantities the old presence-only reading holds.
  assert.deepEqual((await splitReturnedProductsByProof(client as never, { orderId: 'o', warehouseId: std.id, productIds: ['p'] })).unproven, [])
})

test('quantity-aware rule (c): a refund booked into a proof warehouse leaves the log alone; dismissed and erased rows never count; a booking proves the whole product', async () => {
  const client = proofClient({
    inbox: [{ orderId: 'o', productId: 'p', qty: 2 }, { orderId: 'o', productId: 'p', qty: 5, status: 'DISMISSED' }, { orderId: 'o', productId: 'p', qty: 5, erasedAt: new Date() }],
    refunds: [
      { id: 'r1', orderId: 'o', createdAt: d(1), returnWarehouseId: qua.id, lines: [{ productId: 'p', qty: 1 }] },
      { id: 'r2', orderId: 'o', createdAt: d(2), returnWarehouseId: std.id, chargeback: true, lines: [{ productId: 'p', qty: 1 }] },
      { id: 'r3', orderId: 'o', createdAt: d(3), returnWarehouseId: std.id, lines: [{ productId: 'p', qty: 1 }] },
    ],
    movements: [
      { referenceId: 'r1', productId: 'p', qty: 1, toWarehouseId: qua.id },
      { referenceId: 'r2', productId: 'p', qty: 1, toWarehouseId: std.id },
      { referenceId: 'r3', productId: 'p', qty: 1, toWarehouseId: std.id },
    ],
    warehouses: [std, qua],
  })
  const judge = (refundId: string, qty: number, warehouseId = std.id) => splitReturnedProductsByProof(client as never, { orderId: 'o', warehouseId, productIds: ['p'], quantities: new Map([['p', qty]]), refundId })
  // pool 2 (dismissed/erased ignored); the quarantine refund and the chargeback draw nothing: r3 sees 2 available.
  assert.deepEqual((await judge('r3', 2)).unproven, [])
  assert.deepEqual((await judge('r3', 3)).unproven, ['p'])
  assert.equal((await judge('r3', 99, qua.id)).proven.get('p'), 'quarantine_booking', 'a quarantine booking proves the whole product whatever the log holds')
})

test('quantity-aware rule (c) counts released units in COMPONENT terms: an earlier KIT refund draws on the log through its component movements', async () => {
  // R1 refunded 1 kit K (component C x2) and restocked into an ordinary warehouse; the refund line names the kit, the movement the component.
  const client = proofClient({
    inbox: [{ orderId: 'o', productId: 'c', qty: 2 }],
    refunds: [
      { id: 'r1', orderId: 'o', createdAt: d(1), returnWarehouseId: std.id, lines: [{ productId: 'kit', qty: 1 }] },
      { id: 'r2', orderId: 'o', createdAt: d(2), returnWarehouseId: std.id, lines: [{ productId: 'kit', qty: 1 }] },
    ],
    movements: [{ referenceId: 'r1', productId: 'c', qty: 2, toWarehouseId: std.id }, { referenceId: 'r2', productId: 'c', qty: 2, toWarehouseId: std.id }],
    warehouses: [std, qua],
  })
  const judge = (refundId: string) => splitReturnedProductsByProof(client as never, { orderId: 'o', warehouseId: std.id, productIds: ['c'], quantities: new Map([['c', 2]]), refundId })
  assert.deepEqual((await judge('r1')).unproven, [], 'the logged component units cover the first kit refund')
  assert.deepEqual((await judge('r2')).unproven, ['c'], 'the first kit refund already drew on them: the second kit is not proven')
})

test('quantity-aware rule (c): units a refund never booked back (no movement) release nothing from the log', async () => {
  // R1 refunded 5 unshipped units (a cancellation, nothing booked); the customer returned 2 shipped units (logged 2): R2 of 2 units is proven.
  const client = proofClient({
    inbox: [{ orderId: 'o', productId: 'p', qty: 2 }],
    refunds: [
      { id: 'r1', orderId: 'o', createdAt: d(1), returnWarehouseId: std.id, lines: [{ productId: 'p', qty: 5 }] },
      { id: 'r2', orderId: 'o', createdAt: d(2), returnWarehouseId: std.id, lines: [{ productId: 'p', qty: 2 }] },
    ],
    movements: [{ referenceId: 'r2', productId: 'p', qty: 2, toWarehouseId: std.id }],
    warehouses: [std, qua],
  })
  const split = await splitReturnedProductsByProof(client as never, { orderId: 'o', warehouseId: std.id, productIds: ['p'], quantities: new Map([['p', 2]]), refundId: 'r2' })
  assert.deepEqual(split.unproven, [])
})
