import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * ACC-M6: the Allocated Inventory account read on its own. The ledger's movement for a balance date is compared with the net of the
 * journals that REACHED the ledger and were visible in the balance when it was read (placed by journal date and by syncedAt against the
 * instant each balance was fetched). Shadowed (CANCELLED) journals never count.
 */
const at = (iso: string) => new Date(iso)
type Snap = { date: string; amount: string; fetchedAt: Date }
let snaps: Snap[] = []
let logs: Array<Record<string, unknown>> = []
let orderRows: Array<Record<string, unknown>> = []
let posted: Array<Record<string, unknown>> = []

mock.module('@/lib/db', {
  namedExports: {
    db: {
      accountingAccount: { findMany: async ({ where }: { where: { code: string } }) => [{ code: where.code, externalAccountId: `a-${where.code}`, type: 'CURRENT' }] },
      accountingToken: { findUnique: async () => ({ tenantId: 't1' }) },
      accountingAccountBalanceSnapshot: {
        findFirst: async ({ where }: { where: { externalAccountId: string; balanceDate: { lte: Date } } }) => {
          const lte = where.balanceDate.lte.toISOString().slice(0, 10)
          const s = snaps.filter((x) => x.date <= lte).sort((a, b) => (a.date < b.date ? 1 : -1))[0]
          if (!s) return null
          return { id: `s-${s.date}`, connector: 'xero', externalAccountId: where.externalAccountId, accountCode: '631', accountName: 'x', balanceDate: new Date(`${s.date}T00:00:00.000Z`), currency: 'GBP', amountForeign: s.amount, amountBase: s.amount, sourcePayloadRef: `xero:trial-balance:${s.date}`, tenantId: 't1', financialYearEnd: null, parserVersion: 2, syncRunId: null, fetchedAt: s.fetchedAt }
        },
      },
      accountingSyncLog: {
        findMany: async (args: { where: { id?: unknown } }) => (args.where.id ? posted : logs),
      },
      salesOrder: { findMany: async ({ cursor }: { cursor?: unknown }) => (cursor ? [] : orderRows) },
    },
  },
})
mock.module('@/lib/base-currency', { namedExports: { getBaseCurrencyCode: async () => 'GBP' } })
const settings = { inventoryAccount: '630', allocatedInventoryAccount: '631' }
mock.module('@/lib/accounting', { namedExports: { getActiveAccountingConnectorInfo: async () => ({ id: 'xero' }), getAccountingSettingsFor: async () => settings, getAccountingSettings: async () => settings } })

const mod = () => import('../../../lib/domain/accounting/allocated-inventory-gl-reconciliation.ts')
const inv = () => import('../../../lib/domain/accounting/invariants.ts')
const NOW = at('2026-07-12T12:00:00.000Z')
const load = async () => (await mod()).loadAllocatedInventoryGlReconciliation({ now: NOW })

// Balance dates 07-08..07-10, each read at 01:00 the next morning.
const snap = (date: string, amount: string): Snap => ({ date, amount, fetchedAt: at(`${new Date(new Date(`${date}T00:00:00Z`).getTime() + 86_400_000).toISOString().slice(0, 10)}T01:00:00.000Z`) })
const journal = (id: string, type: string, date: string, accountDebit: number, syncedAt: string | null, extra: Record<string, unknown> = {}) => ({
  id, type, status: 'SYNCED', syncedAt: syncedAt ? at(syncedAt) : null, referenceId: `ref-${id}`, settlementBasis: null, payloadAccountNets: null,
  payload: { date, lines: accountDebit >= 0 ? [{ accountCode: '631', debit: accountDebit }, { accountCode: '630', credit: accountDebit }] : [{ accountCode: '631', credit: -accountDebit }, { accountCode: '500', debit: -accountDebit }] }, ...extra,
})
const reset = () => {
  snaps = [snap('2026-07-07', '0'), snap('2026-07-08', '100'), snap('2026-07-09', '100'), snap('2026-07-10', '160')]
  logs = []; orderRows = []; posted = []
  delete process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS
}

