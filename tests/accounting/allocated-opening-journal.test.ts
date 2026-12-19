import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ALLOCATED_OPENING_REFERENCE_PREFIX,
  buildAllocatedOpeningJournal,
  buildAllocatedOpeningReferenceId,
  classifyOpeningJournal,
  allocatedOpeningPlanDigest,
  computeAllocatedOpening,
  isAllocatedOpeningReference,
  openingApplyRefusal,
  openingJournalExpectation,
  classifyOpeningRecord,
  describeOpeningRecordState,
  type OpeningJournalClass,
  type OpeningOrderInput,
} from '../../lib/domain/accounting/allocated-opening-journal'
import { ALLOCATED_OPENING_EXIT, runAllocatedOpeningCli } from '../../lib/domain/accounting/allocated-opening-journal-cli'

/**
 * The Allocated Inventory opening journal: a pure computation of the value set aside on open orders whose A2 debit was only a P1 shadow.
 * Every arm names the mutation that turns it red.
 */
const pass = (amount: string, syncLogId: string | null): { amount: string; syncLogId: string | null; connector: string | null; accountCode: string | null; batchRef: string; at: null } => ({ amount, syncLogId, connector: 'xero', accountCode: '640', batchRef: 'A2-x', at: null })
const order = (id: string, passes: Array<ReturnType<typeof pass>>, extra: Partial<OpeningOrderInput> = {}): OpeningOrderInput => ({
  id, orderRef: `SO-${id}`, status: 'PROCESSING',
  allocationBatchAmount: passes.reduce((sum, p) => sum + Number(p.amount), 0), allocationBatchPasses: passes, allocationBatchSyncLogId: passes.at(-1)?.syncLogId ?? null,
  allocationReversalAmount: null, shipments: [], refunds: [], ...extra,
})
const classes = (map: Record<string, OpeningJournalClass>) => (id: string): OpeningJournalClass => map[id] ?? 'missing'

test('a shadow A2 debit on an open order is opened at its full value; a posted A2 debit contributes nothing (mutation: counting posted passes double-debits)', () => {
  const plan = computeAllocatedOpening({
    orders: [order('a', [pass('120.50', 'sh1')]), order('b', [pass('80', 'ok1')])],
    classOf: classes({ sh1: 'shadow', ok1: 'posted' }),
  })
  assert.deepEqual(plan.orders.map((o) => [o.orderId, o.amount]), [['a', '120.5000']])
  assert.equal(plan.journalAmount, 120.5)
  assert.equal(plan.needsReviewCount, 0)
})

test('only the shadow passes of a mixed order count (a posted increment is already in the ledger)', () => {
  const plan = computeAllocatedOpening({
    orders: [order('m', [pass('50', 'sh1'), pass('5', 'ok1')])],
    classOf: classes({ sh1: 'shadow', ok1: 'posted' }),
  })
  assert.equal(plan.orders[0]!.shadowDebit, '50.0000')
  assert.equal(plan.journalAmount, 50)
})

test('a shadow relief is subtracted (neither side reached the ledger); a relief that is or will be in the ledger is NOT, because it needs this debit', () => {
  const shadowRelief = computeAllocatedOpening({
    orders: [order('p', [pass('100', 'sh1')], { shipments: [{ allocatedReliefAmount: '30', allocatedReliefSyncLogId: 'bsh' }] })],
    classOf: classes({ sh1: 'shadow', bsh: 'shadow' }),
  })
  assert.equal(shadowRelief.orders[0]!.amount, '70.0000')
  assert.equal(shadowRelief.orders[0]!.shadowRelief, '30.0000')
  const postedRelief = computeAllocatedOpening({
    orders: [order('p', [pass('100', 'sh1')], { shipments: [{ allocatedReliefAmount: '30', allocatedReliefSyncLogId: 'bok' }, { allocatedReliefAmount: '10', allocatedReliefSyncLogId: 'blive' }] })],
    classOf: classes({ sh1: 'shadow', bok: 'posted', blive: 'live' }),
  })
  assert.equal(postedRelief.orders[0]!.amount, '100.0000', 'mutation: subtracting every relief leaves the posted credit with no debit')
})

