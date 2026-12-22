import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import type { StepResult, TeardownResult } from '@/lib/ops/first-install-rehearsal'
import {
  ABANDONED_STATUSES,
  DECIDED_IMPORT_STATUSES,
  REHEARSAL_NOT_PROVEN_STATEMENT,
  REHEARSAL_STAMP_STATEMENT,
  WOO_IMPORT_EXIT,
  WOO_IMPORT_EXIT_MEANING,
  WOO_STEP_CATALOGUE,
  assessIdempotency,
  assessLanding,
  assessStillShort,
  assessDeploymentStatuses,
  DEPLOYMENT_STATUSES_NOT_CHECKED_REASON,
  NOT_EXPECTED_TO_ALLOCATE_LABEL,
  assessNoStampAfterRehearsal,
  assessPassComplete,
  assessR4,
  assessR9,
  assessReadOnly,
  assessRealStamp,
  assessStatusSelection,
  wooImportExitCode,
  type ImportedOrderFact,
  type PassFacts,
  type StoreOrderFact,
  assessInvoicesAndTaxRates,
  parseTaxMap,
  taxMapFindings,
  HELD_INVOICE_ACTIONS,
  SUBSTITUTED_TAX_ACTIONS,
  INVOICE_AWAITING_NUMBER_ACTION,
  STORE_CREDIT_NOT_RELEASABLE_GATE,
} from '@/lib/ops/woo-import-rehearsal'
import { parseWooVatSettings } from '@/lib/ops/woo-vat-settings'

const REPO = process.cwd()

// ---------------------------------------------------------------------------------------------
// The shared fixtures of this file: a store of four orders and what IMS holds for them.
// ---------------------------------------------------------------------------------------------

const store = (): StoreOrderFact[] => [
  { id: 1, status: 'processing', currency: 'GBP', total: '60.00', fxPerGbp: 1, expectation: 'imports' },
  { id: 2, status: 'on-hold', currency: 'EUR', total: '75.00', fxPerGbp: 1.25, expectation: 'imports' },
  { id: 3, status: 'processing', currency: 'USD', total: '26.00', fxPerGbp: 1.3, expectation: 'imports' },
  { id: 9, status: 'cancelled', currency: 'GBP', total: '12.00', fxPerGbp: 1, expectation: 'abandoned-by-status' },
]

const imported = (over: Partial<ImportedOrderFact> & { externalOrderId: number }): ImportedOrderFact => ({
  salesOrderId: `so-${over.externalOrderId}`,
  status: 'PROCESSING',
  currency: 'GBP',
  totalForeign: 60,
  totalBase: 60,
  subtotalForeign: 45,
  taxForeign: 9,
  shippingForeign: 6,
  orderLevelDiscountForeign: 0,
  lineTotalForeignSum: 45,
  lineCount: 1,
  linesWithoutProduct: 0,
  hasCustomer: true,
  ...over,
})

const goodImported = (): ImportedOrderFact[] => [
  imported({ externalOrderId: 1 }),
  // USD 26.00 at 1.30 per GBP is GBP 20.00; parts: 20 + 4 + 2 = 26 at the order's own scale
  imported({ externalOrderId: 3, currency: 'USD', totalForeign: 26, totalBase: 20, subtotalForeign: 19.5, taxForeign: 4, shippingForeign: 2.5, lineTotalForeignSum: 19.5 }),
  // EUR 75.00 at 1.25 per GBP is GBP 60.00; parts: 56.25 + 11.25 + 7.5 - 0 = 75
  imported({ externalOrderId: 2, currency: 'EUR', totalForeign: 75, totalBase: 60, subtotalForeign: 56.25, taxForeign: 11.25, shippingForeign: 7.5, lineTotalForeignSum: 56.25 }),
]

const retry = new Set([3])
const sortedImported = (xs: ImportedOrderFact[]) => xs.sort((a, b) => a.externalOrderId - b.externalOrderId)
const run = (over: Partial<Parameters<typeof assessR9>[0]> = {}) =>
  assessR9({ store: store(), imported: goodImported(), selectedStatuses: ['processing', 'on-hold', 'pending'], retryRecorded: retry, ...over })

// ---------------------------------------------------------------------------------------------
// R9
// ---------------------------------------------------------------------------------------------

test('R9: the control passes, and the precondition it examined is printed', () => {
  const result = run()
  console.log(`precondition: expected=${result.expectedCount} imported=${result.importedCount} missing=${result.missing.length} rows=${result.rows.length}`)
  assert.equal(result.assessment.ok, true, result.assessment.failures.join('; '))
  assert.equal(result.expectedCount, 3, 'three orders sit in the selected statuses')
  assert.equal(result.importedCount, 3)
})

test('R9 COUNT is exact: one order missing from IMS is RED and is named', () => {
  const result = run({ imported: goodImported().filter((o) => o.externalOrderId !== 2) })
  assert.equal(result.assessment.ok, false)
  assert.deepEqual(result.missing, [2])
  assert.match(result.assessment.failures.join(' '), /not in IMS: 2/)
})

