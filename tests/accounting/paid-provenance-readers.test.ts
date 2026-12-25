import assert from 'node:assert/strict'
import test from 'node:test'

import { createRepoGraph } from '../security/module-graph'
import {
  reversalScope,
  reversalScopeOfSources,
  type DetectorSeed,
} from './paid-provenance-scope'
import {
  balancedFrom,
  blankNonCode,
  productionSources,
  READ_OPS,
  ROOT,
  topLevelProperty,
} from './paid-provenance-scan'

/**
 * o3d-psrx r3 (Codex HIGH) — EVERY READER THAT DECIDES A REVERSAL SELECTS THE EVIDENCE IT DECIDES ON.
 *
 * THE DEFECT WAS THE OTHER HALF OF r2's. r2 stated the paid-provenance invariant over the WRITERS —
 * every writer of `SalesOrder.paidAt` records where the belief came from — and proved it with a
 * census that walks `salesOrder` WRITES. Codex then found the same rule wide open at a READER: a
 * reversal candidate query selected neither `unregisteredPaidAt` nor any receipt or
 * registration evidence, so every recently modified balance-due invoice went straight into reversal
 * handling. The writer census could not have caught it. It walks writes; this was a read.
 *
 * So this is the reader-side census, and the rule it states is deliberately narrow enough to be true
 * and wide enough to have caught the defect:
 *
 *   IN ANY FILE THAT DECIDES PAYMENT REVERSALS — discovered, not listed: a file is one iff it REACHES
 *   `detectPaymentReversals` — every `salesOrder` READ whose `where` requires `paidAt` must name
 *   `unregisteredPaidAt` in its `select`.
 *
 * "REACHES", not "calls by that name". Scope used to be a textual direct-call regex, which an aliased
 * import (`import { detectPaymentReversals as detect }`) or an indirect path (the connector reads the
 * paid orders and hands them to a helper that calls the detector — only the helper matched) walked
 * straight past, leaving the blind query unscanned. Scope is now resolved on the module graph
 * (paid-provenance-scope.ts): aliases, namespace imports and re-export chains are followed, and a
 * file that calls a wrapper of the detector, to any depth, is in scope too.
 *
 * WHY "DISCOVERED, NOT LISTED". A list of files passes for ever once written and says nothing about
 * the connector somebody adds next month, which is precisely the failure mode: one connector fixed, the next not. The scope follows the reversal detector itself, so a third connector's poller is in scope the
 * moment it calls it — and if it never does, it is not deciding reversals through the shared path at
 * all, which the last test here is about.
 *
 * WHY NO EXCEPTIONS. Two of the reads this rule now covers do not consume the column today; they were
 * given the select rather than an exemption. A rule with an exception for "reads that do not need it"
 * is a rule the next reader walks through, and "this reader did not need the evidence" is exactly what
 * a new poller would claim.
 *
 * WHAT THIS DOES NOT ESTABLISH, stated plainly so nobody reads it as more than it is: selecting a
 * column is not consulting it. That half is proved behaviourally, against a real database, in
 * tests/concurrency/paid-provenance-reversal.concurrent.test.ts.
 */

const DETECTOR: DetectorSeed = { file: 'lib/domain/accounting/payment-reversal.ts', name: 'detectPaymentReversals' }

export type ReadSite = {
  file: string
  line: number
  op: string
  /** The resolved argument object, or null when it could not be read. */
  args: string | null
  /** Does the `where` require the order to be HELD AS PAID? */
  filtersOnPaidAt: boolean
  /** Does the `select` name `unregisteredPaidAt`? */
  selectsProvenance: boolean
}

/**
 * Does this `where` require the order to be HELD AS PAID?
 *
 * `paidAt: null` is the FORWARD pass — unpaid orders about to be marked paid. The provenance is
 * written there, not read, and demanding a select would be a rule about nothing. Every OTHER
 * constraint on `paidAt` is in scope, INCLUDING ones this cannot parse: `{ not: null }` is what both
 * pollers write today, but a future `{ gte: since }` or a shape this resolver does not recognise
 * selects paid orders just the same, and the fail-closed direction is to say so rather than to
 * enumerate the spellings that count.
 */
