import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'

/**
 * FAIL-CLOSED CENSUS OF EVERY WRITER OF AN ORDER ALLOCATION, A SHIPMENT LINE OR A SHIPMENT (its existence and status).
 *
 * The part of an order a warehouse is sent is derived from those rows (lib/domain/wms/mixed-scope.ts). If a writer changes them and the warehouse order is
 * not told, Mintsoft keeps a stale line set for ever. So every writer must call `markWmsScopeDirtyInTx` in the transaction it writes in, and this scan makes
 * that a property of the code base instead of a habit: it reads EVERY tracked source file (app, lib, components, scripts, prisma/seed, deploy, the root files;
 * only the directories in EXCLUDED_ROOTS are skipped, each with its reason) and finds every write through the Prisma client to orderAllocation / shipmentLine /
 * shipment (any write method, through the client, a quoted key, a local alias or a destructured delegate), every DELETE of an order or an order line (the foreign
 * keys cascade it into the allocations), every nested write that reaches them through another model, every string or template literal holding SQL that writes
 * their tables (however it is run), and any delegate it cannot follow (passed to a helper, picked at run time); it requires a `markWmsScopeDirtyInTx` call in the
 * same function (or an enclosing one).
 *
 * A mark may sit behind the caller's opt-out argument (`markWmsDirty !== false`) only; a second census below pins every caller that passes the opt-out.
 * A writer that cannot change what is sent is listed below WITH ITS REASON. The list is exact: an entry no writer matches fails, so it cannot outlive the
 * code it excused. Adding a writer means calling the marker, or (rarely) adding an entry that says why not.
 */
const cwd = new URL('..', import.meta.url).pathname
const WRITE_METHODS = new Set(['create', 'createMany', 'createManyAndReturn', 'update', 'updateMany', 'delete', 'deleteMany', 'upsert'])
const MODELS = new Set(['orderAllocation', 'shipmentLine', 'shipment'])
/**
 * Models whose DELETE cascades into the three above (`onDelete: Cascade` in the schema): deleting an order or an order line removes its allocations (and an order
 * its shipments) without a single `orderAllocation.delete*` call. Only the delete methods count.
 */
