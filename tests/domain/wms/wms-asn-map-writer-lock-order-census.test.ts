import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'

/**
 * FAIL-CLOSED CENSUS OF EVERY WRITER OF `wms_asn_maps` AND `wms_asn_line_maps`, AGAINST THE GLOBAL TRANSFER/ASN LOCK ORDER.
 *
 * The order is documented and executed in lib/domain/wms/transfer-asn-lock-order.ts: the step-2 parent, then the ASN header (step 3), then its
 * line rows (step 4), then stock levels (5) and cost layers (6). A writer that takes one of those rows implicitly, on its UPDATE, takes it at
 * whatever point it happens to reach it, and the transfer/ASN deadlock was invisible for exactly that reason. The concurrency tripwire
 * (tests/concurrency/transfer-asn-lock-order.concurrent.test.ts) proves the order for the paths it drives; this census makes "every writer was
 * audited" a property of the code base.
 *
 * WHAT IT SCANS: every tracked source file outside EXCLUDED_ROOTS, by syntax tree (so a comment that mentions the table is not a writer). A writer
 * is a write method called on the `wmsAsnMap` / `wmsAsnLineMap` delegate (a nested `lines` / `asn` write is part of such a call), a nested write
 * through the parents' `wmsAsnMaps` / `wmsAsnLineMaps` relations, any SQL literal that writes either table, and any use of the delegate it cannot
 * follow (assigned to a variable, passed to a helper).
 *
 * WHAT IT REQUIRES: every file holding a writer is listed in AUDITED with the exact number of write sites and a verdict:
 *   · LOCKED            - takes the order itself; the file must reference every helper in `uses`;
 *   · CALLER_LOCKS      - a helper that writes under a lock its caller took; each named caller must still reference the helper;
 *   · SINGLE_STATEMENT  - one autocommit statement that holds no other lock, so it can only queue, never close a cycle;
 *   · NOT_APPLICABLE    - an admin reset or a test harness that wipes the tables; it runs with the system quiesced.
 * A new writer file, or one more write site in a listed file, fails here until it is audited and the list says why it is in order. The list is
 * exact: an entry no writer matches fails, so it cannot outlive the code it excused.
 */
const cwd = new URL('../../../', import.meta.url).pathname

