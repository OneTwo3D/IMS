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

type Verdict = 'propagated' | 'propagated-items-kept' | 'addresses-skipped'

/** Erase one customer through the CLUSTER erasure (the operator's path), with an optional storefront verdict from the step, after optional (possibly stale) audit rows. */
async function erased(db: Db, opts: { staleAuditRows?: string[]; verdict?: Verdict }) {
  const customer = await db.customer.create({ data: { firstName: 'Verdict', lastName: 'Tester', email: `verdict.${randomUUID().slice(0, 8)}@example.test` } })
  for (const outcome of opts.staleAuditRows ?? []) {
    await db.activityLog.create({ data: { entityType: 'CUSTOMER', entityId: customer.id, tag: 'sales', level: 'INFO', action: 'gdpr_storefront_erasure_requested', description: 'Anonymise: storefront erasure request', metadata: { outcome, wooRequestId: 41, erasureRequestId: 'an-older-request' } } as never })
  }
  const { eraseCustomerClusterPersonalData } = await import('@/lib/domain/erasure/cluster-erasure')
  const result = await eraseCustomerClusterPersonalData(customer.id, { trigger: 'ON_REQUEST', userId: null, expectedMemberIds: [customer.id], storefrontVerdictFor: () => opts.verdict })
  assert.equal(result.success, true, JSON.stringify(result))
  const row = await db.activityLog.findFirstOrThrow({ where: { entityType: 'CUSTOMER', entityId: customer.id, action: 'gdpr_erasure_recorded' } })
  return { customerId: customer.id, systems: (row.metadata as { systems: Record<string, string> }).systems }
}

test('[erasure record] the Storefront verdict comes from what the step proved in THIS request: propagated, propagated-items-kept, or not-attempted (an old completed audit row proves nothing)', { skip }, async (t) => {
  const db = await loadDb()
  const ids: string[] = []
  t.after(async () => { await db.customerClusterErasure.deleteMany({ where: { requestedCustomerId: { in: ids } } }); await db.activityLog.deleteMany({ where: { entityId: { in: ids } } }); await db.customer.deleteMany({ where: { id: { in: ids } } }) })

  const done = await erased(db, { verdict: 'propagated' }); ids.push(done.customerId)
  assert.equal(done.systems.storefront, 'propagated')

  const kept = await erased(db, { verdict: 'propagated-items-kept' }); ids.push(kept.customerId)
  assert.equal(kept.systems.storefront, 'propagated-items-kept', 'the shop kept some data: not plain "erased"')

  const skipped = await erased(db, { verdict: 'addresses-skipped' }); ids.push(skipped.customerId)
  assert.equal(skipped.systems.storefront, 'addresses-skipped', 'some order emails were not sent: not plain "erased"')

  const stale = await erased(db, { staleAuditRows: ['completed'] }); ids.push(stale.customerId)
  assert.equal(stale.systems.storefront, 'not-attempted', 'a completed row of an earlier request (or of one address) is not proof for this erasure')

  const never = await erased(db, {}); ids.push(never.customerId)
  assert.equal(never.systems.storefront, 'not-attempted')
})
