import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

// No picker may filter a preloaded, capped product list in the browser: a catalogue larger than the cap leaves products
// unsearchable. Every picker searches on the server (searchPickerProducts) through useProductPickerSearch.

const root = process.cwd()
function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.next' || name === 'generated') continue
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (/\.(ts|tsx)$/.test(name)) out.push(full)
  }
  return out
}
const read = (rel: string) => readFileSync(path.join(root, rel), 'utf8')

test('no page loads the catalogue with a fixed page size to feed a picker', () => {
  const offenders = walk(path.join(root, 'app')).filter((f) => /listProducts\(\{[^}]*pageSize:\s*\d{3,}/.test(readFileSync(f, 'utf8')))
  assert.deepEqual(offenders.map((f) => path.relative(root, f)), [])
})

test('every picker uses the server-side search hook', () => {
  for (const rel of [
    'app/(dashboard)/stock-control/transfers/transfer-form.tsx',
    'app/(dashboard)/stock-control/transfers/transfer-list.tsx',
    'app/(dashboard)/stock-control/bulk-adjustment-form.tsx',
    'app/(dashboard)/purchase-orders/po-form.tsx',
    'app/(dashboard)/sales/so-form.tsx',
    'app/(dashboard)/sales/[id]/so-detail-client.tsx',
    'components/inventory/kit-configurator.tsx',
  ]) {
    const src = read(rel)
    assert.match(src, /useProductPickerSearch\(/, rel)
    assert.doesNotMatch(src, /products\s*\.filter\(\s*\(p\)/, `${rel} still filters a preloaded list`)
  }
})

test('the product page does not load the catalogue for the kit and BOM component picker', () => {
  assert.doesNotMatch(read('app/(dashboard)/inventory/[id]/page.tsx'), /db\.product\.findMany|allProducts/)
})

test('the hook debounces and ignores stale answers', () => {
  const src = read('components/inventory/use-product-picker-search.ts')
  assert.match(src, /setTimeout\(/)
  assert.match(src, /clearTimeout\(timer\)/)
  assert.match(src, /cancelled/)
})

// Leaving the chosen products out only in the browser lets them fill the server's capped answer, hiding every other match.
test('every picker asks the server to leave out what is already chosen', () => {
  for (const [rel, ids] of [
    ['app/(dashboard)/stock-control/transfers/transfer-form.tsx', 'lines'],
    ['app/(dashboard)/stock-control/transfers/transfer-list.tsx', 'lines'],
    ['app/(dashboard)/stock-control/bulk-adjustment-form.tsx', 'lines'],
    ['app/(dashboard)/purchase-orders/po-form.tsx', 'lines'],
    ['app/(dashboard)/sales/so-form.tsx', 'lines'],
    ['app/(dashboard)/sales/[id]/so-detail-client.tsx', 'exchangeLines'],
  ]) {
    assert.match(read(rel), new RegExp(`useProductPickerSearch\\([^\\n]*excludeIds: ${ids}\\.map\\(\\(l\\) => l\\.productId\\)`), rel)
  }
  assert.match(read('components/inventory/kit-configurator.tsx'), /useProductPickerSearch\('kit-component', query, \{ excludeIds,/)
  assert.match(read('components/settings/po-margin-threshold.tsx'), /searchProductsForMarginOverride\(productQuery, productRows\.map\(/)
})
