import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { freePort, startCluster } from './real-postgres-cluster'
import { scratchRoot } from '../helpers/scratch-root'
import { type TestContext, test } from 'node:test'

import { WOO_IMPORT_EXIT, WOO_STEP_CATALOGUE, parseTaxMap, renderWooImportMarkdown, type WooStepId } from '@/lib/ops/woo-import-rehearsal'
import { processIsAlive, processesNaming, verifyPublishedReport } from '@/scripts/rehearse-first-install'
import { parseWooImportArgs, readDeploymentStatusSetting, runWooImportRehearsal, type WooRehearsalHooks, type WooRehearsalOptions } from '@/scripts/rehearse-woo-import'
import { validateRecording } from '@/lib/ops/woo-recording'
import { parseWooVatSettings } from '@/lib/ops/woo-vat-settings'
import { wooFixtureOrders, BULK_PROCESSING_ORDERS } from '@/tests/fixtures/woo-import/orders'
import type { FakeWooCommerce } from '@/tests/helpers/fake-woocommerce'

/**
 * THE WOOCOMMERCE INITIAL-IMPORT REHEARSAL, END TO END (real cluster, real import code, fake store).
 *
 * Each arm below is a way the rehearsal could lie, with the one change that makes it lie named in the
 * comment above it; the change was made, the arm went red, and the change was reverted (md5-verified).
 */

// IMS_SCRATCH_ROOT, when set, moves the throwaway clusters off the SSD (unset: the original TMPDIR, never /var/tmp). A real rehearsal refuses a RAM-backed (tmpfs/ramfs) parent, so on a genuinely
// tmpfs scratch root these tests cannot run; a disk-backed RAM disk (ext4 on zram) is fine.
const SCRATCH_PARENT = scratchRoot()
const REPO_CWD = process.cwd()
const TIMEOUT = 15 * 60 * 1000
const PREREQS: WooStepId[] = ['migrate-deploy', 'seed', 'prepare']

function scratchParent(t: TestContext): string {
  const parent = mkdtempSync(join(SCRATCH_PARENT, 'ims-rehearsal-test-'))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  return parent
}

const runDirsIn = (parent: string): string[] => readdirSync(parent).filter((name) => name.startsWith('ims-rehearsal-'))

async function rehearse(t: TestContext, options: { only?: ReadonlySet<WooStepId>; hooks?: WooRehearsalHooks; storeFaults?: WooRehearsalOptions['storeFaults']; seedUsdRate?: boolean; deploymentStatuses?: WooRehearsalOptions['deploymentStatuses']; recording?: WooRehearsalOptions['recording']; accounting?: WooRehearsalOptions['accounting']; taxMap?: WooRehearsalOptions['taxMap']; vatSettings?: WooRehearsalOptions['vatSettings'] } = {}) {
  const parent = scratchParent(t)
  const outcome = await runWooImportRehearsal({ parentDir: parent, reportDir: join(parent, 'reports'), log: () => undefined, ...options })
  assert.ok(outcome.report, `the rehearsal produced a report (refusal: ${outcome.refusal})`)
  return { parent, outcome, report: outcome.report }
}

function step(report: { steps: Array<{ id: unknown; required: boolean; status: string; reason?: string; detail: Record<string, unknown> }> }, id: WooStepId) {
  const found = report.steps.find((candidate) => candidate.id === id)
  assert.ok(found, `step ${id} is in the report`)
  return found
}

function redSteps(report: { steps: Array<{ id: unknown; required: boolean; status: string }> }): string[] {
  return report.steps.filter((s) => s.required && s.status !== 'passed').map((s) => String(s.id))
}

/** The --tax-map the committed recording needs: every rate id of its tax table. */
function recordedTaxMap() {
  return parseTaxMap({
    '112': { name: 'UK Standard Rate (20%)' },
    '150': { name: 'Zero Rated (0%)' },
    '182': { name: 'Taxes & Duties', ratePct: 0, accountingTaxType: 'NONE' },
    '220': { name: 'DE VAT', ratePct: 19 },
    '226': { name: 'FR VAT', ratePct: 20 },
    '244': { name: 'SE VAT', ratePct: 25 },
  }, recordedFixture().taxRates)
}

function assertTornDown(parent: string, outcome: Awaited<ReturnType<typeof rehearse>>['outcome']): void {
  assert.deepEqual(runDirsIn(parent), [], 'the run directory (cluster, env file) is gone')
  assert.ok(outcome.runRoot && !existsSync(outcome.runRoot))
  assert.deepEqual(outcome.report!.teardown, { ...outcome.report!.teardown!, clusterStopped: true, envFileShredded: true, rootRemoved: true, orphanPids: [], errors: [] })
  assert.deepEqual(processesNaming(outcome.runRoot!), [], 'no process still names the run directory')
  assert.equal(processIsAlive(outcome.report!.teardown!.postmasterPid as number), false, 'the postmaster this run started is not running')
}

// ---------------------------------------------------------------------------------------------
// The green run.
// ---------------------------------------------------------------------------------------------