const CASCADE_MODELS = new Set(['salesOrder', 'salesOrderLine'])
const CASCADE_METHODS = new Set(['delete', 'deleteMany'])
/** Relation fields through which a write on ANOTHER model reaches the three (nested writes: `salesOrder.update({ data: { allocations: { deleteMany: {} } } })`). */
const NESTED_RELATIONS = new Set(['allocations', 'shipments', 'shipmentLines', 'orderAllocations', 'orderShipments'])
const NESTED_WRITE_OPS = new Set(['create', 'createMany', 'connectOrCreate', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany', 'set', 'connect', 'disconnect'])
/**
 * SQL that writes one of the three tables: the verb is followed (directly, with optional schema and quotes) by the table name. Applied to EVERY string and template
 * literal of a scanned file, so a statement held in a constant, built by a helper or handed to any wrapper is seen wherever it is written.
 */
const RAW_WRITE_TO_TABLE = /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM|TRUNCATE(?:\s+TABLE)?|COPY)\s+(?:ONLY\s+)?(?:"?public"?\.)?"?(order_allocations|shipment_lines|shipments)"?(?![\w])/i
/** A raw DELETE / TRUNCATE of an order or an order line: the foreign keys cascade it into the allocations (and an order into its shipments). */
const RAW_CASCADE_DELETE = /\b(DELETE\s+FROM|TRUNCATE(?:\s+TABLE)?)\s+(?:ONLY\s+)?(?:"?public"?\.)?"?(sales_orders|sales_order_lines)"?(?![\w])/i
const rawWrites = (sql: string): boolean => RAW_WRITE_TO_TABLE.test(sql) || RAW_CASCADE_DELETE.test(sql)

/**
 * WHAT IS SCANNED: every tracked source file, EXCEPT the top-level directories below (an exclusion needs a reason; the default for a new directory is "scanned").
 * Test code, browser specs and sealed archives do not run against a production database; everything else (app, lib, components, scripts, prisma/seed, deploy,
 * the instrumentation and config files at the root) can.
 */
const EXCLUDED_ROOTS: Record<string, string> = {
  'tests/': 'unit and database tests: fixtures write rows directly and never run against a production database',
  'e2e/': 'Playwright specs and their harness: they drive a scratch instance',
  'archive/': 'sealed retired code, not built or run (the archive-sealed gate keeps it that way)',
  'docs/': 'documentation',
  'help-docs/': 'documentation',
  '.remember/': 'session notes',
  '.beads/': 'issue tracker data',
  '.beads-hooks/': 'issue tracker hooks',
  'public/': 'static assets',
  'prisma/migrations/': 'applied once, in order, by the migration runner (SQL, not application code); a migration cannot be a standing writer',
  'app/generated/': 'the generated Prisma client',
}
/** The names a Prisma client or interactive-transaction client goes by in this code base (`db`, `tx`, ...): what makes `X.shipment` a DELEGATE rather than a record's field. */
const CLIENT_NAME = /^(db|tx|trx|prisma|client|transaction|dbClient|txClient|appDb)$/
const SOURCE_FILE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/
const TEST_FILE = /\.(test|spec)\.(ts|tsx|js|mjs)$/
/** Non-TypeScript files that can carry SQL (shell, python, plain SQL): scanned as text. */
const TEXT_SQL_FILE = /\.(sql|sh|bash|py)$/

/** `file::function` -> why this writer cannot change the part of the order the warehouse is sent. */
const EXEMPT: Record<string, string> = {
  'app/actions/reset.ts::clearTransactionScope': 'wipes every table in a factory reset (the push links go with it), so no warehouse order is left to go stale',
  'app/actions/allocation.ts::updateShipmentTracking': 'writes the tracking number and service of a SHIPPED shipment only; no quantity, warehouse or status moves',
  'lib/connectors/xero/daily-sync.ts::runGroupB': 'stamps accounting journal references and cost amounts on shipments and shipment lines; no quantity, warehouse or status moves',
  'lib/connectors/xero/daily-sync.ts::runDailyBatchSync': 'stamps the accounting batch amount on allocation rows; no quantity or warehouse moves',
  'lib/cost-layers.ts::refreshShipmentCogsForCostLayerChange': 'rewrites the COGS amount of a shipment after a landed-cost revaluation; no quantity, warehouse or status moves',
  'lib/cost-layers.ts::recordLateCostTransitShare': 'records an accounting amount on a shipment (the late landed cost share Group B credits to Stock in Transit); no quantity, warehouse or status moves',
  'lib/domain/accounting/no-shipment-release.ts::recordNoShipmentReleases': 'adds a release-only accounting record (a shipment with no lines) to a completed order with nothing to ship; no quantity or allocation moves and the warehouse holds no part of it',
  'lib/domain/erasure/erase-personal-data.ts::eraseOrdersPersonalDataInTx': 'nulls the tracking number of an erased order\'s shipments; the warehouse order is never amended for an erased order',
  'lib/domain/sales/allocation-service.ts::runAllocation': 'the one unmarked write here only re-stamps fulfillmentGraphVersion on rows of an UNCHANGED allocation set (the changed-set branch marks the scope dirty)',
  'lib/domain/sales/allocation-service.ts::refileAccountedRecordsForScope': 'rewrites the cost-layer snapshot carried on an allocation row; the quantity and warehouse are untouched',
  'lib/domain/sales/allocation-service.ts::resetAllocationAccountingIfStaged': 'clears the cost-layer snapshot and posted basis on allocation rows; the quantity and warehouse are untouched',
  'app/actions/sales.ts::updateSalesOrder': 'deletes the order lines the operator removed; the cascade takes their allocations, but a confirmed order\'s allocations were released first (releaseOrderAllocationsForDeallocationInTx, which marks the scope dirty) and a draft holds none',
  'app/actions/sales.ts::deleteSalesOrder': 'deletes the whole order, and the push link cascades with it; its allocations were released first in the same transaction (releaseOrderAllocationsInTx, which marks the scope dirty) and a shipped or refunded order cannot be deleted',
  'lib/connectors/woocommerce/sync/order-unpaid-rewrite.ts::rewriteUnpaidOrderFromWc': 'deletes the order lines the storefront removed; the cascade takes their allocations, but the order\'s allocations were released first (releaseOrderAllocationsForDeallocationInTx, which marks the scope dirty)',
  'scripts/commerce-accounting-e2e-fixture.ts::shipAndBatchWcFxCogsFlowScenario': 'end-to-end fixture: seeds a scratch instance for a browser spec; no warehouse order exists for the orders it creates',
  'scripts/landed-cost-e2e-fixture.ts::seedScenario': 'end-to-end fixture: seeds a scratch instance for a browser spec; no warehouse order exists for the orders it creates',
  'scripts/repro-scjz68.ts::seedScenario': 'validation script that seeds the isolated end-to-end database only; no warehouse order exists for the orders it creates',
  'scripts/xero-daily-batch-refund-fixture.ts::seed': 'end-to-end fixture: seeds a scratch instance for a browser spec; no warehouse order exists for the orders it creates',
}

type Site = { key: string; file: string; line: number; marked: boolean }

function functionName(node: ts.Node): string {
  let current: ts.Node | undefined = node
  while (current) {
    if (ts.isFunctionDeclaration(current) && current.name) return current.name.text
    if (ts.isMethodDeclaration(current) && ts.isIdentifier(current.name)) return current.name.text
    if ((ts.isArrowFunction(current) || ts.isFunctionExpression(current)) && ts.isVariableDeclaration(current.parent) && ts.isIdentifier(current.parent.name)) return current.parent.name.text
    current = current.parent
  }
  return '<module>'
}

/** The nearest function-like ancestor of a node. */
function enclosingFunction(node: ts.Node): ts.SignatureDeclaration | null {
  let current: ts.Node | undefined = node.parent
  while (current) {
    if (ts.isFunctionDeclaration(current) || ts.isFunctionExpression(current) || ts.isArrowFunction(current) || ts.isMethodDeclaration(current)) return current
    current = current.parent
  }
  return null
}

/**
 * The one condition a marker may sit behind: the writer's OWN opt-out parameter (`opts.markWmsDirty !== false`, where `opts` is a parameter of the function the
 * statement is in), so the mark is the default. An unrelated object (a local, a module constant, a closure variable) does not qualify.
 */
function isOwnOptOutCondition(statement: ts.IfStatement): boolean {
  const condition = statement.expression
  if (!ts.isBinaryExpression(condition) || condition.operatorToken.kind !== ts.SyntaxKind.ExclamationEqualsEqualsToken || condition.right.kind !== ts.SyntaxKind.FalseKeyword) return false
  const left = condition.left
  if (!ts.isPropertyAccessExpression(left) || left.name.text !== 'markWmsDirty' || !ts.isIdentifier(left.expression)) return false
  const owner = left.expression.text
  const fn = enclosingFunction(statement)
  return !!fn && fn.parameters.some((parameter) => ts.isIdentifier(parameter.name) && parameter.name.text === owner)
}

function isMarkerCall(statement: ts.Statement): boolean {
  if (!ts.isExpressionStatement(statement)) return false
  let expression: ts.Expression = statement.expression
  if (ts.isAwaitExpression(expression)) expression = expression.expression
  return ts.isCallExpression(expression) && ts.isIdentifier(expression.expression) && expression.expression.text === 'markWmsScopeDirtyInTx'
}

function isMarkerStatement(statement: ts.Statement): boolean {
  if (isMarkerCall(statement)) return true
  // `if (params.markWmsDirty !== false) await markWmsScopeDirtyInTx(...)`: marked unless the caller passes the opt-out, which a second census pins to its callers.
  return ts.isIfStatement(statement) && !statement.elseStatement && isOwnOptOutCondition(statement)
    && (isMarkerCall(statement.thenStatement) || (ts.isBlock(statement.thenStatement) && statement.thenStatement.statements.length === 1 && isMarkerCall(statement.thenStatement.statements[0])))
}

/**
 * The marker must be a STATEMENT of a block the write is nested in (the write's own block, or any block above it up to its function): a marker inside a
 * different branch (`if (a) { mark } else { write }`) does not excuse the write, and neither does a marker in a sibling function.
 */
function markedAbove(node: ts.Node): boolean {
  let current: ts.Node | undefined = node.parent
  while (current) {
    if (ts.isBlock(current) && current.statements.some(isMarkerStatement)) return true
    if (ts.isFunctionDeclaration(current) || ts.isFunctionExpression(current) || ts.isArrowFunction(current) || ts.isMethodDeclaration(current)) {
      // An expression-bodied arrow has no block; stop at the function boundary either way.
      return false
    }
    current = current.parent
  }
  return false
}

/** Every tracked file the census reads (see EXCLUDED_ROOTS): source files, and shell / python / SQL files that can carry a statement. */
function listScannedFiles(): string[] {
  const all = execFileSync('git', ['ls-files'], { encoding: 'utf8', cwd, maxBuffer: 64 * 1024 * 1024 }).split('\n').filter(Boolean)
  const excluded = Object.keys(EXCLUDED_ROOTS)
  return all.filter((file) => !excluded.some((root) => file.startsWith(root)) && !TEST_FILE.test(file) && (SOURCE_FILE.test(file) || TEXT_SQL_FILE.test(file)))
}

/** Delegates bound to a local name (`const ship = tx.shipment`, `const { shipment } = tx`, `const { shipment: ship } = tx`): a write through the alias is a write. */
function delegateAliases(source: ts.SourceFile): Map<string, string> {
  const names = new Map<string, string>()
  const delegate = (name: string) => MODELS.has(name) || CASCADE_MODELS.has(name)
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name)) {
      const init = node.initializer
      if (ts.isPropertyAccessExpression(init) && delegate(init.name.text)) names.set(node.name.text, init.name.text)
      if (ts.isElementAccessExpression(init) && ts.isStringLiteralLike(init.argumentExpression) && delegate(init.argumentExpression.text)) names.set(node.name.text, init.argumentExpression.text)
    }
    if (ts.isBindingElement(node) && ts.isIdentifier(node.name)) {
      const source = node.propertyName && (ts.isIdentifier(node.propertyName) || ts.isStringLiteralLike(node.propertyName)) ? node.propertyName.text : node.name.text
      if (delegate(source) && ts.isObjectBindingPattern(node.parent)) names.set(node.name.text, source)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return names
}

