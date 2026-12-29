import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

/**
 * CENSUS of hand-written "how much is still to come" arithmetic.
 *
 * THE RULE. What is still to come on a purchase-order line is worked out in
 * lib/domain/inventory/po-line-landed-quantity.ts and nowhere else: a subtraction or a comparison between an
 * ORDERED quantity (`qty`, `lineQty`, `qtyOrdered`, `ordered`) and an ARRIVED one (`qtyReceived`, `landed`,
 * `received`) written anywhere else would silently ignore whatever that module learns about a line next.
 *
 * The scan is textual, so it also finds the same words about transfers, sales returns, imports and prose.
 * Every file it finds is listed below with its number of hits and why that is a DIFFERENT question.
 * A new hit, in a listed file or a new one, fails here.
 *
 * LIMIT, so a pass is not proof: RENAMED COPIES ARE NOT DETECTED. Once a quantity is held under another name
 * (`const q = line.qty; ... q - got`) the scan cannot see it. Only review catches that.
 */

const ROOT = process.cwd()
const MODULE = 'lib/domain/inventory/po-line-landed-quantity.ts'

const ORDERED = String.raw`\b(?:qty|lineQty|qtyOrdered|orderedQty|ordered)\b`
const ARRIVED = String.raw`(?:\bqtyReceived\b|\bqty_received\b|\bqtyReturned\b|\blandedQty\w*|\blanded\b|\breceivedQty\b|\breceived\b)`
/** What may sit between an operand and the operator: closers, member access, wrappers and casts. No statement or argument breaks; a new line only before `.` or an operator. */
const NEAR = String.raw`(?:[\w.?!()\[\]" \t]|\n[ \t]*(?=[.\-<>])){0,50}?`
const OPERATOR = String.raw`(?:-(?![->=])|(?<![=\-<])[<>]=?(?![<>])|\.\s*(?:sub|minus|gt|gte|lt|lte|comparedTo)\s*\()`

const FORMS: Array<{ name: string; regex: RegExp }> = [
  { name: 'ordered op arrived', regex: new RegExp(`${ORDERED}${NEAR}${OPERATOR}\\s*${NEAR}${ARRIVED}`, 'g') },
  { name: 'arrived op ordered', regex: new RegExp(`${ARRIVED}${NEAR}${OPERATOR}\\s*${NEAR}${ORDERED}`, 'g') },
  { name: 'subtract helper', regex: new RegExp(`\\bsubtract\\w*\\(\\s*${NEAR}${ORDERED}${NEAR},\\s*${NEAR}${ARRIVED}`, 'g') },
  { name: 'column reference filter', regex: /\bfields\.(?:qty|qtyReceived)\b/g },
]

function code(text: string): string {
  // Line numbers survive the stripping, so a failure points at the source line.
  return text.replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, '')).replace(/^[ \t]*(?:\/\/|\*|--).*$/gm, '').replace(/([^:'"`\\])\/\/.*$/gm, '$1')
}

/** Matching LINES, so two forms matching one expression count once. */
function hitLines(text: string): number[] {
  const stripped = code(text)
  const lines = new Set<number>()
  for (const form of FORMS) {
    for (const match of stripped.matchAll(form.regex)) lines.add(stripped.slice(0, match.index).split('\n').length)
  }
  return [...lines].sort((a, b) => a - b)
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'generated' || name.startsWith('.')) continue
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (/\.(ts|tsx|mts|cts|mjs|js|sql)$/.test(name)) out.push(full)
  }
  return out
}

