import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import test from 'node:test'

import { productSchema } from '@/lib/products/product-schema'

const base = { sku: 'A', name: 'A', type: 'SIMPLE' }

test('the product form schema takes the mark, and a form without it says nothing about it', () => {
  assert.equal(productSchema.parse(base).webshopPreorder, undefined)
  assert.equal(productSchema.parse({ ...base, webshopPreorder: true }).webshopPreorder, true)
  assert.equal(productSchema.parse(base).soldFree, undefined)
  assert.equal(productSchema.parse({ ...base, soldFree: true }).soldFree, true)
  assert.equal(productSchema.parse({ ...base, soldFree: false }).soldFree, false)
})

// Only a person marks a product: createProduct and updateProduct (the product form), the CSV import and Edit by CSV.
const WRITERS = ['app/actions/import.ts', 'app/actions/products.ts', 'lib/products/csv-roundtrip/store.ts']
/** These only read the mark, describe it or hand it on. */
const READERS = [
  'app/(dashboard)/inventory/[id]/page.tsx', 'app/api/export/products/route.ts', 'components/inventory/product-form.tsx',
  'lib/domain/cart/comparison/from-wc-order.ts', 'lib/domain/cart/comparison/run.ts', 'lib/domain/cart/quote/gather-facts.ts',
  'lib/domain/cart/quote/steps/lines.ts', 'lib/domain/cart/quote/types.ts', 'lib/products/csv-roundtrip/columns.ts',
  'lib/products/csv-roundtrip/plan.ts', 'lib/products/csv-roundtrip/selection.ts', 'lib/products/legacy-export-price-gate.ts', 'lib/products/product-schema.ts',
]

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const at = join(directory, entry.name)
    if (entry.isDirectory()) return ['node_modules', 'generated', 'tests', 'e2e'].includes(entry.name) || entry.name.startsWith('.') ? [] : sources(at)
    return /\.([cm]?[tj]sx?)$/.test(entry.name) ? [at] : []
  })
}

test('no file anywhere in the repository names the mark but those listed here', () => {
  const root = process.cwd()
  const files = sources(root)
  assert.ok(files.length > 500, String(files.length))
  // A new name in this list is a decision: a connector, sync, order import or first load never sets the mark.
  const named = files.filter((file) => /soldFree|sold_free/.test(readFileSync(file, 'utf8'))).map((file) => relative(root, file).split(sep).join('/'))
  assert.deepEqual(named.sort(), [...WRITERS, ...READERS].sort())
})

// The webshop's pre-order mark has the same writers. It is read where a checkout starts, never by the pricing engine.
const PREORDER_READERS = [
  'app/(dashboard)/inventory/[id]/page.tsx', 'app/api/export/products/route.ts', 'components/inventory/product-form.tsx',
  'lib/domain/cart/checkout/holds.ts', 'lib/products/csv-roundtrip/columns.ts', 'lib/products/csv-roundtrip/plan.ts',
  'lib/products/csv-roundtrip/selection.ts', 'lib/products/product-schema.ts',
  // The product editor shows the mark, read only.
  'components/inventory/editor/from-product-panel.tsx', 'lib/domain/product-master/editor.ts',
]

test('no file anywhere in the repository names the pre-order mark but those listed here', () => {
  const root = process.cwd()
  const named = sources(root).filter((file) => /webshopPreorder|webshop_preorder/.test(readFileSync(file, 'utf8'))).map((file) => relative(root, file).split(sep).join('/'))
  assert.deepEqual(named.sort(), [...WRITERS, ...PREORDER_READERS].sort())
})

test('the webshop code no longer reads overselling', () => {
  const root = process.cwd()
  const named = sources(join(root, 'lib/domain/cart')).filter((file) => /oversellAllowed/.test(readFileSync(file, 'utf8')))
  assert.deepEqual(named, [])
})
