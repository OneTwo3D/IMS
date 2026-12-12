import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * ACC-M6 as a LEVEL reconciliation: the Allocated Inventory ledger balance against the level IMS expects, from the £0 the account was opened at
 * (open A2 debits on unshipped orders + the lifetime pin-vs-dispatch spread + recorded hand postings). The unexplained difference is carried
 * forward as an open item until an operator acknowledges it. The residue scan below the level tests is the listing behind the spread.
 */
const at = (iso: string) => new Date(iso)
type Snap = { date: string; amount: string; fetchedAt: Date }
type Row = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
let snaps: Snap[] = []
let logs: Row[] = []
let orderRows: Row[] = []
let posted: Row[] = []
let handRows: Row[] = []
let items: Row[] = []
let itemSeq = 0

const matches = (row: Row, where: Row) => Object.entries(where).every(([k, v]) => (v === null ? row[k] === null : typeof v === 'object' && v !== null ? true : row[k] === v))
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
      accountingSyncLog: { findMany: async (args: { where: { id?: unknown } }) => (args.where.id ? posted : logs) },
      salesOrder: { findMany: async ({ cursor }: { cursor?: unknown }) => (cursor ? [] : orderRows) },
      allocatedHandPosting: {
        findMany: async () => handRows,
        create: async ({ data }: { data: Row }) => { const row = { id: `h${handRows.length + 1}`, ...data }; handRows.push(row); return row },
      },
      allocatedLevelItem: {
        findFirst: async ({ where }: { where: Row }) => items.filter((i) => matches(i, where)).sort((a, b) => ((b.acknowledgedAt?.getTime() ?? 0) - (a.acknowledgedAt?.getTime() ?? 0)))[0] ?? null,
        findUnique: async ({ where }: { where: { id: string } }) => items.find((i) => i.id === where.id) ?? null,
        create: async ({ data }: { data: Row }) => {
          if (data.status === 'OPEN' && items.some((i) => i.status === 'OPEN' && i.connector === data.connector && i.accountCode === data.accountCode)) throw Object.assign(new Error('unique'), { code: 'P2002' })
          const row = { id: `i${++itemSeq}`, observationCount: 1, settledAt: null, acknowledgedAt: null, acknowledgedDifference: null, ...data }; items.push(row); return row
        },
        update: async ({ where, data }: { where: { id: string }; data: Row }) => { Object.assign(items.find((i) => i.id === where.id)!, data); return items.find((i) => i.id === where.id) },
        updateMany: async ({ where, data }: { where: Row; data: Row }) => {
          const hit = items.filter((i) => i.id === where.id && (where.status === undefined || i.status === where.status) && (where.settledAt === undefined || i.settledAt === where.settledAt))
          hit.forEach((i) => Object.assign(i, data)); return { count: hit.length }
        },
      },
    },
  },
})
mock.module('@/lib/base-currency', { namedExports: { getBaseCurrencyCode: async () => 'GBP' } })
const settings = { inventoryAccount: '630', allocatedInventoryAccount: '631' }
mock.module('@/lib/accounting', { namedExports: { getActiveAccountingConnectorInfo: async () => ({ id: 'xero' }), getAccountingSettingsFor: async () => settings, getAccountingSettings: async () => settings } })

const mod = () => import('../../../lib/domain/accounting/allocated-inventory-gl-reconciliation.ts')
const lvl = () => import('../../../lib/domain/accounting/allocated-level.ts')
const inv = () => import('../../../lib/domain/accounting/invariants.ts')
const NOW = at('2026-07-11T12:00:00.000Z')
const load = async (record = false) => (await mod()).loadAllocatedInventoryGlReconciliation({ now: NOW, record })

