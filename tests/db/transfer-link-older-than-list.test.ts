import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/** A link names one transfer. The list is capped, so the named transfer must be loaded even when it is older than the cap. */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

let signedIn = true
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'link-op', role: 'ADMIN' } }),
    requireInternalUser: async () => {
      if (!signedIn) throw new Error('Unauthorized')
      return { user: { id: 'link-op', role: 'ADMIN' } }
    },
    requireFreshPermission: async () => ({ user: { id: 'link-op' } }),
    freshAuthFailureResult: () => null,
  },
})

test('the transfer list also loads the named transfer when it is older than the listed ones', { skip }, async () => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db/index.ts')
  const { getTransfers } = await import('../../app/actions/transfers.ts')

  const tag = randomUUID().slice(0, 8).toUpperCase()
  const wh = (suffix: string) => db.warehouse.create({ data: { code: `LK-${suffix}-${tag}`, name: `${suffix} ${tag}`, type: 'STANDARD', availableForSale: false } })
  const [from, to] = await Promise.all([wh('A'), wh('B')])
  const transfer = (suffix: string, createdAt: string) => db.stockTransfer.create({
    data: { reference: `LK-${suffix}-${tag}`, fromWarehouseId: from.id, toWarehouseId: to.id, createdAt: new Date(createdAt) },
    select: { id: true },
  })
  const older = await transfer('OLD', '2000-01-01T00:00:00Z')
  const newer = await transfer('NEW', '2099-01-01T00:00:00Z')
  try {
    const ids = async (includeId?: string) => (await getTransfers(1, includeId)).map((t) => t.id)
    assert.deepEqual(await ids(), [newer.id])
    assert.deepEqual(await ids(older.id), [newer.id, older.id])
    assert.deepEqual(await ids(newer.id), [newer.id], 'a listed transfer is not repeated')
    assert.deepEqual(await ids('no-such-transfer'), [newer.id])
    signedIn = false
    await assert.rejects(getTransfers(1, older.id), /Unauthorized/)
  } finally {
    signedIn = true
    await db.stockTransfer.deleteMany({ where: { id: { in: [older.id, newer.id] } } })
    await db.warehouse.deleteMany({ where: { id: { in: [from.id, to.id] } } })
  }
})
