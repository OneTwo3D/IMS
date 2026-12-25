import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * HAND-LINK FOLLOW-UPS: a WooCommerce cancellation or withdrawal on a hand-linked order is surfaced as an operator exception (never applied, never silent);
 * the partial-shipment push never writes to the storefront order of a hand-linked order; linking removes a withdrawal tombstone recorded before the link.
 */

const created: Array<Record<string, unknown>> = []
const deleted: unknown[] = []
const logged: Array<Record<string, unknown>> = []
let handLinked = true
let existingRow: { id: string; payload: unknown } | null = null
let suppressionDeletes = 0
const partialWhere: unknown[] = []

const tx = {
  $queryRaw: async () => [],
  wmsOrderPushLink: { findUnique: async () => null },
  shoppingSyncLog: {
    findFirst: async () => existingRow,
    update: async () => undefined,
    deleteMany: async (a: unknown) => { deleted.push(a); return { count: 0 } },
    create: async (a: { data: Record<string, unknown> }) => { created.push(a.data) },
  },
}
const fakeDb = {
  shoppingOrderLink: {
    findUnique: async () => ({ orderId: 'so-hand', handLinked }),
    findFirst: async (a: unknown) => { partialWhere.push(a); return null },
  },
  wmsOrderPushLink: { findUnique: async () => null },
  shoppingSyncLog: tx.shoppingSyncLog,
  $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx),
}
mock.module('@/lib/db', { namedExports: { db: fakeDb } })
mock.module('@/lib/activity-log', { namedExports: { logActivity: async (e: Record<string, unknown>) => { logged.push(e) } } })
mock.module('@/lib/connectors/woocommerce/sync/withdrawal', { namedExports: { getWithdrawalStatuses: async () => ({ submitted: 'pending-wdraw', approved: 'wdraw-ok' }) } })

function reset() { created.length = 0; deleted.length = 0; logged.length = 0; handLinked = true; existingRow = null; suppressionDeletes = 0; partialWhere.length = 0 }

test('a cancellation arriving after the link raises ONE operator exception row and an activity warning', async () => {
  reset()
  const { surfaceHandLinkedWooStatusChange } = await import('@/lib/connectors/woocommerce/sync/hand-link')
  assert.equal(await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'cancelled' }), true)
  assert.equal(created.length, 1)
  assert.equal(created[0].status, 'QUARANTINED')
  assert.equal(created[0].entityId, 'so-hand')
  assert.match(String(created[0].errorMessage), /cancelled in WooCommerce.*did not cancel it/)
  assert.equal(logged.length, 1)
  assert.equal(logged[0].level, 'WARNING')
})

test('a withdrawal status after the link is surfaced too; an ordinary status is not', async () => {
  reset()
  const { surfaceHandLinkedWooStatusChange } = await import('@/lib/connectors/woocommerce/sync/hand-link')
  assert.equal(await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'pending-wdraw' }), true)
  assert.match(String(created[0].errorMessage), /right-of-withdrawal/)
  reset()
  assert.equal(await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'completed' }), false)
  assert.equal(created.length, 0)
})

test('the same status redelivered writes no second row; an order that is not hand-linked raises nothing', async () => {
  reset()
  const { surfaceHandLinkedWooStatusChange } = await import('@/lib/connectors/woocommerce/sync/hand-link')
  existingRow = { id: 'r1', payload: { fingerprint: JSON.stringify(['cancelled', 'cancelled']) } }
  await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'cancelled' })
  assert.equal(created.length, 0)
  assert.equal(logged.length, 0)
  reset()
  handLinked = false
  assert.equal(await surfaceHandLinkedWooStatusChange({ id: 920, number: '920', status: 'cancelled' }), false)
  assert.equal(created.length, 0)
})

test('the partial-shipment push looks only at links that were NOT joined by hand', async () => {
  reset()
  mock.module('@/lib/settings-store', { namedExports: { getSettingValues: async () => new Map() } })
  const { pushPartialShipmentToWc } = await import('@/lib/connectors/woocommerce/sync/partial-shipment')
  const result = await pushPartialShipmentToWc('so-hand', { lines: [] } as never)
  assert.deepEqual(result, { supported: true, ok: true, skipped: true })
  assert.equal((partialWhere[0] as { where: { handLinked?: boolean } }).where.handLinked, false)
})
void suppressionDeletes