const ALLOWED: Record<string, { hits: number; why: string }> = {
  'app/(dashboard)/stock-control/transfers/transfer-list.tsx': { hits: 2, why: 'transfer lines, which have their own landed rule' },
  'lib/domain/inventory/transfer-landed-quantity.ts': { hits: 2, why: 'transfer lines, which have their own landed rule (one hit is the brand name)' },
  'lib/domain/wms/transfer-over-receipt.ts': { hits: 1, why: 'transfer lines, which have their own landed rule' },
  'lib/domain/inventory/return-parcel-ledger.ts': { hits: 1, why: 'sales returns: what a customer return still owes, not a purchase order' },
  'lib/domain/sales/return-expectation-receipt.ts': { hits: 2, why: 'sales returns: what a customer return still owes, not a purchase order' },
  'lib/domain/sales/return-expectation-writeoff.ts': { hits: 2, why: 'sales returns: what a customer return still owes, not a purchase order' },
  'lib/domain/workflows/return-expectation-state.ts': { hits: 1, why: 'sales returns: what a customer return still owes, not a purchase order' },
  'lib/domain/returns/goods-in-units.ts': { hits: 1, why: 'sales returns: units a customer return still has on the way, not a purchase order' },
  'app/actions/pegging.ts': { hits: 2, why: 'PEG quantity less what the peg has received, not a purchase-order line' },
  'lib/domain/sales/peg-service.ts': { hits: 5, why: 'PEG quantity less what the peg has received, not a purchase-order line' },
  'lib/domain/accounting/grir-opening-balance.ts': { hits: 1, why: 'accounting: landed less returned less billed, the GR/IR balance of a line' },
  'lib/domain/inventory/invariants.ts': { hits: 1, why: 'integrity check: a cost layer against its stock movement (receivedQty of the LAYER)' },
  'lib/domain/purchasing/landed-cost-service.ts': { hits: 1, why: 'cost: the line value pro-rated over the landed units, not a remainder' },
  'lib/domain/purchasing/po-close-short.ts': { hits: 1, why: 'billing: units billed beyond what landed' },
  'lib/domain/purchasing/purchase-bill-fx.ts': { hits: 1, why: 'billing: units billed beyond what was received' },
  'lib/domain/purchasing/purchasing-analytics.ts': { hits: 1, why: 'supplier scorecard: received less ordered, a historical variance' },
  'lib/first-load/transform.ts': { hits: 2, why: 'import arithmetic on the columns of an opening file' },
  'lib/reconciliation-pack/purchase-order-items.ts': { hits: 1, why: 'the Qoblex side of the reconciliation: the columns of its report' },
  'lib/reconciliation-pack/qoblex-source.ts': { hits: 2, why: 'validation of the columns of a Qoblex report' },
  'lib/reconciliation-pack/constants.ts': { hits: 1, why: 'prose: the description of that reconciliation' },
  'lib/releases.ts': { hits: 1, why: 'prose: a release note' },
  'lib/connectors/mintsoft/sync/stock-sync.ts': { hits: 1, why: 'a different question: the ASN-shadow hold, which asks what IMS itself has received (tests/mintsoft-asn-shadow-hold-scope.test.ts)' },
}

function scan(): Map<string, number[]> {
  const found = new Map<string, number[]>()
  for (const dir of ['app', 'lib', 'scripts', 'components']) {
    for (const file of walk(path.join(ROOT, dir))) {
      const rel = path.relative(ROOT, file)
      if (rel === MODULE) continue
      const hits = hitLines(readFileSync(file, 'utf8'))
      if (hits.length > 0) found.set(rel, hits)
    }
  }
  return found
}

test('every hand-written ordered-against-arrived expression outside the shared module is listed with its reason', () => {
  const problems: string[] = []
  const found = scan()
  for (const [file, lines] of found) {
    const allowed = ALLOWED[file]
    if (!allowed) problems.push(`${file}: ${lines.length} unlisted (lines ${lines.join(', ')})`)
    else if (allowed.hits !== lines.length) problems.push(`${file}: listed ${allowed.hits}, found ${lines.length} (lines ${lines.join(', ')})`)
  }
  for (const file of Object.keys(ALLOWED)) if (!found.has(file)) problems.push(`${file}: listed but nothing found; remove the entry`)
  assert.deepEqual(problems, [], `Work out what is still to come in ${MODULE}, or list the reader here with its reason:\n${problems.join('\n')}`)
})

