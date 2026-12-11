import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * ACC-M6: the Allocated Inventory account read on its own. The Inventory reconciliation adds it to Inventory, so a drift between the
 * two nets out there; these cases are the ones that combined check cannot see.
 */
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`)
const BALANCE_DATE = '2026-07-10'
const FETCHED = day('2026-07-11')
let glAmount = '100'
let moved = { orders: 0, shipments: 0, refunds: 0, inFlight: 0 }
let sums = { debit: '100', reversal: '0', shipRelief: '0', refundRelief: '0' }
let orderRows: Array<Record<string, unknown>> = []

mock.module('@/lib/db', {
  namedExports: {
    db: {
      accountingAccount: { findMany: async ({ where }: { where: { code: string } }) => [{ code: where.code, externalAccountId: `a-${where.code}`, type: 'INVENTORY' }] },
      accountingToken: { findUnique: async () => ({ tenantId: 't1' }) },
      accountingAccountBalanceSnapshot: {
        findFirst: async ({ where }: { where: { externalAccountId: string } }) => ({ id: 's', connector: 'xero', externalAccountId: where.externalAccountId, accountCode: '631', accountName: 'x', balanceDate: day(BALANCE_DATE), currency: 'GBP', amountForeign: glAmount, amountBase: glAmount, sourcePayloadRef: `xero:trial-balance:${BALANCE_DATE}`, tenantId: 't1', financialYearEnd: null, parserVersion: 2, syncRunId: null, fetchedAt: FETCHED }),
      },
      salesOrder: {
        count: async () => moved.orders,
        aggregate: async () => ({ _sum: { allocationBatchAmount: sums.debit, allocationReversalAmount: sums.reversal } }),
        findMany: async ({ cursor }: { cursor?: unknown }) => (cursor ? [] : orderRows),
      },
      shipment: { count: async () => moved.shipments, aggregate: async () => ({ _sum: { allocatedReliefAmount: sums.shipRelief } }) },
      salesOrderRefund: { count: async () => moved.refunds, aggregate: async () => ({ _sum: { allocatedReliefAmount: sums.refundRelief } }) },
      accountingSyncLog: { count: async () => moved.inFlight },
    },
  },
})
mock.module('@/lib/base-currency', { namedExports: { getBaseCurrencyCode: async () => 'GBP' } })
const settings = { inventoryAccount: '630', allocatedInventoryAccount: '631' }
mock.module('@/lib/accounting', { namedExports: { getActiveAccountingConnectorInfo: async () => ({ id: 'xero' }), getAccountingSettingsFor: async () => settings, getAccountingSettings: async () => settings } })

const mod = () => import('../../../lib/domain/accounting/allocated-inventory-gl-reconciliation.ts')
const inv = () => import('../../../lib/domain/accounting/invariants.ts')
const reset = () => {
  glAmount = '100'
  moved = { orders: 0, shipments: 0, refunds: 0, inFlight: 0 }
  sums = { debit: '100', reversal: '0', shipRelief: '0', refundRelief: '0' }
  orderRows = []
}

test('GL equals the allocation subledger: balanced, no finding', async () => {
  reset()
  const r = await (await mod()).loadAllocatedInventoryGlReconciliation({ now: day(BALANCE_DATE) })
  assert.ok(r.available)
  assert.equal(r.comparison?.action, 'balanced')
  assert.equal(r.negative, false)
  assert.deepEqual((await inv()).allocatedInventoryReconciliationFindings(r, null), [])
})

test('GL 60 against 100 open in IMS (a journal that never posted) is a critical mismatch the combined Inventory check would not show', async () => {
  reset(); glAmount = '60'
  const r = await (await mod()).loadAllocatedInventoryGlReconciliation({ now: day(BALANCE_DATE) })
  assert.ok(r.available)
  assert.equal(r.comparison?.action, 'flag')
  assert.equal(r.comparison?.delta, 40)
  const findings = (await inv()).allocatedInventoryReconciliationFindings(r, null)
  assert.deepEqual(findings.map((f) => [f.code, f.severity]), [['allocated_inventory_gl_subledger_mismatch', 'critical']])
})

test('a sub-pound residue is rounding, not a finding', async () => {
  reset(); glAmount = '99.60'
  const r = await (await mod()).loadAllocatedInventoryGlReconciliation({ now: day(BALANCE_DATE) })
  assert.ok(r.available)
  assert.notEqual(r.comparison?.action, 'flag')
})

test('a NEGATIVE Allocated balance is critical even when it ties to the subledger', async () => {
  reset(); glAmount = '-12.5'; sums = { debit: '100', reversal: '0', shipRelief: '112.5', refundRelief: '0' }
  const r = await (await mod()).loadAllocatedInventoryGlReconciliation({ now: day(BALANCE_DATE) })
  assert.ok(r.available)
  assert.equal(r.negative, true)
  assert.equal(r.comparison?.action, 'balanced')
  const findings = (await inv()).allocatedInventoryReconciliationFindings(r, null)
  assert.deepEqual(findings.map((f) => [f.code, f.severity]), [['allocated_inventory_negative', 'critical']])
})

test('order-side activity after the GL snapshot withholds the comparison (no false mismatch) but the negative check still runs', async () => {
  reset(); glAmount = '-5'; moved.shipments = 1
  const r = await (await mod()).loadAllocatedInventoryGlReconciliation({ now: day(BALANCE_DATE) })
  assert.ok(r.available)
  assert.equal(r.subledgerWithheld, 'activity_after_gl_snapshot')
  assert.equal(r.comparison, undefined)
  assert.equal(r.negative, true)
})

test('a batch journal still queued withholds the comparison', async () => {
  reset(); glAmount = '0'; moved.inFlight = 2
  const r = await (await mod()).loadAllocatedInventoryGlReconciliation({ now: day(BALANCE_DATE) })
  assert.ok(r.available)
  assert.equal(r.subledgerWithheld, 'batch_journals_in_flight')
  assert.deepEqual((await inv()).allocatedInventoryReconciliationFindings(r, null), [])
})

test('openAllocatedForOrder: A2 debit less reversal, shipment relief and refund relief', async () => {
  const { openAllocatedForOrder } = await mod()
  assert.equal(openAllocatedForOrder({ allocationBatchAmount: '100', allocationReversalAmount: '10', shipments: [{ allocatedReliefAmount: '60' }], refunds: [{ allocatedReliefAmount: '5.25' }] }), 24.75)
  assert.equal(openAllocatedForOrder({ allocationBatchAmount: '100', allocationReversalAmount: null, shipments: [{ allocatedReliefAmount: null }] }), 100)
})

const shipped = (id: string, debit: string, relief: string, extra: Record<string, unknown> = {}) => ({
  id, orderNumber: `SO-${id}`, externalOrderNumber: null, allocationBatchAmount: debit, allocationReversalAmount: null,
  shipments: [{ allocatedReliefAmount: relief, shipmentJournalDate: day('2026-07-09') }], refunds: [], ...extra,
})

test('residue scan: pinned cost 100 at A2 but dispatch relieved at 90 leaves 10 stranded on a shipped order (pin vs FIFO), and 108 relieved over-credits 8', async () => {
  reset()
  orderRows = [shipped('a', '100', '90'), shipped('b', '100', '108'), shipped('c', '100', '100'), shipped('d', '100', '99.99')]
  const scan = await (await mod()).scanShippedOrderAllocatedResidue()
  assert.deepEqual(scan.orders.map((o) => [o.orderRef, o.open]), [['SO-a', 10], ['SO-b', -8]])
  assert.equal(scan.strandedTotal, 10)
  assert.equal(scan.overCreditedTotal, 8)
  const findings = (await inv()).allocatedInventoryReconciliationFindings({ available: false, reason: 'no_gl_snapshot' }, scan)
  assert.deepEqual(findings.map((f) => [f.code, f.severity]), [['allocated_inventory_shipped_order_residue', 'critical']])
})

test('residue scan leaves out an order with an unjournaled shipment (it is still to relieve) and one with an unresolved refund basis', async () => {
  reset()
  orderRows = [
    shipped('e', '100', '50', { shipments: [{ allocatedReliefAmount: '50', shipmentJournalDate: day('2026-07-09') }, { allocatedReliefAmount: null, shipmentJournalDate: null }] }),
    shipped('f', '100', '50', { refunds: [{ allocatedReliefAmount: null, allocationBasisUnresolved: 'no record' }] }),
  ]
  const scan = await (await mod()).scanShippedOrderAllocatedResidue()
  assert.equal(scan.orders.length, 0)
  assert.deepEqual((await inv()).allocatedInventoryReconciliationFindings({ available: false, reason: 'no_gl_snapshot' }, scan), [])
})

test('only stranded (positive) residue is a warning', async () => {
  reset()
  orderRows = [shipped('a', '100', '90')]
  const scan = await (await mod()).scanShippedOrderAllocatedResidue()
  const findings = (await inv()).allocatedInventoryReconciliationFindings({ available: false, reason: 'no_gl_snapshot' }, scan)
  assert.equal(findings[0]?.severity, 'warning')
})
