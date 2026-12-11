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
        findMany: async (args: { where: { id?: unknown; OR?: Array<{ createdAt?: { gte: Date }; syncedAt?: { gte: Date } }> } }) => {
          if (args.where.id) return posted
          const or = args.where.OR
          if (!or) return logs
          // The same bound the query states: created within the look-back OR posted since just before the opening balance was read.
          return logs.filter((row) => or.some((c) => (c.createdAt && (row.createdAt as Date) >= c.createdAt.gte) || (c.syncedAt && row.syncedAt && (row.syncedAt as Date) >= c.syncedAt.gte)))
        },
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
const NOW = at('2026-07-11T12:00:00.000Z')
const load = async () => (await mod()).loadAllocatedInventoryGlReconciliation({ now: NOW })

// Balance dates 07-08..07-10, each read at 01:00 the next morning.
const snap = (date: string, amount: string, fetched?: string): Snap => ({ date, amount, fetchedAt: at(fetched ?? `${new Date(new Date(`${date}T00:00:00Z`).getTime() + 86_400_000).toISOString().slice(0, 10)}T01:00:00.000Z`) })
const journal = (id: string, type: string, date: string, accountDebit: number, syncedAt: string | null, extra: Record<string, unknown> = {}) => ({
  id, type, status: 'SYNCED', syncedAt: syncedAt ? at(syncedAt) : null, createdAt: at('2026-07-01T00:00:00Z'), remoteAttemptedAt: syncedAt ? at(syncedAt) : null, createDispatchedAt: null, referenceId: `ref-${id}`, settlementBasis: null, payloadAccountNets: null,
  payload: { date, lines: accountDebit >= 0 ? [{ accountCode: '631', debit: accountDebit }, { accountCode: '630', credit: accountDebit }] : [{ accountCode: '631', credit: -accountDebit }, { accountCode: '500', debit: -accountDebit }] }, ...extra,
})
const reset = () => {
  snaps = [snap('2026-07-07', '0'), snap('2026-07-08', '100'), snap('2026-07-09', '100'), snap('2026-07-10', '160')]
  logs = []; orderRows = []; posted = []
  delete process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS
}


const A2 = 'DAILY_BATCH_INVENTORY_ALLOC'
const codes = async (r: Awaited<ReturnType<typeof load>>, residue = null as null | Parameters<Awaited<ReturnType<typeof inv>>['allocatedInventoryReconciliationFindings']>[1]) => (await inv()).allocatedInventoryReconciliationFindings(r, residue).map((f) => [f.code, f.severity])

test('day movement 60 equals the A2 debit of 100 less a Group B relief of 40: balanced, no finding', async () => {
  reset()
  logs = [journal('a2', A2, '2026-07-10', 100, '2026-07-10T23:30:00Z'), journal('b', 'DAILY_BATCH_GROUP_B', '2026-07-10', -40, '2026-07-10T23:45:00Z')]
  const r = await load()
  assert.ok(r.available)
  assert.equal(r.comparison?.action, 'balanced')
  assert.deepEqual(await codes(r), [])
})

test('a journal dated 07-10 that posted AFTER the 07-10 balance was read is in the next day window, not a gap on 07-10', async () => {
  reset()
  snaps = [snap('2026-07-08', '100'), snap('2026-07-09', '100'), snap('2026-07-10', '100'), snap('2026-07-11', '160')]
  logs = [journal('a2', A2, '2026-07-10', 60, '2026-07-11T02:00:00Z')]
  const m = await mod()
  const lastDay = await m.loadAllocatedInventoryGlReconciliation({ now: at('2026-07-12T12:00:00Z') })
  assert.ok(lastDay.available)
  assert.equal(lastDay.comparison?.action, 'balanced')
  assert.equal(lastDay.comparison?.journalCount, 1)
  const priorDay = await m.loadAllocatedInventoryGlReconciliation({ now: at('2026-07-10T12:00:00Z') })
  assert.ok(priorDay.available)
  assert.equal(priorDay.comparison?.journalCount, 0)
})