export function selectsPaidOrders(where: string | null): boolean {
  if (where === null) return false
  const value = topLevelProperty(where, 'paidAt')
  if (value === null) return false
  return value.replace(/\s+/g, '') !== 'null'
}

/** Every `salesOrder.<read>(...)` in one source, with its `where` and `select` resolved. */
export function salesOrderReadSites(file: string, source: string): ReadSite[] {
  const code = blankNonCode(source)
  const sites: ReadSite[] = []
  const call = new RegExp(`\\bsalesOrder\\s*\\.\\s*(${READ_OPS.join('|')})\\s*\\(`, 'g')
  let m: RegExpExecArray | null
  while ((m = call.exec(code)) !== null) {
    const openParen = code.indexOf('(', m.index)
    const argsSpan = balancedFrom(code, openParen)
    const line = source.slice(0, m.index).split('\n').length
    const braceAt = argsSpan.indexOf('{')
    const args = braceAt === -1 ? null : balancedFrom(argsSpan, braceAt)
    const where = args === null ? null : topLevelProperty(args, 'where')
    const select = args === null ? null : topLevelProperty(args, 'select')
    sites.push({
      file,
      line,
      op: m[1],
      args,
      filtersOnPaidAt: selectsPaidOrders(where),
      selectsProvenance: select !== null && topLevelProperty(select, 'unregisteredPaidAt') !== null,
    })
  }
  return sites
}

const sourceByFile = new Map(productionSources())

const SCOPE = reversalScope(createRepoGraph(ROOT, ['app', 'lib']), DETECTOR)

/** Every file in reach of the detector, direct or through a wrapper: the scope of the select rule. */
function reversalDecidingSources(): Array<[string, string]> {
  return SCOPE.reaching.map((file) => [file, sourceByFile.get(file) ?? ''])
}

/** Only the files that reference the detector itself: the ones that decide a verdict on its output. */
function directDetectorSources(): Array<[string, string]> {
  return SCOPE.direct.map((file) => [file, sourceByFile.get(file) ?? ''])
}

test('[o3d-psrx r3] the walk actually reaches the files this rule is about', () => {
  const files = reversalDecidingSources().map(([file]) => file)
  // THE CENSUS, by name — the whole finding was that a connector's poller was missing from the walk.
  //
  // The census is one file. That is weak in exactly the direction the finding was about — a walk that
  // reached only ONE reversal-deciding file is indistinguishable from a complete one — so a second
  // connector's poller must be added here in the commit that writes it.
  for (const expected of [
    'lib/connectors/xero/payment-poller.ts',
  ]) {
    assert.ok(files.includes(expected),
      `${expected} decides payment reversals and the scan did not reach it. Every assertion below `
      + `would then pass over exactly the defect this round is about. Saw: ${JSON.stringify(files)}`)
  }
})

test('[o3d-psrx r3] every reversal reader\'s salesOrder read is resolvable', () => {
  const unreadable = reversalDecidingSources()
    .flatMap(([file, source]) => salesOrderReadSites(file, source))
    .filter((s) => s.args === null)
    .map((s) => `${s.file}:${s.line} (${s.op})`)
  assert.deepEqual(unreadable, [],
    'a salesOrder read whose arguments this cannot resolve is a HOLE IN THE DETECTOR, not a pass — it '
    + 'could be selecting reversal candidates with no provenance and score clean. Teach the resolver.')
})

test('[o3d-psrx r3] every reversal-deciding read of paid orders selects unregisteredPaidAt', () => {
  const sites = reversalDecidingSources().flatMap(([file, source]) => salesOrderReadSites(file, source))
  const candidates = sites.filter((s) => s.filtersOnPaidAt)

  // Not a count of one. The reads exist and the walk reached them, or the assertion below is vacuous.
  assert.ok(candidates.length >= 3,
    `expected the reversal candidate reads in both pollers, found ${candidates.length}: `
    + JSON.stringify(sites.map((s) => `${s.file}:${s.line} paidAt=${s.filtersOnPaidAt}`)))

  const blind = candidates.filter((s) => !s.selectsProvenance).map((s) => `${s.file}:${s.line} (${s.op})`)
  assert.deepEqual(blind, [],
    'these reads select sales orders IMS holds as PAID, inside a file that clears paidAt and raises '
    + 'chargeback credit notes, without selecting where the paid flag came from. The classifier then '
    + 'answers NOTHING_REGISTERED for a sale the ledger was never told about, and the reversal '
    + 'proceeds against a customer who paid — see SalesOrder.unregisteredPaidAt.')
})

