import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * Dispatch re-checks the flag. A draft saved while RXT -> MIL qualified, then the binding's returns warehouse is re-pointed: dispatch is refused
 * (no stock moved) and the message tells the operator to edit the draft. The control: while the pair still qualifies the same draft dispatches.
 */
let bindingQualifies = true
const writes: string[] = []
const transferRow = {
  id: 't1', reference: 'TRF-1', fromWarehouseId: 'RXT', toWarehouseId: 'MIL', status: 'DRAFT', skipWmsGoodsIn: true, skipWmsGoodsInById: 'u1',
  notes: null, dispatchedAt: null, completedAt: null, createdAt: new Date(),
  fromWarehouse: { code: 'RXT', name: 'RXT' }, toWarehouse: { code: 'MIL', name: 'MIL' }, lines: [],
}
const tx: object = new Proxy({}, {
  get: (_t, prop: string) => {
    if (prop === 'then') return undefined
    if (prop === '$queryRaw') return async () => []
    if (prop === 'externalWmsBinding') return { findFirst: async () => (bindingQualifies ? { id: 'b1' } : null) }
    if (prop === 'stockTransfer') return { findUnique: async () => transferRow, updateMany: async () => { writes.push('stockTransfer.updateMany'); return { count: 1 } }, findMany: async () => [] }
    return new Proxy({}, { get: (_m, method: string) => async () => { if (/^(create|update|delete|upsert)/.test(method)) writes.push(`${prop}.${method}`); return method === 'findMany' ? [] : null } })
  },
})
const fakeDb: object = new Proxy({}, {
  get: (_t, prop: string) => {
    if (prop === 'then') return undefined
    if (prop === '$transaction') return async (fn: (t: object) => unknown) => fn(tx)
    return (tx as Record<string, unknown>)[prop]
  },
})
mock.module('@/lib/db', { namedExports: { db: fakeDb } })
mock.module('@/lib/auth/server', { namedExports: { requirePermission: async () => ({ user: { id: 'u1', role: 'ADMIN' } }), requireInternalUser: async () => ({ user: { id: 'u1' } }) } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => undefined, logActivityPersisted: async () => true } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => undefined } })

test('dispatch of a flagged draft is refused, with an edit-the-draft message, once the pair no longer qualifies', async () => {
  const { dispatchTransfer } = await import('../app/actions/transfers.ts')
  bindingQualifies = false
  writes.length = 0
  const result = await dispatchTransfer('t1')
  assert.match(result.message ?? '', /edit the draft/)
  assert.match(result.message ?? '', /Book only, no goods-in notice/)
  assert.equal(writes.length, 0, 'nothing was written')
})

test('CONTROL: while the pair still qualifies the same draft is not refused by the flag', async () => {
  const { dispatchTransfer } = await import('../app/actions/transfers.ts')
  bindingQualifies = true
  const result = await dispatchTransfer('t1')
  assert.doesNotMatch(result.message ?? '', /edit the draft/)
})
