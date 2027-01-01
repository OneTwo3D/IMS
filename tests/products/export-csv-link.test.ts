import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { productExportHref } from '@/lib/products/export-href'
import { isUnfilteredProductList, parseProductListFilter } from '@/lib/products/list-filter'

const read = (rel: string) => readFileSync(path.join(process.cwd(), rel), 'utf8')

test('the Export CSV address carries every list filter, including one it does not know, and no view setting', () => {
  assert.equal(productExportHref({}), '/api/export/products')
  assert.equal(productExportHref({ sort: 'sku', dir: 'desc', page: '3', template: '1', search: undefined }), '/api/export/products')
  assert.equal(productExportHref({ search: 'a b', categoryId: 'c1', laterFilter: 'x', sort: 'sku' }), '/api/export/products?search=a+b&categoryId=c1&laterFilter=x')
})

test('both Export CSV controls use that address, built from the whole of the page parameters', () => {
  const header = read('app/(dashboard)/inventory/inventory-header.tsx')
  assert.match(header, /<a href=\{exportHref\}/)
  assert.match(header, /window\.location\.assign\(exportHref\)/)
  assert.match(read('app/(dashboard)/inventory/page.tsx'), /<InventoryHeader [^>]*listParams=\{\{ \.\.\.sp, shopVisibility \}\}/)
  // The page drops the visibility filter while the product editor is off, and so must the file.
  assert.match(read('app/(dashboard)/inventory/page.tsx'), /const shopVisibility = editorOn \?/)
})

test('"All Types" and "All Status" are no filter', () => {
  const isUnfiltered = (raw: Record<string, string>) => {
    const filter = parseProductListFilter(raw)
    assert.ok(typeof filter !== 'string')
    return isUnfilteredProductList(filter)
  }
  assert.equal(isUnfiltered({}), true)
  assert.equal(isUnfiltered({ type: 'ALL', lifecycleStatus: 'ALL' }), true)
  assert.equal(isUnfiltered({ supplierId: 's1' }), false)
  assert.equal(isUnfiltered({ giftCard: 'unanswered' }), false)
  assert.equal(isUnfiltered({ giftCard: 'something else' }), true)
  assert.equal(isUnfiltered({ shopVisibility: 'hidden' }), false)
  assert.equal(parseProductListFilter({ shopVisibility: 'nope' }), 'Unknown webshop visibility filter.')
})