// Balance dates 07-08..07-10, each read at 01:00 the next morning.
const snap = (date: string, amount: string, fetched?: string): Snap => ({ date, amount, fetchedAt: at(fetched ?? `${new Date(new Date(`${date}T00:00:00Z`).getTime() + 86_400_000).toISOString().slice(0, 10)}T01:00:00.000Z`) })
const reset = () => {
  snaps = [snap('2026-07-10', '0')]
  logs = []; orderRows = []; posted = []; handRows = []; items = []; itemSeq = 0
  delete process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS
}
const syncRow = (id: string, extra: Row = {}) => ({ id, status: 'SYNCED', settlementBasis: null, externalTransactionId: null, abandonedBeforeRemoteCall: null, syncedAt: at('2026-07-09T22:00:00Z'), payload: { date: '2026-07-09' }, ...extra })
const reversal = (id: string, net: number, extra: Row = {}) => ({
  ...syncRow(id), type: 'ALLOCATION_REVERSAL', createdAt: at('2026-07-09T21:00:00Z'), remoteAttemptedAt: at('2026-07-09T21:59:00Z'), createDispatchedAt: null, referenceId: `ref-${id}`, payloadAccountNets: null,
  payload: { date: '2026-07-09', lines: net >= 0 ? [{ accountCode: '631', debit: net }, { accountCode: '630', credit: net }] : [{ accountCode: '631', credit: -net }, { accountCode: '630', debit: -net }] }, ...extra,
})
/** An order with an A2 debit of `debit` (journal a-<id>) and optional shipments / reversal. */
const lorder = (id: string, debit: string, extra: Row = {}) => ({
  id, allocationBatchAmount: debit, allocationBatchSyncLogId: `a-${id}`, allocationReversalAmount: null,
  allocationBatchPasses: [{ amount: debit, syncLogId: `a-${id}`, connector: 'xero', accountCode: '631', batchRef: 'A2-x', at: null }],
  lines: [{ qty: '1' }], shipments: [], refunds: [], ...extra,
})
const ship = (id: string, relief: string, qty = '1', logId: string | null = `b-${id}`) => ({ allocatedReliefAmount: relief, allocatedReliefSyncLogId: logId, lines: [{ qty }] })
const postedA = (...ids: string[]) => ids.flatMap((id) => [syncRow(`a-${id}`), syncRow(`b-${id}`)])
const codes = async (r: Awaited<ReturnType<typeof load>>, residue = null as null | Parameters<Awaited<ReturnType<typeof inv>>['allocatedInventoryReconciliationFindings']>[1]) => (await inv()).allocatedInventoryReconciliationFindings(r, residue).map((f) => [f.code, f.severity])

test('the account opens at £0: no orders, no postings, a £0 ledger balance is clean and expects exactly nothing', async () => {
  reset()
  const r = await load()
  assert.ok(r.available && r.level)
  assert.equal(r.level.expected, 0)
  assert.equal(r.level.difference, 0)
  assert.equal(r.level.decision.kind, 'clean')
  assert.deepEqual(await codes(r), [])
})

test('a posting nobody recorded (Xeroom, Qoblex or a person) is DRIFT: the ledger holds 40 against an expected 0 and the gate is critical', async () => {
  reset(); snaps = [snap('2026-07-10', '40')]
  const r = await load()
  assert.ok(r.available && r.level)
  assert.equal(r.level.difference, 40)
  assert.deepEqual(await codes(r), [['allocated_inventory_level_difference', 'critical']])
  const [f] = (await inv()).allocatedInventoryReconciliationFindings(r, null)
  assert.match(f!.message, /opened at zero and only IMS posts to it/)
})

test('open A2 debit on an unshipped order is expected: the ledger holding it is clean, not holding it is a difference', async () => {
  reset(); orderRows = [lorder('u', '100')]; posted = postedA('u'); snaps = [snap('2026-07-10', '100')]
  const clean = await load()
  assert.ok(clean.available && clean.level)
  assert.equal(clean.level.breakdown.openOnUnshippedOrders, 100)
  assert.equal(clean.level.breakdown.unshippedOrderCount, 1)
  assert.equal(clean.level.decision.kind, 'clean')
  snaps = [snap('2026-07-10', '0')]
  const short = await load()
  assert.ok(short.available && short.level)
  assert.equal(short.level.difference, -100)
  assert.deepEqual(await codes(short), [['allocated_inventory_level_difference', 'critical']])
})