test('a relief that raised no credit line at all is subtracted; a fully relieved shadow order opens nothing', () => {
  const plan = computeAllocatedOpening({
    orders: [
      order('n', [pass('100', 'sh1')], { shipments: [{ allocatedReliefAmount: '40', allocatedReliefSyncLogId: null }] }),
      order('f', [pass('60', 'sh2')], { shipments: [{ allocatedReliefAmount: '60', allocatedReliefSyncLogId: 'bsh' }] }),
    ],
    classOf: classes({ sh1: 'shadow', sh2: 'shadow', bsh: 'shadow' }),
  })
  assert.deepEqual(plan.orders.map((o) => [o.orderId, o.amount]), [['n', '60.0000']])
  assert.equal(plan.skipped.length, 0, 'a fully relieved order is not open, and is not a finding either')
})

test('orders the plan cannot decide are listed, never guessed: gone or unresolved journals, refunded or reversed orders, relief above the debit', () => {
  const plan = computeAllocatedOpening({
    orders: [
      order('gone', [pass('10', 'x1')]),
      order('failed', [pass('10', 'x2')]),
      order('refund', [pass('10', 'sh1')], { refunds: [{ allocatedReliefAmount: '4' }] }),
      order('reversed', [pass('10', 'sh1')], { allocationReversalAmount: '10' }),
      order('relgone', [pass('10', 'sh1')], { shipments: [{ allocatedReliefAmount: '2', allocatedReliefSyncLogId: 'bx' }] }),
      order('relfail', [pass('10', 'sh1')], { shipments: [{ allocatedReliefAmount: '2', allocatedReliefSyncLogId: 'bf' }] }),
      order('over', [pass('10', 'sh1')], { shipments: [{ allocatedReliefAmount: '25', allocatedReliefSyncLogId: 'bsh' }] }),
      order('cancelled', [pass('10', 'sh1')], { status: 'CANCELLED' }),
    ],
    classOf: classes({ x2: 'unresolved', sh1: 'shadow', bf: 'unresolved', bsh: 'shadow' }),
  })
  assert.deepEqual(plan.skipped.map((s) => [s.orderId, s.reason]), [
    ['gone', 'debit_journal_missing'],
    ['failed', 'debit_journal_unresolved'],
    ['refund', 'refunded_or_reversed'],
    ['reversed', 'refunded_or_reversed'],
    ['relgone', 'relief_journal_missing'],
    ['relfail', 'relief_journal_unresolved'],
    ['over', 'relief_exceeds_shadow_debit'],
    ['cancelled', 'cancelled'],
  ])
  assert.equal(plan.orders.length, 0)
  assert.equal(plan.needsReviewCount, 7, 'a cancelled order is not open and needs no review')
})

test('an order with an incomplete, unjournaled or inconsistent pass history is listed for review, never opened (mutation: opening from a partial history)', () => {
  const expected = { connector: 'xero', accountCode: '640' }
  const plan = computeAllocatedOpening({
    orders: [
      order('nohist', [], { allocationBatchPasses: null, allocationBatchAmount: '33', allocationBatchSyncLogId: 'sh1' }),
      order('empty', [], { allocationBatchPasses: [], allocationBatchAmount: '9', allocationBatchSyncLogId: null }),
      order('unjournaled', [pass('40', 'sh1'), pass('10', null)]),
      order('sum', [pass('40', 'sh1')], { allocationBatchAmount: '55' }),
      order('acct', [pass('40', 'sh1'), { ...pass('5', 'sh1'), accountCode: '999' }]),
      order('ledger', [{ ...pass('40', 'sh1'), connector: 'qbo' }]),
      order('noconn', [{ ...pass('40', 'sh1'), connector: null }]),
      order('mixed', [pass('40', 'sh1'), { ...pass('5', 'sh1'), connector: 'qbo', accountCode: '640' }]),
      order('cancelled', [pass('10', null)], { status: 'CANCELLED' }),
      order('good', [pass('40', 'sh1'), pass('5', 'sh1')]),
    ],
    classOf: classes({ sh1: 'shadow' }),
    expected,
  })
  assert.deepEqual(plan.skipped.map((s) => [s.orderId, s.reason]), [
    ['nohist', 'pass_history_incomplete'], ['empty', 'pass_history_incomplete'], ['unjournaled', 'pass_history_incomplete'], ['sum', 'pass_history_incomplete'],
    ['acct', 'pass_history_incomplete'], ['ledger', 'pass_history_incomplete'], ['noconn', 'pass_history_incomplete'], ['mixed', 'pass_history_incomplete'], ['cancelled', 'cancelled'],
  ])
  assert.deepEqual(plan.orders.map((o) => [o.orderId, o.amount]), [['good', '45.0000']])
  assert.equal(plan.needsReviewCount, 8)
  // and apply refuses through the same path as any undecided order
  const refusal = openingApplyRefusal({ switchOn: true, alreadyRecorded: false, plan, lockedDay: false })
  assert.match(refusal!, /8 order\(s\) could not be decided.*SO-nohist \(nohist\) \[pass_history_incomplete\].*SO-unjournaled/)
})