test('a ledger movement with no IMS journal is a mismatch WARNING; shadow rows outside the window never count', async () => {
  reset()
  logs = [journal('sh', A2, '2026-07-04', 500, null, { status: 'CANCELLED', settlementBasis: 'HELD_SHADOW' })]
  const r = await load()
  assert.ok(r.available)
  assert.equal(r.comparison?.action, 'flag')
  assert.equal(r.comparison?.delta, -60)
  assert.deepEqual(await codes(r), [['allocated_inventory_gl_subledger_mismatch', 'warning']])
})

test('a shadow dated INSIDE the window withholds the comparison even with a confirmed twin that would balance it (not vacuous)', async () => {
  reset()
  logs = [
    journal('sh', A2, '2026-07-10', 60, null, { status: 'CANCELLED', settlementBasis: 'HELD_SHADOW' }),
    journal('twin', A2, '2026-07-10', 60, '2026-07-10T23:30:00Z'),
  ]
  const r = await load()
  assert.ok(r.available)
  assert.equal(r.comparison, undefined)
  assert.equal(r.withheld?.reason, 'producer_shadow')
  assert.deepEqual(await codes(r), [['allocated_inventory_comparison_withheld', 'warning']])
  // Without the shadow the twin alone balances: the shadow is what withheld it.
  logs = [journal('twin', A2, '2026-07-10', 60, '2026-07-10T23:30:00Z')]
  assert.equal(((await load()) as { comparison?: { action: string } }).comparison?.action, 'balanced')
})

test('with the producer hold in force the whole check stands down by name (no negative, no comparison)', async () => {
  reset(); process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS = 'xero'
  snaps = [snap('2026-07-09', '-50'), snap('2026-07-10', '-80')]
  try {
    const r = await load()
    assert.ok(r.available)
    assert.equal(r.producerShadow, true)
    assert.equal(r.negative, false)
    assert.deepEqual(await codes(r), [['allocated_inventory_check_producer_shadow', 'info']])
  } finally { delete process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS }
})

test('a FAILED journal that moves the account is named with its amount; a failed row with a zero Allocated net is not', async () => {
  reset()
  logs = [
    journal('f', A2, '2026-07-10', 60, null, { status: 'FAILED' }),
    { ...journal('z', 'COGS_REVERSAL', '2026-07-10', 0, null, { status: 'FAILED' }), payload: { date: '2026-07-10', lines: [{ accountCode: '310', debit: 5 }, { accountCode: '630', credit: 5 }] } },
  ]
  const r = await load()
  assert.ok(r.available)
  assert.equal(r.comparison?.action, 'flag')
  assert.deepEqual(r.comparison?.failedJournals.map((f) => [f.referenceId, f.amount]), [['ref-f', 60]])
  const [f] = (await inv()).allocatedInventoryReconciliationFindings(r, null)
  assert.equal(f!.severity, 'warning')
  assert.match(f!.message, /net 60\.00/)
})

test('a refund UNEARNED_REV_REVERSAL credit to Allocated is part of the day movement', async () => {
  reset()
  logs = [journal('a2', A2, '2026-07-10', 100, '2026-07-10T23:30:00Z'), journal('r', 'UNEARNED_REV_REVERSAL', '2026-07-10', -40, '2026-07-10T23:40:00Z')]
  const r = await load()
  assert.ok(r.available)
  assert.equal(r.comparison?.action, 'balanced')
})

test('a compacted journal summary is read; a posted journal with no date and no lines withholds the comparison', async () => {
  reset()
  logs = [{ ...journal('c', A2, '2026-07-10', 60, '2026-07-10T23:30:00Z'), payload: { date: '2026-07-10' }, payloadAccountNets: { version: 1, accounts: { '631': { debit: 60, credit: 0 } } } }]
  let r = await load()
  assert.ok(r.available)
  assert.equal(r.comparison?.action, 'balanced')
  logs = [{ ...journal('x', A2, '2026-07-10', 60, '2026-07-10T23:30:00Z'), payload: {}, payloadAccountNets: null }]
  r = await load()
  assert.ok(r.available)
  assert.equal(r.withheld?.reason, 'journals_not_readable')
})