// FAILING-FIRST for the review finding: a selected order missing from IMS must fail R9 EVEN WHEN a durable retry row exists.
// MUTATION: exclude the order from `selected`/`missing` again (the old known-bad carve-out) and the isolating arm below goes green.
test('R9 COUNT (isolating): a selected order that is missing is RED even though a durable retry row exists for it; the retry row is a separate recovery fact', () => {
  const imported3missing = goodImported().filter((o) => o.externalOrderId !== 3)
  const withRetry = run({ imported: imported3missing, retryRecorded: new Set([3]) })
  const withoutRetry = run({ imported: imported3missing, retryRecorded: new Set() })
  console.log(`precondition: missing=${JSON.stringify(withRetry.missing)} withRetryRow=${JSON.stringify(withRetry.missingWithRetryRow)} withoutRetryRow=${JSON.stringify(withoutRetry.missingWithoutRetryRow)}`)
  assert.equal(withRetry.assessment.ok, false, 'a retry row does not satisfy the count')
  assert.deepEqual(withRetry.missingWithRetryRow, [3])
  assert.deepEqual(withRetry.missingWithoutRetryRow, [])
  assert.match(withRetry.assessment.failures.join(' '), /not in IMS: 3 \(durable retry row recorded for 1, none for 0/)
  assert.equal(withRetry.rows.find((r) => r.externalOrderId === 3)!.retryRecorded, true)
  assert.match(withRetry.rows.find((r) => r.externalOrderId === 3)!.reason ?? '', /MISSING from IMS; recovery fact: a durable retry row is recorded/)
  assert.equal(withoutRetry.assessment.ok, false)
  assert.deepEqual(withoutRetry.missingWithoutRetryRow, [3])
})

test('R9 VALUE: the tolerance is a boundary, per order, in the order currency AND in GBP AND between the order\'s parts', () => {
  const at = (over: Partial<ImportedOrderFact>) => run({ imported: sortedImported([imported({ externalOrderId: 1, ...over }), ...goodImported().filter((o) => o.externalOrderId !== 1)]) })
  assert.equal(at({ totalForeign: 60.01, taxForeign: 9.01 }).assessment.ok, true, 'exactly one hundredth out (and consistent parts) is ON the boundary and inside the tolerance')
  assert.equal(at({ totalForeign: 60.01 }).assessment.ok, true, 'one hundredth out with parts one hundredth out of step is also on the boundary')
  assert.equal(at({ totalForeign: 60.02, taxForeign: 9.02 }).assessment.ok, false, 'two hundredths is outside it')
  assert.equal(at({ totalBase: 60.02 }).assessment.ok, false, 'the GBP side is judged on its own')
  assert.equal(at({ taxForeign: 9.05 }).assessment.ok, false, 'the order\'s parts must add up to its total even when the stated total matches')
  assert.deepEqual(at({ totalBase: 60.02 }).overTolerance, [1])
})

test('R9 VALUE: widening the tolerance is what lets a wrong total through (the tolerance is live)', () => {
  const wrong = [imported({ externalOrderId: 1, totalForeign: 61, totalBase: 61, taxForeign: 10 }), ...goodImported().filter((o) => o.externalOrderId !== 1)]
  assert.equal(run({ imported: wrong }).assessment.ok, false)
  assert.equal(run({ imported: wrong, tolerance: 5 }).assessment.ok, true, 'with a tolerance of 5 the same wrong total passes: this is the arm the mutation of R9_VALUE_TOLERANCE turns red')
})

test('R9: an order outside the selected statuses that IMS holds, and an empty store, are each RED', () => {
  assert.match(run({ imported: [...goodImported(), imported({ externalOrderId: 9 })] }).assessment.failures.join(' '), /outside the selected statuses are in IMS: 9/)
  assert.match(run({ store: [], imported: [] }).assessment.failures.join(' '), /proves nothing/)
})

test('R9: the status an order was abandoned for is the reason printed, and an abandoned order has no retry expectation', () => {
  const row = run().rows.find((r) => r.externalOrderId === 9)!
  assert.equal(row.outcome, 'not-imported')
  assert.match(row.reason ?? '', /status cancelled is not selected/)
  assert.equal(row.retryRecorded, null)
})

// ---------------------------------------------------------------------------------------------
// R4
// ---------------------------------------------------------------------------------------------

test('R4: reserved equals allocated within 0.0001; a mismatch, no rows, or nothing reserved is RED', () => {
  const rows = [
    { productId: 'a', sku: 'A', warehouseId: 'w', reservedQty: 5, allocationSum: 5 },
    { productId: 'b', sku: 'B', warehouseId: 'w', reservedQty: 3, allocationSum: 3.00005 },
  ]
  const ok = assessR4(rows)
  console.log(`precondition: rows=${ok.rowsChecked} withReservations=${ok.rowsWithReservations}`)
  assert.equal(ok.assessment.ok, true)
  assert.equal(assessR4([{ ...rows[0]!, allocationSum: 4.9 }, rows[1]!]).assessment.ok, false)
  assert.equal(assessR4([rows[0]!, { ...rows[1]!, allocationSum: 3.0002 }]).assessment.ok, false, 'just outside the tolerance')
  assert.equal(assessR4([]).assessment.ok, false)
  assert.equal(assessR4([{ productId: 'a', sku: 'A', warehouseId: 'w', reservedQty: 0, allocationSum: 0 }]).assessment.ok, false, 'examining nothing is not a pass')
})

// ---------------------------------------------------------------------------------------------
// Read-only proof
// ---------------------------------------------------------------------------------------------

const get = (path: string, over: Partial<{ method: string; modelled: boolean; authenticated: boolean }> = {}) => ({ method: 'GET', path, modelled: true, status: 200, authenticated: true, ...over })
const noRefusals = { woocommerce: 0, mintsoft: 0, xero: 0 }

test('READ-ONLY: GET-only traffic with no refusals passes, and the routes are tallied', () => {
  const result = assessReadOnly({ requests: [get('/wp-json/wc/v3/orders'), get('/wp-json/wc/v3/orders'), get('/wp-json/wc/v3/orders/12/refunds')], holdRefusals: noRefusals })
  console.log(`precondition: ${result.totalRequests} requests ${JSON.stringify(result.byRoute)}`)
  assert.equal(result.assessment.ok, true)
  assert.deepEqual(result.byRoute, { 'GET /wp-json/wc/v3/orders': 2, 'GET /wp-json/wc/v3/orders/{id}/refunds': 1 })
})

test('READ-ONLY: a POST, PUT, DELETE or PATCH is RED (each method, on its own)', () => {
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
    const result = assessReadOnly({ requests: [get('/wp-json/wc/v3/orders'), get('/wp-json/wc/v3/webhooks', { method })], holdRefusals: noRefusals })
    assert.equal(result.assessment.ok, false, method)
    assert.equal(result.nonGet.length, 1)
    assert.match(result.assessment.failures.join(' '), new RegExp(`${method} /wp-json/wc/v3/webhooks`))
  }
})