test('the scan finds a planted example of each form', () => {
  const planted: Record<string, string> = {
    'Decimal': 'const left = toDecimal(line.qty).sub(toDecimal(line.qtyReceived))',
    'Decimal chain over lines': 'const left = toDecimal(line.qty)\n  .sub(line.qtyReceived)',
    'Decimal landed': 'const left = poLine.qty.sub(landed.qty)',
    'plain number': 'const due = Math.max(0, l.qty - l.qtyReceived)',
    'plain number wrapped': 'const due = Number(line.qty) - Number(line.qtyReceived) - Number(line.qtyReturned)',
    'number against landed': 'droppedQty += Math.max(0, Number(line.qty) - landed)',
    'comparison': 'const open = po.lines.filter((line) => Number(line.qty) > Number(line.qtyReceived))',
    'reversed comparison': 'const done = line.qtyReceived >= line.qty',
    'Decimal comparison': 'new Prisma.Decimal(line.qty).gt(line.qtyReceived)',
    'helper': 'const left = subtractMoney(line.qty, line.qtyReceived)',
    'Prisma filter': 'where: { qtyReceived: { lt: db.purchaseOrderLine.fields.qty } }',
    'SQL': 'const rows = await db.$queryRaw`SELECT pol.qty - pol."qtyReceived" FROM purchase_order_lines pol`',
    'SQL coalesce': 'sql`SUM(l.qty - COALESCE(l."qtyReceived", 0))`',
    'SQL predicate': "const text = 'WHERE l.\"qtyReceived\" < l.qty'",
  }
  assert.deepEqual(Object.entries(planted).filter(([, text]) => hitLines(text).length !== 1).map(([name]) => name), [])
  // and what it must leave alone
  for (const text of ['const x = line.qty * unitCost', 'data: { qtyReceived: { increment: qty } }', 'select: { qty: true, qtyReceived: true }', '// qty - qtyReceived in a comment']) {
    assert.deepEqual(hitLines(text), [], text)
  }
})

/**
 * THE REPLACEMENT AND CLOSED-SHORT COLUMNS ARE READ WHEREVER WHAT WAS RECEIVED IS READ.
 *
 * tsc refuses a Prisma select that reaches the shared module without `qtyReopened`, `qtyReplaced`, `qtyClosedShort` and
 * `qtyClosedBilled`, but not one whose result is cast to a row type, or one that does its own reading, and it sees nothing
 * inside raw SQL. So: every select of `qtyReceived: true` also selects all four, and every raw SQL text over
 * purchase_order_lines that names "qtyReceived" names all four. What is listed below reads a
 * different table (receipt and transfer lines have their own qtyReceived) or asks a physical question.
 */
const SELECTS = /\bqtyReceived\s*:\s*true\b/g
const LINE_COLUMNS = ['qtyReopened', 'qtyReplaced', 'qtyClosedShort', 'qtyClosedBilled']
const ALL_SELECTED = LINE_COLUMNS.map((column) => new RegExp(`\\b${column}\\s*:\\s*true\\b`))

/** The object literal the position sits in, from its opening brace to its closing one. */
function enclosingObject(text: string, at: number): string {
  let start = at
  for (let depth = 0; start >= 0; start--) {
    if (text[start] === '}') depth++
    else if (text[start] === '{') { if (depth === 0) break; depth-- }
  }
  let end = at
  for (let depth = 0; end < text.length; end++) {
    if (text[end] === '{') depth++
    else if (text[end] === '}') { if (depth === 0) break; depth-- }
  }
  return text.slice(Math.max(0, start), end + 1)
}

function selectsWithoutReplacementColumns(text: string): number[] {
  const stripped = code(text)
  return [...stripped.matchAll(SELECTS)]
    .filter((match) => {
      const object = enclosingObject(stripped, match.index)
      return !ALL_SELECTED.every((column) => column.test(object))
    })
    .map((match) => stripped.slice(0, match.index).split('\n').length)
}