const WRITE_METHODS = new Set(['create', 'createMany', 'createManyAndReturn', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany'])
const READ_METHODS = new Set(['findMany', 'findFirst', 'findFirstOrThrow', 'findUnique', 'findUniqueOrThrow', 'count', 'aggregate', 'groupBy'])
const DELEGATES = new Set(['wmsAsnMap', 'wmsAsnLineMap'])
const NESTED_FROM_PARENT = new Set(['wmsAsnMaps', 'wmsAsnLineMaps'])
const NESTED_WRITE_OPS = new Set(['create', 'createMany', 'connectOrCreate', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany', 'set', 'connect', 'disconnect'])
const RAW_WRITE = /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM|TRUNCATE(?:\s+TABLE)?|COPY)\s+(?:ONLY\s+)?(?:"?public"?\.)?"?(wms_asn_maps|wms_asn_line_maps)"?(?![\w])/i

const EXCLUDED_ROOTS: Record<string, string> = {
  'tests/': 'unit and database tests: fixtures write rows directly and never run against a production database',
  'e2e/': 'Playwright specs and their harness: they drive a scratch instance',
  'archive/': 'sealed retired code, not built or run',
  'docs/': 'documentation',
  'help-docs/': 'documentation',
  '.remember/': 'session notes',
  '.beads/': 'issue tracker data',
  '.beads-hooks/': 'issue tracker hooks',
  'public/': 'static assets',
  'prisma/migrations/': 'applied once, in order, by the migration runner; a migration cannot be a standing writer',
  'app/generated/': 'the generated Prisma client',
}
const SOURCE_FILE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/
const TEST_FILE = /\.(test|spec)\.(ts|tsx|js|mjs)$/
const TEXT_SQL_FILE = /\.(sql|sh|bash|py)$/

type Audited =
  | { sites: number; verdict: 'LOCKED'; uses: string[]; why: string }
  | { sites: number; verdict: 'CALLER_LOCKS'; callers: Array<{ file: string; uses: string }>; why: string }
  | { sites: number; verdict: 'SINGLE_STATEMENT' | 'NOT_APPLICABLE'; why: string }

const AUDITED: Record<string, Audited> = {
  'lib/connectors/mintsoft/sync/booked-in-service.ts': {
    sites: 4, verdict: 'LOCKED', uses: ['lockStockTransfers', 'lockPurchaseOrders', 'lockWmsAsnMaps', 'lockWmsAsnLineMaps'],
    why: 'the booked-in transaction takes the parents (2), the header (3) and every line row (4) before its first write',
  },
  'lib/domain/wms/transfer-dispatch-cancel-asn.ts': {
    sites: 1, verdict: 'LOCKED', uses: ['lockWmsAsnMaps'],
    why: 'closes the headers it has just locked at step 3; its caller holds the transfer (2a) and takes the line rows (4) afterwards',
  },
  'lib/domain/wms/asn-close-short.ts': {
    sites: 1, verdict: 'LOCKED', uses: ['lockPurchaseOrders', 'lockWmsAsnMaps'],
    why: 'purchase order (2b), then the header (3), then a compare-and-set close; it writes no line row',
  },
  'lib/domain/wms/pending-asn-retirement.ts': {
    sites: 3, verdict: 'LOCKED', uses: ['lockStockTransfers', 'lockPurchaseOrders', 'lockWmsAsnMaps', 'lockWmsAsnLineMaps'],
    why: 'retire and delete run only after lockPendingAsnReservation has taken 2 -> 3 -> 4 in the same transaction',
  },
  'lib/domain/wms/retired-asn-credit-fold.ts': {
    sites: 1, verdict: 'LOCKED', uses: ['lockWmsAsnMaps', 'lockWmsAsnLineMaps'],
    why: 'takes the closed headers (3) and their line rows (4) on entry; a goods order takes them earlier, inside the revaluation scope lock, before its cost layers (6)',
  },
  'lib/connectors/mintsoft/sync/stock-sync.ts': {
    sites: 1, verdict: 'LOCKED', uses: ['lockStockTransfers', 'lockPurchaseOrdersWithCostRows', 'lockWmsAsnMaps', 'lockWmsAsnLineMaps'],
    why: 'the WMS alignment takes 2 -> 3 -> 4 over everything discovery saw, then stock levels (5) and cost layers (6)',
  },
  'app/actions/mintsoft-sync.ts': {
    sites: 21, verdict: 'LOCKED', uses: ['lockPurchaseOrders', 'lockStockTransfers', 'lockWmsAsnMaps', 'lockPendingAsnReservation', 'lockPendingTransferAsnReservation', 'disposePendingAsnReservation'],
    why: 'reserve, revalidate, discard and finalize hold the parent (2) and take the header (3) and lines (4) through the shared helpers; the two claim stamps and the two failure demotions are single autocommit statements on one header',
  },
  'lib/domain/inventory/transfer-landed-quantity.ts': {
    sites: 1, verdict: 'CALLER_LOCKS',
    callers: [{ file: 'lib/domain/inventory/transfer-execution.ts', uses: 'lockWmsAsnLineMapsForTransferLines' }],
    why: 'absorbWmsSnapshotCreditIntoQtyReceived writes line rows that receiveTransfer locked (step 4) right after the transfer row (2a)',
  },
  'lib/domain/wms/watchdog-sweep.ts': {
    sites: 1, verdict: 'SINGLE_STATEMENT',
    why: 'a compare-and-set stamp of one header: it holds no other lock when it takes this one and takes none while waiting, so it can only queue behind a holder, never cross it',
  },
  'app/api/e2e/mintsoft/route.ts': {
    sites: 3, verdict: 'NOT_APPLICABLE',
    why: 'the e2e fixture reset: only mounted on a scratch instance with no concurrent WMS traffic',
  },
  'app/actions/reset.ts': {
    sites: 2, verdict: 'NOT_APPLICABLE',
    why: 'the full data reset deletes every WMS row; an operator action run with the system quiesced, ordered by foreign key, not by the lock order',
  },
}

function trackedFiles(): string[] {
  return execFileSync('git', ['ls-files', '-z'], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0')
    .filter(Boolean)
    .filter((file) => !Object.keys(EXCLUDED_ROOTS).some((root) => file.startsWith(root)))
    .filter((file) => !TEST_FILE.test(file))
    .filter((file) => SOURCE_FILE.test(file) || TEXT_SQL_FILE.test(file))
}

const delegateName = (node: ts.Node): string | null => {
  if (ts.isPropertyAccessExpression(node)) return DELEGATES.has(node.name.text) ? node.name.text : null
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    return DELEGATES.has(node.argumentExpression.text) ? node.argumentExpression.text : null
  }
  return null
}

type Finding = { kind: 'write' | 'unfollowable'; line: number; text: string }

function scanSource(file: string, source: string): Finding[] {
  const findings: Finding[] = []
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const lineOf = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
  const rawText = (node: ts.Node): string | null => {
    if (ts.isStringLiteralLike(node)) return node.text
    if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map((span) => span.literal.text).join(' ')
    return null
  }
  const visit = (node: ts.Node) => {
    // A delegate method call: `<x>.wmsAsnMap.updateMany(...)`.
    if (ts.isCallExpression(node) && (ts.isPropertyAccessExpression(node.expression) || ts.isElementAccessExpression(node.expression))) {
      const callee = node.expression
      const method = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isStringLiteralLike(callee.argumentExpression) ? callee.argumentExpression.text : null
      if (method && delegateName(callee.expression) && WRITE_METHODS.has(method)) {
        findings.push({ kind: 'write', line: lineOf(node), text: node.getText(sf).slice(0, 80) })
      }
    }
    // A delegate reference that is not the receiver of a read or write method: assigned, destructured, passed to a helper.
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && delegateName(node)) {
      const parent = node.parent
      const method = parent && ts.isPropertyAccessExpression(parent) && parent.expression === node ? parent.name.text : null
      if (!method || !(WRITE_METHODS.has(method) || READ_METHODS.has(method))) {
        findings.push({ kind: 'unfollowable', line: lineOf(node), text: node.getText(sf).slice(0, 80) })
      }
    }
    // Destructuring a delegate: `const { wmsAsnMap } = tx`.
    if (ts.isBindingElement(node) && ts.isIdentifier(node.name) && DELEGATES.has(((node.propertyName ?? node.name) as ts.Identifier).text)) {
      findings.push({ kind: 'unfollowable', line: lineOf(node), text: node.getText(sf).slice(0, 80) })
    }
    // A nested write through a relation: `{ wmsAsnMaps: { create: ... } }`.
    if (ts.isPropertyAssignment(node) && ts.isObjectLiteralExpression(node.initializer)) {
      const key = ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name) ? node.name.text : null
      const relation = key !== null && NESTED_FROM_PARENT.has(key)
      if (relation && node.initializer.properties.some((p) => p.name && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) && NESTED_WRITE_OPS.has(p.name.text))) {
        findings.push({ kind: 'write', line: lineOf(node), text: `nested ${key}` })
      }
    }
    const raw = rawText(node)
    if (raw !== null && RAW_WRITE.test(raw)) findings.push({ kind: 'write', line: lineOf(node), text: raw.slice(0, 80) })
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return findings
}

function scanText(source: string): Finding[] {
  return source.split('\n').flatMap((text, index) => (RAW_WRITE.test(text) ? [{ kind: 'write' as const, line: index + 1, text: text.trim().slice(0, 80) }] : []))
}

function census() {
  const byFile = new Map<string, Finding[]>()
  for (const file of trackedFiles()) {
    const source = readFileSync(`${cwd}${file}`, 'utf8')
    const quick = /wmsAsn|wms_asn_(line_)?maps/.test(source)
    if (!quick) continue
    const findings = SOURCE_FILE.test(file) ? scanSource(file, source) : scanText(source)
    if (findings.length > 0) byFile.set(file, findings)
  }
  return byFile
}

test('no file contains a use of the ASN delegates the census cannot follow', () => {
  const lost = [...census()].flatMap(([file, findings]) => findings.filter((f) => f.kind === 'unfollowable').map((f) => `${file}:${f.line} ${f.text}`))
  assert.deepEqual(lost, [], 'a delegate held in a variable or passed to a helper hides its writes from this census: call the delegate directly, or extend the census')
})

test('every writer of wms_asn_maps / wms_asn_line_maps is audited against the global lock order, with an exact count', () => {
  const found = census()
  const actual = new Map([...found].map(([file, findings]) => [file, findings.filter((f) => f.kind === 'write').length] as const).filter(([, n]) => n > 0))
  const unlisted = [...actual].filter(([file]) => !(file in AUDITED)).map(([file, n]) => `${file} (${n} write site(s))`)
  assert.deepEqual(unlisted, [], 'a new writer of the ASN tables: audit it against lib/domain/wms/transfer-asn-lock-order.ts (parent 2, header 3, lines 4, then 5/6), route it through those helpers, and list it in AUDITED')
  const stale = Object.keys(AUDITED).filter((file) => !actual.has(file))
  assert.deepEqual(stale, [], 'an AUDITED entry that no writer matches: remove it')
  const drifted = Object.entries(AUDITED).filter(([file, entry]) => actual.get(file) !== entry.sites).map(([file, entry]) => `${file}: audited ${entry.sites}, found ${actual.get(file)}`)
  assert.deepEqual(drifted, [], 'the number of write sites changed: re-audit the new site and update the count')
})

test('every audited LOCKED writer still references the lock helpers that put it in order, and every CALLER_LOCKS caller still takes its lock', () => {
  const problems: string[] = []
  for (const [file, entry] of Object.entries(AUDITED)) {
    const source = readFileSync(`${cwd}${file}`, 'utf8')
    if (entry.verdict === 'LOCKED') {
      for (const helper of entry.uses) if (!new RegExp(`\\b${helper}\\b`).test(source)) problems.push(`${file} no longer references ${helper}`)
    }
    if (entry.verdict === 'CALLER_LOCKS') {
      for (const caller of entry.callers) {
        if (!new RegExp(`\\b${caller.uses}\\b`).test(readFileSync(`${cwd}${caller.file}`, 'utf8'))) problems.push(`${caller.file} no longer calls ${caller.uses}`)
      }
    }
    assert.ok(entry.why.length >= 40, `${file}: say why this writer is in order`)
  }
  assert.deepEqual(problems, [])
})

test('the census can fail: a synthetic writer is found, and a comment that merely names the table is not', () => {
  const writer = scanSource('x.ts', "export async function f(tx: any) { await tx.wmsAsnMap.updateMany({ where: {}, data: {} }); await tx.$executeRaw`UPDATE wms_asn_line_maps SET note = null` }")
  assert.equal(writer.filter((f) => f.kind === 'write').length, 2)
  assert.equal(scanSource('x.ts', "// tx.wmsAsnMap.updateMany(...) and UPDATE wms_asn_maps\nexport const a = 1").length, 0)
  assert.equal(scanSource('x.ts', 'export function g(tx: any) { const d = tx.wmsAsnLineMap; return d }').filter((f) => f.kind === 'unfollowable').length, 1)
  assert.equal(scanSource('x.ts', 'export async function h(tx: any) { return tx.wmsAsnMap.findMany({}) }').length, 0)
})
