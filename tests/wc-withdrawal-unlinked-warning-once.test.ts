import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

/**
 * A withdrawn WooCommerce order that was never imported is refused on every withdrawal sweep pass.
 * The refusal is right; the operator warning must be written once per (order, withdrawal status),
 * not once per pass.
 */

type Row = Record<string, unknown> & { metadata?: Record<string, unknown> }

const state = { activity: [] as Row[], failWrites: false }

mock.module('@/lib/activity-log', {
  namedExports: {
    logActivity: async () => {},
    logActivityInTransaction: async (_tx: unknown, entry: Row) => {
      if (state.failWrites) throw new Error('activity log unavailable')
      state.activity.push({ ...entry })
    },
  },
})

mock.module('@/lib/settings-store', {
  namedExports: {
    getSettingValues: async (keys: string[]) => new Map(keys.map((key) => [key, undefined])),
    getSettingValue: async () => null,
  },
})

// The transaction and the per-order lock are exercised against Postgres in tests/db/wc-withdrawal-warning-once.test.ts.
const client = {
  setting: { findUnique: async () => null, upsert: async () => ({}) },
  shoppingOrderLink: { findUnique: async () => null },
  wcWithdrawalSuppression: { upsert: async () => ({}), findUnique: async () => null },
  activityLog: {
    findMany: async ({ where }: { where: Row }) =>
      state.activity.filter((row) =>
        row.action === where.action && row.entityType === where.entityType && row.entityId === where.entityId),
  },
  $executeRaw: async () => 0,
  $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(client),
}

mock.module('@/lib/db', { namedExports: { db: client } })

async function skip(status: string) {
  const { shouldSkipUnlinkedWithdrawalImport } = await import('@/lib/connectors/woocommerce/sync/withdrawal')
  return shouldSkipUnlinkedWithdrawalImport({ id: 179009, number: '179009', status } as never)
}

const warnings = () => state.activity.filter((r) => r.action === 'wc_withdrawal_order_not_imported')

test('first pass warns, second pass refuses again but does not log again', async () => {
  state.activity = []
  state.failWrites = false

  assert.deepEqual(await skip('pending-wdraw'), { suppress: true })
  assert.equal(warnings().length, 1)
  assert.equal(warnings()[0].entityId, '179009')

  assert.deepEqual(await skip('pending-wdraw'), { suppress: true }, 'the refusal itself is unchanged')
  assert.deepEqual(await skip('pending-wdraw'), { suppress: true })
  assert.equal(warnings().length, 1, 'repeat passes must not add warnings')
})

test('a changed withdrawal status is new information and warns again', async () => {
  state.activity = []
  state.failWrites = false
  await skip('pending-wdraw')
  await skip('withdrawn')
  assert.equal(warnings().length, 2)
  await skip('withdrawn')
  assert.equal(warnings().length, 2)
})

test('a failed warning write is not treated as told, so the next pass retries', async () => {
  state.activity = []
  state.failWrites = true
  assert.deepEqual(await skip('pending-wdraw'), { suppress: true })
  assert.equal(warnings().length, 0)
  state.failWrites = false
  await skip('pending-wdraw')
  assert.equal(warnings().length, 1)
})

test('the same status in its wc- form, or an older row that stored it that way, does not warn again', async () => {
  state.activity = []
  state.failWrites = false
  await skip('pending-wdraw')
  await skip('wc-pending-wdraw')
  assert.equal(warnings().length, 1)

  state.activity = [{ entityType: 'SYNC', entityId: '179009', action: 'wc_withdrawal_order_not_imported', metadata: { wcStatus: 'wc-pending-wdraw' } }]
  await skip('pending-wdraw')
  assert.equal(warnings().length, 1)
})