const LITERAL = /`(?:\\[\s\S]|[^`\\])*`|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/g

function sqlWithoutReplacementColumns(text: string): number[] {
  const stripped = code(text)
  return [...stripped.matchAll(LITERAL)]
    .filter(([literal]) => /\bpurchase_order_lines\b/.test(literal) && /\bqtyReceived\b/.test(literal))
    .filter(([literal]) => !LINE_COLUMNS.every((column) => new RegExp(`\\b${column}\\b`).test(literal)))
    .map((match) => stripped.slice(0, match.index).split('\n').length)
}

const UNPAIRED_SELECTS: Record<string, { hits: number; why: string }> = {
  'app/actions/mintsoft-sync.ts': { hits: 3, why: 'transfer lines, which have their own qtyReceived' },
  'app/actions/products.ts': { hits: 4, why: 'transfer lines, which have their own qtyReceived' },
  'app/actions/purchase-orders.ts': { hits: 2, why: 'one is receipt lines (their own qtyReceived); the other is the physical limit on what a return may send back' },
  'app/actions/purchase-stats.ts': { hits: 1, why: 'receipt lines, which have their own qtyReceived' },
  'app/actions/transfers.ts': { hits: 1, why: 'transfer lines, which have their own qtyReceived' },
  'lib/connectors/mintsoft/sync/booked-in-service.ts': { hits: 5, why: 'three are transfer lines; two are purchase lines read for book-in identity and cost allocation over the ordered quantity, not for units still to come' },
  'lib/connectors/mintsoft/sync/stock-sync.ts': { hits: 3, why: 'transfer lines, which have their own qtyReceived' },
  'lib/domain/accounting/uncredited-in-transit-returns.ts': { hits: 1, why: 'sales return expectation lines, which have their own qtyReceived' },
  'lib/domain/inventory/inventory-ledger-reports.ts': { hits: 2, why: 'transfer lines, which have their own qtyReceived' },
  'lib/domain/inventory/product-lifecycle-archive.ts': { hits: 1, why: 'transfer lines, which have their own qtyReceived' },
  'lib/domain/inventory/return-parcel-ledger.ts': { hits: 1, why: 'sales return expectation lines, which have their own qtyReceived' },
  'lib/domain/inventory/transfer-execution.ts': { hits: 3, why: 'transfer lines, which have their own qtyReceived' },
  'lib/domain/purchasing/arrival-date.ts': { hits: 1, why: 'receipt lines, which have their own qtyReceived' },
  'lib/domain/purchasing/purchase-return.ts': { hits: 1, why: 'physical: what was received and can be sent back, whether or not a replacement is awaited' },
  'lib/domain/purchasing/receipt-replay.ts': { hits: 1, why: 'receipt lines, which have their own qtyReceived' },
  'lib/domain/sales/return-expectation-receipt.ts': { hits: 1, why: 'sales return expectation lines, which have their own qtyReceived' },
  'lib/domain/sales/return-expectation-writeoff.ts': { hits: 2, why: 'sales return expectation lines, which have their own qtyReceived' },
  'lib/domain/sales/return-expectation.ts': { hits: 1, why: 'sales return expectation lines, which have their own qtyReceived' },
  'lib/domain/returns/goods-in-units.ts': { hits: 1, why: 'sales return expectation lines, which have their own qtyReceived' },
  'lib/domain/sales/return-restock-cost.ts': { hits: 1, why: 'sales return expectation lines, which have their own qtyReceived' },
  'lib/mobile/supplier-returns.ts': { hits: 2, why: 'physical: what was received and can be sent back, whether or not a replacement is awaited' },
  'lib/mobile/transfers.ts': { hits: 1, why: 'transfer lines, which have their own qtyReceived' },
  'lib/qoblex-delta/apply-ims.ts': { hits: 1, why: 'receipt lines, which have their own qtyReceived' },
  'scripts/compare-purchase-and-cogs-reports.ts': { hits: 2, why: 'receipt lines, which have their own qtyReceived' },
  'scripts/csv-import-e2e-fixture.ts': { hits: 1, why: 'transfer lines, which have their own qtyReceived' },
}
const UNPAIRED_SQL: Record<string, { hits: number; why: string }> = {
  'lib/domain/wms/pending-asn-retirement.ts': { hits: 1, why: 'prose in a note naming the column, not a query' },
}

function unpaired(find: (text: string) => number[], allowed: Record<string, { hits: number; why: string }>): string[] {
  const problems: string[] = []
  const seen = new Set<string>()
  for (const dir of ['app', 'lib', 'scripts', 'components']) {
    for (const file of walk(path.join(ROOT, dir))) {
      const rel = path.relative(ROOT, file)
      const lines = find(readFileSync(file, 'utf8'))
      if (lines.length === 0) continue
      seen.add(rel)
      if (allowed[rel]?.hits !== lines.length) problems.push(`${rel}: listed ${allowed[rel]?.hits ?? 0}, found ${lines.length} (lines ${lines.join(', ')})`)
    }
  }
  for (const file of Object.keys(allowed)) if (!seen.has(file)) problems.push(`${file}: listed but nothing found; remove the entry`)
  return problems
}

test('every select of qtyReceived also selects the replacement and closed-short columns, or is listed', () => {
  const problems = unpaired(selectsWithoutReplacementColumns, UNPAIRED_SELECTS)
  assert.deepEqual(problems, [], `Select ${LINE_COLUMNS.join(', ')} too, or list the reader with its reason:\n${problems.join('\n')}`)
})

test('every raw SQL reader of purchase_order_lines.qtyReceived also reads the replacement and closed-short columns, or is listed', () => {
  const problems = unpaired(sqlWithoutReplacementColumns, UNPAIRED_SQL)
  assert.deepEqual(problems, [], `Read ${LINE_COLUMNS.join(', ')} too, or list the reader with its reason:\n${problems.join('\n')}`)
})

test('the column scans find a planted omission and accept the complete form', () => {
  const all = LINE_COLUMNS.map((column) => `${column}: true`).join(', ')
  assert.equal(selectsWithoutReplacementColumns('db.purchaseOrderLine.findMany({ select: { id: true, qtyReceived: true } })').length, 1)
  assert.equal(selectsWithoutReplacementColumns(`({ select: { qtyReceived: true, qtyReopened: true, qtyClosedShort: true, qtyClosedBilled: true, lines: { select: { qtyReplaced: true } } } })`).length, 0, 'the whole object is read')
  assert.equal(selectsWithoutReplacementColumns(`({ a: { select: { qtyReceived: true } }, b: { select: { ${all} } } })`).length, 1, 'a sibling does not count')
  assert.equal(selectsWithoutReplacementColumns(`({ select: { qtyReceived: true, ${all} } })`).length, 0)
  const names = LINE_COLUMNS.map((column) => `l."${column}"`).join(', ')
  assert.equal(sqlWithoutReplacementColumns(`sql\`SELECT l."qtyReceived", ${names} FROM purchase_order_lines l\``).length, 0)
  for (const left of LINE_COLUMNS) {
    assert.equal(selectsWithoutReplacementColumns(`({ select: { qtyReceived: true, ${LINE_COLUMNS.filter((c) => c !== left).map((c) => `${c}: true`).join(', ')} } })`).length, 1, `${left} left out of a select`)
    assert.equal(sqlWithoutReplacementColumns(`sql\`SELECT l."qtyReceived", ${LINE_COLUMNS.filter((c) => c !== left).map((c) => `l."${c}"`).join(', ')} FROM purchase_order_lines l\``).length, 1, `${left} left out of SQL`)
  }
})