test('READ-ONLY: HEAD is a read; no traffic at all, an unmodelled route, a missing credential, and a hold refusal are each RED', () => {
  assert.equal(assessReadOnly({ requests: [get('/wp-json/wc/v3/orders', { method: 'HEAD' })], holdRefusals: noRefusals }).assessment.ok, true)
  assert.equal(assessReadOnly({ requests: [], holdRefusals: noRefusals }).assessment.ok, false, 'a store that saw nothing proves nothing')
  assert.equal(assessReadOnly({ requests: [get('/wp-json/wc/v3/products', { modelled: false })], holdRefusals: noRefusals }).assessment.ok, false)
  assert.equal(assessReadOnly({ requests: [get('/wp-json/wc/v3/orders', { authenticated: false })], holdRefusals: noRefusals }).assessment.ok, false)
  assert.equal(assessReadOnly({ requests: [get('/wp-json/wc/v3/orders')], holdRefusals: { ...noRefusals, woocommerce: 2 } }).assessment.ok, false, 'a refused write is a write attempt')
  assert.equal(assessReadOnly({ requests: [get('/wp-json/wc/v3/orders')], holdRefusals: { ...noRefusals, xero: null } }).assessment.ok, false, 'an unreadable refusal count is not zero')
})

// ---------------------------------------------------------------------------------------------
// Stamp
// ---------------------------------------------------------------------------------------------

const none = { completed: null, cursor: null }

test('STAMP: a rehearsal that left both keys absent passes; either key written, the flag set, or an already-stamped start is RED', () => {
  assert.equal(assessNoStampAfterRehearsal({ before: none, after: none, stampedFlag: false }).ok, true)
  assert.equal(assessNoStampAfterRehearsal({ before: none, after: { completed: 'true', cursor: null }, stampedFlag: false }).ok, false)
  assert.equal(assessNoStampAfterRehearsal({ before: none, after: { completed: null, cursor: '2026-10-08T00:00:00Z' }, stampedFlag: false }).ok, false)
  assert.equal(assessNoStampAfterRehearsal({ before: none, after: none, stampedFlag: true }).ok, false)
  assert.equal(assessNoStampAfterRehearsal({ before: { completed: 'true', cursor: null }, after: { completed: 'true', cursor: null }, stampedFlag: false }).ok, false, 'a stamp that was already there cannot show the pass wrote none')
})

test('STAMP: a real pass must end complete, report the stamp, and leave "true" and a timestamp', () => {
  const good = { before: none, after: { completed: 'true', cursor: '2026-10-08T13:00:00.000Z' }, stampedFlag: true, outcome: 'complete' }
  assert.equal(assessRealStamp(good).ok, true)
  assert.equal(assessRealStamp({ ...good, outcome: 'failed' }).ok, false)
  assert.equal(assessRealStamp({ ...good, after: { completed: 'true', cursor: null } }).ok, false)
  assert.equal(assessRealStamp({ ...good, after: { completed: 'yes', cursor: good.after.cursor } }).ok, false)
  assert.equal(assessRealStamp({ ...good, stampedFlag: false }).ok, false)
})

// ---------------------------------------------------------------------------------------------
// Pass, idempotency, statuses, landing
// ---------------------------------------------------------------------------------------------

const pass = (over: Partial<PassFacts> = {}): PassFacts => ({ outcome: 'complete', imported: 125, skipped: 0, errors: [], unrecordedRefusals: 0, statuses: ['on-hold', 'pending', 'processing'], ...over })

