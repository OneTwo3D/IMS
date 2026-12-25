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
 * Every file it finds is listed below with its number of hits and why that is a DIFFERENT question, or why it
 * is a KNOWN DIFFERENCE left as it was. A new hit, in a listed file or a new one, fails here.
 *
 * NOT DETECTED: arithmetic on renamed copies (`const q = line.qty; ... q - got`).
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
  'app/actions/pegging.ts': { hits: 2, why: 'PEG quantity less what the peg has received, not a purchase-order line' },
  'lib/domain/sales/peg-service.ts': { hits: 5, why: 'PEG quantity less what the peg has received, not a purchase-order line' },
  'lib/domain/accounting/grir-opening-balance.ts': { hits: 1, why: 'accounting: landed less returned less billed, the GR/IR balance of a line' },
  'lib/domain/inventory/invariants.ts': { hits: 1, why: 'integrity check: a cost layer against its stock movement (receivedQty of the LAYER)' },
  'lib/domain/purchasing/landed-cost-service.ts': { hits: 1, why: 'cost: the line value pro-rated over the landed units, not a remainder' },
  'lib/domain/purchasing/po-close-short.ts': { hits: 1, why: 'billing: units billed beyond what landed' },
  'lib/domain/purchasing/purchase-bill-fx.ts': { hits: 1, why: 'billing: units billed beyond what was received' },
  'lib/domain/purchasing/purchasing-analytics.ts': { hits: 1, why: 'supplier scorecard: received less ordered, a historical variance' },
  'lib/first-load/transform.ts': { hits: 2, why: 'import arithmetic on the columns of an opening file' },
  'lib/reconciliation-pack/purchase-order-items.ts': { hits: 2, why: 'reconciliation against the Qoblex report, defined by its own specification as ordered less qtyReceived' },
  'lib/reconciliation-pack/qoblex-source.ts': { hits: 2, why: 'validation of the columns of a Qoblex report' },
  'lib/reconciliation-pack/constants.ts': { hits: 1, why: 'prose: the description of that reconciliation' },
  'lib/releases.ts': { hits: 1, why: 'prose: a release note' },
  'app/actions/purchase-orders.ts': { hits: 1, why: 'KNOWN DIFFERENCE: qtyToReceive on the order page counts qtyReceived only' },
  'app/actions/purchase-stats.ts': { hits: 1, why: 'KNOWN DIFFERENCE: Purchase Statistics "Incoming" counts qtyReceived only' },
  'lib/domain/purchasing/outstanding-po-value.ts': { hits: 1, why: 'KNOWN DIFFERENCE: the dashboard Open POs value counts qtyReceived only' },
  'app/actions/mintsoft-sync.ts': { hits: 1, why: 'KNOWN DIFFERENCE: the ASN panel counts outstanding lines on qtyReceived only (the ASN itself is sized by the shared rule)' },
  'lib/connectors/mintsoft/sync/stock-sync.ts': { hits: 2, why: 'one lock superset that over-states on purpose, and one KNOWN DIFFERENCE: the "part-received line" filter counts qtyReceived only' },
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