test('without an expected account the passes must still agree with one another', () => {
  const plan = computeAllocatedOpening({ orders: [order('x', [pass('10', 's'), { ...pass('5', 's'), accountCode: '641' }])], classOf: classes({ s: 'shadow' }) })
  assert.equal(plan.skipped[0]!.reason, 'pass_history_incomplete')
})

test('the plan digest changes when an eligible order or any amount changes, and not otherwise (mutation: digest ignoring amounts or orders)', () => {
  const base = () => computeAllocatedOpening({ orders: [order('a', [pass('10', 's')]), order('b', [pass('20', 's')])], classOf: classes({ s: 'shadow' }) })
  const one = base()
  assert.equal(one.digest, base().digest)
  assert.equal(one.digest, allocatedOpeningPlanDigest(one))
  const late = computeAllocatedOpening({ orders: [order('a', [pass('10', 's')]), order('b', [pass('20', 's')]), order('c', [pass('1', 's')])], classOf: classes({ s: 'shadow' }) })
  const changed = computeAllocatedOpening({ orders: [order('a', [pass('10', 's')]), order('b', [pass('20.5', 's')])], classOf: classes({ s: 'shadow' }) })
  const lost = computeAllocatedOpening({ orders: [order('a', [pass('10', 's')])], classOf: classes({ s: 'shadow' }) })
  const undecided = computeAllocatedOpening({ orders: [order('a', [pass('10', 's')]), order('b', [pass('20', 's')]), order('u', [pass('1', 'gone')])], classOf: classes({ s: 'shadow' }) })
  assert.equal(new Set([one.digest, late.digest, changed.digest, lost.digest, undecided.digest]).size, 5)
  assert.match(openingApplyRefusal({ switchOn: true, alreadyRecorded: false, plan: late, lockedDay: false, expectedDigest: one.digest })!, /plan changed since you reviewed it/)
  assert.equal(openingApplyRefusal({ switchOn: true, alreadyRecorded: false, plan: one, lockedDay: false, expectedDigest: one.digest }), null)
})

test('the journal amount is the sum rounded once to 2 decimals, not a sum of rounded orders', () => {
  const plan = computeAllocatedOpening({
    orders: [order('a', [pass('0.3333', 's')]), order('b', [pass('0.3333', 's')]), order('c', [pass('0.3333', 's')])],
    classOf: classes({ s: 'shadow' }),
  })
  assert.equal(plan.totalExact, '0.9999')
  assert.equal(plan.journalAmount, 1)
})

test('journal rows classify: a HELD_SHADOW cancelled row is a shadow, a confirmed or asserted one is posted, queued is live, anything else is unresolved, absent is missing', () => {
  const row = (extra: Record<string, unknown>) => ({ status: 'SYNCED', externalTransactionId: null, settlementBasis: null, abandonedBeforeRemoteCall: null, ...extra }) as never
  assert.equal(classifyOpeningJournal(row({ status: 'CANCELLED', settlementBasis: 'HELD_SHADOW' })), 'shadow')
  assert.equal(classifyOpeningJournal(row({ status: 'SYNCED', externalTransactionId: 'J1' })), 'posted')
  assert.equal(classifyOpeningJournal(row({ status: 'SYNCED', settlementBasis: 'OPERATOR_ASSERTION', externalTransactionId: 'J1' })), 'posted')
  assert.equal(classifyOpeningJournal(row({ status: 'PENDING' })), 'live')
  assert.equal(classifyOpeningJournal(row({ status: 'FAILED' })), 'unresolved')
  assert.equal(classifyOpeningJournal(row({ status: 'CANCELLED' })), 'unresolved', 'a plain cancellation is an abandonment, not a shadow')
  assert.equal(classifyOpeningJournal(undefined), 'missing')
})