test('PASS: complete with no error passes; a failed pass, an unrecorded refusal, or ANY per-order error is RED', () => {
  assert.equal(assessPassComplete(pass()).ok, true)
  assert.equal(assessPassComplete(pass({ errors: ['Order #5010: Missing GBP FX rate'] })).ok, false, 'an order that did not import is not a pass, declared or not')
  assert.equal(assessPassComplete(pass({ outcome: 'failed' })).ok, false)
  assert.equal(assessPassComplete(pass({ unrecordedRefusals: 1 })).ok, false)
})

test('IDEMPOTENCY: a second pass that imports nothing and creates nothing passes; each deviation is RED', () => {
  const base = { first: pass(), second: pass({ imported: 0, skipped: 125 }), ordersAfterFirst: 125, ordersAfterSecond: 125, linesAfterFirst: 140, linesAfterSecond: 140 }
  assert.equal(assessIdempotency(base).ok, true)
  assert.equal(assessIdempotency({ ...base, second: pass({ imported: 3, skipped: 122 }) }).ok, false, 'a second pass that imports')
  assert.equal(assessIdempotency({ ...base, ordersAfterSecond: 126 }).ok, false, 'an order created')
  assert.equal(assessIdempotency({ ...base, linesAfterSecond: 141 }).ok, false, 'a line created')
  assert.equal(assessIdempotency({ ...base, first: pass({ imported: 0 }) }).ok, false, 'nothing to be idempotent about')
  assert.equal(assessIdempotency({ ...base, second: pass({ imported: 0, skipped: 10 }) }).ok, false, 'the second pass did not skip what the first imported')
})

test('STATUS SELECTION: exactly the owner decision passes; a missing, extra or abandoned status is RED', () => {
  assert.equal(assessStatusSelection(['processing', 'pending', 'on-hold']).ok, true)
  assert.equal(assessStatusSelection(['processing']).ok, false, 'the default selection is processing alone')
  assert.equal(assessStatusSelection(['processing', 'pending', 'on-hold', 'completed']).ok, false)
  for (const abandoned of ABANDONED_STATUSES) assert.equal(assessStatusSelection([...DECIDED_IMPORT_STATUSES, abandoned]).ok, false, abandoned)
})

test('LANDING (OD-4): eligible orders allocated by the mechanisms pass; stock alone allocating, a stuck eligible order, or nothing waiting is RED; an ON_HOLD order is reported, not failed', () => {
  const facts = {
    beforeLanding: ['10', '11', '12'],
    afterLandingBeforeTrigger: ['10', '11', '12'],
    afterBackorderAllocator: ['12'],
    afterSweep: ['12'],
    statusByOrder: { '10': 'PROCESSING', '11': 'ALLOCATED', '12': 'ON_HOLD' },
  }
  const ok = assessLanding(facts)
  console.log(`precondition: waiting=${facts.beforeLanding.length} pickedUp=${ok.pickedUp.length} notPickedUp=${JSON.stringify(ok.notPickedUp)}`)
  assert.equal(ok.assessment.ok, true, ok.assessment.failures.join('; '))
  assert.deepEqual(ok.pickedUp, ['10', '11'])
  assert.deepEqual(ok.notPickedUp, [{ orderNumber: '12', imsStatus: 'ON_HOLD' }])

  assert.equal(assessLanding({ ...facts, afterSweep: ['10', '12'] }).assessment.ok, false, 'an eligible order still waiting')
  assert.equal(assessLanding({ ...facts, afterLandingBeforeTrigger: ['11', '12'] }).assessment.ok, false, 'stock alone allocated order 10: the later stages would prove nothing')
  assert.equal(assessLanding({ ...facts, beforeLanding: ['12'], afterLandingBeforeTrigger: ['12'], afterBackorderAllocator: ['12'], afterSweep: ['12'] }).assessment.ok, false, 'no eligible order waited: nothing was proved')
})

// FAILING-FIRST for the review finding: the landing step must not let a short order of an allocating status hide.
// MUTATION: drop the `expectedToAllocateStillShort` failure in assessStillShort and the first assertion below goes green.
test('STILL SHORT AFTER LANDING: a PROCESSING/ALLOCATED order still short is RED; ON_HOLD and PENDING_PAYMENT are listed under their own named group, not failed and not hidden; an unclassified status is RED', () => {
  const row = (externalOrderId: number, imsStatus: string) => ({ externalOrderId, orderNumber: String(externalOrderId), imsStatus, shortLines: 1, shortQty: 2 })
  const clean = assessStillShort({ ordersExamined: 126, short: [row(5003, 'ON_HOLD'), row(5015, 'PENDING_PAYMENT')] })
  console.log(`precondition: examined=${clean.ordersExamined} notExpected=${clean.notExpectedToAllocate.map((r) => `${r.externalOrderId}:${r.imsStatus}`)} label="${NOT_EXPECTED_TO_ALLOCATE_LABEL}"`)
  assert.equal(clean.assessment.ok, true, clean.assessment.failures.join('; '))
  assert.deepEqual(clean.notExpectedToAllocate.map((r) => r.imsStatus), ['ON_HOLD', 'PENDING_PAYMENT'])
  assert.match(NOT_EXPECTED_TO_ALLOCATE_LABEL, /not expected to allocate \(o3d-zjsb5\.36\)/)
  for (const status of ['PROCESSING', 'ALLOCATED']) {
    const bad = assessStillShort({ ordersExamined: 126, short: [row(7090, status), row(5003, 'ON_HOLD')] })
    assert.equal(bad.assessment.ok, false, status)
    assert.match(bad.assessment.failures.join(' '), new RegExp(`7090 \\(${status}\\)`))
  }
  assert.equal(assessStillShort({ ordersExamined: 126, short: [row(1, 'PICKING')] }).assessment.ok, false, 'a status nobody classified')
  assert.equal(assessStillShort({ ordersExamined: 0, short: [] }).assessment.ok, false, 'examining nothing proves nothing')
  assert.equal(assessStillShort({ ordersExamined: 126, short: [] }).assessment.ok, true)
})