test('a debit whose journal is queued, failed, shadowed, posted after the balance was read or dated after it is not yet in the ledger and is left out (nothing to explain)', async () => {
  reset()
  orderRows = [lorder('q', '10'), lorder('f', '20'), lorder('s', '30'), lorder('late', '40'), lorder('future', '50'), lorder('ok', '5')]
  posted = [
    syncRow('a-q', { status: 'PENDING', syncedAt: null }), syncRow('a-f', { status: 'FAILED', syncedAt: null }), syncRow('a-s', { status: 'CANCELLED', settlementBasis: 'HELD_SHADOW', syncedAt: null }),
    syncRow('a-late', { syncedAt: at('2026-07-11T02:00:00Z') }), syncRow('a-future', { payload: { date: '2026-07-11' } }), syncRow('a-ok'),
  ]
  snaps = [snap('2026-07-10', '5')]
  const r = await load()
  assert.ok(r.available && r.level)
  assert.equal(r.level.expected, 5)
  assert.equal(r.level.breakdown.journalsLeftOut, 5)
  assert.equal(r.level.decision.kind, 'clean')
})

test('a pass that named no journal debited nothing, and a shipment relief with no journal raised nothing; a journal row retention has deleted is read as posted', async () => {
  reset()
  orderRows = [
    lorder('n', '10', { allocationBatchPasses: [{ amount: '10', syncLogId: null, connector: null, accountCode: null, batchRef: null, at: null }] }),
    lorder('g', '100', { shipments: [ship('g', '90', '1', null)], lines: [{ qty: '1' }] }),
    lorder('old', '7'),
  ]
  posted = []
  snaps = [snap('2026-07-10', '107')]
  const r = await load()
  assert.ok(r.available && r.level)
  assert.equal(r.level.expected, 107)
})

test('N5: the expected level carries the by-design spread, so a NEGATIVE balance the spread explains is not a finding; the same balance with no such spread is critical', async () => {
  reset(); snaps = [snap('2026-07-10', '-12.5')]
  orderRows = [lorder('sp', '100', { shipments: [ship('sp', '112.5')] })]; posted = postedA('sp')
  const explained = await load()
  assert.ok(explained.available && explained.level)
  assert.equal(explained.negative, true)
  assert.equal(explained.level.breakdown.shippedSpread, -12.5)
  assert.deepEqual(await codes(explained), [['allocated_inventory_negative_by_design', 'info']])
  orderRows = []
  const unexplained = await load()
  assert.deepEqual(await codes(unexplained), [['allocated_inventory_level_difference', 'critical']])
})

test('the spread is LIFETIME: a shipped order journaled 400 days ago is in the level (the 120-day listing is only a listing)', async () => {
  reset(); snaps = [snap('2026-07-10', '10')]
  orderRows = [lorder('ancient', '100', { shipments: [ship('ancient', '90')] })]; posted = postedA('ancient')
  const r = await load()
  assert.ok(r.available && r.level)
  assert.equal(r.level.breakdown.shippedSpread, 10)
  assert.equal(r.level.breakdown.shippedSpreadOrderCount, 1)
  assert.equal(r.level.decision.kind, 'clean')
})

test('N9: a hand posting an operator recorded after following IMS advice is expected, so following the advice is not drift; one posted after the balance was read waits for the next', async () => {
  reset(); orderRows = [lorder('h', '100')]; posted = postedA('h'); snaps = [snap('2026-07-10', '0')]
  const before = await load()
  assert.ok(before.available && before.level)
  assert.equal(before.level.difference, -100, 'without the record, the credit already in the ledger reads as drift')
  handRows = [{ amount: '-100', postingDate: at('2026-07-09T00:00:00Z'), postedAt: at('2026-07-09T16:00:00Z') }]
  const after = await load()
  assert.ok(after.available && after.level)
  assert.equal(after.level.breakdown.handPostings, -100)
  assert.equal(after.level.breakdown.handPostingCount, 1)
  assert.equal(after.level.difference, 0)
  assert.equal(after.level.decision.kind, 'clean')
  handRows = [{ amount: '-100', postingDate: at('2026-07-09T00:00:00Z'), postedAt: at('2026-07-11T08:00:00Z') }] // posted after the 01:00 read
  const late = await load()
  assert.ok(late.available && late.level)
  assert.equal(late.level.breakdown.handPostingCount, 0)
  handRows = [{ amount: '-100', postingDate: at('2026-07-11T00:00:00Z'), postedAt: at('2026-07-09T16:00:00Z') }] // dated after the balance date
  assert.equal(((await load()) as { level: { breakdown: { handPostingCount: number } } }).level.breakdown.handPostingCount, 0)
})

