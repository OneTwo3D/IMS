import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { productSchema } from '@/lib/products/product-schema'

const base = { sku: 'A', name: 'A', type: 'SIMPLE' }

test('the product form schema takes the mark, and a form without it says nothing about it', () => {
  assert.equal(productSchema.parse(base).soldFree, undefined)
  assert.equal(productSchema.parse({ ...base, soldFree: true }).soldFree, true)
  assert.equal(productSchema.parse({ ...base, soldFree: false }).soldFree, false)
})

// Only a person marks a product: the product form, the CSV import and Edit by CSV.
test('no connector, sync, order import or first load names the mark', () => {
  const root = process.cwd()
  const files = (directory: string): string[] => readdirSync(join(root, directory), { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`
    return entry.isDirectory() ? files(path) : /\.tsx?$/.test(entry.name) ? [path] : []
  })
  const writers = [...files('lib/connectors'), ...files('lib/first-load'), ...files('app/api/webhooks'), ...files('app/api/cron'), 'app/actions/sales.ts']
  assert.ok(writers.length > 50)
  assert.deepEqual(writers.filter((path) => readFileSync(join(root, path), 'utf8').includes('soldFree')), [])
})