/**
 * Every writer in one file. `text` is the whole file; non-TypeScript files (shell, python, SQL) are matched as text, and are always reported against `<module>`.
 *
 * A site is a place that can add, change or remove an order allocation, a shipment line or a shipment (its existence and status):
 *  - a write method called on a Prisma delegate of one of the three (`tx.shipment.update`, `db['shipment'].create`, an alias of the delegate);
 *  - a DELETE on a model that cascades into them (an order, an order line);
 *  - a nested write on another model (`salesOrder.update({ data: { allocations: { deleteMany: {} } } })`);
 *  - a string or template literal holding SQL that writes one of the three tables, wherever it ends up (a `$executeRaw` template, a `Prisma.sql` fragment, a
 *    constant handed to `$executeRawUnsafe`, a helper wrapper);
 *  - a delegate that ESCAPES the call shape (passed as an argument, so a helper can write through it): refused as unreadable, because the census cannot see what
 *    the helper does with it.
 */
function scanSource(file: string, text: string): Site[] {
  const sites: Site[] = []
  if (!SOURCE_FILE.test(file)) {
    // A shell / python / SQL file: no function scoping and no marker call is possible, so any statement writing the tables is an unmarked writer.
    for (const [index, line] of text.split('\n').entries()) {
      if (rawWrites(line)) sites.push({ key: `${file}::<module>`, file, line: index + 1, marked: false })
    }
    return sites
  }
  if (!/(orderAllocation|shipmentLine|shipment|salesOrder|order_allocations|shipment_lines|shipments|allocations|orderAllocations|sales_orders|sales_order_lines|\[[A-Za-z_]\w*\]\s*\.\s*(create|update|upsert|delete))/i.test(text)) return sites
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, /x$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const aliases = delegateAliases(source)
  const add = (node: ts.Node, marked: boolean) => sites.push({ key: `${file}::${functionName(node)}`, file, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, marked })
  const delegateOf = (target: ts.Expression): string | null => {
    if (ts.isPropertyAccessExpression(target)) return target.name.text
    if (ts.isElementAccessExpression(target) && ts.isStringLiteralLike(target.argumentExpression)) return target.argumentExpression.text
    if (ts.isIdentifier(target) && aliases.has(target.text)) return aliases.get(target.text) as string
    return null
  }
  const isModelCall = (node: ts.CallExpression): boolean => {
    if (!ts.isPropertyAccessExpression(node.expression)) return false
    const method = node.expression.name.text
    const target = node.expression.expression
    const name = delegateOf(target)
    if (!name) return false
    return (WRITE_METHODS.has(method) && MODELS.has(name)) || (CASCADE_METHODS.has(method) && CASCADE_MODELS.has(name))
  }
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      if (isModelCall(node)) add(node, markedAbove(node))
      else if (ts.isPropertyAccessExpression(node.expression) && WRITE_METHODS.has(node.expression.name.text)) {
        // A write on another model whose data carries a nested write into the three.
        const nested = node.arguments.some((arg) => hasNestedScopeWrite(arg))
        if (nested) add(node, markedAbove(node))
      }
      // A delegate handed to a function as an argument (`helper(tx.shipment)`): the census cannot see the writes the helper makes with it.
      for (const arg of node.arguments) {
        if (ts.isPropertyAccessExpression(arg) && MODELS.has(arg.name.text) && ts.isIdentifier(arg.expression) && CLIENT_NAME.test(arg.expression.text)) add(arg, markedAbove(arg))
        if (ts.isIdentifier(arg) && MODELS.has(aliases.get(arg.text) ?? '')) add(arg, markedAbove(arg))
      }
      // A delegate picked at run time (`tx[model].update(...)`): the census cannot know which model it writes.
      if (ts.isPropertyAccessExpression(node.expression) && WRITE_METHODS.has(node.expression.name.text)) {
        const target = node.expression.expression
        if (ts.isElementAccessExpression(target) && !ts.isStringLiteralLike(target.argumentExpression) && ts.isIdentifier(target.expression) && CLIENT_NAME.test(target.expression.text)) add(node, markedAbove(node))
      }
    }
    if ((ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) && rawWrites(ts.isTemplateExpression(node) ? [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join('\u0000') : node.text)) {
      add(node, markedAbove(node))
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return sites
}

/** True when an expression is an object literal (or contains one) that writes a relation to the three models: `{ data: { allocations: { deleteMany: {} } } }`. */
function hasNestedScopeWrite(node: ts.Node): boolean {
  let found = false
  const visit = (child: ts.Node): void => {
    if (found) return
    if (ts.isPropertyAssignment(child) && (ts.isIdentifier(child.name) || ts.isStringLiteralLike(child.name)) && NESTED_RELATIONS.has(child.name.text) && ts.isObjectLiteralExpression(child.initializer)
      && child.initializer.properties.some((property) => ts.isPropertyAssignment(property) && (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)) && NESTED_WRITE_OPS.has(property.name.text))) {
      found = true
      return
    }
    ts.forEachChild(child, visit)
  }
  visit(node)
  return found
}

