import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { test } from 'node:test'
import ts from 'typescript'

/**
 * `products.lifecycleStatus` is derived (a variation takes its parent's status while the parent is not Active), so it is
 * written only with columns built by lib/products/status-inheritance.ts. This reads every product write in app/, lib/ and
 * scripts/:
 *   - a literal `lifecycleStatus` or `ownLifecycleStatus` in the written data fails;
 *   - data the census cannot read (a variable, or a spread) is counted per file, so a new one has to be looked at.
 * A failure here means: build the status columns with that module, then update the count.
 */
const ROOT = join(__dirname, '..')

/** Product writes whose data is a variable or has a spread, per file. Each takes its status columns from the module, or writes none. */
const OPAQUE_WRITES: Record<string, number> = {
  'app/actions/import.ts': 2, // CSV update and create: status from the module
  'app/actions/products.ts': 3, // create, edit, variant generation: status from the module
  'lib/connectors/mintsoft/sync/bulk-product-data-run.ts': 1, // warehouse product data, no status
  'lib/connectors/mintsoft/sync/product-sync.ts': 2, // warehouse product data, no status
  'lib/connectors/woocommerce/sync/product-sync.ts': 3, // parent update and create, variation update and create: status from the module
  'lib/domain/inventory/product-lifecycle-archive.ts': 1, // auto-archive: status from the module
  'lib/products/primary-category-link.ts': 1, // a script's category write, no status
}

/** Raw SQL that writes the products table, per file. */
const RAW_WRITES: Record<string, number> = {
  // The CSV round trip writes ownLifecycleStatus only, then derives the shown status through the module.
  'lib/products/csv-roundtrip/store.ts': 1,
  // Product editor and categories: each writes its own columns (shop-hidden mark, visibility, brand, media version, primary category), no status.
  'lib/domain/product-master/copy/visibility.ts': 4,
  'lib/domain/product-master/import/apply.ts': 3,
  'lib/domain/product-master/media/store.ts': 1,
  'lib/domain/product-master/taxonomy/brands.ts': 1,
  'lib/products/primary-category-link.ts': 1,
}

/**
 * Who owes the shop a status write. A file that writes a status (through the status module) either queues it with
 * queueShopStatusSync (lib/products/shop-status.ts), with the number of call sites here, or says below why not.
 */
const SHOP_QUEUE_CALLS: Record<string, number> = {
  'app/actions/import.ts': 2, // CSV update and create
  'app/actions/products.ts': 2, // create and edit (deactivating sets End of life, which sends nothing)
  'lib/connectors/woocommerce/sync/product-sync.ts': 1, // a Component the shop shows as published is switched off again
  'lib/domain/inventory/product-lifecycle-archive.ts': 1, // auto-archive
  'lib/products/csv-roundtrip/store.ts': 1, // bulk edit by CSV
}
const SHOP_QUEUE_EXEMPT: Record<string, string> = {
  'scripts/rederive-variation-statuses.ts': 'one-off correction of inherited statuses, which send nothing',
}
const STATUS_WRITERS = /\b(lifecycleFields|lifecycleFieldsFor|setOwnStatus|rederiveChildren|rederiveProducts)\(/

/** Test fixtures that create rows directly (a new row's own status is NULL, which reads as its shown status). */
const FIXTURE = /(^scripts\/.*(fixture|driver|repro)[^/]*\.ts$)|^app\/api\/e2e\//

function files(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory()) return path === 'app/generated' ? [] : files(path)
    return /\.tsx?$/.test(entry.name) ? [path] : []
  })
}

const WRITES = new Set(['create', 'createMany', 'createManyAndReturn', 'update', 'updateMany', 'updateManyAndReturn', 'upsert'])
const STATUS_KEYS = new Set(['lifecycleStatus', 'ownLifecycleStatus'])

