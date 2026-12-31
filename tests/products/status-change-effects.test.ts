import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import type { StatusChange } from '@/lib/products/status-inheritance'

type Entry = { action: string; level?: string; entityId?: string | null; description: string }
const entries: Entry[] = []
let marked = 0
let logFails = false

mock.method(console, 'error', () => {})
mock.module('@/lib/activity-log', {
  namedExports: {
    logActivity: async (entry: Entry) => {
      if (logFails) throw new Error('no log')
      entries.push(entry)
    },
  },
})
mock.module('@/lib/db', {
  namedExports: {
    db: {
      product: { findUnique: async () => ({ sku: 'PARENT', lifecycleStatus: 'DRAFT' }) },
      $executeRaw: async () => { marked++ },
    },
  },
})
mock.module('@/lib/domain/wms/product-sync-dispatch', { namedExports: { isAnyWmsConnectorEnabled: async () => true } })
mock.module('@/lib/products/csv-roundtrip/store', { namedExports: { buildSyncMarkSql: () => ({}) } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => { throw new Error('queue is down') } } })

const load = async () => (await import('@/lib/products/status-change-effects')).runStatusChangeSideEffects
const changes: StatusChange[] = [{ id: 'v1', sku: 'PARENT-01', parentId: 'p1', from: 'ACTIVE', to: 'DRAFT' }]

test('a stock update that cannot be queued is a WARNING on the parent, and the other follow-ups still run', async () => {
  await (await load())(changes, { warehouse: true })
  const warning = entries.find((entry) => entry.level === 'WARNING')
  assert.equal(warning?.action, 'variation_status_follow_up_failed')
  assert.equal(warning?.entityId, 'p1')
  assert.match(warning!.description, /is saved, but queueing the shop stock update of 1 variation failed: queue is down/)
  assert.equal(marked, 1)
})

test('variations that do not all show the parent status are counted by what they show', async () => {
  entries.length = 0
  await (await load())([
    ...changes,
    { id: 'v2', sku: 'PARENT-02', parentId: 'p1', from: 'DRAFT', to: 'COMPONENT' },
  ], { warehouse: false })
  assert.equal(entries.find((entry) => entry.action === 'variation_status_followed_parent')?.description,
    'PARENT is Draft: 1 now shows Draft, 1 now shows Component')
})

test('it never throws, even when the activity log cannot be written either', async () => {
  logFails = true
  await assert.doesNotReject((await load())(changes, { warehouse: true }))
})
