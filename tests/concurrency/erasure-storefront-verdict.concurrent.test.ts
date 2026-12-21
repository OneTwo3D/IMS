import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * The retained erasure record's Storefront verdict is what the storefront step proved for THAT record in THAT erasure request (handed in as `storefrontVerdictFor`): propagated,
 * propagated-items-kept or addresses-skipped. With no proof it stays "not attempted"; an audit row of an earlier request proves nothing.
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

/**
 * THE STEP DRIVEN FOR REAL (no injected verdict). The operator's own entry point, `anonymiseCustomer`, builds the storefront step, hands it to the cluster erasure as `beforeMembers`
 * and `storefrontVerdictFor`, and the retained erasure record is read back. Only the shop's HTTP call (`requestWooErasure`), the "feature on" switch and the producer hold are stubbed:
 * the address plan, the checks against live customers outside the erasure, the audit rows, the verdict and the record are the real code on a real database.
 */
let shopAnswer: { retained: string[] } = { retained: [] }
const sentTo: string[] = []
let stubbed = false
async function stubShop() {
  if (stubbed) return
  const actual = await import('@/lib/connectors/woocommerce/erasure-request')
  mock.module('@/lib/connectors/woocommerce/erasure-request', {
    namedExports: {
      ...actual,
      isWooErasureRequestEnabled: async () => true,
      requestWooErasure: async (email: string) => { sentTo.push(email); return { status: 'completed' as const, requestId: 900 + sentTo.length, replayed: false, retained: shopAnswer.retained } },
    },
  })
  const seam = await import('@/lib/connectors/woocommerce/operator-action-seam')
  mock.module('@/lib/connectors/woocommerce/operator-action-seam', { namedExports: { ...seam, wooErasureRequestShadow: async () => null } })
  stubbed = true
}

type Seeded = { customerId: string; orderIds: string[]; extraCustomerIds: string[] }
/** A customer with ONE storefront-linked order whose email is `orderEmail`, plus optional customers OUTSIDE the erasure that carry the same address. */
async function seedLinked(db: Db, opts: { orderEmail: (own: string) => string; outsiders?: Array<{ anonymised: boolean }> }): Promise<Seeded & { email: string }> {
  const tag = randomUUID().slice(0, 8)
  const email = `wired.${tag}@example.test`
  const customer = await db.customer.create({ data: { firstName: 'Wired', lastName: 'Tester', email } })
  const order = await db.salesOrder.create({ data: { orderNumber: `WIR-${tag}`, status: 'PROCESSING', currency: 'GBP', customerId: customer.id, customerName: 'X', customerEmail: opts.orderEmail(email), subtotalForeign: 1, totalForeign: 1, subtotalBase: 1, totalBase: 1 } as never })
  await db.shoppingOrderLink.create({ data: { orderId: order.id, connector: 'woocommerce', externalOrderId: `wir-${tag}` } as never })
  const extraCustomerIds: string[] = []
  for (const o of opts.outsiders ?? []) {
    const c = await db.customer.create({ data: { firstName: 'Outside', lastName: 'Carrier', email: o.anonymised ? email : email.toUpperCase(), ...(o.anonymised ? { gdprAnonymisedAt: new Date() } : {}) } as never })
    extraCustomerIds.push(c.id)
  }
  return { customerId: customer.id, orderIds: [order.id], extraCustomerIds, email }
}

async function clean(db: Db, seeded: Seeded[]) {
  const customers = seeded.flatMap((s) => [s.customerId, ...s.extraCustomerIds])
  const orders = seeded.flatMap((s) => s.orderIds)
  await db.shoppingOrderLink.deleteMany({ where: { orderId: { in: orders } } })
  await db.customerClusterErasure.deleteMany({ where: { requestedCustomerId: { in: customers } } })
  await db.activityLog.deleteMany({ where: { entityId: { in: customers } } })
  await db.salesOrder.deleteMany({ where: { id: { in: orders } } })
  await db.customer.deleteMany({ where: { id: { in: customers } } })
}

async function recordedSystems(db: Db, customerId: string) {
  const row = await db.activityLog.findFirstOrThrow({ where: { entityType: 'CUSTOMER', entityId: customerId, action: 'gdpr_erasure_recorded' } })
  return (row.metadata as { systems: Record<string, string> }).systems
}

