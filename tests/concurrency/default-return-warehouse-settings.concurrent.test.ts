import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { loadEnv } from './po-landed-fixtures'

/**
 * THE SETTINGS PAGE'S WAREHOUSE SAVE KEEPS THE DEFAULT RETURN WAREHOUSE ONE, through the real server actions against a scratch PostgreSQL:
 *  - createWarehouse / updateWarehouse with the flag clear it on the others in the same transaction and write an activity row naming the operator;
 *  - unticking or deactivating the only default return warehouse saves, and warns;
 *  - two saves racing to be the default end with exactly one flagged, and a loser that fails says the race message (the partial unique index mapped).
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const

const USER_ID = 'drw-test-user'

async function deps() {
  loadEnv()
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {}, unstable_cache: (fn: unknown) => fn } })
  const realAuth = await import('@/lib/auth/server')
  const session = { user: { id: USER_ID, role: 'ADMIN' } }
  mock.module('@/lib/auth/server', { namedExports: { ...realAuth, requireAuth: async () => session, requirePermission: async () => session, requireInternalUser: async () => session, requireRole: async () => session, requireFreshPermission: async () => session, freshAuthFailureResult: () => null } })
  const [{ db }, settings, drw] = await Promise.all([import('@/lib/db'), import('@/app/actions/settings'), import('@/lib/domain/inventory/default-return-warehouse')])
  return { db, settings, drw }
}

const input = (code: string, flags: Partial<{ defaultReturnWarehouse: boolean; active: boolean }> = {}) => ({
  code, name: `drw ${code}`, type: 'STANDARD' as const, country: 'GB', availableForSale: true, availableForPurchaseOrders: false, syncToStore: false, isDefault: false, defaultReturnWarehouse: false, active: true, ...flags,
})

test('the warehouse save clears the others, logs it, warns on the last default going, and a race ends with exactly one', SKIP, async () => {
  const { db, settings, drw } = await deps()
  await db.user.upsert({ where: { id: USER_ID }, update: {}, create: { id: USER_ID, email: 'drw-test-user@example.invalid', name: 'drw test', passwordHash: 'x' } })
  const tag = String(Date.now()).slice(-8)
  const codes = [`A-${tag}`, `B-${tag}`, `C-${tag}`]
  const before = await db.warehouse.findMany({ where: { defaultReturnWarehouse: true }, select: { id: true } })
  await db.warehouse.updateMany({ where: { defaultReturnWarehouse: true }, data: { defaultReturnWarehouse: false } })
  const flagged = async () => (await db.warehouse.findMany({ where: { defaultReturnWarehouse: true, code: { in: codes } }, select: { code: true }, orderBy: { code: 'asc' } })).map((w) => w.code)
  try {
    const a = await settings.createWarehouse(input(codes[0]!, { defaultReturnWarehouse: true }))
    assert.equal(a.success, true, JSON.stringify(a))
    const b = await settings.createWarehouse(input(codes[1]!, { defaultReturnWarehouse: true }))
    assert.equal(b.success, true, JSON.stringify(b))
    assert.deepEqual(await flagged(), [codes[1]], 'creating a second default cleared the first')
    const cleared = await db.activityLog.findMany({ where: { action: 'default_return_warehouse_cleared', userId: USER_ID, metadata: { path: ['source'], equals: 'settings.createWarehouse' } }, select: { description: true } })
    assert.ok(cleared.some((row) => row.description.includes(codes[0]!)), 'the clear is logged with the operator')

    const c = await settings.createWarehouse(input(codes[2]!))
    assert.equal(c.success, true)
    const takeOver = await settings.updateWarehouse(c.item!.id, input(codes[2]!, { defaultReturnWarehouse: true }))
    assert.equal(takeOver.success, true)
    assert.deepEqual(await flagged(), [codes[2]], 'editing a warehouse into the default cleared the other')
    assert.equal(takeOver.warning, undefined)

    const untick = await settings.updateWarehouse(c.item!.id, input(codes[2]!, { defaultReturnWarehouse: false }))
    assert.equal(untick.success, true)
    assert.match(untick.warning ?? '', /no active warehouse is the default return warehouse/)
    assert.equal((await drw.checkDefaultReturnWarehouse(db)).status, 'none')

    // A race: two saves each make a different warehouse the default. The index lets one win; a loser either ran after it (and cleared it) or reports the race.
    const [first, second] = await Promise.all([
      settings.updateWarehouse(a.item!.id, input(codes[0]!, { defaultReturnWarehouse: true })),
      settings.updateWarehouse(b.item!.id, input(codes[1]!, { defaultReturnWarehouse: true })),
    ])
    assert.equal((await flagged()).length, 1, 'exactly one is the default after the race')
    for (const result of [first, second]) if (!result.success) assert.equal(result.error, drw.DEFAULT_RETURN_WAREHOUSE_RACE_MESSAGE)
  } finally {
    await db.activityLog.deleteMany({ where: { userId: USER_ID } })
    await db.user.deleteMany({ where: { id: USER_ID } })
    await db.warehouse.deleteMany({ where: { code: { in: codes } } })
    await db.warehouse.updateMany({ where: { id: { in: before.map((w) => w.id) } }, data: { defaultReturnWarehouse: true } })
  }
})