test('the reference id is stable, order-independent, and not an A2 batch reference', () => {
  const a = buildAllocatedOpeningReferenceId('2026-12-20', ['o2', 'o1'])
  assert.equal(a, buildAllocatedOpeningReferenceId('2026-12-20', ['o1', 'o2']))
  assert.match(a, /^A2OPEN-2026-12-20-[0-9a-f]{8}$/)
  assert.ok(isAllocatedOpeningReference(a))
  assert.ok(!isAllocatedOpeningReference('A2-2026-12-20-abcdef12'))
  assert.equal(ALLOCATED_OPENING_REFERENCE_PREFIX, 'A2OPEN')
})

test('the journal is DR Allocated Inventory / CR Inventory for the same amount', () => {
  const j = buildAllocatedOpeningJournal({ date: '2026-12-20', referenceId: 'A2OPEN-2026-12-20-abcdef12', orderCount: 3, amount: 250.4, allocatedAccount: '640', inventoryAccount: '631' })
  assert.deepEqual(j.lines.map((l) => [l.accountCode, l.debit ?? 0, l.credit ?? 0]), [['640', 250.4, 0], ['631', 0, 250.4]])
  assert.equal(j.date, '2026-12-20')
  assert.match(j.narration, /3 open order/)
})

test('apply refuses: switch off, already recorded, locked day, nothing to open, undecided orders; and proceeds otherwise', () => {
  const plan = { orders: [{ orderId: 'a' }] as never, journalAmount: 10, skipped: [] as never }
  const undecided = [{ orderId: 'u1', orderRef: 'SO-u1', reason: 'debit_journal_missing', detail: 'x' }, { orderId: 'u2', orderRef: 'SO-u2', reason: 'relief_journal_unresolved', detail: 'y' }, { orderId: 'c1', orderRef: 'SO-c1', reason: 'cancelled', detail: 'z' }] as never
  const ok = { switchOn: true, alreadyRecorded: false, plan, lockedDay: false }
  assert.equal(openingApplyRefusal(ok), null)
  assert.match(openingApplyRefusal({ ...ok, switchOn: false })!, /switch is not on/)
  assert.match(openingApplyRefusal({ ...ok, alreadyRecorded: true })!, /never posted twice/)
  assert.match(openingApplyRefusal({ ...ok, lockedDay: true })!, /locked/)
  assert.match(openingApplyRefusal({ ...ok, plan: { ...plan, orders: [] as never, journalAmount: 0 } })!, /nothing to open/)
  assert.match(openingApplyRefusal({ ...ok, plan: { ...plan, skipped: undecided } })!, /2 order\(s\) could not be decided.*SO-u1.*SO-u2/)
  assert.doesNotMatch(openingApplyRefusal({ ...ok, plan: { ...plan, skipped: undecided } })!, /SO-c1/)
  assert.equal(openingApplyRefusal({ ...ok, plan: { ...plan, skipped: [undecided[2]] as never } }), null)
})

test('a missing opening journal is expected only after the switch and only while uncovered value remains', () => {
  const plan = { orders: [{ orderId: 'a' }] as never, journalAmount: 10 }
  assert.deepEqual(openingJournalExpectation({ switchOn: true, plan, recorded: false }), { kind: 'missing', orderCount: 1, amount: 10, recorded: false })
  assert.deepEqual(openingJournalExpectation({ switchOn: false, plan, recorded: false }), { kind: 'none' }, 'while the hold is in force Group B credits nothing')
  assert.deepEqual(openingJournalExpectation({ switchOn: true, plan: { orders: [] as never, journalAmount: 0 }, recorded: true }), { kind: 'none' })
})