function scan(files: string[] = listScannedFiles(), read: (file: string) => string = (file) => readFileSync(`${cwd}${file}`, 'utf8')): Site[] {
  return files.flatMap((file) => scanSource(file, read(file)))
}

test('every writer of an order allocation, a shipment line or a shipment marks the warehouse scope dirty (or is exempt, with its reason)', () => {
  const sites = scan()
  assert.ok(sites.length >= 20, `the scan found ${sites.length} writer sites: the scanner is broken, not the code base`)
  const unmarked = sites.filter((site) => !site.marked && !(site.key in EXEMPT))
  assert.deepEqual(unmarked.map((site) => `${site.key} (${site.file}:${site.line})`), [], 'these writers do not call markWmsScopeDirtyInTx: a mixed-warehouse order would keep a stale part at the warehouse')
})

/** `file::function` -> how many call sites may pass `markWmsDirty: false`, and why that is safe there. */
const OPT_OUT_CALLERS: Record<string, { count: number; why: string }> = {
  'app/actions/allocation.ts::releaseCompletedOrderLeftovers': { count: 2, why: 'the completed-order release refuses first unless no warehouse order can still pick goods for the order, so what it frees was never part of what was sent' },
}

/**
 * Every place that is not a plain read of the opt-out flag and not `markWmsDirty: true`: a property assignment with any other value (including a quoted or
 * computed key), a shorthand (`{ markWmsDirty }`, whose value the census cannot see), an assignment to the property, and a destructuring of it. A bare
 * read (`opts.markWmsDirty`) and the declaration of the option's type are not opt-outs. The census refuses what it cannot classify rather than miss it.
 */
