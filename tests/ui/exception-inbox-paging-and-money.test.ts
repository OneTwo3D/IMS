import { test } from 'node:test'
import assert from 'node:assert/strict'
import { narrowExceptionPage } from '@/app/(dashboard)/sync/exceptions/narrow-page'
import { formatInCurrency } from '@/lib/order-money'

const page = (total: number) => ({ rows: [{ orderNumber: 'SO-1' }], total, page: 0, pageSize: 20 })

function narrow(q: string, type: '' | 'gift-card-lines', total: number) {
  const inbox = new Proxy({ summary: {}, recordLinks: {} }, { get: (t, k) => (k in t ? t[k as keyof typeof t] : []) })
  const empty = { rows: [], total: 0, page: 0, pageSize: 20, shown: 0 }
  return narrowExceptionPage({ type, connector: '', q }, {
    inbox, giftCards: empty, operatorTasks: page(total), shopRefunds: empty, refusedActions: empty, divergences: empty,
    refundDeletes: empty, deletedHolds: empty, scannedReturns: empty, nightlyCheck: null,
  } as unknown as Parameters<typeof narrowExceptionPage>[1])
}

test('a search with no match on the loaded page keeps a section that has more pages', () => {
  assert.equal(narrow('no-such-order', '', 45).shown('wms-operator-tasks'), true)
  assert.equal(narrow('no-such-order', '', 45).operatorTaskPage.rows.length, 0)
})

test('it still hides a section with one page, and one the type filter leaves out', () => {
  assert.equal(narrow('no-such-order', '', 20).shown('wms-operator-tasks'), false)
  assert.equal(narrow('', 'gift-card-lines', 45).shown('wms-operator-tasks'), false)
})

test('a foreign order amount takes its symbol and thousands separator', () => {
  const currencies = [{ code: 'EUR', symbol: '€', symbolPosition: 'PREFIX' as const }]
  assert.equal(formatInCurrency(1440, 'EUR', currencies), '€1,440.00')
  assert.equal(formatInCurrency(1440, 'EUR'), '€1,440.00')
})