const cliPlan = (journalAmount: number, n: number) => ({
  orders: Array.from({ length: n }, (_, i) => ({ orderId: `o${i}`, orderRef: `SO-${i}`, shadowDebit: '10.0000', shadowRelief: '0.0000', amount: '10.0000' })),
  totalExact: journalAmount.toFixed(4), journalAmount, digest: 'dig1', skipped: [{ orderId: 'z', orderRef: 'SO-z', reason: 'debit_journal_missing' as const, detail: 'gone' }], needsReviewCount: 1,
})
const harness = (overrides: Record<string, unknown> = {}) => {
  const out: string[] = []; const err: string[] = []; const applied: unknown[] = []
  const options = {
    today: () => '2026-12-20', plan: async () => cliPlan(20, 2), switchOn: () => true,
    apply: async (input: unknown) => { applied.push(input); return { ok: true as const, referenceId: 'A2OPEN-x', amount: 20, orderCount: 2, syncLogId: 'log1' } },
    stdout: { log: (l: string) => { out.push(l) } }, stderr: { error: (l: string) => { err.push(l) } }, disconnect: async () => undefined, ...overrides,
  }
  return { out, err, applied, options }
}

test('CLI dry run prints the amount, the order count, the covered and the undecided orders, and applies nothing', async () => {
  const h = harness()
  const code = await runAllocatedOpeningCli({ ...h.options, argv: [] })
  assert.equal(code, ALLOCATED_OPENING_EXIT.ok)
  assert.equal(h.applied.length, 0)
  const text = h.out.join('\n')
  assert.match(text, /DRY RUN/)
  assert.match(text, /£20\.00 \(base currency\) for 2 order\(s\)/)
  assert.match(text, /Plan digest: dig1/)
  assert.match(text, /COVER SO-0/)
  assert.match(text, /REVIEW SO-z \(z\) \[debit_journal_missing\]/)
})

test('CLI apply needs --yes and --by; with them it applies once and reports the journal; a refusal exits 6 and an empty plan exits 4 on a dry run', async () => {
  const bare = harness()
  assert.equal(await runAllocatedOpeningCli({ ...bare.options, argv: ['--apply'] }), ALLOCATED_OPENING_EXIT.usage)
  assert.equal(await runAllocatedOpeningCli({ ...bare.options, argv: ['--apply', '--yes'] }), ALLOCATED_OPENING_EXIT.usage)
  assert.equal(await runAllocatedOpeningCli({ ...bare.options, argv: ['--apply', '--yes', '--by', 'Owner'] }), ALLOCATED_OPENING_EXIT.usage, 'apply without the reviewed plan digest')
  assert.equal(await runAllocatedOpeningCli({ ...bare.options, argv: ['--yes'] }), ALLOCATED_OPENING_EXIT.usage)
  assert.equal(bare.applied.length, 0)
  const good = harness()
  assert.equal(await runAllocatedOpeningCli({ ...good.options, argv: ['--apply', '--yes', '--by', 'Owner', '--plan-digest', 'dig1', '--date', '2026-12-21'] }), ALLOCATED_OPENING_EXIT.ok)
  assert.deepEqual(good.applied, [{ date: '2026-12-21', by: 'Owner', note: null, planDigest: 'dig1' }])
  assert.equal(await runAllocatedOpeningCli({ ...harness().options, argv: ['--apply', '--yes', '--by', 'Owner', '--plan-digest', 'dig1', '--accept-skipped'] }), ALLOCATED_OPENING_EXIT.usage)
  const refused = harness({ apply: async () => ({ ok: false as const, refused: 'already recorded' }) })
  assert.equal(await runAllocatedOpeningCli({ ...refused.options, argv: ['--apply', '--yes', '--by', 'Owner', '--plan-digest', 'dig1'] }), ALLOCATED_OPENING_EXIT.refused)
  assert.match(refused.err.join('\n'), /Refused: already recorded/)
  const empty = harness({ plan: async () => ({ ...cliPlan(0, 0), skipped: [], needsReviewCount: 0 }) })
  assert.equal(await runAllocatedOpeningCli({ ...empty.options, argv: [] }), ALLOCATED_OPENING_EXIT.nothing)
  assert.equal(await runAllocatedOpeningCli({ ...harness().options, argv: ['--date', '2026-02-30'] }), ALLOCATED_OPENING_EXIT.usage)
})