test('an order-level reversal whose journal is queued or posted after the read is added back; a posted one is not; a dead (abandoned or shadowed) one is not', async () => {
  reset(); snaps = [snap('2026-07-10', '70')]
  orderRows = [lorder('r', '100', { allocationReversalAmount: '30' })]; posted = postedA('r')
  logs = [reversal('rv', -30, { status: 'PENDING', syncedAt: null })]
  const queued = await load()
  assert.ok(queued.available && queued.level)
  assert.equal(queued.level.expected, 100, '100 debit, the 30 credit is on the order but not in the ledger yet')
  assert.equal(queued.level.breakdown.creditsNotYetInLedger, 30)
  logs = [reversal('rv', -30)]; snaps = [snap('2026-07-10', '70')]
  const posted30 = await load()
  assert.ok(posted30.available && posted30.level)
  assert.equal(posted30.level.expected, 70)
  logs = [reversal('rv', -30, { status: 'CANCELLED', settlementBasis: 'HELD_SHADOW', syncedAt: null })]
  const dead = await load()
  assert.ok(dead.available && dead.level)
  assert.equal(dead.level.breakdown.creditsNotYetInLedger, 0)
})

test('a failed reversal is added back and named as a candidate that may explain a difference', async () => {
  reset(); snaps = [snap('2026-07-10', '100')]
  orderRows = [lorder('r', '100', { allocationReversalAmount: '30' })]; posted = postedA('r')
  logs = [reversal('rv', -30, { status: 'FAILED', syncedAt: null })]
  const r = await load()
  assert.ok(r.available && r.level)
  assert.equal(r.level.uncertainJournals.length, 1)
  assert.equal(r.level.uncertainJournals[0]!.amount, -30)
})

test('a reversal that posted within ten minutes of the balance being read withholds the night by name; the next night compares the whole lifetime again', async () => {
  reset(); snaps = [snap('2026-07-10', '70')]
  orderRows = [lorder('r', '100', { allocationReversalAmount: '30' })]; posted = postedA('r')
  logs = [reversal('rv', -30, { remoteAttemptedAt: at('2026-07-11T00:58:00Z'), syncedAt: at('2026-07-11T01:03:00Z'), payload: { date: '2026-07-10', lines: [{ accountCode: '631', credit: 30 }, { accountCode: '630', debit: 30 }] } })]
  const r = await load()
  assert.ok(r.available)
  assert.equal(r.level, undefined)
  assert.equal(r.withheld?.reason, 'journal_posting_at_balance_time')
  assert.deepEqual(await codes(r), [['allocated_inventory_comparison_withheld', 'warning']])
  assert.equal(r.negative, false)
  // The next night's balance (read well after the posting) compares everything.
  snaps = [snap('2026-07-10', '70'), snap('2026-07-11', '70', '2026-07-12T01:00:00Z')]
  logs = [reversal('rv', -30, { syncedAt: at('2026-07-11T01:03:00Z'), payload: { date: '2026-07-10', lines: [{ accountCode: '631', credit: 30 }, { accountCode: '630', debit: 30 }] } })]
  const next = await (await mod()).loadAllocatedInventoryGlReconciliation({ now: at('2026-07-12T12:00:00Z') })
  assert.ok(next.available && next.level)
  assert.equal(next.level.decision.kind, 'clean')
})

test('a compacted reversal with no per-account summary cannot be read: withheld, never guessed', async () => {
  reset()
  logs = [reversal('rv', -30, { status: 'PENDING', syncedAt: null, payload: null, payloadAccountNets: null })]
  const r = await load()
  assert.ok(r.available)
  assert.equal(r.withheld?.reason, 'journals_not_readable')
})

test('a balance older than yesterday in London is withheld as stale', async () => {
  reset(); snaps = [snap('2026-07-08', '0')]
  const r = await load()
  assert.ok(r.available)
  assert.equal(r.withheld?.reason, 'balance_stale')
})