test('createdAt OR syncedAt: a journal created 100 days ago and posted in the window is still counted', async () => {
  reset()
  logs = [{ ...journal('old', A2, '2026-07-10', 60, '2026-07-10T23:30:00Z'), createdAt: at('2026-04-01T00:00:00Z') }]
  const r = await load()
  assert.ok(r.available)
  assert.equal(r.comparison?.action, 'balanced')
  assert.equal(r.comparison?.journalCount, 1)
})

test('the 10-minute grace counts only journals that move the account', async () => {
  reset()
  // Posted 5 minutes before the 07-11 01:00 balance read. A zero-net journal there is ignored; a 60 one withholds.
  logs = [{ ...journal('z', 'DAILY_BATCH_GROUP_B', '2026-07-10', 0, '2026-07-11T00:55:00Z'), payload: { date: '2026-07-10', lines: [{ accountCode: '310', debit: 1 }, { accountCode: '630', credit: 1 }] } }, journal('a', A2, '2026-07-10', 60, '2026-07-10T23:00:00Z')]
  let r = await load()
  assert.ok(r.available)
  assert.equal(r.comparison?.action, 'balanced')
  logs = [journal('a', A2, '2026-07-10', 60, '2026-07-11T00:55:00Z')]
  r = await load()
  assert.ok(r.available)
  assert.equal(r.withheld?.reason, 'journal_posting_at_balance_time')
})

test('a journal recovered long after its attempt (attempt before a balance read, writeback after) is ambiguous; with no attempt stamp at all it is "instant unknown"', async () => {
  reset()
  logs = [{ ...journal('rec', A2, '2026-07-10', 60, '2026-07-11T09:00:00Z'), remoteAttemptedAt: at('2026-07-10T22:00:00Z') }]
  let r = await load()
  assert.ok(r.available)
  assert.equal(r.withheld?.reason, 'journal_posting_at_balance_time')
  logs = [{ ...journal('nostamp', A2, '2026-07-10', 60, '2026-07-11T09:00:00Z'), remoteAttemptedAt: null, createdAt: at('2026-07-10T22:00:00Z') }]
  r = await load()
  assert.ok(r.available)
  assert.equal(r.withheld?.reason, 'journal_posting_instant_unknown')
})

test('opening balance read at or after the closing one: withheld by name', async () => {
  reset()
  snaps = [snap('2026-07-09', '100', '2026-07-11T05:00:00Z'), snap('2026-07-10', '160')]
  const r = await load()
  assert.ok(r.available)
  assert.equal(r.withheld?.reason, 'snapshots_out_of_order')
})

test('a balance older than yesterday in London is withheld as stale', async () => {
  reset()
  const r = await (await mod()).loadAllocatedInventoryGlReconciliation({ now: at('2026-07-14T12:00:00Z') })
  assert.ok(r.available)
  assert.equal(r.withheld?.reason, 'balance_stale')
})

test('an allocation journal in the window that never names the configured account means the code was re-bound: withheld', async () => {
  reset()
  logs = [{ ...journal('rb', A2, '2026-07-10', 60, '2026-07-10T23:30:00Z'), payload: { date: '2026-07-10', lines: [{ accountCode: '999', debit: 60 }, { accountCode: '630', credit: 60 }] } }]
  const r = await load()
  assert.ok(r.available)
  assert.equal(r.withheld?.reason, 'account_code_changed')
})

test('a missing previous-day balance is covered by the next window: two days are compared once the earlier balance is there', async () => {
  reset()
  snaps = [snap('2026-07-08', '0'), snap('2026-07-10', '160')]   // 07-09 never fetched
  logs = [journal('a', A2, '2026-07-09', 100, '2026-07-09T23:30:00Z'), journal('b', A2, '2026-07-10', 60, '2026-07-10T23:30:00Z')]
  const r = await load()
  assert.ok(r.available)
  assert.equal(r.withheld, undefined)
  assert.equal(r.comparison?.spanDays, 2)
  assert.equal(r.comparison?.action, 'balanced')
})