export function inspect(path: string, source: string) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
  const literal: string[] = []
  let opaque = 0
  const readData = (node: ts.Expression) => {
    if (!ts.isObjectLiteralExpression(node)) { opaque++; return }
    let spread = false
    for (const property of node.properties) {
      if (ts.isSpreadAssignment(property)) { spread = true; continue }
      const name = property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ? property.name.text : null
      if (name && STATUS_KEYS.has(name)) literal.push(`${path}:${file.getLineAndCharacterOfPosition(property.getStart()).line + 1}`)
      if (name === null) spread = true
    }
    if (spread) opaque++
  }
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && WRITES.has(node.expression.name.text)
      && ts.isPropertyAccessExpression(node.expression.expression) && node.expression.expression.name.text === 'product') {
      const argument = node.arguments[0]
      if (argument && ts.isObjectLiteralExpression(argument)) {
        for (const property of argument.properties) {
          const name = property.name && ts.isIdentifier(property.name) ? property.name.text : null
          if (!name || !['data', 'create', 'update'].includes(name)) continue
          if (ts.isPropertyAssignment(property)) readData(property.initializer)
          else opaque++
        }
      } else opaque++
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  const raw = source.match(/(UPDATE|INSERT INTO)\s+"?products"?[\s"]/g)?.length ?? 0
  return { literal, opaque, raw }
}

test('product lifecycle status is written only through the status module', () => {
  const literal: string[] = []
  const opaque: Record<string, number> = {}
  const raw: Record<string, number> = {}
  for (const path of [...files('app'), ...files('lib'), ...files('scripts')]) {
    if (path === 'lib/products/status-inheritance.ts' || FIXTURE.test(path)) continue
    const found = inspect(path, readFileSync(join(ROOT, path), 'utf8'))
    literal.push(...found.literal)
    if (found.opaque > 0) opaque[relative('.', path)] = found.opaque
    if (found.raw > 0) raw[path] = found.raw
  }
  assert.deepEqual(literal, [], 'write the status columns with lib/products/status-inheritance.ts')
  assert.deepEqual(opaque, OPAQUE_WRITES, 'a product write with data the census cannot read was added or removed')
  assert.deepEqual(raw, RAW_WRITES, 'raw SQL writing products was added or removed')
})

test('the census sees a direct writer', () => {
  const found = inspect('x.ts', "async function f() { await db.product.update({ where: { id }, data: { lifecycleStatus: 'EOL' } }); await tx.product.updateMany({ data }) }")
  assert.equal(found.literal.length, 1)
  assert.equal(found.opaque, 1)
})

test('every writer of a status also queues the shop write it owes, or says why not', () => {
  const calls: Record<string, number> = {}
  const writers: string[] = []
  for (const path of [...files('app'), ...files('lib'), ...files('scripts')]) {
    if (path === 'lib/products/status-inheritance.ts' || path === 'lib/products/shop-status.ts' || FIXTURE.test(path)) continue
    const source = readFileSync(join(ROOT, path), 'utf8')
    if (!STATUS_WRITERS.test(source)) continue
    writers.push(path)
    const count = source.match(/\bqueueShopStatusSync\(/g)?.length ?? 0
    if (count > 0) calls[path] = count
  }
  assert.deepEqual(calls, SHOP_QUEUE_CALLS)
  assert.deepEqual(writers.filter((path) => !(path in calls)).sort(), Object.keys(SHOP_QUEUE_EXEMPT).sort())
})

/** Who owes the warehouse system's discontinued mark (lib/domain/wms/product-discontinue.ts): every file that writes a status. */
const WMS_QUEUE_CALLS: Record<string, number> = {
  'app/actions/import.ts': 1, // CSV update (a created row has no warehouse link yet)
  'app/actions/products.ts': 3, // edit, deactivate and bulk deactivate (from Archived that is a return)
  'lib/connectors/woocommerce/sync/product-sync.ts': 1, // variations moved under or out from under an Archived parent
  'lib/domain/inventory/product-lifecycle-archive.ts': 1, // auto-archive
  'lib/products/csv-roundtrip/store.ts': 1, // bulk edit by CSV
  'scripts/rederive-variation-statuses.ts': 1, // variations of an Archived parent
}

test('every writer of a status also queues the warehouse mark it owes', () => {
  const calls: Record<string, number> = {}
  for (const path of [...files('app'), ...files('lib'), ...files('scripts')]) {
    if (path === 'lib/products/status-inheritance.ts' || path === 'lib/domain/wms/product-discontinue.ts' || FIXTURE.test(path)) continue
    const source = readFileSync(join(ROOT, path), 'utf8')
    if (!STATUS_WRITERS.test(source)) continue
    calls[path] = source.match(/\bqueueWmsDiscontinueSync\(/g)?.length ?? 0
  }
  assert.deepEqual(calls, WMS_QUEUE_CALLS)
})
