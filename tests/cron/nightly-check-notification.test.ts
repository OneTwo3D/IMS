import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { NOTIFIABLE_WARNING_CODES, REPORT_TRUNCATION_CODES, runScheduledInvariantCheck } from '@/lib/cron/invariant-check'
import type { AccountingInvariantFinding, AccountingInvariantReport } from '@/lib/domain/accounting/invariants'
import type { InventoryInvariantReport } from '@/lib/domain/inventory/invariants'
import type { RefundStatusReconciliationReport } from '@/lib/domain/sales/refund-status-reconciliation'
import { parseNightlyCheckResult, type NightlyCheckResult } from '@/lib/domain/nightly-check/result'
import { NOT_CHECKED_TEXT, PROBLEM_TEXT, WARNING_TEXT, XERO_COMPARISON_TEXT } from '@/lib/domain/nightly-check/words'

const NOW = new Date('2026-12-29T02:00:00.000Z')

function xeroFinding(code: string, ims: number, xero: number): AccountingInvariantFinding {
  return { severity: 'critical', code, message: `GL ${code}`, details: { balanceDate: '2026-12-28', subledgerValue: ims, glBalance: xero } }
}

const STOCK_VALUE = xeroFinding('inventory_gl_subledger_mismatch', 12345, 12000)
const COGS = xeroFinding('cogs_gl_subledger_mismatch', 50, 80)
const OWN_RECORDS: AccountingInvariantFinding = { severity: 'critical', code: 'accounting_sync_journal_unbalanced', message: 'Journal does not balance', details: {} }

function report<T>(findings: Array<{ severity: string }>): T {
  return {
    checkedAt: NOW.toISOString(),
    findings,
    summary: {
      total: findings.length,
      info: findings.filter((f) => f.severity === 'info').length,
      warning: findings.filter((f) => f.severity === 'warning').length,
      critical: findings.filter((f) => f.severity === 'critical').length,
    },
  } as T
}

function harness() {
  let hash: string | null = null
  const notifications: Array<{ title: string; message: string; actionUrl?: string | null }> = []
  const stored: NightlyCheckResult[] = []
  const run = (input: { accounting?: AccountingInvariantFinding[]; held?: boolean; inventoryFails?: boolean; inventory?: Array<{ severity: string }>; sales?: Array<{ severity: string }> }) => runScheduledInvariantCheck({
    createRunId: () => 'run-7c1e',
    now: () => NOW,
    runInventoryReport: async () => {
      if (input.inventoryFails) throw new Error('boom')
      return report<InventoryInvariantReport>(input.inventory ?? [])
    },
    runAccountingReport: async () => report<AccountingInvariantReport>(input.accounting ?? []),
    runSalesReport: async () => report<RefundStatusReconciliationReport>(input.sales ?? []),
    writeActivityLog: async () => undefined,
    notifyAdmins: async (params) => { notifications.push(params) },
    getPreviousCriticalFindingsHash: async () => hash,
    setCriticalFindingsHash: async (next) => { hash = next },
    commitWarningBaseline: async () => ({ applied: true, increases: [] }),
    xeroComparisonsHeld: async () => input.held === true,
    getCurrencyCode: async () => 'GBP',
    recordLatestResult: true,
    writeLatestResult: async (result) => { stored.push(result) },
  })
  return { run, notifications, stored }
}

test('not held: each Xero comparison is told with its figures, difference and date, with a link and no run id', async () => {
  const h = harness()
  await h.run({ accounting: [STOCK_VALUE, COGS] })
  assert.equal(h.notifications.length, 1)
  const [note] = h.notifications
  assert.equal(note.title, 'Nightly check found problems')
  assert.equal(note.message, 'Stock value on 28 Dec 2026: IMS £12,345.00, Xero £12,000.00. IMS is £345.00 higher. Cost of goods sold on 28 Dec 2026: IMS £50.00, Xero £80.00. IMS is £30.00 lower.')
  assert.equal(note.actionUrl, '/sync/exceptions')
  assert.doesNotMatch(note.message, /run-7c1e|_/)
  assert.deepEqual(h.stored[0].comparisons.map((c) => c.expected), [false, false])
})

