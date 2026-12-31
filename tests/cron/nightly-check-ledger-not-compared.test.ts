import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * A comparison of an IMS figure with the ledger that could not run is told and listed, where one is expected, and nowhere else.
 * The three loaders are replaced, so every reason each of them can give is driven through the real report and the real nightly check.
 */
const INVENTORY_REASONS = ['no_account_configured', 'no_gl_snapshot', 'account_identity_unproven', 'gl_balance_unproven', 'no_subledger_snapshot', 'unreliable_subledger_snapshot'] as const
const PERIOD_REASONS = ['no_account_configured', 'no_gl_snapshot', 'no_opening_snapshot', 'financial_year_boundary', 'account_identity_unproven', 'gl_balance_unproven', 'ledger_not_covering_window'] as const

type Result = { available: false; reason: string } | { available: true; action: 'balanced'; balanceDate: string }
const RAN: Result = { available: true, action: 'balanced', balanceDate: '2026-12-28' }
/** The Allocated Inventory check says nothing when no account is mapped, so it stays out of the other tests. */
const NO_ACCOUNT: Result = { available: false, reason: 'no_account_configured' }
const state: { allocated: Result; inventory: Result; cogs: Result; transit: Result; connector: 'xero' | null; connected: boolean; syncEnabled: boolean; held: boolean } = {
  allocated: NO_ACCOUNT, inventory: RAN, cogs: RAN, transit: RAN, connector: 'xero', connected: true, syncEnabled: true, held: false,
}
function reset() {
  Object.assign(state, { allocated: NO_ACCOUNT, inventory: RAN, cogs: RAN, transit: RAN, connector: 'xero', connected: true, syncEnabled: true, held: false })
}

/** A database that holds nothing. */
const emptyModel = new Proxy({}, { get: (_target, method) => async () => (method === 'findMany' || method === 'groupBy' ? [] : method === 'count' ? 0 : method === 'aggregate' ? { _sum: {} } : null) })
const emptyDb: object = new Proxy({}, {
  get: (_target, name) => (name === 'then' ? undefined : name === '$queryRaw' || name === '$queryRawUnsafe' ? async () => [] : emptyModel),
})

async function load() {
  mock.module('@/lib/db', { namedExports: { db: emptyDb } })
  const actualAccounting = await import('@/lib/accounting')
  mock.module('@/lib/accounting', {
    namedExports: {
      ...actualAccounting,
      getActiveAccountingConnectorInfo: async () => (state.connector ? { id: state.connector, name: 'Xero' } : null),
      isAccountingConnectorConnected: async () => state.connected,
      getAccountingSettingsFor: async () => ({ syncEnabled: state.syncEnabled }),
    },
  })
  const actualSeam = await import('@/lib/domain/accounting/xero-producer-seam')
  mock.module('@/lib/domain/accounting/xero-producer-seam', {
    namedExports: { ...actualSeam, xeroProducerSeamVerdict: () => ({ kind: state.held ? 'shadow' : 'legacy' }) },
  })
  mock.module('@/lib/domain/accounting/inventory-gl-reconciliation', { namedExports: { loadInventoryGlReconciliation: async () => state.inventory } })
  mock.module('@/lib/domain/accounting/cogs-gl-reconciliation', { namedExports: { loadCogsGlReconciliation: async () => state.cogs } })
  mock.module('@/lib/domain/accounting/transit-gl-reconciliation', { namedExports: { loadTransitGlReconciliation: async () => state.transit } })
  mock.module('@/lib/domain/accounting/allocated-inventory-gl-reconciliation', {
    namedExports: {
      loadAllocatedInventoryGlReconciliation: async () => state.allocated,
      loadStoredAllocatedOpenItem: async () => null,
      scanShippedOrderAllocatedResidue: async () => null,
    },
  })

  const invariants = await import('@/lib/domain/accounting/invariants')
  const cron = await import('@/lib/cron/invariant-check')
  const sentences = await import('@/lib/domain/nightly-check/ledger-not-compared')
  const words = await import('@/lib/domain/nightly-check/words')
  return { ...invariants, ...cron, ...sentences, ...words }
}

let loading: ReturnType<typeof load> | undefined
/** Loaded once, after the replacements above are in place. */
const api = () => (loading ??= load())

const report = async () => (await api()).runAccountingInvariantReport({ client: emptyDb as never })

const CASES = [
  ...INVENTORY_REASONS.map((reason) => ['inventory', reason] as const),
  ...PERIOD_REASONS.map((reason) => ['cogs', reason] as const),
  ...PERIOD_REASONS.map((reason) => ['transit', reason] as const),
]