test('GREEN: every step passes; counts are exact; the stamp appears only on the real pass; nothing but GET reached the store; secrets never reach argv; the teardown is clean', { timeout: TIMEOUT }, async (t) => {
  const seen: { mode?: number; hits?: number; scanned?: number; control?: number; storeUrl?: string } = {}
  const holder: { fake?: FakeWooCommerce } = {}
  const parent = scratchParent(t)
  const hooks: WooRehearsalHooks = {
    onFakeStore: (f) => { holder.fake = f },
    beforeStep: (id) => {
      if (id !== 'rehearsal-import') return
      const files = runDirsIn(parent).map((n) => join(parent, n, 'rehearsal.env')).filter((f) => existsSync(f))
      assert.equal(files.length, 1, 'precondition: the env file exists mid-run')
      seen.mode = statSync(files[0]!).mode & 0o777
      const env = Object.fromEntries(readFileSync(files[0]!, 'utf8').split('\n').filter(Boolean).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))
      seen.storeUrl = env.REHEARSAL_STORE_URL
      const secrets = [new URL(env.DATABASE_URL!).password, env.REHEARSAL_STORE_KEY!, env.REHEARSAL_STORE_SECRET!, env.SETTINGS_ENCRYPTION_KEY!, env.AUTH_SECRET!]
      let scanned = 0
      let hits = 0
      for (const pid of readdirSync('/proc').filter((n) => /^\d+$/.test(n))) {
        try {
          const cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8')
          scanned += 1
          if (secrets.some((secret) => cmdline.includes(secret))) hits += 1
        } catch { /* exited */ }
      }
      seen.scanned = scanned
      seen.hits = hits
      // Positive control: the same scan DOES find the store secret when it is on a command line.
      const control = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)', env.REHEARSAL_STORE_SECRET!], { stdio: 'ignore' })
      let controlHits = 0
      try {
        execFileSync('sleep', ['0.3'])
        for (const pid of readdirSync('/proc').filter((n) => /^\d+$/.test(n))) {
          try { if (readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(env.REHEARSAL_STORE_SECRET!)) controlHits += 1 } catch { /* exited */ }
        }
      } finally { control.kill('SIGKILL') }
      seen.control = controlHits
    },
  }
  const outcome = await runWooImportRehearsal({ parentDir: parent, reportDir: join(parent, 'reports'), log: () => undefined, hooks })
  assert.ok(outcome.report, `report (refusal: ${outcome.refusal})`)
  const report = outcome.report
  console.log(`# env file mode ${seen.mode?.toString(8)}; ${seen.scanned} command lines scanned, secrets on argv: ${seen.hits}; positive control found: ${seen.control}`)
  assert.equal(seen.mode, 0o600)
  assert.ok((seen.scanned ?? 0) > 10 && (seen.control ?? 0) >= 1, 'the scan can find a secret on argv')
  assert.equal(seen.hits, 0)
  assert.match(seen.storeUrl ?? '', /^http:\/\/127\.0\.0\.1:\d+$/, 'the store the connector was pointed at is on loopback')

  assert.deepEqual(redSteps(report), [])
  // When this arm goes RED with every step passed, the verdict came from outside the steps (teardown, interruption or the report write): say which.
  const why = JSON.stringify({ exitCode: outcome.exitCode, interrupted: report.interrupted, teardown: report.teardown, reportWriteError: outcome.reportWriteError, notes: report.notes })
  assert.equal(report.verdict, 'GREEN', `verdict RED with every required step passed: ${why}`)
  assert.equal(outcome.exitCode, WOO_IMPORT_EXIT.OK, why)
  assert.deepEqual(report.steps.map((s) => s.id), WOO_STEP_CATALOGUE.map((s) => s.id), 'every catalogued step is in the report, in order')

  // R9 count and value, with the numbers the fixtures dictate.
  const fixtures = wooFixtureOrders()
  const selected = fixtures.filter((f) => ['processing', 'pending', 'on-hold'].includes(f.order.status))
  const expectedImported = selected.length
  console.log(`# store: ${fixtures.length} orders, ${selected.length} in the selected statuses, ${expectedImported} expected to import (bulk ${BULK_PROCESSING_ORDERS})`)
  assert.ok(selected.length > 100, 'precondition: more than one page of 100 in the selected statuses')
  assert.equal(report.r9!.expectedCount, selected.length)
  assert.equal(report.r9!.importedCount, expectedImported)
  assert.deepEqual(report.r9!.missing, [])
  assert.equal(report.r9!.maxValueDiffForeign, 0)
  assert.equal(report.r9!.maxValueDiffBase, 0)
  assert.equal(report.tallies.fetchedFromStore, selected.length, 'the first pass fetched exactly the orders in the selected statuses and no other')
  assert.equal(report.tallies.importedFirstPass, expectedImported)
  assert.equal(report.tallies.errorsFirstPass, 0)
  assert.equal(report.tallies.importedSecondPass, 0)
  assert.equal(report.tallies.abandonedByStatus, fixtures.length - selected.length)
  assert.deepEqual(report.statuses.resolved.slice().sort(), ['on-hold', 'pending', 'processing'])
  // The abandoned statuses were never asked for: no order-list request named one of them.
  const fake = holder.fake
  assert.ok(fake)
  const asked = fake.requests.filter((r) => r.path.endsWith('/orders')).map((r) => r.query.status ?? '')
  assert.ok(asked.length >= 9, `precondition: ${asked.length} order-list requests`)
  for (const status of asked) assert.equal(/completed|cancelled|refunded|failed/.test(status), false, `status filter "${status}" names an abandoned status`)

  // Pagination: three pages per pass (100 + remainder + the empty page that proves the ending).
  const pages = fake.requests.filter((r) => r.path.endsWith('/orders')).map((r) => r.query.page)
  assert.deepEqual(pages.slice(0, 3), ['1', '2', '3'])

  // Stamp: absent after the rehearsal passes, present only after the real pass.
  assert.deepEqual(report.stamp.afterRehearsal, { completed: null, cursor: null })
  assert.equal(report.stamp.afterRealPass!.completed, 'true')
  assert.ok(Number.isFinite(Date.parse(report.stamp.afterRealPass!.cursor ?? '')))

  // Read-only.
  assert.equal(report.readOnly!.nonGetRequests, 0)
  assert.equal(report.readOnly!.unmodelledRequests, 0)
  assert.deepEqual(report.readOnly!.holdRefusals, { woocommerce: 0, mintsoft: 0, xero: 0 })
  assert.deepEqual(Object.keys(report.readOnly!.byRoute), ['GET /wp-json/wc/v3/orders'])
  assert.equal(fake.writeViolations().length, 0)

  // R4 and OD-4.
  assert.ok(report.r4!.rowsWithReservations >= 2)
  assert.equal(report.r4!.worstDiff, 0)
  assert.ok(report.landing!.beforeLanding.length > 20 && report.landing!.afterSweep.length <= 3)
  const findings = report.findings.map((f) => f.code).sort()
  assert.deepEqual(findings, [
    'imported-short-orders-outside-processing-are-not-allocated-when-stock-lands',
    'invoices-held-waiting-for-an-invoice-number',
    'lines-without-product-are-never-allocatable',
  ])
  // The deliberately unmapped order's substitution and hold are declared by the fixture, so they are counted and excused.
  assert.equal(step(report, 'invoices-and-tax-rates').detail.declaredByFixtures, 2)
  // The review findings: nothing is excused from the count, and the not-allocated orders are named, not implied to allocate.
  assert.equal(step(report, 'short-after-landing').status, 'passed')
  assert.deepEqual(report.stillShortAfterLanding!.notExpectedToAllocate.map((r) => `${r.externalOrderId}:${r.imsStatus}`), ['5003:ON_HOLD', '5015:PENDING_PAYMENT'])
  assert.deepEqual(report.stillShortAfterLanding!.expectedToAllocate, [])
  assert.match(readFileSync(outcome.reportPaths!.markdown, 'utf8'), /not expected to allocate \(o3d-zjsb5\.36\): 2 order\(s\), still unallocated and NOT allocated by the stock landing/)
  const deployStep = step(report, 'deployment-statuses')
  assert.equal(deployStep.status, 'skipped')
  assert.equal(deployStep.required, false)
  assert.match(deployStep.reason ?? '', /^NOT CHECKED:/)
  assert.equal(report.deployment.state, 'not-checked')
  assert.match(readFileSync(outcome.reportPaths!.markdown, 'utf8'), /the deployment's actual setting\): \*\*NOT CHECKED\*\*/)
  assert.match(readFileSync(outcome.reportPaths!.markdown, 'utf8'), /SIMULATED: the rehearsal configured it itself/)

  const waiting = report.unallocatable.find((o) => o.externalOrderId === 5003)!
  assert.equal(waiting.imsStatus, 'ON_HOLD')
  assert.equal(waiting.afterLanding, 'still-waiting')
  assert.equal(report.unallocatable.find((o) => o.externalOrderId === 7090)!.afterLanding, 'allocated-when-stock-landed')
  assert.equal(report.unallocatable.find((o) => o.externalOrderId === 5008)!.afterLanding, 'never-allocatable-lines-without-product')

  // What the import left behind.
  assert.equal(report.sideEffects!.linesWithoutProduct, 3)
  assert.equal(report.sideEffects!.emailOutbox, 0)
  // A paid WooCommerce order is imported WITH its receipt (a local Payment row), so it has a payment identity.
  assert.ok(report.sideEffects!.paidOrders > 0, 'the fixtures contain paid orders, or this asserts nothing')
  assert.equal(report.sideEffects!.paidOrdersWithoutReceipt, 0)
  assert.equal(report.sideEffects!.receiptsCreated, report.sideEffects!.paidOrders)
  assert.ok(report.sideEffects!.customersCreated > 40)

  // Report files: a verified pair, and no secret in either.
  assert.deepEqual(verifyPublishedReport(outcome.reportPaths!.json), { ok: true })
  const json = readFileSync(outcome.reportPaths!.json, 'utf8')
  const markdown = readFileSync(outcome.reportPaths!.markdown, 'utf8')
  assert.match(markdown, /^# WooCommerce initial-import rehearsal: GREEN/)
  for (const text of [json, markdown]) {
    assert.equal(/postgres(ql)?:\/\//.test(text), false, 'no connection URL in the report')
    assert.equal(/\bck_[0-9a-f]{8}|\bcs_[0-9a-f]{8}|PGPASSWORD|SETTINGS_ENCRYPTION_KEY=/.test(text), false, 'no store credential or key in the report')
  }
  assertTornDown(parent, outcome)
})

test('IDEMPOTENT RE-RUN: a second run uses a fresh cluster directory, ignores an inherited DATABASE_URL and gets the same answers', { timeout: TIMEOUT }, async (t) => {
  const parent = scratchParent(t)
  const previous = process.env.DATABASE_URL
  process.env.DATABASE_URL = 'postgresql://imsdev:not-a-real-password@127.0.0.1:1/onetwo3d_ims_dev'
  try {
    const only = new Set<WooStepId>([...PREREQS, 'rehearsal-import', 'status-selection', 'pass-complete', 'no-stamp-on-rehearsal', 'r9-orders'])
    const first = await runWooImportRehearsal({ parentDir: parent, reportDir: join(parent, 'reports'), only, log: () => undefined })
    const second = await runWooImportRehearsal({ parentDir: parent, reportDir: join(parent, 'reports'), only, log: () => undefined })
    for (const outcome of [first, second]) {
      assert.deepEqual(redSteps(outcome.report!), [])
      assert.ok(outcome.report!.notes.some((n) => /inherited DATABASE_URL was present and was IGNORED/.test(n)))
    }
    assert.notEqual(first.runRoot, second.runRoot)
    assert.notEqual(first.report!.cluster.port === second.report!.cluster.port && first.report!.runId === second.report!.runId, true)
    assert.equal(first.report!.r9!.importedCount, second.report!.r9!.importedCount)
    assert.deepEqual(runDirsIn(parent), [])
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = previous
  }
})

// ---------------------------------------------------------------------------------------------
// Arms: each is a way the rehearsal could pass while wrong.
// ---------------------------------------------------------------------------------------------

// ARM (R9 value). MUTATION: set R9_VALUE_TOLERANCE to 5 in lib/ops/woo-import-rehearsal.ts and this goes green-where-it-must-be-red.
test('ARM (total mismatch): an imported total that is 0.50 off the store\'s is RED, and r9-orders alone says so', { timeout: TIMEOUT }, async (t) => {
  const hooks: WooRehearsalHooks = {
    afterFirstPass: async (client) => {
      const updated = await client.query(`update sales_orders set "totalForeign" = "totalForeign" + 0.50, "totalBase" = "totalBase" + 0.50 where id = (select "orderId" from shopping_order_links where connector = 'woocommerce' and "externalOrderId" = '5001')`)
      assert.equal(updated.rowCount, 1, 'precondition: exactly one imported order was tampered with')
    },
  }
  const { outcome, report } = await rehearse(t, { only: new Set<WooStepId>([...PREREQS, 'rehearsal-import', 'r9-orders']), hooks })
  assert.deepEqual(redSteps(report), ['r9-orders'])
  assert.match(step(report, 'r9-orders').reason ?? '', /differ from WooCommerce by more than 0\.01: 5001/)
  assert.equal(outcome.exitCode, WOO_IMPORT_EXIT.RED)
  assert.equal(report.verdict, 'RED')
})

// ARM (count). MUTATION: change `missing` in assessR9 to an empty list (or compare against the imported set only) and this goes green.
test('ARM (count): one order missing from IMS is RED and named', { timeout: TIMEOUT }, async (t) => {
  const hooks: WooRehearsalHooks = {
    afterFirstPass: async (client) => {
      await client.query(`delete from shopping_order_links where connector = 'woocommerce' and "externalOrderId" = '5004'`)
    },
  }
  const { report } = await rehearse(t, { only: new Set<WooStepId>([...PREREQS, 'rehearsal-import', 'r9-orders']), hooks })
  assert.deepEqual(redSteps(report), ['r9-orders'])
  assert.match(step(report, 'r9-orders').reason ?? '', /not in IMS: 5004/)
})

// ARM (read-only). MUTATION: change `if (nonGet.length > 0)` in assessReadOnly to `if (false)` and this goes green.
// ISOLATING: the rogue write is authenticated and aimed at a route the fake models, so the non-GET fact is the ONLY
// thing that can make the step red (the unmodelled-route and credential checks cannot mask the mutation).
test('ARM (non-GET): an authenticated write to a modelled route is RED for that reason alone, named, and recorded by the store itself', { timeout: TIMEOUT }, async (t) => {
  const holder: { fake?: FakeWooCommerce } = {}
  const hooks: WooRehearsalHooks = {
    onFakeStore: async (f) => {
      holder.fake = f
      // The control: a plain POST to the fake, as a rogue order update would be.
      const res = await fetch(`${f.url}/wp-json/wc/v3/orders`, { method: 'POST', headers: { authorization: f.authorization, 'content-type': 'application/json' }, body: '{}' })
      assert.equal(res.status, 405)
    },
  }
  const { report } = await rehearse(t, { only: new Set<WooStepId>([...PREREQS, 'rehearsal-import', 'read-only-proof']), hooks })
  assert.ok(holder.fake)
  assert.equal(holder.fake.writeViolations().length, 1, 'precondition: the store recorded the write')
  assert.deepEqual({ authenticated: holder.fake.requests[0]!.authenticated, modelled: holder.fake.requests[0]!.modelled }, { authenticated: true, modelled: true }, 'precondition: nothing but the method is wrong with the rogue request')
  assert.deepEqual(redSteps(report), ['read-only-proof'])
  const reason = step(report, 'read-only-proof').reason ?? ''
  assert.equal(reason, '1 non-GET request(s) reached the store: POST /wp-json/wc/v3/orders', 'the non-GET fact is the only reason')
  assert.equal(report.readOnly!.nonGetRequests, 1)
})

// ARM (unmodelled). ISOLATING: an authenticated GET for a route the fake does not model. MUTATION: delete the `unmodelled` failure in assessReadOnly.
test('ARM (unmodelled route): an authenticated GET the fake does not model is RED for that reason alone', { timeout: TIMEOUT }, async (t) => {
  const hooks: WooRehearsalHooks = {
    onFakeStore: async (f) => {
      const res = await fetch(`${f.url}/wp-json/wc/v3/products?sku=A`, { headers: { authorization: f.authorization } })
      assert.equal(res.status, 404, 'the fake does not model /products')
    },
  }
  const { report } = await rehearse(t, { only: new Set<WooStepId>([...PREREQS, 'rehearsal-import', 'read-only-proof']), hooks })
  assert.deepEqual(redSteps(report), ['read-only-proof'])
  assert.equal(step(report, 'read-only-proof').reason, '1 request(s) were for routes the fake does not model: GET /wp-json/wc/v3/products')
})

// ARM (credentials). A request that did not carry the store credentials is RED for that reason alone. MUTATION: delete the `unauthenticated` failure.
test('ARM (unauthenticated request): a GET without the store credentials is RED for that reason alone', { timeout: TIMEOUT }, async (t) => {
  const hooks: WooRehearsalHooks = {
    onFakeStore: async (f) => {
      const res = await fetch(`${f.url}/wp-json/wc/v3/orders?per_page=1`)
      assert.equal(res.status, 401)
    },
  }
  const { report } = await rehearse(t, { only: new Set<WooStepId>([...PREREQS, 'rehearsal-import', 'read-only-proof']), hooks })
  assert.deepEqual(redSteps(report), ['read-only-proof'])
  assert.equal(step(report, 'read-only-proof').reason, '1 request(s) did not carry the store credentials')
})

// ARM (page hole). A store that fails page 2 must leave the pass failed and the rehearsal RED, and write no stamp.
test('ARM (store fails a page): the pass is not complete, the rehearsal is RED, and no stamp is written', { timeout: TIMEOUT }, async (t) => {
  const { report } = await rehearse(t, {
    only: new Set<WooStepId>([...PREREQS, 'rehearsal-import', 'pass-complete', 'no-stamp-on-rehearsal']),
    storeFaults: { failPages: [2] },
  })
  assert.deepEqual(redSteps(report), ['pass-complete'])
  assert.match(step(report, 'pass-complete').reason ?? '', /the pass ended failed, not complete/)
  assert.equal(step(report, 'no-stamp-on-rehearsal').status, 'passed')
  assert.deepEqual(report.stamp.afterRehearsal, { completed: null, cursor: null })
})

// ARM (page past the end answers 400). The import's walk ends on an EMPTY page; a store that answers 400 there fails the pass closed.
test('ARM (store answers 400 for a page past the end): the pass fails closed, and the rehearsal says so', { timeout: TIMEOUT }, async (t) => {
  const { report } = await rehearse(t, {
    only: new Set<WooStepId>([...PREREQS, 'rehearsal-import', 'pass-complete']),
    storeFaults: { pastEnd: 'error' },
  })
  assert.deepEqual(redSteps(report), ['pass-complete'])
  assert.match(step(report, 'pass-complete').reason ?? '', /the pass ended failed, not complete/)
})

// RECORDED STORE (REPLAY). The committed fixture is a hand-reduced, personal-data-free recording of the real store's open orders (tests/fixtures/woo-import/recorded-open-orders.json).
const recordedFixture = () => validateRecording(JSON.parse(readFileSync(join(REPO_CWD, 'tests/fixtures/woo-import/recorded-open-orders.json'), 'utf8')))

test('RECORDED: replaying the recorded store answers the seven points with counts, and queues invoices only when the connector is on', { timeout: TIMEOUT }, async (t) => {
  const { report, parent, outcome } = await rehearse(t, { recording: recordedFixture(), accounting: 'xero', taxMap: recordedTaxMap() })
  // The tax map leaves nothing substituted. With the connector on, the EU VAT treatment refuses the three EU orders (their rates are not scheme rates), and a held invoice is RED.
  assert.deepEqual(redSteps(report), ['invoices-and-tax-rates'])
  assert.equal(report.verdict, 'RED')
  assert.equal(step(report, 'invoices-and-tax-rates').reason, 'invoice held or not queued (wc_invoice_eu_vat_treatment_refused), 3 time(s): order(s) 900002, 900003, 900005')
  assert.equal(report.store.kind, 'recorded-replay')
  assert.equal(report.tallies.fetchedFromStore, 6)
  assert.equal(report.tallies.ordersInIms, 6)
  assert.equal(report.tallies.importedSecondPass, 0)
  const points = new Map((report.recorded?.points ?? []).map((p) => [p.point, p]))
  assert.equal(points.size, 7)
  // 1: the real store answered an empty page with HTTP 200, and the walk ended on it.
  assert.equal(points.get(1)!.facts.recordedPastEndStatus, 200)
  assert.deepEqual(points.get(1)!.facts.replayWalk, ['1:200:6', '2:200:0'])
  assert.equal(points.get(1)!.facts.firstPassOutcome, 'complete')
  // 3: one Customer per distinct buyer e-mail (the guest order included), five linked to a WooCommerce customer id.
  assert.equal(points.get(3)!.facts.customersCreated, 6)
  assert.equal(points.get(3)!.facts.linksToWooCustomerIds, 5)
  assert.equal(points.get(3)!.facts.ordersWithoutCustomer, 0)
  // 4: goods lines resolve by SKU (variations by their own SKU); the line with no product has no link.
  assert.equal(points.get(4)!.facts.recordedLinesWithoutProductId, 1)
  // 5: the six rates of the --tax-map file are mapped, so nothing was substituted.
  assert.equal(points.get(5)!.facts.wooRateMappingsInIms, 6)
  // 6: with the connector on, a SALES_INVOICE row is queued for each PROCESSING order whose invoice is not held (not for the three refused EU ones, nor the pending-payment one).
  assert.deepEqual(points.get(6)!.facts.accountingQueueByTypeStatus, { 'SALES_INVOICE/PENDING': 2 })
  // 7: the default selection (processing alone) would leave the pending order out.
  assert.equal(points.get(7)!.facts.openOrdersLeftOutByTheDefault, 1)
  assertTornDown(parent, outcome)
})

test('ARM (store credit without an invoice number): the exceptions row the import records makes the run RED and names the order for posting by hand', { timeout: TIMEOUT }, async (t) => {
  // The row is written as the import writes it, against one imported order (every synthetic order already lacks an invoice number).
  const hooks: WooRehearsalHooks = {
    afterFirstPass: async (client) => {
      const inserted = await client.query(`insert into refused_actions (id, entity_type, entity_id, action, gate, permanence, severity)
        select 'rehearsal-test-row', 'SALES_ORDER', l."orderId", 'XERO_STORE_CREDIT_SETTLEMENT', 'SC_HELD_INVOICE_NOT_RELEASABLE', 'PERMANENT', 'MEDIUM'
          from shopping_order_links l where l.connector = 'woocommerce' and l."externalOrderId" = '5001'`)
      assert.equal(inserted.rowCount, 1)
    },
  }
  const { report } = await rehearse(t, { hooks, only: new Set<WooStepId>([...PREREQS, 'rehearsal-import', 'invoices-and-tax-rates']) })
  assert.deepEqual(redSteps(report), ['invoices-and-tax-rates'])
  assert.match(step(report, 'invoices-and-tax-rates').reason ?? '', /held for good.*order\(s\) 5001\. /)
  const finding = (code: string) => report.findings.find((f) => f.code === code)!
  assert.deepEqual(finding('store-credit-invoices-that-must-be-posted-by-hand').orders, ['5001'])
  assert.equal(finding('invoices-held-waiting-for-an-invoice-number').orders.includes('5001'), false)
})

test('ARM (recorded store with no tax mapping): every order imports, but substituted rates and held invoices make the run RED', { timeout: TIMEOUT }, async (t) => {
  const { report } = await rehearse(t, { recording: recordedFixture(), only: new Set<WooStepId>([...PREREQS, 'rehearsal-import', 'pass-complete', 'invoices-and-tax-rates']) })
  assert.deepEqual(redSteps(report), ['invoices-and-tax-rates'])
  assert.equal(report.verdict, 'RED')
  const reason = step(report, 'invoices-and-tax-rates').reason ?? ''
  assert.match(reason, /tax rate substituted \(wc_tax_rate_unmapped\).*WooCommerce tax rate id\(s\) 112, 182, 220, 226, 244/)
  assert.match(reason, /invoice held or not queued \(wc_invoice_tax_does_not_reconcile\).*900001/)
})

test('RECORDED: with the tax map and without --accounting the replay is GREEN; the queue is empty and point 6 says it cannot be verified (never a pass)', { timeout: TIMEOUT }, async (t) => {
  const { report } = await rehearse(t, { recording: recordedFixture(), taxMap: recordedTaxMap() })
  assert.deepEqual(redSteps(report), [], 'every required step passes on the recorded store')
  assert.equal(report.verdict, 'GREEN')
  const six = report.recorded!.points.find((p) => p.point === 6)!
  assert.equal(six.verdict, 'not-verifiable-here')
  assert.deepEqual(six.facts.accountingQueueByTypeStatus, {})
})

/** The recorded map with one rate id remapped; `null` leaves the other entries as they are. */
function recordedTaxMapWith(id: string, entry: Record<string, unknown>) {
  const base = Object.fromEntries(recordedTaxMap().map((e) => [e.externalTaxRateId, { name: e.imsRateName, ...(e.ratePct !== undefined ? { ratePct: e.ratePct } : {}), ...(e.accountingTaxType !== undefined ? { accountingTaxType: e.accountingTaxType } : {}) }]))
  // Rate 182 is on the orders' shipping lines: every other entry states its reverse-charge flag, so only the remapped one can leave a field out.
  const stated = Object.fromEntries(Object.entries(base).map(([key, value]) => [key, { ...value, reverseCharge: false }]))
  return parseTaxMap({ ...stated, [id]: entry }, recordedFixture().taxRates)
}

/** The recording with its GB order turned into a sale that charged no VAT (the shape a reverse-charge rate takes). */
function zeroTaxGbRecording() {
  const recording = recordedFixture()
  const order = recording.orders.find((o) => o.id === 900001)! as unknown as Record<string, unknown> & {
    line_items: Array<Record<string, unknown> & { taxes: Array<Record<string, unknown>> }>
    shipping_lines: Array<Record<string, unknown> & { taxes: Array<Record<string, unknown>> }>
    tax_lines: Array<Record<string, unknown>>
    meta_data: Array<{ key: string; value: unknown }>
  }
  // Only the reverse-charge rate: a second 0% code on the same line would leave the shipping code undecidable.
  const reverseChargeOnly = (tax: Record<string, unknown>) => tax.id === 112
  Object.assign(order, { total: '18.32', total_tax: '0.00', cart_tax: '0.00', shipping_tax: '0.00' })
  for (const line of order.line_items) Object.assign(line, { total_tax: '0.00', subtotal_tax: '0.00', taxes: line.taxes.filter(reverseChargeOnly).map((t) => ({ ...t, total: '0.00', subtotal: '0.00' })) })
  for (const line of order.shipping_lines) Object.assign(line, { total_tax: '0.00', taxes: line.taxes.filter(reverseChargeOnly).map((t) => ({ ...t, total: '0.00' })) })
  for (const line of order.tax_lines) Object.assign(line, { tax_total: '0.00', shipping_tax_total: '0.00', rate_percent: 0 })
  for (const meta of order.meta_data) {
    if (meta.key === '_order_total_base_currency') meta.value = '18.32'
    if (meta.key === '_order_tax_base_currency' || meta.key === '_order_shipping_tax_base_currency') meta.value = '0'
  }
  return recording
}

/** Replay with the connector on and return the report plus what was logged against one order's invoice. */
async function replayOrder(t: TestContext, orderId: number, recording: WooRehearsalOptions['recording'], taxMap: WooRehearsalOptions['taxMap'], vatSettings?: WooRehearsalOptions['vatSettings']) {
  let held: string[] = []
  let queued: string[] = []
  const hooks: WooRehearsalHooks = {
    afterFirstPass: async (client) => {
      const rows = await client.query(`select a.action, a.description from activity_logs a join shopping_order_links l on l."orderId" = a."entityId" and l.connector = 'woocommerce'
        where l."externalOrderId" = $1 and a.action like 'wc_invoice%'`, [String(orderId)])
      held = rows.rows.map((row) => `${row.action}: ${row.description}`)
      const sent = await client.query(`select s.payload::text as payload from accounting_sync_logs s join shopping_order_links l on l."orderId" = s."referenceId" and l.connector = 'woocommerce'
        where l."externalOrderId" = $1 and s.type = 'SALES_INVOICE'`, [String(orderId)])
      queued = sent.rows.map((row) => String(row.payload))
    },
  }
  const { report } = await rehearse(t, { recording, taxMap, vatSettings, hooks, accounting: 'xero', only: new Set<WooStepId>([...PREREQS, 'rehearsal-import', 'invoices-and-tax-rates']) })
  const warnings = (code: string) => report.findings.filter((f) => f.code === code && f.orders.includes(String(orderId)))
  return { report, held, queued, missing: warnings('tax-map-fields-missing'), needsSettings: warnings('tax-map-verdict-needs-settings') }
}

test('RECORDED (reverse-charge rate): mapped fully its order is held for the unset swap; with the flag left out it is queued and the report says why that is not evidence', { timeout: TIMEOUT }, async (t) => {
  const rate = { name: 'Reverse charge (test)', ratePct: 0, accountingTaxType: 'ZERORATEDOUTPUT' }
  const full = await replayOrder(t, 900001, zeroTaxGbRecording(), recordedTaxMapWith('112', { ...rate, reverseCharge: true, reportingCategory: 'REVERSE_CHARGE' }))
  assert.equal(full.held.length, 1, full.held.join(' | '))
  assert.match(full.held[0]!, /^wc_invoice_reverse_charge_swap_not_set: /)
  assert.deepEqual(full.missing, [])
  assert.equal(full.needsSettings.length, 1)

  const bare = await replayOrder(t, 900001, zeroTaxGbRecording(), recordedTaxMapWith('112', rate))
  assert.deepEqual(bare.held, [])
  assert.equal(bare.missing.length, 1)
  assert.match(bare.missing[0]!.text, /does not say reverseCharge,/)
  assert.match(renderWooImportMarkdown(bare.report), /tax-map-fields-missing.*id 112/)
})

test('RECORDED (scheme rate): mapped fully its order is judged as a scheme sale; with the fields left out it is judged as an off-scheme one and the report says so', { timeout: TIMEOUT }, async (t) => {
  const rate = { name: 'DE IOSS (test)', ratePct: 19, accountingTaxType: 'TAX019' }
  const full = await replayOrder(t, 900003, recordedFixture(), recordedTaxMapWith('220', { ...rate, reportingCategory: 'IOSS', schemePostingTaxType: 'TAX131', reverseCharge: false }))
  assert.equal(full.held.length, 1, full.held.join(' | '))
  // Past the scheme-rate checks: what is missing now is the plugin's recorded account, not the rate.
  assert.match(full.held[0]!, /\(plugin_account_missing\)/)
  assert.deepEqual(full.missing, [])
  assert.equal(full.needsSettings.length, 1)

  const bare = await replayOrder(t, 900003, recordedFixture(), recordedTaxMapWith('220', rate))
  assert.match(bare.held.join(' | '), /\(eu_rated_not_on_scheme\)/)
  assert.equal(bare.missing.length, 1)
  assert.match(bare.missing[0]!.text, /does not say reverseCharge, reportingCategory, schemePostingTaxType\./)
})

test('RECORDED (scheme rate with --vat-settings): the order the storefront plugin put on IOSS is queued, not held', { timeout: TIMEOUT }, async (t) => {
  const recording = recordedFixture()
  recording.orders.find((o) => o.id === 900003)!.meta_data.push({ id: 900, key: '_o3d_ioss_vat_account', value: '822' })
  // Two WooCommerce ids on one new IMS rate, its fields split between them; the id listed first has neither the percentage nor the posting type.
  recording.taxRates.push({ ...recording.taxRates.find((r) => r.id === 220)!, id: 219 })
  const base = Object.fromEntries(recordedTaxMap().map((e) => [e.externalTaxRateId, { name: e.imsRateName, ...(e.ratePct !== undefined ? { ratePct: e.ratePct } : {}), ...(e.accountingTaxType !== undefined ? { accountingTaxType: e.accountingTaxType } : {}) }]))
  const taxMap = parseTaxMap({
    ...Object.fromEntries(Object.entries(base).map(([key, value]) => [key, { ...value, reverseCharge: false }])),
    '219': { name: 'DE IOSS (test)', reportingCategory: 'IOSS', reverseCharge: false },
    '220': { name: 'DE IOSS (test)', ratePct: 19, accountingTaxType: 'TAX019', schemePostingTaxType: 'TAX131' },
  }, recording.taxRates)
  assert.equal(taxMap.find((e) => e.imsRateName === 'DE IOSS (test)')!.externalTaxRateId, '219', 'precondition: the entry without the percentage comes first')
  const vatSettings = parseWooVatSettings({ salesAccount: '200', shippingAccount: '210', discountAccount: '220', iossAccount: '822', ddpAccount: '823', feeAccount: '260', roundingAccount: '860', xeroTaxRates: [{ taxType: 'TAX131', ratePct: 0 }] })
  const run = await replayOrder(t, 900003, recording, taxMap, vatSettings)
  assert.deepEqual(run.held, [])
  assert.deepEqual(run.needsSettings, [])
  assert.deepEqual(run.missing, [])
  assert.equal(run.queued.length, 1, run.queued.join(' | '))
  const treatment = JSON.parse(run.queued[0]!) as Record<string, { route?: string; vatAccount?: string; schemePostingTaxType?: string }>
  const marker = Object.values(treatment).find((value) => value !== null && typeof value === 'object' && 'vatAccount' in value)
  assert.deepEqual([marker?.route, marker?.vatAccount, marker?.schemePostingTaxType], ['scheme', '822', 'TAX131'], run.queued[0])
})

test('ARM (recorded store answered 400 past the end): the replayed 400 fails the pass closed', { timeout: TIMEOUT }, async (t) => {
  const recording = recordedFixture()
  recording.pages = recording.pages.map((p) => (p.returned === 0 ? { ...p, status: 400, errorCode: 'rest_post_invalid_page_number' } : p))
  const { report } = await rehearse(t, { recording, only: new Set<WooStepId>([...PREREQS, 'rehearsal-import', 'pass-complete']) })
  assert.deepEqual(redSteps(report), ['pass-complete'])
  assert.match(step(report, 'pass-complete').reason ?? '', /the pass ended failed, not complete/)
})

// ARM (guards). A grant, or a connector credential, in the environment of a child is refused before anything is spawned.
test('ARM (grant in the environment): a write grant is refused before a process is spawned, and nothing reaches the store', { timeout: TIMEOUT }, async (t) => {
  const holder: { fake?: FakeWooCommerce } = {}
  const hooks: WooRehearsalHooks = {
    onFakeStore: (f) => { holder.fake = f },
    tamperStepEnv: (_id, env) => { env.WC_WRITEBACK_ALLOWED_ORIGIN = 'http://127.0.0.1:1' },
  }
  const { parent, outcome, report } = await rehearse(t, { hooks })
  assert.equal(step(report, 'migrate-deploy').status, 'failed')
  assert.match(step(report, 'migrate-deploy').reason ?? '', /^GUARD: refusing to spawn: the environment carries WC_WRITEBACK_ALLOWED_ORIGIN/)
  assert.ok(report.steps.slice(1).every((s) => s.status === 'skipped'), 'everything after the failed prerequisite is skipped')
  assert.equal(holder.fake!.requests.length, 0)
  assert.equal(outcome.exitCode, WOO_IMPORT_EXIT.RED)
  assertTornDown(parent, outcome)
})

test('ARM (wrong database): a DATABASE_URL that is not the throwaway cluster is refused before a process is spawned', { timeout: TIMEOUT }, async (t) => {
  const hooks: WooRehearsalHooks = {
    tamperStepEnv: (_id, env) => { env.DATABASE_URL = 'postgresql://imsdev:x@127.0.0.1:1/onetwo3d_ims_dev' },
  }
  const { report } = await rehearse(t, { hooks })
  assert.match(step(report, 'migrate-deploy').reason ?? '', /^GUARD: refusing to run against a DATABASE_URL that is not the throwaway cluster/)
})

// ---------------------------------------------------------------------------------------------
// Refusals and the command line.
// ---------------------------------------------------------------------------------------------

test('a RAM-backed --root is refused before anything is created', async () => {
  const type = execFileSync('stat', ['-f', '-c', '%T', '/dev/shm'], { encoding: 'utf8' }).trim()
  assert.equal(type, 'tmpfs', 'precondition: /dev/shm is tmpfs on this host')
  const before = readdirSync('/dev/shm').filter((name) => name.startsWith('ims-rehearsal-'))
  const outcome = await runWooImportRehearsal({ parentDir: '/dev/shm', log: () => undefined })
  assert.equal(outcome.exitCode, WOO_IMPORT_EXIT.REFUSED)
  assert.equal(outcome.report, null)
  assert.match(outcome.refusal ?? '', /tmpfs/)
  assert.deepEqual(readdirSync('/dev/shm').filter((name) => name.startsWith('ims-rehearsal-')), before)
})

test('parseWooImportArgs', () => {
  assert.deepEqual(parseWooImportArgs(['--recorded', '/x/r.json', '--accounting', 'xero']), { help: false, recorded: '/x/r.json', accounting: 'xero' })
  assert.ok('error' in parseWooImportArgs(['--accounting', 'sage']))
  assert.deepEqual(parseWooImportArgs(['--vat-settings', '/x/v.json']), { help: false, vatSettings: '/x/v.json' })
  assert.deepEqual(parseWooImportArgs([]), { help: false })
  assert.deepEqual(parseWooImportArgs(['--root', '/x', '--report-dir', '/y']), { help: false, root: '/x', reportDir: '/y' })
  assert.deepEqual(parseWooImportArgs(['--help']), { help: true })
  assert.deepEqual(parseWooImportArgs(['--root']), { error: '--root needs a value' })
  assert.deepEqual(parseWooImportArgs(['--bogus']), { error: 'unknown argument --bogus' })
})

// ---------------------------------------------------------------------------------------------
// Review round 1.
// ---------------------------------------------------------------------------------------------

// FAILING-FIRST (finding 1). MUTATION: put the old carve-out back (exclude an order that has a retry row from `missing` in assessR9) and this goes green.
test('ARM (no USD rate): the USD order cannot import, R9 is RED for the missing order, the retry row is reported as a recovery fact, and the verdict is RED', { timeout: TIMEOUT }, async (t) => {
  const { outcome, report } = await rehearse(t, {
    only: new Set<WooStepId>([...PREREQS, 'rehearsal-import', 'pass-complete', 'r9-orders']),
    seedUsdRate: false,
  })
  console.log(`precondition: pass errors=${JSON.stringify(report.tallies.errorsFirstPass)} missing=${JSON.stringify(report.r9!.missing)} withRetryRow=${JSON.stringify(report.r9!.missingWithRetryRow)}`)
  assert.deepEqual(report.r9!.missing, [5010])
  assert.deepEqual(report.r9!.missingWithRetryRow, [5010], 'the recovery fact: a durable retry row exists')
  assert.deepEqual(redSteps(report), ['pass-complete', 'r9-orders'])
  assert.match(step(report, 'r9-orders').reason ?? '', /not in IMS: 5010 \(durable retry row recorded for 1, none for 0; a real pass would stamp completion over them\)/)
  assert.equal(report.orders.find((o) => o.externalOrderId === 5010)!.retryRecorded, true)
  assert.ok(report.findings.some((f) => f.code === 'pass-complete-with-orders-that-did-not-import'))
  assert.equal(report.verdict, 'RED')
  assert.equal(outcome.exitCode, WOO_IMPORT_EXIT.RED)
})

// MUTATION (finding 2): drop the `expectedToAllocateStillShort` failure in assessStillShort, or let short-after-landing look only at ON_HOLD.
test('ARM (PROCESSING order left short): an order of an allocating status that stays short after the stock landed is RED in short-after-landing', { timeout: TIMEOUT }, async (t) => {
  const { report } = await rehearse(t, {
    only: new Set<WooStepId>([...PREREQS, 'rehearsal-import', 'short-after-landing']),
  })
  // Without the landing step nothing has been topped up, so the bulk PROCESSING orders are still short: the step must say so.
  assert.deepEqual(redSteps(report), ['short-after-landing'])
  const reason = step(report, 'short-after-landing').reason ?? ''
  console.log(`precondition: ${reason.slice(0, 160)}`)
  assert.match(reason, /order\(s\) of a status expected to allocate are still short after stock landed: .*\(PROCESSING\)/)
  assert.ok(report.stillShortAfterLanding!.expectedToAllocate.length > 20)
})

// MUTATION (medium): make the deployment step return passed when no reader is given.
test('DEPLOYMENT STATUSES: not given is NOT CHECKED (never a pass); given and equal to the decision passes; given and the default or absent fails the run', { timeout: TIMEOUT }, async (t) => {
  const only = new Set<WooStepId>([...PREREQS, 'deployment-statuses'])
  const none = await rehearse(t, { only })
  assert.equal(step(none.report, 'deployment-statuses').status, 'skipped')
  assert.equal(none.report.deployment.state, 'not-checked')
  assert.deepEqual(redSteps(none.report), [], 'not checked does not make the run red, and it is not a pass')

  const good = await rehearse(t, { only, deploymentStatuses: { read: async () => JSON.stringify(['processing', 'pending', 'on-hold']) } })
  assert.equal(step(good.report, 'deployment-statuses').status, 'passed')
  assert.equal(good.report.deployment.state, 'passed')

  for (const raw of [null, JSON.stringify(['processing'])]) {
    const bad = await rehearse(t, { only, deploymentStatuses: { read: async () => raw } })
    console.log(`precondition: deployment setting ${JSON.stringify(raw)} -> ${bad.report.deployment.state}: ${bad.report.deployment.reason.slice(0, 100)}`)
    assert.deepEqual(redSteps(bad.report), ['deployment-statuses'])
    assert.equal(bad.report.deployment.state, 'failed')
    assert.deepEqual(bad.report.deployment.resolved, ['processing'])
  }
})

test('readDeploymentStatusSetting reads the one settings row over a real connection (value, and null when absent) and writes nothing', { timeout: TIMEOUT }, async (t) => {
  const parent = scratchParent(t)
  const port = await freePort()
  const cluster = startCluster(parent, 'dep', port, '127.0.0.1')
  t.after(() => cluster.stop())
  cluster.psql(['-c', "create role depr login password 'dep-pass-1'"])
  cluster.psql(['-c', 'create database depdb owner depr'])
  const url = `postgresql://depr:dep-pass-1@127.0.0.1:${port}/depdb`
  cluster.psql(['-c', 'create table settings (key text primary key, value text not null)'], { database: 'depdb' })
  cluster.psql(['-c', 'alter table settings owner to depr'], { database: 'depdb' })
  assert.equal(await readDeploymentStatusSetting(url), null, 'absent row')
  cluster.psql(['-c', `insert into settings values ('wc_sync_order_statuses', '["processing","pending"]'), ('other', 'x')`], { database: 'depdb' })
  const before = cluster.psql(['-c', 'select count(*) || md5(string_agg(key || value, \',\' order by key)) from settings'], { database: 'depdb' })
  assert.equal(await readDeploymentStatusSetting(url), '["processing","pending"]')
  const after = cluster.psql(['-c', 'select count(*) || md5(string_agg(key || value, \',\' order by key)) from settings'], { database: 'depdb' })
  assert.equal(after, before, 'the table is unchanged')

  // FAILING-FIRST (review round 2): the deployment's schema is the application's `?schema=`, not `public`.
  // MUTATION: `const schema = databaseUrlSchema(databaseUrl)` -> `const schema = 'public'` in readDeploymentStatusSetting.
  const good = '["processing","pending","on-hold"]'
  cluster.psql(['-c', `update settings set value = '${good}' where key = 'wc_sync_order_statuses'`], { database: 'depdb' })
  cluster.psql(['-c', 'create schema tenant_a authorization depr; create schema tenant_b authorization depr; create schema tenant_c authorization depr'], { database: 'depdb' })
  cluster.psql(['-c', `create table tenant_a.settings (key text primary key, value text not null); insert into tenant_a.settings values ('wc_sync_order_statuses', '["processing"]')`], { database: 'depdb' })
  cluster.psql(['-c', 'alter table tenant_a.settings owner to depr'], { database: 'depdb' })
  cluster.psql(['-c', `create table tenant_c.settings (key text primary key, value text not null)`], { database: 'depdb' })
  cluster.psql(['-c', 'alter table tenant_c.settings owner to depr'], { database: 'depdb' })
  console.log(`precondition: public says ${good}; tenant_a says ["processing"]; tenant_b has no settings table; tenant_c has the table and no row`)
  assert.equal(await readDeploymentStatusSetting(url), good, 'no schema named: public')
  assert.equal(await readDeploymentStatusSetting(`${url}?schema=tenant_a`), '["processing"]', 'the named schema wins over public, which says OK')
  assert.equal(await readDeploymentStatusSetting(`${url}?schema=tenant_c`), null, 'table present, row absent: null (the default then FAILS), not public\'s value')
  await assert.rejects(readDeploymentStatusSetting(`${url}?schema=tenant_b`), /no settings table/, 'schema without the table: refused, public is not consulted')
  await assert.rejects(readDeploymentStatusSetting(`${url}?schema=no_such_schema`), /no settings table/)
  await assert.rejects(readDeploymentStatusSetting(`${url}?schema=tenant_a&options=-c%20search_path%3Dtenant_c`), /./, 'two different schemas named: refused')
  await assert.rejects(readDeploymentStatusSetting('not a url'), /could not be parsed/)
})

test('--check-deployment-statuses is parsed, and an unreadable or group-readable env file is refused (exit 2) before a cluster is created', () => {
  assert.deepEqual(parseWooImportArgs(['--check-deployment-statuses', '/x/f.env']), { help: false, checkDeploymentStatuses: '/x/f.env' })
  assert.deepEqual(parseWooImportArgs(['--check-deployment-statuses']), { error: '--check-deployment-statuses needs a value' })
  const dir = mkdtempSync(join(SCRATCH_PARENT, 'ims-woo-cli-'))
  try {
    const loose = join(dir, 'loose.env')
    writeFileSync(loose, 'DATABASE_URL=postgresql://x:y@127.0.0.1:1/z\n', { mode: 0o644 })
    chmodSync(loose, 0o644)
    const before = readdirSync(SCRATCH_PARENT).filter((n) => n.startsWith('ims-rehearsal-woo-'))
    for (const file of [loose, join(dir, 'missing.env')]) {
      let code = 0
      let stderr = ''
      try {
        execFileSync('npx', ['tsx', 'scripts/rehearse-woo-import.ts', '--check-deployment-statuses', file], { cwd: REPO_CWD, encoding: 'utf8', stdio: 'pipe', env: { PATH: process.env.PATH ?? '', HOME: dir } as unknown as NodeJS.ProcessEnv })
      } catch (error) {
        const e = error as { status?: number; stderr?: string }
        code = e.status ?? -1
        stderr = e.stderr ?? ''
      }
      assert.equal(code, WOO_IMPORT_EXIT.REFUSED, file)
      assert.match(stderr, /Refused: --check-deployment-statuses/)
    }
    assert.deepEqual(readdirSync(SCRATCH_PARENT).filter((n) => n.startsWith('ims-rehearsal-woo-')), before, 'no run directory was created')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