test('withheld in every window length (journals that cannot be read): stalled WARNING after 3, still a warning', async () => {
  reset()
  logs = [{ ...journal('bad', A2, '2026-07-10', 0, '2026-07-10T23:30:00Z'), payload: {} }]
  const r = await load()
  assert.ok(r.available)
  assert.equal(r.withheld?.consecutiveWithheld, 4)
  assert.deepEqual(await codes(r), [['allocated_inventory_comparison_stalled', 'warning']])
})

test('a structural reason does not escalate and ends the walk: today non-structural, a wider window hits a shadow', async () => {
  reset()
  // 07-10 is withheld for a journal posted at the balance time; the 2-day window (07-08, 07-10] also holds a shadow dated 07-09: structural, stop.
  logs = [journal('a', A2, '2026-07-10', 60, '2026-07-11T00:55:00Z'), journal('sh', A2, '2026-07-09', 5, null, { status: 'CANCELLED', settlementBasis: 'HELD_SHADOW' })]
  const r = await load()
  assert.ok(r.available)
  assert.equal(r.withheld?.reason, 'journal_posting_at_balance_time')
  assert.equal(r.withheld?.consecutiveWithheld, 1, 'only the non-structural attempt counts')
  assert.deepEqual(await codes(r), [['allocated_inventory_comparison_withheld', 'warning']])
  // Structural from the first attempt: also one, also a plain warning.
  logs = [journal('sh', A2, '2026-07-10', 5, null, { status: 'CANCELLED', settlementBasis: 'HELD_SHADOW' })]
  const s = await load()
  assert.ok(s.available)
  assert.equal(s.withheld?.reason, 'producer_shadow')
  assert.deepEqual(await codes(s), [['allocated_inventory_comparison_withheld', 'warning']])
})

test('a NEGATIVE balance is a warning and names the shipped-order spread', async () => {
  reset(); snaps = [snap('2026-07-09', '-12.5'), snap('2026-07-10', '-12.5')]
  const r = await load()
  assert.ok(r.available)
  assert.equal(r.negative, true)
  const scan = { orders: [], total: 1, strandedTotal: 0, overCreditedTotal: 8, unshippedOrders: 0, unshippedStrandedTotal: 0, excludedUnproven: 0, excludedRefundedOrReversed: 0, windowDays: 120 }
  const f = (await inv()).allocatedInventoryReconciliationFindings(r, scan)
  const neg = f.find((x) => x.code === 'allocated_inventory_negative')!
  assert.equal(neg.severity, 'warning')
  assert.match(neg.message, /cost spread/)
  assert.equal((neg.details as { shippedOrderSpread: { overCreditedTotal: number } }).shippedOrderSpread.overCreditedTotal, 8)
})

test('NOTHING this module reports is ever critical, whatever the input', async () => {
  reset()
  const m = await inv()
  const scan = { orders: [], total: 3, strandedTotal: 50, overCreditedTotal: 40, unshippedOrders: 1, unshippedStrandedTotal: 10, excludedUnproven: 1, excludedRefundedOrReversed: 1, windowDays: 120 }
  const comparison = (action: 'flag' | 'balanced') => ({ subledgerValue: 100, glBalance: 0, delta: 100, sweepLimit: 1, action, windowOpening: '2026-07-09', spanDays: 1, journalCount: 1, failedJournals: [] })
  const base = { available: true as const, balanceDate: '2026-07-10', accountCode: '631', glBalance: -5, glProvenance: 'reported' as const, producerShadow: false, negative: true }
  const inputs: Array<Parameters<typeof m.allocatedInventoryReconciliationFindings>[0]> = [
    { ...base, comparison: comparison('flag') },
    { ...base, comparison: comparison('flag') as never, withheld: { reason: 'journals_not_readable', consecutiveWithheld: 4 } },
    { ...base, withheld: { reason: 'producer_shadow', consecutiveWithheld: 1 } },
    { ...base, producerShadow: true },
    { available: false, reason: 'no_gl_snapshot' }, { available: false, reason: 'gl_balance_unproven' }, { available: false, reason: 'organisation_unproven' }, { available: false, reason: 'account_identity_unproven' },
  ]
  for (const input of inputs) for (const residue of [null, scan]) {
    for (const f of m.allocatedInventoryReconciliationFindings(input, residue)) assert.notEqual(f.severity, 'critical', f.code)
  }
  assert.deepEqual((await codes({ available: false, reason: 'no_gl_snapshot' } as never)), [['allocated_inventory_check_unavailable', 'warning']])
})