/**
 * ONE DECISION, NOT TWO THAT AGREE TODAY.
 *
 * The finding was not only that a connector lacked the gate — it was that the gate lived inside the
 * Xero poller, where no sibling could reach it. The structural answer is that `classifyRegisteredPayment`
 * is now a DELEGATION: it supplies the one connector-shaped argument (how a Xero invoice lists its
 * payments) and hands everything else to the shared core. If somebody re-inlines the decision here,
 * the two implementations can drift, and this fails the moment they can rather than the moment they do.
 */
test('[o3d-psrx r3] the Xero entry point delegates to the shared classifier and decides nothing itself', () => {
  const source = productionSources().find(([f]) => f === 'lib/connectors/xero/invoice-delta.ts')
  assert.ok(source, 'lib/connectors/xero/invoice-delta.ts must be in the walk')
  const code = blankNonCode(source[1])
  const at = code.indexOf('export function classifyRegisteredPayment(')
  assert.ok(at > -1, 'classifyRegisteredPayment must still be exported from invoice-delta')
  const body = balancedFrom(code, code.indexOf('{', code.indexOf('):', at)))
  assert.match(body.replace(/\s+/g, ' ').trim(),
    /^\{ return classifyRegisteredPaymentAgainstListing\(/,
    'the Xero entry point must be a delegation, not a second copy of the decision')
  assert.ok(!/verdict:\s*'/.test(body),
    'it must reach no verdict of its own — every verdict belongs to the shared core')
})

test('[o3d-psrx r3] there is exactly one definition of each shared decision', () => {
  const sources = productionSources()
  for (const name of ['classifyRegisteredPaymentAgainstListing', 'zeroPaidIsProvenReversal', 'readPaidProvenanceVerdicts']) {
    const defs = sources
      .filter(([, s]) => new RegExp(`export (?:async )?function ${name}\\b`).test(blankNonCode(s)))
      .map(([f]) => f)
    assert.equal(defs.length, 1, `${name} must have exactly one definition, found: ${JSON.stringify(defs)}`)
  }
})

test('[o3d-psrx r3] every reversal-deciding file reaches its verdict through the shared gate', () => {
  // Only files that reference the detector ITSELF: a file that merely calls a wrapper hands the orders
  // over and decides nothing, so the gate belongs to the wrapper's file.
  const offenders = directDetectorSources()
    .filter(([, source]) => !/\bzeroPaidIsProvenReversal\b/.test(blankNonCode(source)))
    .map(([file]) => file)
  assert.deepEqual(offenders, [],
    'a file that calls detectPaymentReversals and never asks zeroPaidIsProvenReversal is deciding on '
    + 'its own terms what proves a reversal. That is the defect: the rule enforced for one connector '
    + 'and worded differently — or not at all — for the next.')
})

// ---------------------------------------------------------------------------
// PROOF THE DETECTOR CAN FAIL, in the shapes production actually uses.
// ---------------------------------------------------------------------------

const BLIND_READS: Array<[string, string]> = [
  ['the exact pre-fix reversal candidate query',
    `const paidOrders = await db.salesOrder.findMany({\n`
    + `  where: { accountingInvoiceId: { not: null }, paidAt: { not: null }, shoppingLinks: { none: {} } },\n`
    + `  select: { id: true, accountingInvoiceId: true, orderNumber: true, status: true, revenueDeferredDate: true },\n`
    + `})`],
  ['a read with no select at all (every column, but the rule is about the SELECT being stated)',
    `await db.salesOrder.findMany({ where: { paidAt: { not: null } } })`],
  ['findFirst rather than findMany',
    `await db.salesOrder.findFirst({ where: { id, paidAt: { not: null } }, select: { id: true } })`],
  ['the provenance named in the WHERE instead of the SELECT',
    `await db.salesOrder.findMany({ where: { paidAt: { not: null }, unregisteredPaidAt: null }, select: { id: true } })`],
  ['the provenance named in a NESTED select rather than the read\'s own',
    `await db.salesOrder.findMany({ where: { paidAt: { not: null } }, select: { id: true, links: { select: { unregisteredPaidAt: true } } } })`],
]

for (const [label, src] of BLIND_READS) {
  test(`[o3d-psrx r3] the detector reports ${label}`, () => {
    const sites = salesOrderReadSites('fixture.ts', src).filter((s) => s.filtersOnPaidAt)
    assert.equal(sites.length, 1, `expected exactly one paid-order read, got ${JSON.stringify(sites)}`)
    assert.equal(sites[0].selectsProvenance, false, 'the fixture omits the select, so it must be reported')
  })
}

test('[o3d-psrx r3] and it passes the forms that do carry the provenance', () => {
  const ok = [
    `await db.salesOrder.findMany({ where: { paidAt: { not: null } }, select: { id: true, unregisteredPaidAt: true } })`,
    `await db.salesOrder.findFirst({ where: { paidAt: { not: null } }, select: { unregisteredPaidAt: true } })`,
  ]
  for (const src of ok) {
    const sites = salesOrderReadSites('fixture.ts', src).filter((s) => s.filtersOnPaidAt)
    assert.equal(sites.length, 1, src)
    assert.equal(sites[0].selectsProvenance, true, src)
  }
})

test('[o3d-psrx r3] reads that are not about paid orders are out of scope', () => {
  const sites = salesOrderReadSites('fixture.ts',
    `await db.salesOrder.findMany({ where: { status: 'SHIPPED' }, select: { id: true } })`)
  assert.equal(sites.length, 1)
  assert.equal(sites[0].filtersOnPaidAt, false, 'no paidAt in the where — this rule has no opinion about it')
})

test('[o3d-psrx r3] the FORWARD pass is out of scope, and only exactly `paidAt: null` is', () => {
  // `paidAt: null` selects orders about to BE marked paid. The provenance is written on that path
  // (the writer census owns it), not read, so requiring a select would be a rule about nothing.
  const forward = salesOrderReadSites('fixture.ts',
    `await db.salesOrder.findMany({ where: { accountingInvoiceId: { not: null }, paidAt: null }, select: { id: true } })`)
  assert.equal(forward.length, 1)
  assert.equal(forward[0].filtersOnPaidAt, false)

  // Everything else is IN scope, including spellings nobody writes today. Fail-closed: the rule is
  // about "requires the order to be held as paid", not about the two shapes production happens to use.
  for (const where of ['{ not: null }', '{ gte: since }', '{ notIn: [null] }']) {
    const sites = salesOrderReadSites('fixture.ts',
      `await db.salesOrder.findMany({ where: { paidAt: ${where} }, select: { id: true } })`)
    assert.equal(sites[0].filtersOnPaidAt, true, where)
    assert.equal(sites[0].selectsProvenance, false, where)
  }
})

test('[o3d-psrx r3] writes are not reads', () => {
  // The writer census owns those (paid-provenance-writers.test.ts). A rule that swept them in here
  // would report the same site twice and say nothing new.
  for (const src of [
    `await db.salesOrder.updateMany({ where: { id, paidAt: null }, data: { paidAt: d, unregisteredPaidAt: null } })`,
    `await db.salesOrder.update({ where: { id }, data: { paidAt: null, unregisteredPaidAt: null } })`,
  ]) {
    assert.deepEqual(salesOrderReadSites('fixture.ts', src), [], src)
  }
})

test('[o3d-psrx r3] other models are out of scope', () => {
  // PurchaseInvoice carries no provenance column at all (o3d-a3wx closed the bill half at source), so
  // a rule that demanded one would be a rule about nothing.
  assert.deepEqual(salesOrderReadSites('fixture.ts',
    `await db.purchaseInvoice.findMany({ where: { paidAt: { not: null } }, select: { id: true } })`), [])
})

test('[o3d-psrx r3] an unresolvable argument is reported, not waved through', () => {
  const sites = salesOrderReadSites('fixture.ts', `await db.salesOrder.findMany(buildQuery(order))`)
  assert.equal(sites.length, 1)
  assert.equal(sites[0].args, null)
  assert.equal(sites[0].filtersOnPaidAt, false, 'and it must not be silently scored as "not a candidate read"')
})

test('[o3d-psrx r3] the reversal-detector scope ignores the declaration itself', () => {
  // lib/domain/accounting/payment-reversal.ts DECLARES detectPaymentReversals and decides nothing.
  // Scoring it in would put a file with no reversal reader into the census and weaken every count.
  assert.ok(!SCOPE.reaching.includes(DETECTOR.file), 'the declaring file must not be in scope')
  assert.ok(SCOPE.direct.includes('lib/connectors/xero/payment-poller.ts'))
})

// ---------------------------------------------------------------------------
// PROOF THE SCOPE CAN NOT BE WALKED AROUND. Each fixture is a pair or more of modules over
// an in-memory graph, scored by the NEW scope and by the OLD textual regex, and the point of every
// one is that the old regex scores the file holding the blind query as OUT of scope.
// ---------------------------------------------------------------------------

const OLD_REVERSAL_DETECTOR = /(?<!function\s)\bdetectPaymentReversals\s*\(/

const DETECTOR_MODULE = `export function detectPaymentReversals<T>(orders: T[], ids: Set<string>): T[] { return orders }\n`
const BLIND_QUERY = `export async function poll(db: any) {
  const paid = await db.salesOrder.findMany({ where: { paidAt: { not: null } }, select: { id: true } })
  return paid
}\n`

/** Fixture files inside the walk, as production files are: relative paths under lib/. */
const D = 'lib/domain/accounting/payment-reversal.ts'

function fixtureScope(files: Record<string, string>) {
  return reversalScopeOfSources({ [D]: DETECTOR_MODULE, ...files }, DETECTOR)
}

function oldRegexScope(files: Record<string, string>): string[] {
  return Object.entries(files)
    .filter(([, src]) => OLD_REVERSAL_DETECTOR.test(blankNonCode(src)))
    .map(([f]) => f)
}

test('[scope] a direct call is in scope, as before', () => {
  const files = { 'lib/connectors/a/poller.ts':
    `import { detectPaymentReversals } from '@/lib/domain/accounting/payment-reversal'\n${BLIND_QUERY}\n`
    + `export const run = (o: any[]) => detectPaymentReversals(o, new Set())\n` }
  assert.deepEqual(fixtureScope(files).direct, ['lib/connectors/a/poller.ts'])
  assert.deepEqual(oldRegexScope(files), ['lib/connectors/a/poller.ts'])
})

test('[scope] an ALIASED import is in scope, and the old regex missed it', () => {
  const files = { 'lib/connectors/b/poller.ts':
    `import { detectPaymentReversals as detect } from '@/lib/domain/accounting/payment-reversal'\n${BLIND_QUERY}\n`
    + `export const run = (o: any[]) => detect(o, new Set())\n` }
  assert.deepEqual(fixtureScope(files).reaching, ['lib/connectors/b/poller.ts'])
  assert.deepEqual(oldRegexScope(files), [], 'the old regex scores the aliased call as out of scope')
})

test('[scope] a NAMESPACE import and a RE-EXPORT chain are in scope', () => {
  const files = {
    'lib/connectors/c/poller.ts':
      `import * as reversal from '@/lib/domain/accounting/payment-reversal'\n${BLIND_QUERY}\n`
      + `export const run = (o: any[]) => reversal.detectPaymentReversals(o, new Set())\n`,
    'lib/connectors/d/barrel.ts':
      `export { detectPaymentReversals as findReversals } from '@/lib/domain/accounting/payment-reversal'\n`,
    'lib/connectors/d/poller.ts':
      `import { findReversals } from './barrel'\n${BLIND_QUERY}\n`
      + `export const run = (o: any[]) => findReversals(o, new Set())\n`,
  }
  const scope = fixtureScope(files)
  assert.ok(scope.direct.includes('lib/connectors/c/poller.ts'), 'namespace member call')
  assert.ok(scope.direct.includes('lib/connectors/d/poller.ts'), 'call through an aliased re-export')
})

test('[scope] INDIRECTION — the query in one module, the detector call in another — puts the QUERY module in scope', () => {
  const files = {
    'lib/connectors/e/reversals.ts':
      `import { detectPaymentReversals } from '@/lib/domain/accounting/payment-reversal'\n`
      + `export function findReversed(orders: any[], ids: Set<string>) { return detectPaymentReversals(orders, ids) }\n`,
    'lib/connectors/e/poller.ts':
      `import { findReversed } from './reversals'\n${BLIND_QUERY}\n`
      + `export async function sweep(db: any) { return findReversed(await poll(db), new Set()) }\n`,
  }
  const scope = fixtureScope(files)
  assert.ok(scope.reaching.includes('lib/connectors/e/poller.ts'), 'the connector holding the query must be in scope')
  assert.deepEqual(scope.direct, ['lib/connectors/e/reversals.ts'], 'only the helper references the detector itself')
  assert.deepEqual(oldRegexScope(files), ['lib/connectors/e/reversals.ts'],
    'the old regex scopes ONLY the helper, so the blind query in poller.ts was never scanned')

  // And the rule bites there: the query is found, blind, in the file the old census never read.
  const blind = salesOrderReadSites('lib/connectors/e/poller.ts', files['lib/connectors/e/poller.ts'])
    .filter((s) => s.filtersOnPaidAt && !s.selectsProvenance)
  assert.equal(blind.length, 1)
})

test('[scope] indirection through a wrapper OF a wrapper, an arrow const, and an aliased wrapper import', () => {
  const files = {
    'lib/connectors/f/inner.ts':
      `import { detectPaymentReversals } from '@/lib/domain/accounting/payment-reversal'\n`
      + `export const inner = (o: any[]) => detectPaymentReversals(o, new Set())\n`,
    'lib/connectors/f/middle.ts':
      `import { inner as step } from './inner'\n`
      + `export function middle(o: any[]) { return step(o) }\n`,
    'lib/connectors/f/poller.ts':
      `import * as m from './middle'\n${BLIND_QUERY}\n`
      + `export const sweep = async (db: any) => m.middle(await poll(db))\n`,
    'lib/connectors/f/unrelated.ts': `export const x = 1\n`,
  }
  const scope = fixtureScope(files)
  assert.ok(scope.reaching.includes('lib/connectors/f/poller.ts'))
  assert.ok(!scope.reaching.includes('lib/connectors/f/unrelated.ts'), 'unrelated files stay out')
})

test('[scope] the detector passed as a VALUE is a reference', () => {
  const files = { 'lib/connectors/g/poller.ts':
    `import { detectPaymentReversals as d } from '@/lib/domain/accounting/payment-reversal'\n${BLIND_QUERY}\n`
    + `export const run = (run2: (f: unknown) => unknown) => run2(d)\n` }
  assert.deepEqual(fixtureScope(files).direct, ['lib/connectors/g/poller.ts'])
})

test('[scope] a shadowing local of the same name is NOT the detector', () => {
  const files = { 'lib/connectors/h/poller.ts':
    `import { detectPaymentReversals as detect } from '@/lib/domain/accounting/payment-reversal'\n`
    + `export function run(o: any[]) { const detect = (x: any[]) => x; return detect(o) }\n` }
  assert.deepEqual(fixtureScope(files).reaching, [], 'the shadowing local resolves to nothing')
})

test('[scope] a DYNAMIC import of a module that reaches the detector puts the importer in scope', () => {
  const files = {
    'lib/connectors/i/reversals.ts':
      `import { detectPaymentReversals } from '@/lib/domain/accounting/payment-reversal'\n`
      + `export function findReversed(o: any[]) { return detectPaymentReversals(o, new Set()) }\n`,
    'lib/connectors/i/poller.ts':
      `${BLIND_QUERY}\nexport async function sweep(db: any) {\n`
      + `  const { findReversed } = await import('./reversals')\n  return findReversed(await poll(db))\n}\n`,
  }
  assert.ok(fixtureScope(files).reaching.includes('lib/connectors/i/poller.ts'))
  assert.deepEqual(oldRegexScope(files), ['lib/connectors/i/reversals.ts'])
})

test('[scope] an identifier-initializer alias of the detector taints its callers', () => {
  const files = {
    'lib/connectors/j/reversals.ts':
      `import { detectPaymentReversals } from '@/lib/domain/accounting/payment-reversal'\n`
      + `export const findReversed = detectPaymentReversals\n`,
    'lib/connectors/j/poller.ts':
      `import { findReversed } from './reversals'\n${BLIND_QUERY}\n`
      + `export const sweep = async (db: any) => findReversed(await poll(db), new Set())\n`,
    'lib/connectors/j/unrelated.ts': `export const x = 1\n`,
  }
  const scope = fixtureScope(files)
  // The alias module decides nothing; the caller through the alias is the one using the detector.
  assert.deepEqual(scope.direct, ['lib/connectors/j/poller.ts'])
  assert.ok(scope.reaching.includes('lib/connectors/j/reversals.ts'))
  assert.ok(scope.reaching.includes('lib/connectors/j/poller.ts'))
  assert.ok(!scope.reaching.includes('lib/connectors/j/unrelated.ts'))
})

test('[scope] a member-access initializer alias of the detector taints its callers', () => {
  const files = {
    'lib/connectors/k/reversals.ts':
      `import * as pr from '@/lib/domain/accounting/payment-reversal'\n`
      + `export const findReversed = pr.detectPaymentReversals\n`,
    'lib/connectors/k/poller.ts':
      `import { findReversed } from './reversals'\n${BLIND_QUERY}\n`
      + `export const sweep = async (db: any) => findReversed(await poll(db), new Set())\n`,
  }
  assert.deepEqual(fixtureScope(files).direct, ['lib/connectors/k/poller.ts'])
  assert.ok(fixtureScope(files).reaching.includes('lib/connectors/k/poller.ts'))
})

test('[scope] a module that declares an alias AND calls the detector stays direct', () => {
  const imports = `import { detectPaymentReversals } from '@/lib/domain/accounting/payment-reversal'\n`
  for (const body of [
    `export const findReversed = detectPaymentReversals\nexport const run = (o: any[]) => detectPaymentReversals(o, new Set())\n`,
    // Calling through its own alias is calling the detector.
    `const findReversed = detectPaymentReversals\nexport const run = (o: any[]) => findReversed(o, new Set())\n`,
    // A local alias inside a function is a use, not a module-level rename.
    `export function run(o: any[]) { const find = detectPaymentReversals\n return find(o, new Set()) }\n`,
  ]) {
    assert.deepEqual(fixtureScope({ 'lib/connectors/m/reversals.ts': imports + body }).direct,
      ['lib/connectors/m/reversals.ts'], body)
  }
})

test('[scope] an alias of an alias is followed, and a dynamic import of an alias module is direct', () => {
  const files = {
    'lib/connectors/n/first.ts':
      `import { detectPaymentReversals } from '@/lib/domain/accounting/payment-reversal'\n`
      + `export const first = detectPaymentReversals\n`,
    'lib/connectors/n/second.ts': `import { first } from './first'\nexport const second = first\n`,
    'lib/connectors/n/poller.ts':
      `import { second } from './second'\n${BLIND_QUERY}\nexport const sweep = (o: any[]) => second(o, new Set())\n`,
    'lib/connectors/n/lazy.ts':
      `export async function sweep(o: any[]) { const { first } = await import('./first')\n return first(o, new Set()) }\n`,
  }
  assert.deepEqual(fixtureScope(files).direct, ['lib/connectors/n/lazy.ts', 'lib/connectors/n/poller.ts'])
})

test('[scope] a dynamic import with an explicit extension resolves', () => {
  const files = {
    'lib/connectors/l/reversals.mjs':
      `import { detectPaymentReversals } from '@/lib/domain/accounting/payment-reversal'\n`
      + `export function findReversed(o) { return detectPaymentReversals(o, new Set()) }\n`,
    'lib/connectors/l/poller.ts':
      `${BLIND_QUERY}\nexport async function sweep(db: any) {\n`
      + `  const { findReversed } = await import('./reversals.mjs')\n  return findReversed(await poll(db))\n}\n`,
  }
  assert.ok(fixtureScope(files).reaching.includes('lib/connectors/l/poller.ts'))
})
