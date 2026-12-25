import assert from 'node:assert/strict'
import test, { before, mock } from 'node:test'

import { createRecordingDb, type QueryContext } from './security/recording-db'

/**
 * updateManufacturingOrderStatus is a public endpoint. Only start, complete and cancel exist; anything else (putting a COMPLETED
 * order back to DRAFT and completing it again, for one) is refused and writes nothing.
 */

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/auth', {
  namedExports: { auth: async () => ({ user: { id: 'u1', email: 'u@example.test', name: 'U', role: 'ADMIN' } }) },
})
mock.module('@/lib/activity-log', { namedExports: { logActivity: async () => {}, logActivityInTransaction: async () => {} } })

// Successive order reads answer these statuses in turn (the last repeats): the first is the read before the row lock.
let statusScript: string[] = ['COMPLETED']
const recorder = createRecordingDb(({ model, op }: QueryContext) => {
  if (model === 'productionOrder' && op === 'findUnique') {
    const status = statusScript.length > 1 ? statusScript.shift()! : statusScript[0]!
    return {
      id: 'po1', reference: 'MO-1', status, orderType: 'ASSEMBLY', outputProductId: 'p1', warehouseId: 'w1', qtyPlanned: 1,
      componentSnapshot: [], outputProduct: { sku: 'A1', productComponents: [] }, manufacturingCostLines: [],
    }
  }
  if (op === 'findMany') return []
  return null
})
mock.module('@/lib/db', { namedExports: { db: recorder.db } })

const WRITES = /\.(create|createMany|update|updateMany|upsert|delete|deleteMany)$/

before(async () => {
  const { getManufacturingCostLines } = await import('@/app/actions/manufacturing')
  await recorder.prove(() => getManufacturingCostLines('po1'))
})

for (const from of ['DRAFT', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED']) {
  for (const to of ['DRAFT', 'SHIPPED']) {
    test(`${from} -> ${to} is refused and writes nothing`, async () => {
      const { updateManufacturingOrderStatus } = await import('@/app/actions/manufacturing')
      statusScript = [from]
      recorder.reset()
      const res = await updateManufacturingOrderStatus('po1', to as 'DRAFT')
      assert.equal(res.success, false)
      assert.match(res.error ?? '', /only be started, completed or cancelled/)
      assert.deepEqual(recorder.calls.filter((c) => WRITES.test(c)), [])
    })
  }
}

test('cancelling an order that was completed while the request waited for the lock is refused', async () => {
  const { updateManufacturingOrderStatus } = await import('@/app/actions/manufacturing')
  statusScript = ['IN_PROGRESS', 'COMPLETED']
  recorder.reset()
  const res = await updateManufacturingOrderStatus('po1', 'CANCELLED')
  assert.equal(res.success, false, JSON.stringify(res))
  assert.match(res.error ?? '', /Cannot cancel a COMPLETED/)
  assert.deepEqual(recorder.calls.filter((c) => WRITES.test(c)), [])
})