test('day movement 60 equals the A2 debit of 100 less a Group B relief of 40: balanced, no finding', async () => {
  reset()
  logs = [journal('a2', 'DAILY_BATCH_INVENTORY_ALLOC', '2026-07-10', 100, '2026-07-10T23:30:00Z'), journal('b', 'DAILY_BATCH_GROUP_B', '2026-07-10', -40, '2026-07-10T23:31:00Z')]
  const r = await load()
  assert.ok(r.available)
  assert.equal(r.comparison?.action, 'balanced')
  assert.deepEqual((await inv()).allocatedInventoryReconciliationFindings(r, null), [])
})

test('a journal dated 07-10 that posted AFTER the 07-10 balance was read is in the next day window, not a gap on 07-10', async () => {
  reset()
  snaps = [snap('2026-07-08', '100'), snap('2026-07-09', '100'), snap('2026-07-10', '100'), snap('2026-07-11', '160')]
  // A2 dated 07-10, posted 07-11 02:00 (after the 07-10 balance fetched 07-11 01:00): the 07-10 window holds nothing, the 07-11 window holds it.
  logs = [journal('a2', 'DAILY_BATCH_INVENTORY_ALLOC', '2026-07-10', 60, '2026-07-11T02:00:00Z')]
  const m = await mod()
  const lastDay = await m.loadAllocatedInventoryGlReconciliation({ now: at('2026-07-12T12:00:00Z') })
  assert.ok(lastDay.available)
  assert.equal(lastDay.comparison?.action, 'balanced')
  assert.equal(lastDay.comparison?.journalCount, 1)
  const priorDay = await m.loadAllocatedInventoryGlReconciliation({ now: at('2026-07-10T12:00:00Z') })
  assert.ok(priorDay.available)
  assert.equal(priorDay.comparison?.action, 'balanced')
  assert.equal(priorDay.comparison?.journalCount, 0)
})

test('shadowed journals (CANCELLED, HELD_SHADOW) never count; a ledger movement with no IMS journal is a critical mismatch', async () => {
  reset()
  logs = [journal('sh', 'DAILY_BATCH_INVENTORY_ALLOC', '2026-07-09', 500, null, { status: 'CANCELLED', settlementBasis: 'HELD_SHADOW' })]
  let r = await load()
  assert.ok(r.available)
  // The shadow row is dated 07-09, outside the 07-10 window: the 60 moved in the ledger with nothing IMS posted.
  assert.equal(r.comparison?.action, 'flag')
  assert.equal(r.comparison?.delta, -60)
  const findings = (await inv()).allocatedInventoryReconciliationFindings(r, null)
  assert.deepEqual(findings.map((f) => [f.code, f.severity]), [['allocated_inventory_gl_subledger_mismatch', 'critical']])
  // A shadow row dated INSIDE the window means another system wrote the ledger that day: withheld, by name.
  logs = [journal('sh', 'DAILY_BATCH_INVENTORY_ALLOC', '2026-07-10', 60, null, { status: 'CANCELLED', settlementBasis: 'HELD_SHADOW' })]
  r = await load()
  assert.ok(r.available)
  assert.equal(r.withheld?.reason, 'producer_shadow')
})

test('with the producer hold in force the whole check stands down by name (no negative, no comparison)', async () => {
  reset(); process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS = 'xero'
  snaps = [snap('2026-07-09', '-50'), snap('2026-07-10', '-80')]
  try {
    const r = await load()
    assert.ok(r.available)
    assert.equal(r.producerShadow, true)
    assert.equal(r.negative, false)
    const findings = (await inv()).allocatedInventoryReconciliationFindings(r, null)
    assert.deepEqual(findings.map((f) => [f.code, f.severity]), [['allocated_inventory_check_producer_shadow', 'info']])
  } finally { delete process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS }
})

test('a FAILED journal in the window downgrades the mismatch to a warning that names it', async () => {
  reset()
  logs = [journal('f', 'DAILY_BATCH_INVENTORY_ALLOC', '2026-07-10', 60, null, { status: 'FAILED' })]
  const r = await load()
  assert.ok(r.available)
  assert.equal(r.comparison?.action, 'flag')
  const f = (await inv()).allocatedInventoryReconciliationFindings(r, null)
  assert.equal(f[0]?.severity, 'warning')
  assert.match(f[0]!.message, /FAILED to post/)
})