test('[erasure record, end to end] the real storefront step, run by the operator\'s Anonymise, decides the recorded verdict: propagated, propagated-items-kept, addresses-skipped, not-attempted (nothing injected)', { skip }, async (t) => {
  const db = await loadDb()
  await stubShop()
  const { anonymiseCustomer } = await import('@/app/actions/customers')
  const seeded: Seeded[] = []
  t.after(async () => { await clean(db, seeded) })

  // every address proven the record's own, the shop completes and keeps nothing
  shopAnswer = { retained: [] }
  sentTo.length = 0
  const plain = await seedLinked(db, { orderEmail: (own) => own }); seeded.push(plain)
  const r1 = await anonymiseCustomer(plain.customerId, [plain.customerId])
  assert.equal(r1.success, true, JSON.stringify(r1))
  assert.deepEqual(sentTo, [plain.email], 'exactly the one provable address reached the shop')
  assert.equal((await recordedSystems(db, plain.customerId)).storefront, 'propagated')

  // the shop completes but keeps data
  shopAnswer = { retained: ['WooCommerce orders'] }
  const kept = await seedLinked(db, { orderEmail: (own) => own }); seeded.push(kept)
  const r2 = await anonymiseCustomer(kept.customerId, [kept.customerId])
  assert.equal(r2.success, true, JSON.stringify(r2))
  assert.equal((await recordedSystems(db, kept.customerId)).storefront, 'propagated-items-kept')

  // an order email that is not provably the record's own is not sent: the step says so, and the record is not a plain "erased"
  shopAnswer = { retained: [] }
  sentTo.length = 0
  const skipped = await seedLinked(db, { orderEmail: (own) => `someone.else.${own}` }); seeded.push(skipped)
  const r3 = await anonymiseCustomer(skipped.customerId, [skipped.customerId])
  assert.equal(r3.success, true, JSON.stringify(r3))
  assert.deepEqual(sentTo, [skipped.email], 'the unproven order address was not sent')
  assert.equal((await recordedSystems(db, skipped.customerId)).storefront, 'addresses-skipped')
  assert.match(r3.warning ?? '', /not sent to the storefront/)

  // no storefront account and no storefront order: erased locally, the storefront is not asked, nothing proven
  sentTo.length = 0
  const local = await db.customer.create({ data: { firstName: 'Local', lastName: 'Only', email: `local.${randomUUID().slice(0, 8)}@example.test` } })
  seeded.push({ customerId: local.id, orderIds: [], extraCustomerIds: [] })
  const r4 = await anonymiseCustomer(local.id, [local.id])
  assert.equal(r4.success, true, JSON.stringify(r4))
  assert.deepEqual(sentTo, [])
  assert.equal((await recordedSystems(db, local.id)).storefront, 'not-attempted')
})

test('[erasure record, end to end] a customer anonymised OUTSIDE the erasure flow that carries the same address does not block or downgrade the erasure; a LIVE one does', { skip }, async (t) => {
  const db = await loadDb()
  await stubShop()
  const { anonymiseCustomer } = await import('@/app/actions/customers')
  const seeded: Seeded[] = []
  t.after(async () => { await clean(db, seeded) })
  shopAnswer = { retained: [] }
  sentTo.length = 0

  // the other record with the same address was already anonymised (by the storefront's own anonymisation, an earlier erasure or a merge clean-up): it is nobody to protect
  const withAnonymised = await seedLinked(db, { orderEmail: (own) => own, outsiders: [{ anonymised: true }] }); seeded.push(withAnonymised)
  // that customer also has an order carrying the address
  const anonOrder = await db.salesOrder.create({ data: { orderNumber: `ANO-${randomUUID().slice(0, 8)}`, status: 'PROCESSING', currency: 'GBP', customerId: withAnonymised.extraCustomerIds[0], customerName: 'X', customerEmail: withAnonymised.email, subtotalForeign: 1, totalForeign: 1, subtotalBase: 1, totalBase: 1 } as never })
  withAnonymised.orderIds.push(anonOrder.id)
  const ok = await anonymiseCustomer(withAnonymised.customerId, [withAnonymised.customerId])
  assert.equal(ok.success, true, JSON.stringify(ok))
  assert.deepEqual(sentTo, [withAnonymised.email])
  assert.equal((await recordedSystems(db, withAnonymised.customerId)).storefront, 'propagated', 'an anonymised record outside the erasure is not a reason to refuse or to report less than propagated')
  const stillAnonymised = await db.customer.findUniqueOrThrow({ where: { id: withAnonymised.extraCustomerIds[0] }, select: { gdprAnonymisedAt: true } })
  assert.notEqual(stillAnonymised.gdprAnonymisedAt, null, 'the outside record was not touched')

  // control: the same address on a LIVE record outside the erasure is refused before anything is sent
  sentTo.length = 0
  const withLive = await seedLinked(db, { orderEmail: (own) => own, outsiders: [{ anonymised: false }] }); seeded.push(withLive)
  const refused = await anonymiseCustomer(withLive.customerId, [withLive.customerId])
  assert.equal(refused.success, false, JSON.stringify(refused))
  assert.deepEqual(sentTo, [], 'nothing reached the shop')
  const live = await db.customer.findUniqueOrThrow({ where: { id: withLive.customerId }, select: { gdprAnonymisedAt: true } })
  assert.equal(live.gdprAnonymisedAt, null, 'the record was not erased')
})
