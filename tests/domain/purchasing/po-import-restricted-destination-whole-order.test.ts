import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

// The purchase-order CSV importer creates an order whole or not at all: a row whose destination warehouse is not available for purchase orders
// refuses EVERY row of its order key, including rows that name an eligible warehouse (a mixed-destination order is never partly created).

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/auth/server', { namedExports: { requirePermission: async () => ({ user: { id: 'u1', role: 'ADMIN' } }), requireInternalUser: async () => ({ user: { id: 'u1', role: 'ADMIN' } }) } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {} } })
mock.module('@/lib/base-currency', { namedExports: { getBaseCurrencyCode: async () => 'GBP' } })
mock.module('@/lib/currencies/fx-table-lock', {
  namedExports: {
    FxTableBusyError: class extends Error {},
    FxTableLockLostError: class extends Error {},
    withFxTableHeldStill: async (fn: (guard: unknown) => unknown) => fn({ lost: false, assertHeld: () => {} }),
  },
})
const created: string[] = []
mock.module('@/app/actions/purchase-orders', {
  namedExports: {
    createPurchaseOrder: async (input: { lines: Array<{ sku: string }>; supplierRef?: string }) => {
      created.push(input.lines.map((l) => l.sku).join('+'))
      return { success: true, po: { id: `po-${created.length}` } }
    },
  },
})
mock.module('@/lib/db', {
  namedExports: {
    db: {
      product: { findMany: async () => [{ id: 'p1', sku: 'AAA', name: 'A' }, { id: 'p2', sku: 'BBB', name: 'B' }] },
      supplier: { findMany: async () => [{ id: 's1', name: 'Sup', currency: 'GBP' }] },
      warehouse: { findMany: async () => [
        { id: 'w1', code: 'OK1', name: 'Open', availableForPurchaseOrders: true },
        { id: 'w2', code: 'NOPO', name: 'Closed', availableForPurchaseOrders: false },
      ] },
      taxRate: { findMany: async () => [] },
      purchaseOrder: { findMany: async () => [] },
    },
  },
})

const csv = (lines: string[]) => ['orderKey,supplierName,sku,qty,unitCostForeign,destinationWarehouseCode', ...lines].join('\n')
const form = (text: string, mode = 'preview') => {
  const f = new FormData()
  f.set('file', new File([text], 'po.csv', { type: 'text/csv' }))
  f.set('mode', mode)
  return f
}

test('a mixed-destination order is refused whole, in either row order; a clean order in the same file is unaffected', async () => {
  const { importPurchaseOrdersCsv } = await import('@/app/actions/import')
  for (const rows of [['O1,Sup,AAA,1,2,OK1', 'O1,Sup,BBB,1,2,NOPO'], ['O1,Sup,BBB,1,2,NOPO', 'O1,Sup,AAA,1,2,OK1']]) {
    const r = await importPurchaseOrdersCsv(form(csv([...rows, 'O2,Sup,AAA,1,2,OK1']))) as unknown as { proposedChanges: { created: number; skipped: number }; errors: string[] }
    assert.ok(r.errors.some((e) => /Purchase order "O1" was not created/.test(e)), JSON.stringify(r.errors))
    // O2's one line is creatable; both lines of O1 (the eligible one too) are skipped
    assert.deepEqual({ created: r.proposedChanges.created, skipped: r.proposedChanges.skipped }, { created: 1, skipped: 2 })
  }
})

test('commit mode: createPurchaseOrder is called for the clean order only, never for the mixed-destination order', async () => {
  const { importPurchaseOrdersCsv } = await import('@/app/actions/import')
  created.length = 0
  const r = await importPurchaseOrdersCsv(form(csv(['O1,Sup,AAA,1,2,OK1', 'O1,Sup,BBB,1,2,NOPO', 'O2,Sup,BBB,1,2,OK1']), 'execute')) as unknown as { created?: number; errors?: string[] }
  assert.deepEqual(created, ['BBB'], `only O2 (its single BBB line) is created: ${JSON.stringify(r)}`)
})
