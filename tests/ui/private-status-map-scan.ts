import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'

/**
 * Finds private status -> appearance / wording maps in screen code, by syntax:
 *  - an object literal keyed by two or more ENUM_LIKE codes, or state words in any case (`ready`, `inTransit`), whose values
 *    carry colour classes or badge variants; also any such object held in a `...status` / `...state` / `...stage` name;
 *  - an object literal keyed by two or more record status codes or state words whose values are words: a private wording map;
 *  - a ternary, `if` or `switch` on a `...status` / `...state` value against a code that yields colour classes, whatever
 *    the shape of the `if` branch (a block of several statements, an assignment, an `else`).
 */
const CODE = /^[A-Z][A-Z0-9_]+$/
const APPEARANCE =
  /(?:^|[\s:])(?:bg|text|border|ring)-(?:red|green|amber|yellow|blue|indigo|purple|orange|emerald|sky|slate|gray|zinc|teal|violet|rose|cyan|lime|pink|fuchsia|stone|destructive|primary|muted|danger|warning|success|info|neutral)\b/
const VARIANT = /^(?:default|secondary|outline|destructive)$/
const STATUS_NAME = /(?:status|state|stage)(?:es|s)?(?:_?(?:colou?rs?|class(?:es|name)?|styles?|tones?|variants?|badges?|map))?$/i
const COMPARED = /^[A-Za-z][A-Za-z0-9_-]+$/

/** Codes that name a state of a record. Two or more of them as keys is a status map. */
const STATUS_CODES = new Set([
  'DRAFT', 'PENDING', 'PENDING_PAYMENT', 'ON_HOLD', 'PROCESSING', 'ALLOCATED', 'PICKING', 'PACKING', 'PACKED', 'SHIPPED',
  'COMPLETED', 'DELIVERED', 'CANCELLED', 'RFQ_SENT', 'QUOTE_RECEIVED', 'PO_SENT', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CLOSED',
  'INVOICED', 'PARTIALLY_RETURNED', 'RETURNED', 'IN_TRANSIT', 'IN_PROGRESS', 'ACTIVE', 'EOL', 'ARCHIVED', 'SYNCED', 'FAILED',
])

/** State words that are not Prisma codes but name a state when written in any case. Tone names (warning, success) are left out. */
const STATE_WORDS = new Set([
  ...STATUS_CODES, 'READY', 'PARTIAL', 'DISPATCHED', 'OVERDUE', 'EXPIRED', 'QUARANTINED', 'QUEUED', 'HELD', 'UNMATCHED',
  'RUNNING', 'SUCCEEDED', 'OPEN', 'RESOLVED', 'CURRENTLY_NEGATIVE', 'HISTORICAL_NEGATIVE',
])

const isStateKey = (name: string) => STATE_WORDS.has(name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/-/g, '_').toUpperCase())

/** The name of the variable or property an object literal is held in. */
function holderName(node: ts.Node): string {
  let parent = node.parent
  while (ts.isAsExpression(parent) || ts.isSatisfiesExpression(parent) || ts.isParenthesizedExpression(parent)) parent = parent.parent
  return (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)) && ts.isIdentifier(parent.name) ? parent.name.text : ''
}

function strings(node: ts.Node): string[] {
  const out: string[] = []
  const visit = (n: ts.Node) => {
    if (ts.isStringLiteralLike(n)) out.push(n.text)
    else if (ts.isTemplateExpression(n)) out.push(n.head.text, ...n.templateSpans.map((s) => s.literal.text))
    ts.forEachChild(n, visit)
  }
  visit(node)
  return out
}

const hasAppearance = (node: ts.Node) => strings(node).some((s) => APPEARANCE.test(s) || VARIANT.test(s))
const hasColour = (node: ts.Node) => strings(node).some((s) => APPEARANCE.test(s))

const keyName = (p: ts.ObjectLiteralElementLike): string =>
  p.name && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) ? p.name.text : ''

/** Is this a comparison of a status-like expression with a code ('SHIPPED', 'failed')? */
function isStatusTest(node: ts.Node, source: ts.SourceFile): boolean {
  let found = false
  const visit = (n: ts.Node) => {
    if (found) return
    if (ts.isBinaryExpression(n)) {
      const op = n.operatorToken.kind
      if (op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsEqualsToken) {
        for (const [a, b] of [[n.left, n.right], [n.right, n.left]] as const) {
          if (ts.isStringLiteralLike(b) && COMPARED.test(b.text) && STATUS_NAME.test(a.getText(source))) found = true
        }
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(node)
  return found
}

export function scanSource(fileName: string, text: string): { line: number; kind: string }[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const hits: { line: number; kind: string }[] = []
  const hit = (node: ts.Node, kind: string) =>
    hits.push({ line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, kind })
  const visit = (n: ts.Node) => {
    if (ts.isObjectLiteralExpression(n)) {
      const coded = n.properties.filter((p) => CODE.test(keyName(p)) || isStateKey(keyName(p))
        || (keyName(p) !== '' && STATUS_NAME.test(holderName(n))))
      if (coded.filter((p) => hasAppearance(p)).length >= 2) hit(n, 'appearance map')
      else if (coded.filter((p) => isStateKey(keyName(p)) && ts.isPropertyAssignment(p)
        && (ts.isStringLiteralLike(p.initializer) || (ts.isObjectLiteralExpression(p.initializer) && p.initializer.properties.some((q) => keyName(q) === 'label')))
        && strings(p.initializer).some((s) => /^[A-Z][a-z]/.test(s))).length >= 2) hit(n, 'wording map')
    } else if (ts.isConditionalExpression(n) && isStatusTest(n.condition, source) && (hasColour(n.whenTrue) || hasColour(n.whenFalse))) {
      hit(n, 'status ternary')
    } else if (ts.isIfStatement(n) && isStatusTest(n.expression, source)
      && (hasColour(n.thenStatement) || (n.elseStatement !== undefined && !ts.isIfStatement(n.elseStatement) && hasColour(n.elseStatement)))) {
      hit(n, 'status if')
    } else if (ts.isSwitchStatement(n) && STATUS_NAME.test(n.expression.getText(source))) {
      const returns: ts.Node[] = []
      const collect = (c: ts.Node) => { if (ts.isReturnStatement(c)) returns.push(c); ts.forEachChild(c, collect) }
      collect(n.caseBlock)
      if (returns.some(hasColour)) hit(n, 'status switch')
    }
    ts.forEachChild(n, visit)
  }
  visit(source)
  return hits
}

export function scanTree(root: string, dirs: string[]): Record<string, { line: number; kind: string }[]> {
  const out: Record<string, { line: number; kind: string }[]> = {}
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) { if (entry.name !== 'generated' && entry.name !== 'node_modules') walk(path) }
      else if (/\.tsx?$/.test(entry.name)) {
        const hits = scanSource(path, readFileSync(path, 'utf8'))
        if (hits.length) out[relative(root, path)] = hits
      }
    }
  }
  for (const dir of dirs) walk(join(root, dir))
  return out
}