test('openAllocatedForOrder: A2 debit less reversal, shipment relief and refund relief', async () => {
  const { openAllocatedForOrder } = await mod()
  assert.equal(openAllocatedForOrder({ allocationBatchAmount: '100', allocationReversalAmount: '10', shipments: [{ allocatedReliefAmount: '60' }], refunds: [{ allocatedReliefAmount: '5.25' }] }), 24.75)
})

const shipped = (id: string, debit: string, relief: string, extra: Record<string, unknown> = {}) => ({
  id, orderNumber: `SO-${id}`, externalOrderNumber: null, allocationBatchAmount: debit, allocationReversalAmount: null,
  allocationBatchPasses: [{ amount: debit, syncLogId: `a-${id}`, connector: 'xero', accountCode: '631', batchRef: 'A2-x', at: null }],
  lines: [{ qty: '1' }],
  shipments: [{ allocatedReliefAmount: relief, allocatedReliefSyncLogId: `b-${id}`, shipmentJournalDate: at('2026-07-09T01:00:00Z'), lines: [{ qty: '1' }] }], refunds: [], ...extra,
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

test('residue scan splits orders with ordered units never shipped from the per-shipment cost spread', async () => {
  reset()
  orderRows = [shipped('p', '100', '90'), shipped('q', '100', '40', { lines: [{ qty: '2' }] })] // q ordered 2, shipped 1
  posted = postedFor('p', 'q')
  const scan = await (await mod()).scanShippedOrderAllocatedResidue({ now: at('2026-07-12T00:00:00Z') })
  assert.equal(scan.total, 2)
  assert.equal(scan.unshippedOrders, 1)
  assert.equal(scan.unshippedStrandedTotal, 60)
  assert.deepEqual(scan.orders.map((o) => [o.orderRef, o.unshipped]).sort(), [['SO-p', false], ['SO-q', true]])
  const [f] = (await inv()).allocatedInventoryReconciliationFindings({ available: false, reason: 'no_account_configured' }, scan)
  assert.match(f!.message, /never shipped: that is the unshipped units' debit, not a cost spread/)
})

test('residue scan leaves out shadowed or unposted A2/relief journals (counted), refunded orders and orders with an unjournaled shipment', async () => {
  reset()
  orderRows = [
    shipped('s', '100', '90'),                                    // A2 journal is not a SYNCED posting (shadowed)
    shipped('r', '100', '90', { refunds: [{ id: 'x' }] }),        // refund touched it
    shipped('u', '100', '50', { shipments: [{ allocatedReliefAmount: '50', allocatedReliefSyncLogId: 'b-u', shipmentJournalDate: null, lines: [{ qty: '1' }] }] }),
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
  orderRows = Array.from({ length: 5 }, (_, i) => shipped(`o${i}`, '100', '90', { shipments: [{ allocatedReliefAmount: '90', allocatedReliefSyncLogId: `b-o${i}`, shipmentJournalDate: at(`2026-07-0${i + 1}T01:00:00Z`), lines: [{ qty: '1' }] }] }))
  posted = postedFor('o0', 'o1', 'o2', 'o3', 'o4')
  const scan = await (await mod()).scanShippedOrderAllocatedResidue({ listLimit: 2, now: at('2026-07-12T00:00:00Z') })
  assert.equal(scan.total, 5)
  assert.deepEqual(scan.orders.map((o) => o.orderRef), ['SO-o4', 'SO-o3'])
})