test('a refund UNEARNED_REV_REVERSAL credit to Allocated is part of the day movement', async () => {
  reset()
  logs = [journal('a2', 'DAILY_BATCH_INVENTORY_ALLOC', '2026-07-10', 100, '2026-07-10T23:30:00Z'), journal('r', 'UNEARNED_REV_REVERSAL', '2026-07-10', -40, '2026-07-10T23:40:00Z')]
  const r = await load()
  assert.ok(r.available)
  assert.equal(r.comparison?.action, 'balanced')
})

test('a compacted journal summary is read; a posted journal with no date and no lines withholds the comparison', async () => {
  reset()
  logs = [
    { ...journal('c', 'DAILY_BATCH_INVENTORY_ALLOC', '2026-07-10', 60, '2026-07-10T23:30:00Z'), payload: { date: '2026-07-10' }, payloadAccountNets: { version: 1, accounts: { '631': { debit: 60, credit: 0 } } } },
  ]
  let r = await load()
  assert.ok(r.available)
  assert.equal(r.comparison?.action, 'balanced')
  logs = [{ ...journal('x', 'DAILY_BATCH_INVENTORY_ALLOC', '2026-07-10', 60, '2026-07-10T23:30:00Z'), payload: {}, payloadAccountNets: null }]
  r = await load()
  assert.ok(r.available)
  assert.equal(r.withheld?.reason, 'journals_not_readable')
})

test('withheld nights are counted and escalate to a critical after three; the last compared date is named', async () => {
  reset()
  // 07-07 opening missing for 07-08; 07-08 compares fine (journals explain 100); 07-09 and 07-10 withheld (unreadable journal each).
  snaps = [snap('2026-07-07', '0'), snap('2026-07-08', '100'), snap('2026-07-09', '100'), snap('2026-07-10', '160')]
  logs = [
    journal('ok', 'DAILY_BATCH_INVENTORY_ALLOC', '2026-07-08', 100, '2026-07-08T23:30:00Z'),
    { ...journal('bad9', 'DAILY_BATCH_INVENTORY_ALLOC', '2026-07-09', 0, '2026-07-09T23:30:00Z'), payload: {} },
    { ...journal('bad10', 'DAILY_BATCH_INVENTORY_ALLOC', '2026-07-10', 0, '2026-07-10T23:30:00Z'), payload: {} },
  ]
  const r = await load()
  assert.ok(r.available)
  assert.equal(r.withheld?.consecutiveWithheld, 2)
  assert.equal(r.withheld?.lastComparedDate, '2026-07-08')
  const warn = (await inv()).allocatedInventoryReconciliationFindings(r, null)
  assert.deepEqual(warn.map((f) => [f.code, f.severity]), [['allocated_inventory_comparison_withheld', 'warning']])
  if (r.available && r.withheld) r.withheld.consecutiveWithheld = 3
  const crit = (await inv()).allocatedInventoryReconciliationFindings(r, null)
  assert.deepEqual(crit.map((f) => [f.code, f.severity]), [['allocated_inventory_comparison_stalled', 'critical']])
})

test('a NEGATIVE balance is critical and names the shipped-order spread', async () => {
  reset(); snaps = [snap('2026-07-09', '-12.5'), snap('2026-07-10', '-12.5')]
  const r = await load()
  assert.ok(r.available)
  assert.equal(r.negative, true)
  const scan = { orders: [], total: 1, strandedTotal: 0, overCreditedTotal: 8, excludedUnproven: 0, excludedRefundedOrReversed: 0, windowDays: 120 }
  const f = (await inv()).allocatedInventoryReconciliationFindings(r, scan)
  const neg = f.find((x) => x.code === 'allocated_inventory_negative')!
  assert.equal(neg.severity, 'critical')
  assert.match(neg.message, /cost spread/)
  assert.equal((neg.details as { shippedOrderSpread: { overCreditedTotal: number } }).shippedOrderSpread.overCreditedTotal, 8)
})