test('N7: a difference that shows on one night stays an OPEN item (critical) after a clean night, and only an acknowledgement closes it', async () => {
  reset(); snaps = [snap('2026-07-10', '50')]
  const night1 = await load(true)
  assert.ok(night1.available && night1.level)
  assert.equal(night1.level.decision.kind, 'open')
  assert.equal(items.length, 1)
  assert.equal(items[0]!.status, 'OPEN')
  // The next night the ledger agrees again (the stray posting was reversed).
  snaps = [snap('2026-07-10', '50'), snap('2026-07-11', '0', '2026-07-12T01:00:00Z')]
  const night2 = await (await mod()).loadAllocatedInventoryGlReconciliation({ now: at('2026-07-12T12:00:00Z'), record: true })
  assert.ok(night2.available && night2.level)
  assert.equal(night2.level.difference, 0)
  assert.equal(night2.level.decision.kind, 'open', 'a clean night does not clear it')
  assert.equal(items.length, 1)
  assert.equal(items[0]!.status, 'OPEN')
  assert.equal(items[0]!.observationCount, 2)
  assert.equal(Number(items[0]!.peakAbsDifference), 50)
  const findings = (await inv()).allocatedInventoryReconciliationFindings(night2, null)
  assert.deepEqual(findings.map((f) => [f.code, f.severity]), [['allocated_inventory_level_difference', 'critical']])
  assert.match(findings[0]!.message, /back within the tolerance/)
  // A read-only report (the gate) sees the stored item although tonight is clean.
  const gate = await (await mod()).loadAllocatedInventoryGlReconciliation({ now: at('2026-07-12T12:00:00Z') })
  assert.ok(gate.available && gate.level)
  assert.equal(gate.level.decision.kind, 'open')
  assert.equal(items.length, 1, 'the read-only report wrote nothing')
  assert.equal(items[0]!.observationCount, 2)
})

test('the same night recorded twice is one observation, and an older balance never overwrites a newer one', async () => {
  reset(); snaps = [snap('2026-07-10', '50')]
  await load(true); await load(true)
  assert.equal(items.length, 1)
  assert.equal(items[0]!.observationCount, 1)
  items[0]!.lastBalanceDate = at('2026-07-12T00:00:00Z')
  await load(true)
  assert.equal(Number(items[0]!.difference), 50)
  assert.equal(items[0]!.observationCount, 1)
})

test('acknowledgement: needs a note and the figure the operator saw, closes the item, and the same standing difference is then quiet; a different one opens a new item', async () => {
  reset(); snaps = [snap('2026-07-10', '50')]
  await load(true)
  const { acknowledgeAllocatedLevelItem } = await lvl()
  const id = items[0]!.id
  assert.equal((await acknowledgeAllocatedLevelItem({ itemId: id, expectedDifference: 50, note: ' ', userId: 'u1' })).ok, false)
  const stale = await acknowledgeAllocatedLevelItem({ itemId: id, expectedDifference: 40, note: 'known: hand journal at the bank', userId: 'u1' })
  assert.deepEqual([stale.ok, stale.ok ? null : stale.code], [false, 'DIFFERENCE_CHANGED'])
  const ok = await acknowledgeAllocatedLevelItem({ itemId: id, expectedDifference: 50, note: 'known: hand journal at the bank', userId: 'u1' })
  assert.deepEqual(ok, { ok: true, itemId: id, acknowledgedDifference: 50 })
  assert.equal(items[0]!.status, 'ACKNOWLEDGED')
  assert.equal(items[0]!.acknowledgedByUserId, 'u1')
  const again = await acknowledgeAllocatedLevelItem({ itemId: id, expectedDifference: 50, note: 'again please', userId: 'u1' })
  assert.deepEqual([again.ok, again.ok ? null : again.code], [false, 'NOT_OPEN'])
  assert.equal((await acknowledgeAllocatedLevelItem({ itemId: 'nope', expectedDifference: 50, note: 'something', userId: 'u1' })).ok, false)

  const standing = await load(true)
  assert.ok(standing.available && standing.level)
  assert.equal(standing.level.decision.kind, 'acknowledged_baseline')
  assert.deepEqual(await codes(standing), [['allocated_inventory_level_difference_acknowledged', 'info']])
  assert.equal(items.filter((i) => i.status === 'OPEN').length, 0)

  snaps = [snap('2026-07-10', '90')] // moved beyond what was acknowledged
  const moved = await load(true)
  assert.ok(moved.available && moved.level)
  assert.equal(moved.level.decision.kind, 'open')
  assert.deepEqual(await codes(moved), [['allocated_inventory_level_difference', 'critical']])
  assert.equal(items.filter((i) => i.status === 'OPEN').length, 1)
})