function optOutSites(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const keys: string[] = []
  const nameIs = (name: ts.Node | undefined): boolean => {
    if (!name) return false
    if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text === 'markWmsDirty'
    if (ts.isComputedPropertyName(name)) return ts.isStringLiteralLike(name.expression) && name.expression.text === 'markWmsDirty'
    return false
  }
  const add = (node: ts.Node) => keys.push(`${file}::${functionName(node)}`)
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && nameIs(node.name) && node.initializer.kind !== ts.SyntaxKind.TrueKeyword) add(node)
    else if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'markWmsDirty') add(node)
    else if (ts.isBindingElement(node) && (nameIs(node.propertyName) || (!node.propertyName && ts.isIdentifier(node.name) && node.name.text === 'markWmsDirty'))) add(node)
    else if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      const left = node.left
      if ((ts.isPropertyAccessExpression(left) && left.name.text === 'markWmsDirty') || (ts.isElementAccessExpression(left) && ts.isStringLiteralLike(left.argumentExpression) && left.argumentExpression.text === 'markWmsDirty')) add(node)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return keys
}

test('only the listed callers opt out of the scope-dirty mark (markWmsDirty: false), and each one is exact', () => {
  const found = new Map<string, number>()
  for (const file of listScannedFiles().filter((f) => SOURCE_FILE.test(f))) {
    const text = readFileSync(`${cwd}${file}`, 'utf8')
    if (!/markWmsDirty/.test(text)) continue
    for (const key of optOutSites(file, text)) found.set(key, (found.get(key) ?? 0) + 1)
  }
  assert.deepEqual(Object.fromEntries(found), Object.fromEntries(Object.entries(OPT_OUT_CALLERS).map(([key, entry]) => [key, entry.count])), 'a new caller opts out of the warehouse scope mark: prove why it is safe and list it, or remove the opt-out')
})

