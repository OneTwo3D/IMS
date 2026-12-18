import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * The retained erasure record's Storefront verdict follows what really happened: when the shop COMPLETED the erasure request IMS asked for (the retained audit row of the
 * operator's Anonymise), the record says so (`propagated`), not "not attempted". Without that audit row it stays "not attempted"; a failed or held request is not completion.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const skip = !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1'

let mocked = false
async function loadDb() {
  if (!mocked) {
    const actual = await import('@/lib/auth/server')
    const session = { user: { id: undefined as unknown as string, role: 'ADMIN', name: 'Test Admin', email: 'admin@example.test' } }
    const guards = Object.fromEntries(Object.keys(actual).filter((k) => k.startsWith('require')).map((k) => [k, async () => session]))
    mock.module('@/lib/auth/server', { namedExports: { ...actual, ...guards } })
    mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
    mocked = true
  }
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  return db
}
type Db = Awaited<ReturnType<typeof loadDb>>

async function erasedWithAudit(db: Db, outcomes: string[]) {
  const customer = await db.customer.create({ data: { firstName: 'Verdict', lastName: 'Tester', email: `verdict.${randomUUID().slice(0, 8)}@example.test` } })
  for (const outcome of outcomes) {
    await db.activityLog.create({ data: { entityType: 'CUSTOMER', entityId: customer.id, tag: 'sales', level: 'INFO', action: 'gdpr_storefront_erasure_requested', description: 'Anonymise: storefront erasure request', metadata: { outcome, wooRequestId: 41 } } as never })
  }
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const result = await eraseCustomerPersonalData(customer.id, { trigger: 'ON_REQUEST', userId: null })
  assert.equal(result.success, true, JSON.stringify(result))
  const row = await db.activityLog.findFirstOrThrow({ where: { entityType: 'CUSTOMER', entityId: customer.id, action: 'gdpr_erasure_recorded' } })
  return { customerId: customer.id, systems: (row.metadata as { systems: Record<string, string> }).systems }
}

test('[erasure record] the Storefront verdict is "propagated" once the shop completed IMS\'s erasure request, and "not-attempted" otherwise', { skip }, async (t) => {
  const db = await loadDb()
  const ids: string[] = []
  t.after(async () => { await db.activityLog.deleteMany({ where: { entityId: { in: ids } } }); await db.customer.deleteMany({ where: { id: { in: ids } } }) })

  const done = await erasedWithAudit(db, ['completed']); ids.push(done.customerId)
  assert.equal(done.systems.storefront, 'propagated', 'the shop completed the request')

  const never = await erasedWithAudit(db, []); ids.push(never.customerId)
  assert.equal(never.systems.storefront, 'not-attempted', 'no request was made')

  const failed = await erasedWithAudit(db, ['failed', 'held', 'incomplete']); ids.push(failed.customerId)
  assert.equal(failed.systems.storefront, 'not-attempted', 'a failed, held or unfinished request is not completion')
})