test('a difference back within the tolerance settles the acknowledged baseline, so the same figure later is news again', async () => {
  reset(); snaps = [snap('2026-07-10', '50')]
  await load(true)
  await (await lvl()).acknowledgeAllocatedLevelItem({ itemId: items[0]!.id, expectedDifference: 50, note: 'accepted for now', userId: 'u1' })
  snaps = [snap('2026-07-10', '0')]
  await load(true)
  assert.ok(items[0]!.settledAt instanceof Date)
  snaps = [snap('2026-07-10', '50')]
  const back = await load(true)
  assert.ok(back.available && back.level)
  assert.equal(back.level.decision.kind, 'open')
})

test('switch week: with the producer hold in force IMS posts nothing, so any posting in the account is another system\'s and says so by name', async () => {
  reset(); process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS = 'xero'
  orderRows = [lorder('shadowed', '60')]; posted = [syncRow('a-shadowed', { status: 'CANCELLED', settlementBasis: 'HELD_SHADOW', syncedAt: null })]
  try {
    snaps = [snap('2026-07-10', '0')]
    const quiet = await load()
    assert.ok(quiet.available && quiet.level)
    assert.equal(quiet.producerHold, true)
    assert.equal(quiet.level.expected, 0, 'the shadowed debit is the incumbent\'s, not IMS\'s')
    assert.deepEqual(await codes(quiet), [])
    snaps = [snap('2026-07-10', '60')]
    const foreign = await load()
    const f = (await inv()).allocatedInventoryReconciliationFindings(foreign, null)
    assert.deepEqual(f.map((x) => [x.code, x.severity]), [['allocated_inventory_foreign_posting_while_held', 'critical']])
    assert.match(f[0]!.message, /Xeroom, Qoblex or a manual posting/)
  } finally { delete process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS }
})

test('severity: the level difference is critical, everything else here stays a warning or info', async () => {
  const m = await inv()
  assert.equal(m.ALLOCATED_LEVEL_DIFFERENCE_SEVERITY, 'critical')
  const scan = { orders: [], total: 3, strandedTotal: 50, overCreditedTotal: 40, unshippedOrders: 1, unshippedStrandedTotal: 10, excludedUnproven: 1, excludedRefundedOrReversed: 1, windowDays: 120 }
  const base = { available: true as const, balanceDate: '2026-07-10', accountCode: '631', glBalance: -5, glProvenance: 'reported' as const, producerHold: false, negative: true }
  const inputs: Array<Parameters<typeof m.allocatedInventoryReconciliationFindings>[0]> = [
    { ...base, withheld: { reason: 'journals_not_readable' } },
    { ...base, withheld: { reason: 'balance_stale' } },
    { available: false, reason: 'no_gl_snapshot' }, { available: false, reason: 'gl_balance_unproven' }, { available: false, reason: 'organisation_unproven' }, { available: false, reason: 'account_identity_unproven' },
  ]
  for (const input of inputs) for (const residue of [null, scan]) {
    for (const f of m.allocatedInventoryReconciliationFindings(input, residue)) assert.notEqual(f.severity, 'critical', f.code)
  }
  assert.deepEqual(await codes({ available: false, reason: 'no_gl_snapshot' } as never), [['allocated_inventory_check_unavailable', 'warning']])
})

test('hand posting and acknowledgement records are plain rows: a CREDIT is stored negative', async () => {
  reset()
  const { recordAllocatedHandPosting } = await lvl()
  const { id } = await recordAllocatedHandPosting({ connector: 'xero', accountCode: '631', amount: -12.356, postingDate: '2026-07-09', postedAt: at('2026-07-09T10:00:00Z'), orderRef: ' SO-1 ', note: ' ', userId: 'u1' })
  assert.equal(handRows[0]!.id, id)
  assert.equal(handRows[0]!.amount, -12.36)
  assert.equal(handRows[0]!.orderRef, 'SO-1')
  assert.equal(handRows[0]!.note, null)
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

