import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

const read = (rel: string) => readFileSync(path.join(process.cwd(), rel), 'utf8')

test('the product page offers Transfer stock next to Adjust stock, behind the transfer permission', () => {
  const src = read('app/(dashboard)/inventory/[id]/page.tsx')
  assert.match(src, /<TransferStockToggle>/)
  assert.match(src, /hasPermission\(session\.user\.role, 'stock_control\.transfer'\)/)
  const form = read('components/inventory/stock-transfer-form.tsx')
  assert.match(form, /createTransfer\(/)
})