test('openAllocatedForOrder: A2 debit less reversal, shipment relief and refund relief', async () => {
  const { openAllocatedForOrder } = await mod()
  assert.equal(openAllocatedForOrder({ allocationBatchAmount: '100', allocationReversalAmount: '10', shipments: [{ allocatedReliefAmount: '60' }], refunds: [{ allocatedReliefAmount: '5.25' }] }), 24.75)
})

const shipped = (id: string, debit: string, relief: string, extra: Record<string, unknown> = {}) => ({
  id, orderNumber: `SO-${id}`, externalOrderNumber: null, allocationBatchAmount: debit, allocationReversalAmount: null,
  allocationBatchPasses: [{ amount: debit, syncLogId: `a-${id}`, connector: 'xero', accountCode: '631', batchRef: 'A2-x', at: null }],
  shipments: [{ allocatedReliefAmount: relief, allocatedReliefSyncLogId: `b-${id}`, shipmentJournalDate: at('2026-07-09T01:00:00Z') }], refunds: [], ...extra,
})
const postedFor = (...ids: string[]) => ids.flatMap((id) => [{ id: `a-${id}`, status: 'SYNCED', settlementBasis: null }, { id: `b-${id}`, status: 'SYNCED', settlementBasis: null }])

test('residue scan: 100 pinned and 90 relieved leaves 10 stranded, 108 over-credits 8; both are WARNINGS, never critical', async () => {
  reset()
  orderRows = [shipped('a', '100', '90'), shipped('b', '100', '108'), shipped('c', '100', '100'), shipped('d', '100', '99.99')]
  posted = postedFor('a', 'b', 'c', 'd')
  const scan = await (await mod()).scanShippedOrderAllocatedResidue({ now: at('2026-07-12T00:00:00Z') })
  assert.equal(scan.total, 2)
  assert.equal(scan.strandedTotal, 10)
  assert.equal(scan.overCreditedTotal, 8)
  const findings = (await inv()).allocatedInventoryReconciliationFindings({ available: false, reason: 'no_account_configured' }, scan)
  assert.deepEqual(findings.map((f) => [f.code, f.severity]), [['allocated_inventory_shipped_order_residue', 'warning']])
})

test('residue scan leaves out shadowed or unposted A2/relief journals (counted), refunded orders and orders with an unjournaled shipment', async () => {
  reset()
  orderRows = [
    shipped('s', '100', '90'),                                    // A2 journal is not a SYNCED posting (shadowed)
    shipped('r', '100', '90', { refunds: [{ id: 'x' }] }),        // refund touched it
    shipped('u', '100', '50', { shipments: [{ allocatedReliefAmount: '50', allocatedReliefSyncLogId: 'b-u', shipmentJournalDate: null }] }),
    shipped('ok', '100', '90'),
  ]
  posted = [{ id: 'a-r', status: 'SYNCED', settlementBasis: null }, ...postedFor('ok'), { id: 'a-s', status: 'CANCELLED', settlementBasis: 'HELD_SHADOW' }, { id: 'b-s', status: 'CANCELLED', settlementBasis: 'HELD_SHADOW' }]
  const scan = await (await mod()).scanShippedOrderAllocatedResidue({ now: at('2026-07-12T00:00:00Z') })
  assert.equal(scan.total, 1)
  assert.equal(scan.excludedUnproven, 1)
  assert.equal(scan.excludedRefundedOrReversed, 1)
})

test('residue list is capped and newest first while the total counts every order', async () => {
  reset()
  orderRows = Array.from({ length: 5 }, (_, i) => shipped(`o${i}`, '100', '90', { shipments: [{ allocatedReliefAmount: '90', allocatedReliefSyncLogId: `b-o${i}`, shipmentJournalDate: at(`2026-07-0${i + 1}T01:00:00Z`) }] }))
  posted = postedFor('o0', 'o1', 'o2', 'o3', 'o4')
  const scan = await (await mod()).scanShippedOrderAllocatedResidue({ listLimit: 2, now: at('2026-07-12T00:00:00Z') })
  assert.equal(scan.total, 5)
  assert.deepEqual(scan.orders.map((o) => o.orderRef), ['SO-o4', 'SO-o3'])
})