test('every reason a comparison can give for not running is one finding that says which figure, why and what to do', async () => {
  const { LEDGER_NOT_COMPARED_CODES, ledgerNotComparedSentence, isNotCheckedCode, NOT_CHECKED_TEXT } = await api()
  const silent: string[] = []
  const fallback = ledgerNotComparedSentence(LEDGER_NOT_COMPARED_CODES.inventory, 'a reason nobody wrote')
  for (const [name, reason] of CASES) {
    reset()
    state[name] = { available: false, reason }
    const { findings, summary } = await report()
    if (findings.length === 0) { silent.push(`${name}:${reason}`); continue }
    const code = LEDGER_NOT_COMPARED_CODES[name]
    assert.deepEqual(findings, [{ severity: 'info', code, message: ledgerNotComparedSentence(code, reason), details: { reason } }])
    assert.deepEqual(summary, { total: 1, info: 1, warning: 0, critical: 0 })
    assert.ok(isNotCheckedCode(code) && NOT_CHECKED_TEXT[code], `${code} is listed as not checked`)
    assert.notEqual(findings[0].message.replace(/^.*? was not/, ''), fallback.replace(/^.*? was not/, ''), `${name}:${reason} has its own words`)
    assert.doesNotMatch(findings[0].message, /_/)
  }
  assert.deepEqual(silent, [], 'silent reasons')
})

test('nothing is said where no comparison is expected', async () => {
  const quiet: Array<[string, Partial<typeof state>]> = [
    ['no accounting connector', { connector: null }],
    ['connector not connected', { connected: false }],
    ['sync switched off', { syncEnabled: false }],
    ['Xero writes held', { held: true }],
  ]
  for (const [label, change] of quiet) {
    reset()
    Object.assign(state, { inventory: { available: false, reason: 'no_account_configured' }, cogs: { available: false, reason: 'no_gl_snapshot' }, transit: { available: false, reason: 'no_gl_snapshot' } }, change)
    assert.deepEqual((await report()).findings, [], label)
  }
})

/** The real nightly check over the real report, with its writes collected. */
async function nightly() {
  const settings = new Map<string, string>()
  const notifications: Array<{ title: string; message: string }> = []
  const tx = {
    $executeRaw: async () => 1,
    setting: {
      findUnique: async ({ where }: { where: { key: string } }) => (settings.has(where.key) ? { value: settings.get(where.key)! } : null),
      upsert: async ({ create }: { create: { key: string; value: string } }) => { settings.set(create.key, create.value) },
    },
    user: { findMany: async () => [{ id: 'admin' }] },
    notification: { create: async ({ data }: { data: { title: string; message: string } }) => { notifications.push(data) } },
  }
  const { commitWarningBaselineInTx, runScheduledInvariantCheck } = await api()
  const stored: Array<{ warnings: unknown[]; notChecked: string[]; notCheckedReasons?: Record<string, string> }> = []
  const critical: unknown[] = []
  let night = 0
  const run = () => runScheduledInvariantCheck({
    createRunId: () => 'run',
    now: () => new Date(Date.UTC(2026, 11, 29 + night++, 4)),
    runInventoryReport: async () => ({ checkedAt: '', findings: [], summary: { total: 0, info: 0, warning: 0, critical: 0 } }) as never,
    runSalesReport: async () => ({ checkedAt: '', findings: [], summary: { total: 0, info: 0, warning: 0, critical: 0 } }) as never,
    runAccountingReport: report,
    writeActivityLog: async () => undefined,
    notifyAdmins: async (params) => { critical.push(params) },
    getPreviousCriticalFindingsHash: async () => null,
    setCriticalFindingsHash: async () => undefined,
    commitWarningBaseline: (input) => commitWarningBaselineInTx(tx as never, input),
    recordLatestResult: true,
    writeLatestResult: async (result) => { stored.push(result) },
  })
  return { run, notifications, critical, stored }
}

test('the Allocated Inventory warning stays in the report, and the nightly check tells it only where a comparison is expected', async () => {
  const code = 'allocated_inventory_check_unavailable'
  const states: Array<[string, Partial<typeof state>, boolean]> = [
    ['sync on', {}, true],
    ['sync switched off', { syncEnabled: false }, false],
    ['Xero writes held', { held: true }, false],
  ]
  for (const [label, change, told] of states) {
    reset()
    Object.assign(state, { allocated: { available: false, reason: 'no_gl_snapshot' } }, change)
    const { run, notifications, stored } = await nightly()
    const result = await run()
    // What the go-live gate, the preflight and the reconciliation pack read.
    assert.deepEqual(result.reports.accounting?.findings.map((finding) => [finding.code, finding.severity]), [[code, 'warning']], label)
    assert.equal(result.summary.total.warning, 1, label)
    assert.deepEqual(stored[0].notChecked, told ? [code] : [], label)
    assert.deepEqual(stored[0].warnings, told ? [{ code, count: 1 }] : [], label)
    assert.equal(notifications.length, told ? 1 : 0, label)
  }
})