test('held: Xero comparisons do not notify, night after night, stay in the list as expected, and stay critical in the result', async () => {
  const h = harness()
  const first = await h.run({ accounting: [STOCK_VALUE], held: true })
  await h.run({ accounting: [STOCK_VALUE, COGS], held: true })
  assert.equal(h.notifications.length, 0)
  assert.deepEqual(h.stored[1].comparisons.map((c) => c.expected), [true, true])
  // The readiness gate, preflight and reconciliation pack read these: unchanged.
  assert.equal(first.summary.total.critical, 1)
  assert.equal(first.criticalFindings.length, 1)
  assert.equal(first.reports.accounting?.findings[0].severity, 'critical')
})

test('mixed while held: the finding that does not compare with Xero still notifies', async () => {
  const h = harness()
  await h.run({ accounting: [STOCK_VALUE, OWN_RECORDS], held: true })
  assert.equal(h.notifications.length, 1)
  assert.equal(h.notifications[0].message, 'A journal for the accounts does not balance (1). Differences with Xero are also listed; they are expected for now.')
  assert.equal(h.stored[0].problemCount, 1)
})

test('the hold ending turns the same comparison into an alert with nobody doing anything', async () => {
  const h = harness()
  await h.run({ accounting: [STOCK_VALUE], held: true })
  await h.run({ accounting: [STOCK_VALUE], held: false })
  await h.run({ accounting: [STOCK_VALUE], held: false })
  assert.equal(h.notifications.length, 1, 'alerted when the hold ends, not again while nothing changes')
  assert.match(h.notifications[0].message, /^Stock value on 28 Dec 2026/)
})

test('a check that could not run is told and listed, never treated as fine', async () => {
  const h = harness()
  await h.run({ inventoryFails: true })
  assert.equal(h.notifications.length, 1)
  assert.equal(h.notifications[0].title, 'Nightly check did not finish')
  assert.equal(h.notifications[0].message, 'Not checked, so not confirmed as fine: stock.')
  assert.deepEqual(h.stored[0].failed, ['inventory'])
  await h.run({ inventoryFails: true })
  assert.equal(h.notifications.length, 1, 'the same failure is not repeated')
  await h.run({})
  await h.run({ inventoryFails: true })
  assert.equal(h.notifications.length, 2, 'failing again after a good night is news')
})

test('a single check that could not run is kept for the list', async () => {
  const h = harness()
  await h.run({ accounting: [{ severity: 'warning', code: 'allocated_inventory_check_failed', message: 'x', details: {} }] })
  assert.deepEqual(h.stored[0].notChecked, ['allocated_inventory_check_failed'])
  assert.deepEqual(parseNightlyCheckResult(JSON.stringify(h.stored[0])), h.stored[0])
  assert.equal(parseNightlyCheckResult('{'), null)
})

test('a check that stopped at its row limit is listed as not checked, in plain words', async () => {
  const h = harness()
  const capped = (code: string) => ({ severity: 'warning', code, message: 'x', details: {} })
  await h.run({ sales: [capped('refund_status_reconciliation_row_cap_reached')], inventory: [capped('invariant_report_truncated')] })
  assert.deepEqual([...h.stored[0].notChecked].sort(), [...REPORT_TRUNCATION_CODES].sort())
  for (const code of REPORT_TRUNCATION_CODES) assert.ok(NOT_CHECKED_TEXT[code], `${code} has a plain text`)
})

test('only the cron route stores the result for the list', async () => {
  assert.match(readFileSync('app/api/cron/invariant-check/route.ts', 'utf8'), /recordLatestResult: true/)
  for (const file of ['lib/cron/invariant-check-preflight.ts', 'scripts/reconciliation-pack.ts']) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /recordLatestResult/)
  }
})

test('every finding code that can be critical, and every notified warning, has a plain sentence', () => {
  const codes = new Set<string>()
  for (const file of ['lib/domain/accounting/invariants.ts', 'lib/domain/inventory/invariants.ts', 'lib/domain/sales/refund-status-reconciliation.ts']) {
    const source = readFileSync(file, 'utf8')
    for (const match of source.matchAll(/severity: (?:'critical'|[^,\n]*\? [^,\n]*critical[^,\n]*),?\s*code: '([a-z0-9_]+)'/g)) codes.add(match[1])
    for (const match of source.matchAll(/'critical'::text AS severity,\s*'([a-z0-9_]+)'::text AS code/g)) codes.add(match[1])
  }
  assert.ok(codes.size >= 30, `the scan must find the codes (found ${codes.size})`)
  assert.deepEqual([...codes].filter((code) => !PROBLEM_TEXT[code] && !XERO_COMPARISON_TEXT[code]), [])
  assert.deepEqual(NOTIFIABLE_WARNING_CODES.filter((code) => !WARNING_TEXT[code]), [])
})
