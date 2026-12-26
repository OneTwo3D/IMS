import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * The order page (receive and close dialogs) and the Mintsoft ASN panel read "arrived" and "still to come" from
 * the shared landed rule: units the warehouse stock sync booked in count as arrived although qtyReceived does
 * not show them. Database doubles only.
 */

let fixtures: Record<string, Record<string, (args?: unknown) => unknown>> = {}
const calls: string[] = []
const delegate = (name: string) => new Proxy({}, {
  get: (_t, method: string) => async (args?: unknown) => {
    calls.push(`${name}.${method}`)
    const override = fixtures[name]?.[method]
    if (override) return override(args)
    if (method === 'count') return 0
    if (method === 'findFirst' || method === 'findUnique') return null
    return []
  },
})
const dbDouble: unknown = new Proxy({}, { get: (_t, name: string) => {
  if (name === '$transaction') return async (fn: (tx: unknown) => unknown) => fn(dbDouble)
  if (name === 'then') return undefined
  return delegate(name)
} })

mock.module('@/lib/db', { namedExports: { db: dbDouble } })
const session = async () => ({ user: { id: 'u1', role: 'ADMIN' } })
mock.module('@/lib/auth/server', {
  namedExports: { requirePermission: session, requireInternalUser: session, requireAuth: session, requireApiAuth: session, getSession: session },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined, unstable_cache: (fn: unknown) => fn } })

/** [case, qtyReceived, qtyReturned, sync-booked, folded into qtyReceived, arrived, not arrived] on a line of 10. */
const CASES: Array<[string, number, number, number, number, number, number]> = [
  ['nothing', 0, 0, 0, 0, 0, 10],
  ['sync-booked', 0, 0, 4, 0, 4, 6],
  ['partly sync-booked', 3, 0, 4, 0, 7, 3],
  ['partly folded', 4, 0, 4, 2, 6, 4],
  ['wholly folded', 4, 0, 4, 4, 4, 6],
  ['returned', 6, 2, 0, 0, 6, 4],
  ['over-received', 12, 0, 0, 0, 12, 0],
]
const lineRows = CASES.map(([name, qtyReceived, qtyReturned], index) => ({
  id: name, productId: `p${index}`, qty: '10', qtyReceived: String(qtyReceived), qtyReturned: String(qtyReturned), qtyReopened: '0', qtyReplaced: '0', qtyClosedShort: '0', qtyClosedBilled: '0',
  unitCostForeign: '1', unitCostBase: '1', totalForeign: '10', totalBase: '10', landedUnitCostBase: null, discountAmount: '0', sortOrder: index,
  product: { sku: name, name, type: 'SIMPLE', wmsProductLinks: [] },
}))
const asnRows = CASES.filter((c) => c[3] > 0).map(([name, , , booked, absorbed]) => ({
  sourceLineId: name, qtyAccountedViaSnapshot: booked, qtyAccountedViaReceipt: absorbed,
}))

function order(status: string) {
  return {
    id: 'po1', archived: false, reference: 'PO-1', type: 'GOODS', status, supplierId: 's1', currency: 'GBP', fxRateToBase: '1',
    subtotalForeign: '70', subtotalBase: '70', taxForeign: '0', taxBase: '0', totalForeign: '70', totalBase: '70',
    directFreightForeign: '0', directFreightBase: '0', discountAmount: '0', destinationWarehouseId: 'w1', expectedDelivery: null,
    createdAt: new Date('2026-01-01'), updatedAt: new Date('2026-01-01'),
    supplier: { id: 's1', name: 'Acme', prepaid: false }, destinationWarehouse: { id: 'w1', name: 'Main', code: 'WH' },
    lines: lineRows, receipts: [], returns: [], invoices: [], supplierCreditNotes: [], freightCostLines: [], freightLinks: [], primaryLinks: [],
    linkedFreightPos: [], linkedPrimaryPos: [], costLines: [], _count: { invoices: 0, returns: 0 },
  }
}