test('the opt-out census catches the literal, shorthand, quoted, computed, assigned and destructured forms (and ignores true and plain reads)', () => {
  const count = (code: string) => optOutSites('x.ts', code).length
  assert.equal(count('function f(){ g({ markWmsDirty: false }) }'), 1)
  assert.equal(count('function f(flag){ g({ markWmsDirty: flag }) }'), 1)
  assert.equal(count('function f(markWmsDirty){ g({ markWmsDirty }) }'), 1)
  assert.equal(count("function f(){ g({ 'markWmsDirty': false }) }"), 1)
  assert.equal(count("function f(){ g({ ['markWmsDirty']: false }) }"), 1)
  assert.equal(count('function f(o){ o.markWmsDirty = false }'), 1)
  assert.equal(count("function f(o){ o['markWmsDirty'] = false }"), 1)
  assert.equal(count('function f(o){ const { markWmsDirty } = o }'), 1)
  assert.equal(count('function f(o){ const { markWmsDirty: skip = true } = o }'), 1)
  assert.equal(count('function f(){ g({ markWmsDirty: true }) }'), 0)
  assert.equal(count('function f(o){ if (o.markWmsDirty !== false) mark() }'), 0)
  assert.equal(count('function f(o: { markWmsDirty?: boolean }){ }'), 0)
})

test('a marker behind the opt-out of something that is not the writer\'s own parameter does not count', () => {
  const marked = (code: string): boolean | null => {
    const source = ts.createSourceFile('x.ts', code, ts.ScriptTarget.Latest, true)
    let result: boolean | null = null
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'deleteMany') result = markedAbove(node)
      ts.forEachChild(node, visit)
    }
    visit(source)
    return result
  }
  assert.equal(marked('async function w(tx, opts){ if (opts.markWmsDirty !== false) await markWmsScopeDirtyInTx(tx, 1); await tx.shipment.deleteMany({ where: {} }) }'), true)
  assert.equal(marked('async function w(tx){ if (config.markWmsDirty !== false) await markWmsScopeDirtyInTx(tx, 1); await tx.shipment.deleteMany({ where: {} }) }'), false)
  assert.equal(marked('async function w(tx){ const local = { markWmsDirty: false }; if (local.markWmsDirty !== false) await markWmsScopeDirtyInTx(tx, 1); await tx.shipment.deleteMany({ where: {} }) }'), false)
})

test('a marker behind any other condition does not count', () => {
  const source = ts.createSourceFile('x.ts', 'async function w(tx, o){ if (o.other) await markWmsScopeDirtyInTx(tx, 1); await tx.shipment.deleteMany({ where: {} }) }', ts.ScriptTarget.Latest, true)
  let marked: boolean | null = null
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'deleteMany') marked = markedAbove(node)
    ts.forEachChild(node, visit)
  }
  visit(source)
  assert.equal(marked, false)
})

test('every exemption still excuses a live unmarked writer', () => {
  const sites = scan()
  const live = new Set(sites.filter((site) => !site.marked).map((site) => site.key))
  assert.deepEqual(Object.keys(EXEMPT).filter((key) => !live.has(key)), [], 'a dead exemption: remove it')
})

