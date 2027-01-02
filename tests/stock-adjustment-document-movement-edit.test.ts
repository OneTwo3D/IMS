import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * A movement of type ADJUSTMENT that carries a reference belongs to another document (a supplier return, a stock count, a warehouse
 * sync). Editing it in place changes stock without that document, its credit or its accounting, so it is refused whatever the
 * settings say. Plain adjustments (no reference) stay editable.
 */

type Movement = { referenceType: string | null; referenceId: string | null }
let current: Movement = { referenceType: null, referenceId: null }
let switchValue: string | null = null
const writes: string[] = []

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/auth/server', {
  namedExports: {
    requireInternalUser: async () => ({ user: { id: 'u1', role: 'ADMIN' } }),
    requirePermission: async () => ({ user: { id: 'u1', role: 'ADMIN' } }),
  },
})
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {}, logActivityInTransaction: async () => {} } })

const movementRow = () => ({
  id: 'm1', type: 'ADJUSTMENT', productId: 'p1', fromWarehouseId: 'w1', toWarehouseId: null, qty: 5, note: 'n',
  createdAt: new Date('2026-01-01T00:00:00Z'), totalValueBase: 10, cogsEntries: [], adjustmentLayers: [],
  product: { sku: 'A1', name: 'Thing', imageUrl: null, parent: null },
  fromWarehouse: { id: 'w1', code: 'W1', name: 'One' }, toWarehouse: null,
  ...current,
})
const setting = { findUnique: async () => (switchValue === null ? null : { value: switchValue }) }
const stockMovement = {
  findUnique: async () => movementRow(),
  findMany: async () => [movementRow()],
  update: async () => { writes.push('movement.update') },
}
const db = {
  setting,
  stockMovement,
  // stockLevel and $queryRaw are the two row locks a permitted edit takes before it reads the movement again.
  $transaction: async (run: (tx: unknown) => unknown) => run({
    setting,
    stockMovement,
    stockLevel: { upsert: async () => ({}) },
    $queryRaw: async () => [{ id: 'm1' }],
  }),
}
mock.module('@/lib/db', { namedExports: { db } })

const DOCUMENT_MOVEMENTS = [
  { referenceType: 'PurchaseReturn', referenceId: 'r1', says: /supplier return[\s\S]*new stock adjustment/i },
  { referenceType: 'StockCount', referenceId: 'c1', says: /stock-count variance[\s\S]*Stock Counts/i },
  { referenceType: 'WmsSyncJob', referenceId: 'j1', says: /align-down[\s\S]*warehouse system/i },
  { referenceType: 'SomethingElse', referenceId: 's1', says: /another process[\s\S]*compensating stock adjustment/i },
  { referenceType: null, referenceId: 'orphan', says: /another process/i },
]

for (const value of [null, 'false', 'true']) {
  for (const { referenceType, referenceId, says } of DOCUMENT_MOVEMENTS) {
    test(`${referenceType ?? 'reference id only'} movement is not editable (switch ${value ?? 'unset'})`, async () => {
      const { updateAdjustmentMovement } = await import('@/app/actions/stock')
      current = { referenceType, referenceId }
      switchValue = value
      writes.length = 0
      // A note-only edit (same signed quantity) is refused too.
      for (const qty of [-5, -9]) {
        const res = await updateAdjustmentMovement('m1', qty, 'changed')
        assert.ok(!res.success, JSON.stringify(res))
        assert.match(res.message ?? '', /not a plain stock adjustment/)
        assert.match(res.message ?? '', says)
      }
      assert.deepEqual(writes, [])
    })
  }
}

test('a plain adjustment stays editable, and history says which rows are not', async () => {
  const { updateAdjustmentMovement, getAdjustmentHistory } = await import('@/app/actions/stock')
  switchValue = null
  current = { referenceType: null, referenceId: null }
  writes.length = 0
  assert.deepEqual(await updateAdjustmentMovement('m1', -5, 'new note'), { success: true })
  assert.deepEqual(writes, ['movement.update'])
  assert.equal((await getAdjustmentHistory())[0]!.editBlockedReason, null)

  current = { referenceType: 'PurchaseReturn', referenceId: 'r1' }
  assert.match((await getAdjustmentHistory())[0]!.editBlockedReason ?? '', /supplier return/)
})