test('order page: qtyArrived, qtyNotArrived and qtyToReceive follow the landed rule; a finished order accepts nothing', async () => {
  const { getPurchaseOrder } = await import('@/app/actions/purchase-orders')
  for (const status of ['PO_SENT', 'PARTIALLY_RECEIVED', 'CLOSED', 'CANCELLED']) {
    fixtures = { purchaseOrder: { findUnique: () => order(status) }, wmsAsnLineMap: { findMany: () => asnRows } }
    calls.length = 0
    const detail = await getPurchaseOrder('po1')
    const open = status === 'PO_SENT' || status === 'PARTIALLY_RECEIVED'
    assert.deepEqual(
      detail!.lines.map((l) => [l.sku, l.qtyArrived, l.qtyNotArrived, l.qtyToReceive]),
      CASES.map(([name, , , , , arrived, notArrived]) => [name, arrived, notArrived, open ? notArrived : 0]),
      status,
    )
    assert.equal(calls.filter((c) => c === 'wmsAsnLineMap.findMany').length, 1, 'one read for all lines')
  }
})

test('order page: units closed as missing are no longer still to arrive or to receive', async () => {
  const { getPurchaseOrder } = await import('@/app/actions/purchase-orders')
  const closed = lineRows.map((line) => (line.id === 'nothing' ? { ...line, qtyClosedShort: '3' } : line.id === 'partly sync-booked' ? { ...line, qtyClosedShort: '3' } : line))
  fixtures = { purchaseOrder: { findUnique: () => ({ ...order('PARTIALLY_RECEIVED'), lines: closed }) }, wmsAsnLineMap: { findMany: () => asnRows } }
  const detail = await getPurchaseOrder('po1')
  const of = (sku: string) => { const l = detail!.lines.find((line) => line.sku === sku)!; return [l.qtyNotArrived, l.qtyToReceive, l.qtyClosedShort] }
  assert.deepEqual(of('nothing'), [7, 7, 3])
  assert.deepEqual(of('partly sync-booked'), [0, 0, 3])
  assert.deepEqual(of('sync-booked'), [6, 6, 0])
})

test('Mintsoft ASN panel: a line the stock sync booked in full is neither outstanding nor unmapped', async () => {
  mock.module('@/lib/connectors/mintsoft/producer-seam', { namedExports: {
    ...(await import('../../../lib/connectors/mintsoft/producer-seam')), mintsoftAsnCreateShadowNotice: () => null,
  } })
  mock.module('@/lib/integration-plugins', { namedExports: {
    ...(await import('../../../lib/integration-plugins')), isIntegrationPluginEnabled: async () => true,
  } })
  const { getMintsoftPurchaseOrderAsnState } = await import('@/app/actions/mintsoft-sync')
  const state = async (status: string, booked: Record<string, number>) => {
    fixtures = {
      purchaseOrder: { findUnique: () => ({ ...order(status), lines: [lineRows[0], lineRows[1]] }) },
      externalWmsBinding: { findFirst: () => ({ externalWarehouseId: '1' }) },
      wmsAsnLineMap: { findMany: () => Object.entries(booked).map(([sourceLineId, n]) => ({ sourceLineId, qtyAccountedViaSnapshot: n, qtyAccountedViaReceipt: 0 })) },
    }
    calls.length = 0
    const result = await getMintsoftPurchaseOrderAsnState('po1')
    assert.equal(calls.filter((c) => c === 'wmsAsnLineMap.findMany').length, 1, 'one read for all lines')
    return result.blockedReason
  }
  assert.equal(await state('PO_SENT', {}), '2 outstanding lines are not linked to Mintsoft products yet.')
  assert.equal(await state('PO_SENT', { nothing: 4 }), '2 outstanding lines are not linked to Mintsoft products yet.')
  assert.equal(await state('PO_SENT', { nothing: 10 }), 'One outstanding line is not linked to a Mintsoft product yet.')
  assert.equal(await state('PO_SENT', { nothing: 10, 'sync-booked': 10 }), 'This purchase order has no outstanding quantity left to place on an ASN.')
})

test('dashboard: the Open POs value leaves out sync-booked units', async () => {
  const { getDashboardData } = await import('@/app/actions/dashboard')
  const value = async (booked: number) => {
    fixtures = {
      purchaseOrder: { findMany: () => [{ ...order('PO_SENT'), subtotalBase: '10', lines: [{ ...lineRows[0], unitCostBase: '1' }] }] },
      wmsAsnLineMap: { findMany: () => [{ sourceLineId: 'nothing', qtyAccountedViaSnapshot: booked, qtyAccountedViaReceipt: 0 }] },
    }
    return (await getDashboardData('today' as never)).kpi.openPOValue
  }
  assert.equal(await value(0), 10)
  assert.equal(await value(4), 6, 'was 10')
})