test('the census reads real call shapes (a synthetic writer without the marker is caught)', () => {
  const source = ts.createSourceFile('x.ts', 'async function w(tx){ await tx.orderAllocation.deleteMany({ where: {} }) }', ts.ScriptTarget.Latest, true)
  let hits = 0
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && WRITE_METHODS.has(node.expression.name.text)) {
      const target = node.expression.expression
      if (ts.isPropertyAccessExpression(target) && MODELS.has(target.name.text) && !markedAbove(node)) hits += 1
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  assert.equal(hits, 1)
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// THE SCAN ITSELF IS UNDER TEST: where it looks, and which writer shapes it can see. A writer the scan cannot see is a writer nobody is made to mark.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

test('the scan covers every tracked source directory except the listed exclusions (a new directory is scanned by default)', () => {
  const scanned = listScannedFiles()
  const tracked = execFileSync('git', ['ls-files'], { encoding: 'utf8', cwd, maxBuffer: 64 * 1024 * 1024 }).split('\n').filter(Boolean)
  // Directories that hold source and ARE scanned today: the whole point of widening the scan beyond app/ and lib/.
  for (const must of ['app/actions/allocation.ts', 'lib/domain/sales/shipment-service.ts', 'scripts/repro-scjz68.ts', 'prisma/seed.ts', 'proxy.ts', 'instrumentation.ts']) {
    assert.ok(scanned.includes(must), `${must} must be scanned`)
  }
  assert.ok(scanned.some((file) => file.startsWith('components/')), 'components/ (inline server actions) are scanned')
  assert.ok(scanned.some((file) => file.startsWith('deploy/')), 'deploy/ is scanned')
  assert.ok(!scanned.some((file) => file.startsWith('tests/') || file.startsWith('e2e/') || file.startsWith('archive/')), 'test code, specs and the sealed archive are not')
  // Every top-level directory with tracked source is either scanned or listed in EXCLUDED_ROOTS: nothing is skipped silently.
  const topLevel = (file: string) => (file.includes('/') ? `${file.split('/')[0]}/` : '')
  const sourceDirs = new Set(tracked.filter((file) => (SOURCE_FILE.test(file) || TEXT_SQL_FILE.test(file)) && !TEST_FILE.test(file)).map(topLevel).filter(Boolean))
  const scannedDirs = new Set(scanned.map(topLevel).filter(Boolean))
  const unaccounted = [...sourceDirs].filter((dir) => !scannedDirs.has(dir) && !Object.keys(EXCLUDED_ROOTS).some((root) => root.startsWith(dir)))
  assert.deepEqual(unaccounted, [], 'a directory with source files is neither scanned nor excluded with a reason')
})

test('every exclusion names a real tracked path and gives a reason', () => {
  const tracked = execFileSync('git', ['ls-files'], { encoding: 'utf8', cwd, maxBuffer: 64 * 1024 * 1024 }).split('\n').filter(Boolean)
  for (const [root, reason] of Object.entries(EXCLUDED_ROOTS)) {
    assert.ok(reason.length > 10, `${root} has no reason`)
    // app/generated is git-ignored (generated), the rest must hold tracked files.
    if (root === 'app/generated/') continue
    assert.ok(tracked.some((file) => file.startsWith(root)), `the exclusion ${root} matches nothing: remove it`)
  }
})

test('the census sees every writer shape (each synthetic writer without the marker is caught, with it is not)', () => {
  const unmarked = (code: string, file = 'x.ts') => scanSource(file, code).filter((site) => !site.marked).length
  const marked = (code: string, file = 'x.ts') => scanSource(file, code).filter((site) => site.marked).length
  const MARK = 'await markWmsScopeDirtyInTx(tx, 1);'
  // direct delegate, every write method, the three models
  for (const model of ['orderAllocation', 'shipmentLine', 'shipment']) {
    for (const method of ['create', 'createMany', 'createManyAndReturn', 'update', 'updateMany', 'delete', 'deleteMany', 'upsert']) {
      assert.equal(unmarked(`async function w(tx){ await tx.${model}.${method}({}) }`), 1, `${model}.${method}`)
      assert.equal(marked(`async function w(tx){ ${MARK} await tx.${model}.${method}({}) }`), 1, `${model}.${method} marked`)
    }
  }
  // a read is not a writer
  assert.equal(scanSource('x.ts', 'async function r(tx){ return tx.shipment.findMany({}) }').length, 0)
  // quoted element access, and every alias form
  assert.equal(unmarked("async function w(tx){ await tx['shipment'].update({}) }"), 1)
  assert.equal(unmarked('async function w(tx){ const ship = tx.shipment; await ship.update({}) }'), 1)
  assert.equal(unmarked('async function w(tx){ const { orderAllocation } = tx; await orderAllocation.deleteMany({}) }'), 1)
  assert.equal(unmarked('async function w(tx){ const { shipmentLine: lines } = tx; await lines.create({}) }'), 1)
  // the delegate escapes into a helper, or is picked at run time
  assert.equal(unmarked('async function w(tx){ await helper(tx.shipment) }'), 1)
  assert.equal(unmarked('async function w(tx, model){ await tx[model].update({}) }'), 1)
  assert.equal(scanSource('x.ts', 'async function r(result){ return use(result.shipment) }').length, 0, 'a record field named shipment is not a delegate')
  // a delete that cascades into the allocations
  assert.equal(unmarked('async function w(tx){ await tx.salesOrder.delete({ where: { id: 1 } }) }'), 1)
  assert.equal(unmarked('async function w(tx){ await tx.salesOrderLine.deleteMany({ where: {} }) }'), 1)
  assert.equal(scanSource('x.ts', 'async function r(tx){ await tx.salesOrder.update({ where: {}, data: { notes: "x" } }) }').length, 0, 'an ordinary order update is not a writer')
  // a nested write through another model
  assert.equal(unmarked('async function w(tx){ await tx.salesOrder.update({ where: {}, data: { allocations: { deleteMany: {} } } }) }'), 1)
  assert.equal(unmarked('async function w(tx){ await tx.warehouse.update({ where: {}, data: { shipments: { create: {} } } }) }'), 1)
  assert.equal(scanSource('x.ts', 'async function r(tx){ await tx.salesOrder.findMany({ include: { allocations: true } }) }').length, 0, 'including a relation is a read')
  // raw SQL, in every spelling: template, Prisma.sql fragment, constant handed to an unsafe call, a helper wrapper, quoted, schema-qualified, aliased
  assert.equal(unmarked('async function w(tx){ await tx.$executeRaw`UPDATE "shipments" SET status = ${1} WHERE id = ${2}` }'), 1)
  assert.equal(unmarked('async function w(tx){ await tx.$executeRaw(Prisma.sql`DELETE FROM "order_allocations" WHERE "orderId" = ${1}`) }'), 1)
  assert.equal(unmarked("const Q = 'INSERT INTO shipment_lines (id) VALUES (1)'\nasync function w(tx){ await tx.$executeRawUnsafe(Q) }"), 1)
  assert.equal(unmarked('async function w(run){ await run(`UPDATE public.shipments s SET status = \'X\'`) }'), 1)
  assert.equal(unmarked('async function w(tx){ await tx.$queryRaw`WITH x AS (DELETE FROM shipment_lines RETURNING id) SELECT id FROM x` }'), 1)
  assert.equal(unmarked('async function w(tx){ await tx.$executeRaw`DELETE FROM "sales_orders" WHERE id = ${1}` }'), 1)
  assert.equal(unmarked('async function w(tx){ await tx.$executeRaw`TRUNCATE TABLE shipments CASCADE` }'), 1)
  assert.equal(marked(`async function w(tx){ ${MARK} await tx.$executeRaw\`UPDATE "shipments" SET status = 'X'\` }`), 1)
  assert.equal(scanSource('x.ts', 'async function r(tx){ await tx.$queryRaw`SELECT id FROM "shipments" WHERE id = ${1} FOR UPDATE` }').length, 0, 'a row lock is not a write')
  assert.equal(scanSource('x.ts', 'async function r(tx){ await tx.$executeRaw`UPDATE "stock_levels" SET qty = 1 FROM "shipments" WHERE true` }').length, 0, 'an UPDATE of another table is not a writer')
  // a shell, python or SQL file that writes the tables
  assert.equal(unmarked('psql -c "UPDATE shipments SET status = \'SHIPPED\'"', 'scripts/fix.sh'), 1)
  assert.equal(unmarked('DELETE FROM order_allocations WHERE true;', 'scripts/fix.sql'), 1)
  assert.equal(unmarked('cur.execute("INSERT INTO shipment_lines VALUES (1)")', 'scripts/fix.py'), 1)
  // a marker in the wrong place does not excuse the write
  assert.equal(unmarked(`async function w(tx, a){ if (a) { ${MARK} } else { await tx.shipment.update({}) } }`), 1)
  assert.equal(unmarked(`async function other(tx){ ${MARK} }\nasync function w(tx){ await tx.shipment.update({}) }`), 1)
})

test('a NEW writer anywhere in the tree fails the census unless it marks the scope dirty or is exempt: planted in scripts/, components/, app/ and lib/, through the real file pipeline', () => {
  const real = listScannedFiles()
  const planted: Record<string, string> = {
    'scripts/planted-repair.ts': 'export async function repair(db){ await db.shipment.updateMany({ where: {}, data: { status: "PENDING" } }) }',
    'components/planted/action.tsx': "'use server'\nexport async function act(tx){ await tx.orderAllocation.deleteMany({}) }",
    'app/api/cron/planted/route.ts': 'export async function GET(){ await db.$executeRaw`UPDATE "shipment_lines" SET qty = 0` }',
    'lib/planted/helper.ts': 'export async function h(tx){ const lines = tx.shipmentLine; await lines.create({}) }',
    'scripts/planted-clean.ts': 'export async function ok(tx){ await markWmsScopeDirtyInTx(tx, 1); await tx.shipment.deleteMany({}) }',
  }
  const sites = scan([...real, ...Object.keys(planted)], (file) => (file in planted ? planted[file] : readFileSync(`${cwd}${file}`, 'utf8')))
  const unexcused = sites.filter((site) => !site.marked && !(site.key in EXEMPT)).map((site) => site.key)
  for (const key of ['scripts/planted-repair.ts::repair', 'components/planted/action.tsx::act', 'app/api/cron/planted/route.ts::GET', 'lib/planted/helper.ts::h']) {
    assert.ok(unexcused.includes(key), `the census must catch the planted writer ${key}`)
  }
  assert.ok(!unexcused.includes('scripts/planted-clean.ts::ok'), 'a marked writer passes')
  // ...and the real tree on its own is clean (the first test), so the planted ones are the only failures here.
  assert.deepEqual(unexcused.filter((key) => !key.includes('planted')), [])
})