test('an opening record is judged by its sync row: only posted covers; proven-absent is the one replaceable state', () => {
  const row = (extra: Record<string, unknown>) => ({ status: 'SYNCED', externalTransactionId: null, settlementBasis: null, abandonedBeforeRemoteCall: null, ...extra }) as never
  assert.equal(classifyOpeningRecord(row({ externalTransactionId: 'J1' })), 'posted')
  assert.equal(classifyOpeningRecord(row({ settlementBasis: 'OPERATOR_ASSERTION', externalTransactionId: 'J1' })), 'posted')
  assert.equal(classifyOpeningRecord(row({ status: 'PENDING' })), 'queued')
  assert.equal(classifyOpeningRecord(row({ status: 'PROCESSING' })), 'queued')
  assert.equal(classifyOpeningRecord(row({ status: 'FAILED' })), 'failed', 'a failed row is retried by the daily sync, so it is not proven absent')
  assert.equal(classifyOpeningRecord(row({ status: 'CANCELLED', abandonedBeforeRemoteCall: true })), 'replaceable')
  assert.equal(classifyOpeningRecord(row({ status: 'CANCELLED', settlementBasis: 'VERIFIED_ABSENT' })), 'replaceable')
  assert.equal(classifyOpeningRecord(row({ status: 'CANCELLED', abandonedBeforeRemoteCall: false })), 'unproven')
  assert.equal(classifyOpeningRecord(row({ status: 'CANCELLED', settlementBasis: 'OPERATOR_ASSERTION' })), 'unproven', 'an operator saying NOT_POSTED is not proof')
  assert.equal(classifyOpeningRecord(row({ status: 'CANCELLED', settlementBasis: 'HELD_SHADOW' })), 'unproven', 'a shadow proves only that IMS did not send it')
  assert.equal(classifyOpeningRecord(undefined), 'unproven')
  for (const state of ['posted', 'queued', 'failed', 'replaceable', 'unproven'] as const) assert.ok(describeOpeningRecordState(state).length > 0)
})

test('apply refusal names the recorded journal state; only a replaceable one lets a new apply through', () => {
  const plan = { orders: [{ orderId: 'a' }] as never, journalAmount: 10, skipped: [] as never }
  const base = { switchOn: true, alreadyRecorded: true, plan, lockedDay: false }
  assert.match(openingApplyRefusal({ ...base, recordState: 'queued' })!, /already queued.*second live journal/)
  assert.match(openingApplyRefusal({ ...base, recordState: 'failed' })!, /failed to post/)
  assert.match(openingApplyRefusal({ ...base, recordState: 'unproven' })!, /without proof/)
  assert.match(openingApplyRefusal({ ...base, recordState: 'posted' })!, /never posted twice/)
  assert.equal(openingApplyRefusal({ ...base, recordState: 'replaceable' }), null)
  assert.match(openingApplyRefusal({ ...base, recordState: 'replaceable', switchOn: false })!, /switch is not on/, 'a replacement is still subject to every other refusal')
  assert.match(openingApplyRefusal({ ...base, recordState: 'replaceable', plan: { ...plan, orders: [] as never, journalAmount: 0 } })!, /nothing to open/)
})

test('the missing-opening expectation carries the recorded journal state, so a queued or cancelled record is visible by name', () => {
  const plan = { orders: [{ orderId: 'a' }] as never, journalAmount: 10 }
  assert.deepEqual(openingJournalExpectation({ switchOn: true, plan, recorded: true, recordState: 'queued' }), { kind: 'missing', orderCount: 1, amount: 10, recorded: true, recordState: 'queued' })
  assert.deepEqual(openingJournalExpectation({ switchOn: true, plan, recorded: false, recordState: 'queued' }), { kind: 'missing', orderCount: 1, amount: 10, recorded: false })
})

test('CLI dry run names a recorded journal that is not yet posted, with what apply will do about it', async () => {
  for (const [state, expected] of [['queued', /QUEUED.*Apply is refused/], ['replaceable', /REPLACEABLE.*PROVEN never to have posted.*supersedes/]] as const) {
    const h = harness({ plan: async () => ({ ...cliPlan(20, 2), existingRecord: { referenceId: 'A2OPEN-old', state, orderCount: 2, amount: 20 } }) })
    assert.equal(await runAllocatedOpeningCli({ ...h.options, argv: [] }), ALLOCATED_OPENING_EXIT.ok)
    const line = h.out.find((l) => l.startsWith('Recorded opening journal A2OPEN-old'))
    assert.ok(line, state)
    assert.match(line, expected)
  }
  const plain = harness()
  await runAllocatedOpeningCli({ ...plain.options, argv: [] })
  assert.ok(!plain.out.some((l) => l.startsWith('Recorded opening journal')), 'no line when nothing is recorded')
})