const parseStatuses = (raw: string | null | undefined): string[] => {
  if (raw === null || raw === undefined || raw.trim() === '') return ['processing']
  return JSON.parse(raw) as string[]
}

test('DEPLOYMENT STATUSES: the actual setting is judged against the decision; an absent row is the default (processing only) and FAILS; not reading it is NOT a pass', () => {
  assert.equal(assessDeploymentStatuses(JSON.stringify(['processing', 'pending', 'on-hold']), parseStatuses).state, 'passed')
  const absent = assessDeploymentStatuses(null, parseStatuses)
  console.log(`precondition: absent row resolves to [${absent.resolved}] state=${absent.state}`)
  assert.equal(absent.state, 'failed')
  assert.deepEqual(absent.resolved, ['processing'])
  assert.match(absent.reason, /no wc_sync_order_statuses row exists, so the default applies/)
  assert.equal(assessDeploymentStatuses(JSON.stringify(['processing']), parseStatuses).state, 'failed')
  assert.equal(assessDeploymentStatuses(JSON.stringify(['processing', 'pending', 'on-hold', 'completed']), parseStatuses).state, 'failed')
  assert.match(DEPLOYMENT_STATUSES_NOT_CHECKED_REASON, /^NOT CHECKED: a fresh install defaults to "processing" only/)
  assert.doesNotMatch(DEPLOYMENT_STATUSES_NOT_CHECKED_REASON, /\bPASS/i)
})

// ---------------------------------------------------------------------------------------------
// Verdict and exit codes
// ---------------------------------------------------------------------------------------------

const step = (over: Partial<StepResult>): StepResult => ({ id: 'seed', item: 0, title: 't', required: true, status: 'passed', detail: {}, durationMs: 1, ...over })
const clean: TeardownResult = { clusterStopped: true, postmasterPid: 1, envFileShredded: true, rootRemoved: true, orphanPids: [], errors: [] }

test('VERDICT: green only when every required step passed and the teardown is clean; teardown trouble outranks red', () => {
  assert.equal(wooImportExitCode([step({})], clean), WOO_IMPORT_EXIT.OK)
  assert.equal(wooImportExitCode([step({ status: 'failed' })], clean), WOO_IMPORT_EXIT.RED)
  assert.equal(wooImportExitCode([step({ status: 'skipped' })], clean), WOO_IMPORT_EXIT.RED)
  assert.equal(wooImportExitCode([step({})], clean, 'SIGTERM'), WOO_IMPORT_EXIT.RED)
  assert.equal(wooImportExitCode([step({ status: 'failed' })], { ...clean, envFileShredded: false }), WOO_IMPORT_EXIT.TEARDOWN_INCOMPLETE)
})

test('the step catalogue lists every step once, prerequisites first, in the order the script runs them', () => {
  const ids = WOO_STEP_CATALOGUE.map((s) => s.id)
  assert.equal(new Set(ids).size, ids.length)
  assert.deepEqual(ids.slice(0, 3), ['migrate-deploy', 'seed', 'prepare'])
  assert.ok(ids.indexOf('rehearsal-import') < ids.indexOf('status-selection'), 'the status list is read from the pass')
  assert.ok(ids.indexOf('idempotent-second-pass') < ids.indexOf('real-pass-stamps'), 'the real pass runs after the rehearsal passes')
  assert.equal(ids.at(-1), 'invariant-preflight')
})

// ---------------------------------------------------------------------------------------------
// Docs: single-sourced operator text and the one exit-code table
// ---------------------------------------------------------------------------------------------

const docs = readFileSync(join(REPO, 'docs/installation.md'), 'utf8')
const section = (() => {
  const start = docs.indexOf('## WooCommerce initial-import rehearsal')
  assert.notEqual(start, -1, 'docs/installation.md must have the "WooCommerce initial-import rehearsal" section')
  const next = docs.indexOf('\n## ', start + 5)
  return docs.slice(start, next === -1 ? undefined : next)
})()

