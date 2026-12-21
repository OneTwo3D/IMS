import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

const read = (rel: string) => readFileSync(path.join(process.cwd(), rel), 'utf8')

test('the product page offers Transfer stock next to Adjust stock (one row), behind the transfer permission', () => {
  const src = read('app/(dashboard)/inventory/[id]/page.tsx')
  assert.match(src, /<StockActions/)
  assert.match(src, /transferForm=\{/)
  assert.match(src, /hasPermission\(session\.user\.role, 'stock_control\.transfer'\)/)
  const form = read('components/inventory/stock-transfer-form.tsx')
  assert.match(form, /createTransfer\(/)
})

test('StockActions renders the two buttons in one two-column row', () => {
  const src = read('components/inventory/stock-actions.tsx')
  assert.match(src, /grid grid-cols-2 gap-2/)
  assert.match(src, /Adjust stock/)
  assert.match(src, /Transfer stock/)
})