test('the nightly check notifies it once, lists it with its reason, and leaves the run passing', async () => {
  reset()
  const { run, notifications, critical, stored } = await nightly()

  state.transit = { available: false, reason: 'no_account_configured' }
  const first = await run()
  assert.equal(first.status, 'completed')
  assert.equal(first.criticalFindings.length, 0)
  assert.equal(critical.length, 0)
  assert.equal(notifications.length, 1)
  assert.equal(notifications[0].title, 'Nightly check: not compared with Xero')
  assert.equal(notifications[0].message, 'Stock in transit was not compared with Xero. No Xero account is mapped for it. Map the Stock in Transit account under Integrations → Xero, Account Mapping.')
  assert.deepEqual(stored[0].notChecked, ['transit_gl_comparison_unavailable'])
  assert.deepEqual(stored[0].notCheckedReasons, { transit_gl_comparison_unavailable: 'no_account_configured' })
  assert.deepEqual(stored[0].warnings, [], 'listed once, under what could not be checked')

  await run()
  state.transit = { available: false, reason: 'no_gl_snapshot' }
  await run()
  assert.equal(notifications.length, 1, 'the same comparison is not told again, even when its reason changes')

  state.cogs = { available: false, reason: 'no_opening_snapshot' }
  await run()
  assert.equal(notifications.length, 2, 'another comparison failing is news')
  assert.match(notifications[1].message, /^Cost of goods sold was not compared with Xero\./)

  reset()
  await run()
  assert.deepEqual(stored.at(-1)!.notChecked, [])
  assert.equal(notifications.length, 2)
})

test('Xero meant to be posting with no stored connection is listed and notified once, and no report changes', async () => {
  const { XERO_CONNECTION_MISSING_CODE: code, XERO_CONNECTION_MISSING_SENTENCE: sentence, NOT_CHECKED_TEXT } = await api()
  reset()
  // Every comparison says it could not run: with no connection none of them is expected, so only the connection is named.
  Object.assign(state, { connected: false, allocated: { available: false, reason: 'no_gl_snapshot' }, transit: { available: false, reason: 'no_gl_snapshot' } })
  const { run, notifications, critical, stored } = await nightly()
  const result = await run()
  // What the go-live gate, the preflight and the reconciliation pack read: the Allocated Inventory warning as before, and nothing of the connection.
  assert.deepEqual(result.reports.accounting?.findings.map((finding) => [finding.code, finding.severity]), [['allocated_inventory_check_unavailable', 'warning']])
  assert.deepEqual(result.summary.total, { total: 1, info: 0, warning: 1, critical: 0 })
  assert.equal(result.status, 'completed')
  assert.equal(critical.length, 0)
  assert.deepEqual(stored[0].notChecked, [code])
  assert.deepEqual(stored[0].warnings, [])
  assert.equal(NOT_CHECKED_TEXT[code], sentence)
  assert.match(sentence, /Reconnect it under Integrations → Xero/)
  assert.deepEqual(notifications.map((n) => [n.title, n.message]), [['Nightly check: Xero is not connected', sentence]])
  await run()
  assert.equal(notifications.length, 1, 'the same state is not told again')
})

test('nothing is said about the connection in any other state', async () => {
  const code = (await api()).XERO_CONNECTION_MISSING_CODE
  const states: Array<[string, Partial<typeof state>]> = [
    ['no accounting connector', { connector: null, connected: false }],
    // A failed refresh and a connection the allow-list blocks keep their stored row, so both read as connected here and keep their own alerts.
    ['a stored connection', { connected: true }],
    ['sync switched off', { connected: false, syncEnabled: false }],
    ['Xero writes held', { connected: false, held: true }],
  ]
  for (const [label, change] of states) {
    reset()
    Object.assign(state, change)
    const { run, notifications, stored } = await nightly()
    await run()
    assert.ok(!stored[0].notChecked.includes(code), label)
    assert.deepEqual(notifications, [], label)
  }
})

test('only the not-compared codes are notified at info level', async () => {
  const { countNotifiableWarnings, LEDGER_NOT_COMPARED_CODES } = await api()
  assert.deepEqual(countNotifiableWarnings([
    { severity: 'info', code: LEDGER_NOT_COMPARED_CODES.cogs },
    { severity: 'info', code: 'cogs_subledger_queued_journal_mismatch_unavailable' },
    { severity: 'info', code: 'accounting_sync_failed' },
  ]), { [LEDGER_NOT_COMPARED_CODES.cogs]: 1 })
})