test('the exit-code table in docs/installation.md is exactly WOO_IMPORT_EXIT (universal, both directions)', () => {
  const start = section.indexOf('### Exit codes')
  assert.notEqual(start, -1)
  const rest = section.slice(start + 5)
  const end = rest.indexOf('\n#')
  const table = rest.slice(0, end === -1 ? undefined : end)
  const rows = [...table.matchAll(/^\| (\d+) \| ([^|]+) \|$/gm)].map((m) => [Number(m[1]), m[2]!.trim()] as const)
  console.log(`precondition: ${rows.length} table rows parsed`)
  assert.equal(rows.length, Object.keys(WOO_IMPORT_EXIT_MEANING).length)
  for (const [code, meaning] of rows) assert.equal(meaning, (WOO_IMPORT_EXIT_MEANING as Record<number, string>)[code], `exit ${code}`)
  for (const [code, meaning] of Object.entries(WOO_IMPORT_EXIT_MEANING)) assert.ok(rows.some(([c, m]) => c === Number(code) && m === meaning), `exit ${code} is documented`)
})

test('the docs carry the stamp and not-proven statements verbatim from the module, and never say a rehearsal writes the stamp', () => {
  assert.ok(section.includes(REHEARSAL_STAMP_STATEMENT), 'stamp statement verbatim')
  assert.ok(section.includes(REHEARSAL_NOT_PROVEN_STATEMENT), 'not-proven statement verbatim')
  // Universal absence: no sentence in the section claims a rehearsal stamps or moves the cursor.
  const claims = section.split(/(?<=[.!?])\s+/).filter((sentence) => /rehearsal (pass )?(writes|sets|stamps|moves)\b/i.test(sentence) && !/never|not|neither/i.test(sentence))
  console.log(`absence check: ${section.split(/(?<=[.!?])\s+/).length} sentences scanned, ${claims.length} offending`)
  assert.deepEqual(claims, [])
})

test('the docs name the npm script and every step title in the catalogue', () => {
  assert.ok(section.includes('npm run rehearse:woo-import'))
  const missing = WOO_STEP_CATALOGUE.filter((s) => !section.includes(s.title)).map((s) => s.id)
  assert.deepEqual(missing, [])
})

test('the package.json script exists and points at the script', () => {
  const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as { scripts: Record<string, string> }
  assert.equal(pkg.scripts['rehearse:woo-import'], 'tsx scripts/rehearse-woo-import.ts')
})

test('invoices and tax rates: a held invoice or a substituted rate is RED unless a fixture declares that very one', () => {
  const log = (action: string, externalOrderId: number | null, externalTaxRateId: number | null = null) => ({ action, externalOrderId, externalTaxRateId })
  const ok = (logs: ReturnType<typeof log>[], extra: object = {}) => assessInvoicesAndTaxRates({ logs, ordersExamined: 3, ...extra }).assessment
  assert.equal(ok([]).ok, true)
  for (const action of HELD_INVOICE_ACTIONS) assert.match(ok([log(action, 7)]).failures[0] ?? '', /invoice held or not queued .*order\(s\) 7/, action)
  for (const action of SUBSTITUTED_TAX_ACTIONS) assert.match(ok([log(action, null, 99)]).failures[0] ?? '', /tax rate substituted .*rate id\(s\) 99/, action)
  const declared = { expectedHolds: new Set(['wc_invoice_tax_does_not_reconcile:7']), expectedUnmappedRateIds: new Set([99]) }
  assert.equal(ok([log('wc_invoice_tax_does_not_reconcile', 7), log('wc_tax_rate_unmapped', null, 99)], declared).ok, true)
  assert.equal(ok([log('wc_invoice_tax_does_not_reconcile', 8)], declared).ok, false, 'another order is not excused')
  assert.equal(ok([log('wc_invoice_eu_vat_treatment_refused', 7)], declared).ok, false, 'another kind of hold is not excused')
  assert.equal(ok([log('wc_tax_rate_unmapped', null, 112)], declared).ok, false, 'another rate is not excused')
  assert.equal(ok([log('wc_tax_rate_unresolvable', null, 99)], declared).ok, false, 'a line recorded at 0% is never excused')
  const waiting = assessInvoicesAndTaxRates({ logs: [log(INVOICE_AWAITING_NUMBER_ACTION, 7)], ordersExamined: 3 })
  assert.equal(waiting.assessment.ok, true)
  assert.deepEqual(waiting.awaitingNumber, [7])
  assert.equal(assessInvoicesAndTaxRates({ logs: [], ordersExamined: 0 }).assessment.ok, false)
})

test('parseTaxMap takes only rate ids the recording holds, with a name and nothing unknown', () => {
  const rates = [{ id: 182, name: 'Taxes & Duties', country: '', rate: '0.0000', class: 'standard' }]
  assert.deepEqual(parseTaxMap({ 182: { name: 'Duty', ratePct: 0 } }, rates), [{ externalTaxRateId: '182', imsRateName: 'Duty', ratePct: 0, externalName: 'Taxes & Duties', externalCountry: null, externalRatePct: '0.0000', externalClass: 'standard' }])
  assert.throws(() => parseTaxMap({ 7: { name: 'x' } }, rates), /does not hold/)
  assert.throws(() => parseTaxMap({ 182: {} }, rates), /needs a "name"/)
  assert.throws(() => parseTaxMap({ 182: { name: 'x', rate: 1 } }, rates), /unknown key/)
  assert.throws(() => parseTaxMap({ 182: { name: 'x', ratePct: '20' } }, rates), /ratePct/)
  assert.throws(() => parseTaxMap([], rates), /must be an object/)
})

