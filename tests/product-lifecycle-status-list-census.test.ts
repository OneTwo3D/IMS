import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import ts from 'typescript'

/**
 * Every LIST of product lifecycle statuses in app/, components/, lib/ and scripts/ names every status in the schema, or is
 * entered in {@link SHORT_LISTS} with the reason. The lists are found by reading the source, so a new one is seen.
 *
 * A list is two or more statuses in: an array (also of `{ value }` options), a union type, the keys or values of an object,
 * the comparisons or `case`s of one function, the `<option>`s or terms of one element, or one SQL or message string.
 * It is taken to be about products when it names a status no other kind of record has here (EOL, ARCHIVED, COMPONENT), or
 * the code around it says "lifecycle". A single comparison (`!== 'ARCHIVED'`) is not a list.
 *
 * A failure means: add the missing status to the list, or enter the list below and say why it leaves that status out.
 */
const ROOT = join(__dirname, '..')

const SCHEMA = readFileSync(join(ROOT, 'prisma/schema.prisma'), 'utf8')
const STATUSES = /enum ProductLifecycleStatus \{([^}]*)\}/.exec(SCHEMA)![1]!.split('\n').map((line) => line.trim()).filter((line) => /^[A-Z_]+$/.test(line))
const KNOWN = new Set(STATUSES)
const ONLY_PRODUCTS = ['EOL', 'ARCHIVED', 'COMPONENT']

type Exemption = { count: number; why: string }

/** `file | members` of a list that leaves a status out on purpose. */
const SHORT_LISTS: Record<string, Exemption> = {
  'app/(dashboard)/analytics/product-profitability/product-profitability-client.tsx | ACTIVE,ARCHIVED,COMPONENT': { count: 1, why: 'badge colours: Draft and End of life share the fallback colour' },
  'components/inventory/product-form.tsx | ARCHIVED,COMPONENT,DRAFT,EOL': { count: 2, why: 'what a parent forces on its variations: every status except Active' },
  'lib/connectors/xero/accounts.ts | ACTIVE,ARCHIVED': { count: 1, why: 'the status of an account in the accounting system, not of a product' },
  'lib/connectors/xero/tax-rate-list.ts | ACTIVE,ARCHIVED': { count: 1, why: 'the status of a tax rate in the accounting system, not of a product' },
  'lib/connectors/xero/tax-rates.ts | ACTIVE,ARCHIVED': { count: 3, why: 'the status of a tax rate in the accounting system, not of a product' },
  'lib/domain/inventory/product-lifecycle-archive.ts | ACTIVE,EOL': { count: 1, why: 'the automatic archive takes End of life only, under an Active parent' },
  'lib/domain/inventory/product-lifecycle-archive.ts | ARCHIVED,EOL': { count: 1, why: 'the old and new status the automatic archive records' },
  'lib/domain/sales/return-exchange.ts | ACTIVE,EOL': { count: 1, why: 'exchange items must be sellable; a Component is never sold' },
  'lib/first-load/qoblex-api/native-maps.ts | ACTIVE,DRAFT,EOL': { count: 1, why: 'maps the states of the old system, which has no Component' },
  'lib/reconciliation-pack/qoblex-native-map.ts | ACTIVE,DRAFT,EOL': { count: 1, why: 'maps the states of the old system, which has no Component' },
  'lib/first-load/spec.ts | ACTIVE,DRAFT': { count: 1, why: 'describes what a shop status maps to; the shop has no Component' },
  'lib/first-load/spec.ts | ACTIVE,COMPONENT,DRAFT': { count: 1, why: 'an apply-time check naming the statuses that can be purchased' },
  'lib/first-load/variant-parents.ts | ACTIVE,DRAFT': { count: 7, why: 'what a shop status maps to; the shop has no Component' },
  'lib/first-load/transform.ts | ACTIVE,DRAFT': { count: 1, why: 'what a shop status maps to; the shop has no Component' },
  'lib/first-load/transform.ts | ACTIVE,DRAFT,EOL': { count: 1, why: 'a warning about what a later shop push does with statuses taken from the old system' },
  'lib/first-load/transform.ts | ACTIVE,COMPONENT,DRAFT': { count: 1, why: 'a refusal message naming the statuses that can be purchased' },
  'lib/first-load/transform.ts | COMPONENT,DRAFT,EOL': { count: 1, why: 'keeps Component and End of life over a shop status; the others follow the shop' },
  'lib/first-load/transform.ts | ARCHIVED,DRAFT': { count: 1, why: 'compares transfer statuses and the Archived lifecycle, not one list' },
  'lib/products/lifecycle.ts | ARCHIVED,COMPONENT': { count: 3, why: 'never shown by the webshop, in either status; Draft and End of life are decided by the shop and hiding marks' },
  'lib/domain/product-master/copy/publish.ts | ARCHIVED,COMPONENT': { count: 1, why: 'why a product is not shown or published: the two statuses the webshop never shows' },
  'lib/domain/product-master/import/plan.ts | ARCHIVED,COMPONENT': { count: 1, why: 'the import publishes neither an archived product nor a Component' },
  'lib/products/lifecycle.ts | ACTIVE,EOL': { count: 2, why: 'sellable: a Draft and a Component are never sold' },
  'lib/products/lifecycle.ts | ACTIVE,COMPONENT,DRAFT': { count: 4, why: 'purchasable and reordered: not End of life or Archived' },
  'lib/products/lifecycle.ts | ACTIVE,COMPONENT,DRAFT,EOL': { count: 2, why: 'in operation and usable in kits: everything but Archived' },
  'lib/products/lifecycle.ts | ACTIVE,ARCHIVED,EOL': { count: 1, why: 'stock sync as before: Draft, and so Component, are not in it' },
  'lib/products/lifecycle.ts | ARCHIVED,COMPONENT,DRAFT': { count: 3, why: 'kept as drafts in the shop, and the own statuses that stand in the way of the webshop: Active and End of life do neither' },
  'lib/products/lifecycle.ts | ARCHIVED,COMPONENT,EOL': { count: 1, why: 'the statuses the shop never changes; Draft and Active follow the shop' },
  'lib/products/lifecycle.ts | ACTIVE,COMPONENT': { count: 1, why: 'the dashboard stock alerts' },
  'lib/domain/product-master/editor.ts | ARCHIVED,COMPONENT,DRAFT': { count: 2, why: 'the own statuses that stop the webshop selling a variation shown as sellable' },
  'lib/products/picker-search.ts | ACTIVE,COMPONENT,DRAFT,EOL': { count: 3, why: 'stock and kit pickers: everything but Archived' },
  'lib/products/picker-search.ts | ACTIVE,COMPONENT,DRAFT': { count: 1, why: 'purchase orders: not End of life or Archived' },
  'lib/products/picker-search.ts | ACTIVE,DRAFT,EOL': { count: 1, why: 'the successor of a discontinued product is one customers are sent to: never a Component' },
  'lib/products/picker-search.ts | ACTIVE,EOL': { count: 2, why: 'sales orders and exchanges: a Draft and a Component are never sold' },
  'lib/products/shop-status.ts | ACTIVE,ARCHIVED,COMPONENT': { count: 1, why: 'the statuses that write to the shop: Draft and End of life send nothing' },
  'scripts/lib/component-suggestions.ts | ACTIVE,ARCHIVED,COMPONENT,DRAFT': { count: 1, why: 'the suggestion query: Draft or a parent not Active, never already Archived or Component; End of life is not asked about' },
}