test('invoices and tax rates: a store-credit order without an invoice number is held for good, never reported as releasing itself', () => {
  const log = (action: string, externalOrderId: number) => ({ action, externalOrderId, externalTaxRateId: null })
  const waiting = (id: number) => log(INVOICE_AWAITING_NUMBER_ACTION, id)
  // Settlement on (the exceptions row) and settlement off (only the withheld log): neither invoice is ever released.
  for (const marker of [STORE_CREDIT_NOT_RELEASABLE_GATE, 'wc_store_credit_invoice_withheld']) {
    const result = assessInvoicesAndTaxRates({ logs: [waiting(7), log(marker, 7), waiting(8)], ordersExamined: 2 })
    assert.equal(result.assessment.ok, false, marker)
    assert.match(result.assessment.failures.join('; '), /held for good.*order\(s\) 7\. BEFORE acting on this: check whether.*IMS will NOT release.*by hand/, marker)
    assert.deepEqual(result.notReleasable, [7])
    assert.deepEqual(result.heldOrders, [7])
    assert.deepEqual(result.awaitingNumber, [8], 'only the order without store credit releases on its own')
  }
})

const TAX_FIELD_RATES = [{ id: 220, name: 'DE VAT', country: 'DE', rate: '19.0000', class: 'standard' }, { id: 300, name: 'Reverse charge', country: 'GB', rate: '0.0000', class: 'zero-rate' }]
const SCHEME_ENTRY = { name: 'DE IOSS', ratePct: 19, accountingTaxType: 'TAX019', reportingCategory: 'IOSS', schemePostingTaxType: 'TAX131', reverseCharge: false }

test('parseTaxMap carries the scheme and reverse-charge fields, keeping "none" (null) apart from "not said"', () => {
  const [scheme, rc] = parseTaxMap({ 220: SCHEME_ENTRY, 300: { name: 'RC', reverseCharge: true, reportingCategory: null } }, TAX_FIELD_RATES)
  assert.equal(scheme!.reportingCategory, 'IOSS')
  assert.equal(scheme!.schemePostingTaxType, 'TAX131')
  assert.equal(scheme!.reverseCharge, false)
  assert.equal(rc!.reverseCharge, true)
  assert.equal(rc!.reportingCategory, null)
  assert.equal('schemePostingTaxType' in rc!, false)
})

test('parseTaxMap refuses an unknown or contradictory tax field instead of defaulting it', () => {
  const refuses = (patch: Record<string, unknown>, message: RegExp) => assert.throws(() => parseTaxMap({ 220: { ...SCHEME_ENTRY, ...patch } }, TAX_FIELD_RATES), message)
  refuses({ reportingCategory: 'ioss' }, /unknown "reportingCategory" "ioss"; use one of DOMESTIC, /)
  refuses({ reportingCategory: 'MOSS' }, /unknown "reportingCategory"/)
  refuses({ schemePostingTaxType: 'NONE' }, /"schemePostingTaxType"/)
  refuses({ schemePostingTaxType: 'TAX 131' }, /"schemePostingTaxType"/)
  refuses({ reverseCharge: 'yes' }, /"reverseCharge" that is not true or false/)
  refuses({ schemePostingTaxType: null }, /needs a "schemePostingTaxType"/)
  refuses({ reportingCategory: 'OSS' }, /needs a "reportingCategory" of IOSS or VOEC/)
  refuses({ reportingCategory: undefined }, /needs a "reportingCategory"/)
  refuses({ schemePostingTaxType: 'TAX019' }, /posts on the zero-rated type/)
  refuses({ ratePct: 0 }, /charges VAT/)
  refuses({ reverseCharge: true }, /cannot also be "reverseCharge"/)
  assert.throws(() => parseTaxMap({ 300: { name: 'RC', reportingCategory: 'REVERSE_CHARGE', reverseCharge: false } }, TAX_FIELD_RATES), /contradicts/)
  assert.throws(() => parseTaxMap({ 220: { name: 'One', reverseCharge: true }, 300: { name: 'One', reverseCharge: false } }, TAX_FIELD_RATES), /disagree on reverseCharge/)
})

test('taxMapFindings names the fields left out for rates the orders carry, and what a complete entry still cannot show', () => {
  const orders = [{ id: 1, tax_lines: [{ rate_id: 220, tax_total: '3.80', shipping_tax_total: '0' }] }, { id: 2, tax_lines: [{ rate_id: 300, tax_total: '0.00', shipping_tax_total: '0.00' }] }]
  const bare = taxMapFindings(parseTaxMap({ 220: { name: 'DE' }, 300: { name: 'RC' } }, TAX_FIELD_RATES), orders)
  assert.deepEqual(bare.map((f) => [f.code, f.orders]), [['tax-map-fields-missing', ['1']], ['tax-map-fields-missing', ['2']]])
  assert.match(bare[0]!.text, /id 220 .*does not say reverseCharge, reportingCategory, schemePostingTaxType\./)
  // The scheme fields cannot matter for a rate that charged nothing.
  assert.match(bare[1]!.text, /id 300 .*does not say reverseCharge\./)
  const full = taxMapFindings(parseTaxMap({ 220: SCHEME_ENTRY, 300: { name: 'RC', reverseCharge: true } }, TAX_FIELD_RATES), orders)
  assert.deepEqual(full.map((f) => [f.code, f.orders]), [['tax-map-verdict-needs-settings', ['1']], ['tax-map-verdict-needs-settings', ['2']]])
  assert.deepEqual(taxMapFindings(parseTaxMap({ 220: { name: 'DE' } }, TAX_FIELD_RATES), []), [], 'no order carries the rate')
})

test('taxMapFindings counts a rate named only on an item, shipping or fee line, and charged when any of them taxed it', () => {
  const entries = parseTaxMap({ 220: { name: 'DE' } }, TAX_FIELD_RATES)
  for (const where of ['line_items', 'shipping_lines', 'fee_lines'] as const) {
    const charged = taxMapFindings(entries, [{ id: 1, tax_lines: [], [where]: [{ taxes: [{ id: 220, total: '1.00' }] }] }])
    assert.deepEqual(charged.map((f) => [f.code, f.orders]), [['tax-map-fields-missing', ['1']]], where)
    assert.match(charged[0]!.text, /does not say reverseCharge, reportingCategory, schemePostingTaxType\./, where)
    const untaxed = taxMapFindings(entries, [{ id: 2, tax_lines: [], [where]: [{ taxes: [{ id: 220, total: '0.00' }] }] }])
    assert.match(untaxed[0]!.text, /does not say reverseCharge\./, where)
  }
})

const VAT_SETTINGS = { salesAccount: '200', shippingAccount: '210', iossAccount: '822', ddpAccount: '823', xeroTaxRates: [{ taxType: 'TAX131', ratePct: 0 }] }

test('taxMapFindings with --vat-settings: what was given is not asked for again, what is still missing is, and an order whose plugin record was not kept is named', () => {
  const entries = parseTaxMap({ 220: SCHEME_ENTRY, 300: { name: 'RC', reverseCharge: true } }, TAX_FIELD_RATES)
  const orders = [{ id: 1, tax_lines: [{ rate_id: 220, tax_total: '3.80' }], meta_data: [{ key: '_o3d_ioss_vat_account', value: '822' }] }, { id: 2, tax_lines: [{ rate_id: 300, tax_total: '0.00' }] }]
  const settings = parseWooVatSettings({ ...VAT_SETTINGS, reverseChargeSalesTaxType: 'ZERORATEDOUTPUT' })
  assert.deepEqual(taxMapFindings(entries, orders, settings), [])
  const partial = taxMapFindings(entries, orders, parseWooVatSettings({ ...VAT_SETTINGS, xeroTaxRates: [{ taxType: 'OTHER', ratePct: 0 }] }))
  assert.deepEqual(partial.map((f) => [f.code, f.orders]), [['tax-map-verdict-needs-settings', ['1']], ['tax-map-verdict-needs-settings', ['2']]])
  assert.match(partial[0]!.text, /the scheme posting type TAX131 in "xeroTaxRates"/)
  assert.match(partial[1]!.text, /reverse-charge sales tax type/)
  const unkept = taxMapFindings(entries, [{ ...orders[0]!, meta_data: [{ key: '_o3d_ioss_vat_account', value: 'redacted' }] }], settings)
  assert.deepEqual(unkept.map((f) => [f.code, f.orders]), [['recording-lacks-plugin-record', ['1']]])
})

test('parseWooVatSettings takes only known, shaped keys and never echoes a value', () => {
  assert.deepEqual(parseWooVatSettings(VAT_SETTINGS), { regimeMode: 'adopt_plugin', ...VAT_SETTINGS })
  const refuses = (value: unknown, message: RegExp) => assert.throws(() => parseWooVatSettings(value), (error: Error) => message.test(error.message) && !/hunter2|PRIVATE/.test(error.message))
  refuses([], /JSON object/)
  refuses({ ...VAT_SETTINGS, PRIVATE_hunter2: 'hunter2' }, /unknown key/)
  refuses({ ...VAT_SETTINGS, iossAccount: 'hunter2' }, /"iossAccount"/)
  refuses({ ...VAT_SETTINGS, shippingAccount: undefined }, /"shippingAccount"/)
  refuses({ ...VAT_SETTINGS, ddpAccount: undefined }, /"ddpAccount"/)
  refuses({ ...VAT_SETTINGS, ddpAccount: '822' }, /different accounts/)
  refuses({ ...VAT_SETTINGS, feeAccount: 'hunter2' }, /"feeAccount"/)
  refuses({ ...VAT_SETTINGS, regimeMode: 'hunter2' }, /"regimeMode"/)
  refuses({ ...VAT_SETTINGS, giftCardFlagCutIn: 'hunter2' }, /"giftCardFlagCutIn"/)
  refuses({ ...VAT_SETTINGS, reverseChargeSalesTaxType: 'NONE' }, /"reverseChargeSalesTaxType"/)
  refuses({ ...VAT_SETTINGS, xeroTaxRates: [] }, /non-empty/)
  refuses({ ...VAT_SETTINGS, xeroTaxRates: [{ taxType: 'TAX131', ratePct: '0', name: 'hunter2' }] }, /entry 1/)
  refuses({ ...VAT_SETTINGS, xeroTaxRates: [VAT_SETTINGS.xeroTaxRates[0], VAT_SETTINGS.xeroTaxRates[0]] }, /twice/)
})