function files(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory()) return path === 'app/generated' || entry.name === 'node_modules' ? [] : files(path)
    return /\.(tsx?|mts|cts|mjs|js)$/.test(entry.name) ? [path] : []
  })
}

const text = (node: ts.Node | undefined): string | null =>
  node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && KNOWN.has(node.text) ? node.text : null

const COMPARISONS = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken,
])

export function statusLists(path: string, source: string): { members: string[]; line: number }[] {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
  const found: { members: string[]; line: number }[] = []
  const add = (node: ts.Node, members: Iterable<string>, context: ts.Node = node.parent ?? node) => {
    const unique = [...new Set(members)].sort()
    if (unique.length < 2) return
    if (!unique.some((member) => ONLY_PRODUCTS.includes(member)) && !/lifecycle/i.test(context.getText(file))) return
    found.push({ members: unique, line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1 })
  }
  /** Comparisons and case labels, gathered per innermost function (or the file). */
  const compared = new Map<ts.Node, string[]>()
  const owner = (node: ts.Node): ts.Node => (ts.isSourceFile(node) || ts.isFunctionLike(node) ? node : owner(node.parent))
  const compare = (node: ts.Node, value: string | null) => {
    if (value === null) return
    const key = owner(node)
    compared.set(key, [...(compared.get(key) ?? []), value])
  }
  /** `<option value="X">` and `<dt>X</dt>` gathered per enclosing element. */
  const elements = new Map<ts.Node, string[]>()
  const listElement = (node: ts.Node, value: string) => {
    let parent = node.parent
    while (parent && !ts.isJsxElement(parent) && !ts.isJsxFragment(parent)) parent = parent.parent
    // A <dt> sits in its own wrapper; the list is the <dl> around it.
    while (parent && ts.isJsxElement(parent) && /^(div|dt)$/.test(parent.openingElement.tagName.getText(file)) && parent.parent && ts.isJsxElement(parent.parent)) parent = parent.parent
    if (parent) elements.set(parent, [...(elements.get(parent) ?? []), value])
  }

  const visit = (node: ts.Node) => {
    if (ts.isArrayLiteralExpression(node)) {
      add(node, node.elements.flatMap((element) => {
        if (ts.isObjectLiteralExpression(element)) {
          return element.properties.flatMap((property) => (ts.isPropertyAssignment(property) ? text(property.initializer) ?? [] : []))
        }
        return text(element) ?? []
      }))
    } else if (ts.isUnionTypeNode(node)) {
      add(node, node.types.flatMap((type) => (ts.isLiteralTypeNode(type) ? text(type.literal) ?? [] : [])))
    } else if (ts.isObjectLiteralExpression(node)) {
      const keys: string[] = []
      const values: string[] = []
      for (const property of node.properties) {
        const name = property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ? property.name.text : null
        if (name && KNOWN.has(name)) keys.push(name)
        const value = ts.isPropertyAssignment(property) ? text(property.initializer) : null
        if (value) values.push(value)
      }
      add(node, keys)
      add(node, values)
    } else if (ts.isBinaryExpression(node) && COMPARISONS.has(node.operatorToken.kind)) {
      compare(node, text(node.right) ?? text(node.left))
    } else if (ts.isCaseClause(node)) {
      compare(node, text(node.expression))
    } else if (ts.isJsxAttribute(node) && node.name.getText(file) === 'value' && node.initializer) {
      const value = text(node.initializer)
      const tag = node.parent.parent
      if (value && tag.tagName.getText(file) === 'option') listElement(ts.isJsxOpeningElement(tag) ? tag.parent : tag, value)
    } else if (ts.isJsxText(node) && KNOWN.has(node.text.trim())) {
      listElement(node.parent, node.text.trim())
    } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      const words = node.text.match(/\b[A-Z_]+\b/g)?.filter((word) => KNOWN.has(word)) ?? []
      // One whole status is a value, not a list.
      if (!KNOWN.has(node.text)) add(node, words)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  for (const [node, members] of compared) add(node, members, node)
  for (const [node, members] of elements) add(node, members)
  return found
}

test('every list of product lifecycle statuses is complete, or says why not', () => {
  assert.ok(STATUSES.length >= 5, `read the statuses from the schema: ${STATUSES.join()}`)
  const short = new Map<string, number[]>()
  for (const path of [...files('app'), ...files('components'), ...files('lib'), ...files('scripts')]) {
    for (const list of statusLists(path, readFileSync(join(ROOT, path), 'utf8'))) {
      if (list.members.length === STATUSES.length) continue
      const key = `${path} | ${list.members.join(',')}`
      short.set(key, [...(short.get(key) ?? []), list.line])
    }
  }
  const unexplained = [...short].filter(([key, lines]) => SHORT_LISTS[key]?.count !== lines.length).map(([key, lines]) => `${key} | lines ${lines.join(',')}`)
  assert.deepEqual(unexplained, [], 'add the missing status, or enter the list in SHORT_LISTS with the reason')
  assert.deepEqual(Object.keys(SHORT_LISTS).filter((key) => !short.has(key)), [], 'these entries match no list any more')
  for (const [key, entry] of Object.entries(SHORT_LISTS)) assert.ok(entry.why.length > 15, `${key} needs a reason`)
})

test('the census sees each kind of list', () => {
  const members = (source: string) => statusLists('x.tsx', source).map((list) => list.members.join())
  assert.deepEqual(members("const a = ['DRAFT', 'EOL']"), ['DRAFT,EOL'])
  assert.deepEqual(members("type A = 'ACTIVE' | 'ARCHIVED'"), ['ACTIVE,ARCHIVED'])
  assert.deepEqual(members("const a = { EOL: 'x', ARCHIVED: 'y' }"), ['ARCHIVED,EOL'])
  assert.deepEqual(members("function f(s) { if (s === 'EOL') return 1; return s === 'ACTIVE' }"), ['ACTIVE,EOL'])
  assert.deepEqual(members('const a = <select><option value="ACTIVE">a</option><option value="EOL">e</option></select>'), ['ACTIVE,EOL'])
  assert.deepEqual(members('const a = <dl><div><dt>EOL</dt></div><div><dt>DRAFT</dt></div></dl>'), ['DRAFT,EOL'])
  assert.deepEqual(members('const a = `"lifecycleStatus" IN (\'ACTIVE\', \'DRAFT\')`'), ['ACTIVE,DRAFT'])
  assert.deepEqual(members("const lifecycle = ['ACTIVE', 'DRAFT']"), ['ACTIVE,DRAFT'])
  assert.deepEqual(members("const po = ['ACTIVE', 'DRAFT']"), [])
})
