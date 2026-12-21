import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * CRM CUSTOMER IDENTITY AGAINST A REAL DATABASE (o3d-t6lg8): the migration's guarantees (insert-only audit table, pair order, actor shape, the expression
 * index), the SQL twin of the identity fold, the importer's case-insensitive match and auto-merge audit, merge and unmerge with their audit, the timeline,
 * the whole-cluster erasure, and the stored-payload backfill of the storefront customer id. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 * No WooCommerce, Xero or warehouse call is made: nothing here reaches the network.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/crm-identity.test.ts would have been skipped')
}

let role = 'ADMIN'
let userId = 'crm-user'
let freshSignIn = true
mock.module('@/lib/auth/server', {
  namedExports: {
    freshAuthFailureResult: (e: { name?: string; message?: string; code?: string; reason?: string } | null) => (e?.name === 'FreshAuthRequiredError' ? { success: false, error: e.message, code: e.code, reason: e.reason } : null),
    requireFreshRole: async (...roles: string[]) => {
      if (!roles.includes(role)) throw new Error('forbidden')
      const gates = await import('@/lib/auth/session-gates')
      return gates.requireFreshAuthSession({ user: { id: userId, role, sessionAuthTime: freshSignIn ? Math.floor(Date.now() / 1000) : 1 } } as never)
    },
    requirePermission: async () => ({ user: { id: userId, role } }),
    requireRole: async (...roles: string[]) => {
      if (!roles.includes(role)) throw new Error('forbidden')
      return { user: { id: userId, role } }
    },
    requireApiAuth: async () => ({ user: { id: 'u', role } }),
    requireInternalUser: async () => ({ user: { id: 'u', role } }),
  },
})
mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
// The storefront erasure request: no call leaves the process; the emails it was asked about are recorded.
const shop = { sent: [] as string[] }
mock.module('@/lib/connectors/woocommerce/erasure-request', { namedExports: { isWooErasureRequestEnabled: async () => true, requestWooErasure: async (email: string) => { shop.sent.push(email); return { status: 'completed', requestId: 1, replayed: false, retained: [] } } } })
// The shop is only READ (GET /customers/<id>) by the storefront step's spared/held check: this fake answers it and records the paths; no call leaves the process.
const shopReads = { paths: [] as string[], reply: (() => ({ data: { email: 'nobody@shop.invalid' } })) as (path: string) => { data: unknown; error?: string } }
mock.module('@/lib/connectors/woocommerce/api', { namedExports: { MAX_WC_PAGE_WALK_PAGES: 1000, describeUnendedWcPageWalk: () => '', describeUnreadWcPage: () => '', wcFetch: async (path: string) => { shopReads.paths.push(path); return shopReads.reply(path) } } })
mock.module('@/lib/connectors/woocommerce/operator-action-seam', { namedExports: { wooErasureRequestShadow: async () => null } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })

async function setup() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  const RUN = `crm${randomUUID().slice(0, 8)}`
  // The activity log keeps a foreign key to the acting user, so the signed-in user the mocked session names is a real row.
  const actor = await db.user.create({ data: { email: `${RUN}@example.test`, name: RUN, passwordHash: 'x', role: 'ADMIN' }, select: { id: true } })
  userId = actor.id
  const customerIds: string[] = []
  const orderIds: string[] = []
  const customer = async (label: string, email: string | null, extra: Record<string, unknown> = {}) => {
    const row = await db.customer.create({ data: { firstName: label, lastName: RUN, email, ...extra }, select: { id: true } })
    customerIds.push(row.id)
    return row.id
  }
  const order = async (label: string, customerId: string | null, extra: Record<string, unknown> = {}) => {
    const row = await db.salesOrder.create({
      data: { orderNumber: `${RUN}-${label}`, status: 'PROCESSING', currency: 'GBP', customerId, customerName: `${label} ${RUN}`, customerEmail: `${label}.${RUN}@example.test`, subtotalForeign: 10, totalForeign: 12, subtotalBase: 10, totalBase: 12, ...extra },
      select: { id: true },
    })
    orderIds.push(row.id)
    return row.id
  }
  const cleanup = async () => {
    await db.customerClusterErasure.deleteMany({ where: { memberIds: { hasSome: customerIds } } })
    await db.activityLog.deleteMany({ where: { OR: [{ entityId: { in: [...orderIds, ...customerIds] } }, { description: { contains: RUN } }] } })
    await db.emailOutbox.deleteMany({ where: { referenceType: 'SalesOrder', referenceId: { in: orderIds } } })
    await db.payment.deleteMany({ where: { orderId: { in: orderIds } } })
    await db.returnExpectation.deleteMany({ where: { orderId: { in: orderIds } } })
    await db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId: { in: orderIds } } } })
    await db.salesOrderRefund.deleteMany({ where: { orderId: { in: orderIds } } })
    await db.shoppingOrderLink.deleteMany({ where: { orderId: { in: orderIds } } })
    await db.shoppingWebhookEvent.deleteMany({ where: { payloadHash: { startsWith: RUN } } })
    await db.salesOrder.deleteMany({ where: { id: { in: orderIds } } })
    await db.shoppingCustomerLink.deleteMany({ where: { customerId: { in: customerIds } } })
    await db.customer.deleteMany({ where: { id: { in: customerIds } } })
    await db.activityLog.deleteMany({ where: { userId: actor.id } })
    await db.user.deleteMany({ where: { id: actor.id } })
  }
  return { db, RUN, customer, order, cleanup }
}

test('the audit table is insert-only, stores the pair once, and names the actor', { skip }, async (t) => {
  const { db, RUN, customer, cleanup } = await setup()
  t.after(cleanup)
  const a = await customer('a', `${RUN}.a@example.test`)
  const b = await customer('b', `${RUN}.b@example.test`)
  const [lo, hi] = a < b ? [a, b] : [b, a]
  const row = await db.customerMergeEvent.create({ data: { kind: 'MERGE', source: 'OPERATOR', customerId: lo, otherCustomerId: hi, decidedByUserId: 'u1' } })
  await assert.rejects(db.customerMergeEvent.update({ where: { id: row.id }, data: { kind: 'UNMERGE' } }), /insert-only/)
  await assert.rejects(db.customerMergeEvent.delete({ where: { id: row.id } }), /insert-only/)
  await assert.rejects(db.$executeRawUnsafe('TRUNCATE "customer_merge_events"'), /insert-only/)
  await assert.rejects(db.customerMergeEvent.create({ data: { kind: 'MERGE', source: 'OPERATOR', customerId: hi, otherCustomerId: lo, decidedByUserId: 'u1' } }), /customer_merge_events_pair_ordered/)
  await assert.rejects(db.customerMergeEvent.create({ data: { kind: 'MERGE', source: 'OPERATOR', customerId: lo, otherCustomerId: hi } }), /customer_merge_events_actor_matches_source/)
  await assert.rejects(db.customerMergeEvent.create({ data: { kind: 'UNMERGE', source: 'AUTO_EMAIL', customerId: lo, otherCustomerId: hi } }), /customer_merge_events_actor_matches_source/)
  const indexes = await db.$queryRaw<Array<{ indexname: string }>>`SELECT c.relname AS indexname FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE i.indisvalid AND c.relname IN ('customers_identity_key_idx', 'sales_orders_customerId_createdAt_idx', 'customers_loose_identity_key_v2_idx', 'customers_email_lower_btrim_idx', 'sales_orders_external_customer_id_idx')`
  assert.equal(indexes.length, 5, 'every CRM index exists and is VALID (an interrupted CONCURRENTLY build leaves an INVALID one)')
})

test('the SQL fold used to find candidates gives the same key as looseIdentityEmail, on whitespace, NFC/NFD and non-ASCII samples too', { skip }, async () => {
  const { db } = await setup()
  const { looseIdentityEmail } = await import('@/lib/domain/crm/identity-key')
  const { CUSTOMER_LOOSE_EMAIL_KEY_SQL } = await import('@/lib/domain/crm/cluster-resolver')
  const { Prisma } = await import('@/app/generated/prisma/client')
  const samples = [
    'Jane.Doe@Gmail.com', ' jane.doe+shop@googlemail.com ', 'a.b.c@example.com', 'X+tag@Example.COM', 'plain@example.org', 'first.last+a+b@gmail.com',
    // white space: every kind at the ends is trimmed, inside it makes the address unusable (null on both sides)
    '\tjane@example.com\n', '\u00a0jane@example.com\u00a0', '\u3000Jane@Example.com\u2003', '\ufeffjane@example.com', 'jane\u2028@example.com', 'ja ne@example.com', 'jane@exa\tmple.com', '   ',
    // Unicode: NFD and NFC are one key, the Kelvin sign composes to K, a non-ASCII capital is NOT folded (ASCII-only lower on both sides)
    'jose\u0301@example.com', 'jos\u00e9@example.com', 'JOSE\u0301@Example.com', '\u212Aelvin@example.com', 'JOS\u00c9@example.com', 'jos\u00e9+tag@gmail.com', '\u00fcber.user@gmail.com',
    // malformed
    '+tag@example.com', '+tag@gmail.com', '....@gmail.com', 'a@@b.com', 'nobody', '@example.com', 'a@', 'a@b@c.com',
  ]
  for (const email of samples) {
    const rows = await db.$queryRaw<Array<{ k: string | null }>>(Prisma.sql`SELECT ${CUSTOMER_LOOSE_EMAIL_KEY_SQL} AS k FROM (SELECT ${email}::text AS "email") t`)
    assert.equal(rows[0]!.k, looseIdentityEmail(email), JSON.stringify(email))
  }
  // equal keys on one side are equal on the other: the composed and decomposed spellings find each other
  const keyOf = async (email: string) => (await db.$queryRaw<Array<{ k: string | null }>>(Prisma.sql`SELECT ${CUSTOMER_LOOSE_EMAIL_KEY_SQL} AS k FROM (SELECT ${email}::text AS "email") t`))[0]!.k
  assert.equal(await keyOf('jose\u0301@example.com'), await keyOf('JOS\u00e9@example.com'.replace('\u00c9', '\u00e9')))
  assert.equal(await keyOf('\tjane@example.com\n'), await keyOf('jane@example.com'))
})

test('the resolver finds a customer stored with a tab, NBSP or decomposed spelling from a clean seed, and the other way round (an erasure must not miss it)', { skip }, async (t) => {
  const { db, RUN, customer, cleanup } = await setup()
  t.after(cleanup)
  const { clusterOf } = await import('@/lib/domain/crm/cluster-resolver')
  const clean = await customer('clean', `jos\u00e9.${RUN}@example.test`)
  const dirtyTab = await customer('tab', `\tjos\u00e9.${RUN}@example.test\n`)
  const dirtyNfd = await customer('nfd', `jose\u0301.${RUN}+x@example.test`)
  const dirtyNbsp = await customer('nbsp', `\u00a0JOS\u00e9.${RUN}@example.test`) // non-ASCII capital É is not involved: only the NBSP differs
  const expected = [clean, dirtyTab, dirtyNfd, dirtyNbsp].sort()
  for (const seed of [clean, dirtyTab, dirtyNfd, dirtyNbsp]) assert.deepEqual((await clusterOf(db, seed)).ids, expected, `from ${seed}`)
})

test('the importer matches an email case-insensitively and records the audit link for a +tag variant, once', { skip }, async (t) => {
  const { db, RUN, customer, cleanup } = await setup()
  t.after(cleanup)
  const { upsertCustomer } = await import('@/lib/connectors/woocommerce/sync/field-mapping')
  const existing = await customer('Existing', `jane.${RUN}@example.test`)
  const wcOrder = (email: string, customerId = 0) => ({
    customer_id: customerId,
    billing: { first_name: 'Jane', last_name: RUN, email, phone: '', company: '', address_1: '1 High St', address_2: '', city: 'Town', state: '', postcode: 'AB1 2CD', country: 'GB' },
    shipping: { first_name: 'Jane', last_name: RUN, company: '', phone: '', address_1: '1 High St', address_2: '', city: 'Town', state: '', postcode: 'AB1 2CD', country: 'GB' },
  }) as never
  // REGRESSION: a different-case address used to create a second customer.
  const same = await upsertCustomer(wcOrder(` Jane.${RUN}@Example.TEST `))
  assert.equal(same, existing, 'matched the existing customer ignoring case and surrounding whitespace')
  // A +tag variant is a new row, joined by the cluster, with ONE audit row however often it is seen.
  const variant = await db.$transaction(async (tx) => {
    const id = await upsertCustomer(wcOrder(`jane.${RUN}+shop@example.test`), tx)
    await (await import('@/lib/domain/crm/merge-service')).recordAutoMergeAudit(tx, id!)
    return id!
  })
  t.after(async () => { await db.customer.deleteMany({ where: { id: variant } }) })
  assert.notEqual(variant, existing)
  const [lo, hi] = existing < variant ? [existing, variant] : [variant, existing]
  const rows = await db.customerMergeEvent.findMany({ where: { customerId: lo, otherCustomerId: hi } })
  assert.equal(rows.length, 1)
  assert.deepEqual([rows[0]!.kind, rows[0]!.source, rows[0]!.decidedByUserId], ['MERGE', 'AUTO_EMAIL', null])
  const { clusterOf } = await import('@/lib/domain/crm/cluster-resolver')
  assert.deepEqual((await clusterOf(db, existing)).ids, [existing, variant].sort())
})

test('merge and unmerge are audited, restricted to MANAGER and ADMIN, and never touch the customer rows', { skip }, async (t) => {
  const { db, RUN, customer, cleanup } = await setup()
  t.after(cleanup)
  const actions = await import('@/app/actions/customer-identity')
  const { clusterOf } = await import('@/lib/domain/crm/cluster-resolver')
  const a = await customer('a', `${RUN}.one@example.test`)
  const b = await customer('b', `${RUN}.two@example.test`)
  const c = await customer('c', `${RUN}.one+x@example.test`)
  assert.deepEqual((await clusterOf(db, a)).ids, [a, c].sort(), 'the +tag variant is the same person without anyone acting')
  const before = await db.customer.findMany({ where: { id: { in: [a, b, c] } }, orderBy: { id: 'asc' } })

  role = 'WAREHOUSE'
  await assert.rejects(actions.mergeCustomersAction(a, b, true), /forbidden/)
  await assert.rejects(actions.unmergeCustomerAction(a, true), /forbidden/)
  role = 'MANAGER'
  assert.deepEqual(await actions.mergeCustomersAction(a, b, true), { success: true })
  assert.deepEqual((await clusterOf(db, a)).ids, [a, b, c].sort())
  assert.equal((await actions.mergeCustomersAction(a, b, true)).success, false, 'already the same person')
  assert.equal((await actions.mergeCustomersAction(a, a, true)).success, false)

  // unmerge a: blocks a from every other member; b and c stay together (b joined to c? no: b was merged with a only)
  assert.deepEqual(await actions.unmergeCustomerAction(a, true), { success: true })
  assert.deepEqual((await clusterOf(db, a)).ids, [a])
  assert.deepEqual((await clusterOf(db, b)).ids, [b])
  assert.deepEqual((await clusterOf(db, c)).ids, [c])
  assert.equal((await actions.unmergeCustomerAction(a, true)).success, false, 'not merged with anyone any more')
  role = 'ADMIN'
  assert.deepEqual(await actions.mergeCustomersAction(a, c, true), { success: true }, 'a later merge beats the earlier unmerge')
  assert.deepEqual((await clusterOf(db, a)).ids, [a, c].sort())

  const events = await db.customerMergeEvent.findMany({ where: { OR: [{ customerId: { in: [a, b, c] } }, { otherCustomerId: { in: [a, b, c] } }] }, orderBy: { seq: 'asc' } })
  assert.ok(events.every((e) => e.source === 'OPERATOR' && e.decidedByUserId === userId))
  assert.deepEqual(events.map((e) => e.kind), ['MERGE', 'UNMERGE', 'UNMERGE', 'MERGE'])
  assert.deepEqual(await db.customer.findMany({ where: { id: { in: [a, b, c] } }, orderBy: { id: 'asc' } }), before, 'no Customer row was changed')
  const logged = await db.activityLog.findMany({ where: { entityId: { in: [a, b, c] }, action: { in: ['customer_merged', 'customer_unmerged'] } } })
  assert.equal(logged.length, 3)
  assert.ok(logged.every((l) => !/@/.test(JSON.stringify(l.metadata)) && !l.description.includes(RUN)))
})

test('merge and unmerge need a fresh sign-in and an explicit confirmation, and the preview names both customers', { skip }, async (t) => {
  const { db, RUN, customer, cleanup } = await setup()
  t.after(cleanup)
  const actions = await import('@/app/actions/customer-identity')
  const { clusterOf } = await import('@/lib/domain/crm/cluster-resolver')
  const a = await customer('a', `${RUN}.fa@example.test`)
  const b = await customer('b', `${RUN}.fb@example.test`)
  role = 'MANAGER'
  const preview = await actions.previewMergeAction(a, b)
  assert.equal(preview.success, true)
  if (preview.success) {
    assert.deepEqual([preview.a.fullName, preview.a.email, preview.b.fullName, preview.b.email], [`a ${RUN}`, `${RUN}.fa@example.test`, `b ${RUN}`, `${RUN}.fb@example.test`])
  }
  assert.equal((await actions.previewMergeAction(a, a)).success, false)
  freshSignIn = false
  try {
    const stale = await actions.mergeCustomersAction(a, b, true)
    assert.equal(stale.success, false)
    assert.equal((stale as { code?: string }).code, 'fresh_auth_required', 'a stale session is asked to sign in again')
    assert.deepEqual((await clusterOf(db, a)).ids, [a], 'nothing was merged')
  } finally {
    freshSignIn = true
  }
  const unconfirmed = await actions.mergeCustomersAction(a, b, false)
  assert.equal(unconfirmed.success, false)
  assert.deepEqual((await clusterOf(db, a)).ids, [a], 'no confirmation, no merge')
  assert.equal((await actions.mergeCustomersAction(a, b, true)).success, true)
  freshSignIn = false
  try {
    assert.equal((await actions.unmergeCustomerAction(a, true) as { code?: string }).code, 'fresh_auth_required')
  } finally {
    freshSignIn = true
  }
  assert.equal((await actions.unmergeCustomerAction(a, false)).success, false)
  assert.deepEqual((await clusterOf(db, a)).ids, [a, b].sort(), 'still merged')
  role = 'WAREHOUSE'
  await assert.rejects(actions.previewMergeAction(a, b), /forbidden/)
  role = 'ADMIN'
})

test('the importer matches an email EXACTLY: an underscore or percent in an address is not a wildcard', { skip }, async (t) => {
  const { db, RUN, customer, cleanup } = await setup()
  t.after(cleanup)
  const { upsertCustomer } = await import('@/lib/connectors/woocommerce/sync/field-mapping')
  const dotted = await customer('dotted', `j.smith.${RUN}@example.test`)
  const dashed = await customer('dashed', `j-smith.${RUN}@example.test`)
  const wcOrder = (email: string) => ({
    customer_id: 0,
    billing: { first_name: 'J', last_name: RUN, email, phone: '', company: '', address_1: '1 High St', address_2: '', city: 'Town', state: '', postcode: 'AB1 2CD', country: 'GB' },
    shipping: { first_name: 'J', last_name: RUN, company: '', phone: '', address_1: '1 High St', address_2: '', city: 'Town', state: '', postcode: 'AB1 2CD', country: 'GB' },
  }) as never
  const underscore = await upsertCustomer(wcOrder(`j_smith.${RUN}@example.test`))
  t.after(async () => { await db.customer.deleteMany({ where: { id: underscore! } }) })
  assert.notEqual(underscore, dotted, 'REGRESSION: j_smith@ used to match j.smith@ (an unescaped ILIKE)')
  assert.notEqual(underscore, dashed)
  const row = await db.customer.findUnique({ where: { id: underscore! }, select: { email: true } })
  assert.equal(row!.email, `j_smith.${RUN}@example.test`)
  const percent = await upsertCustomer(wcOrder(`j%.${RUN}@example.test`))
  t.after(async () => { await db.customer.deleteMany({ where: { id: percent! } }) })
  assert.ok(percent !== dotted && percent !== dashed, 'a percent sign matches nothing but itself')
  // a backslash is an ordinary character: it neither escapes nor misses the true row
  const slash = await customer('slash', `back\\${RUN}@example.test`)
  assert.equal(await upsertCustomer(wcOrder(`BACK\\${RUN}@example.test`)), slash)
  // exact case-insensitive match still works, and the query is served by the expression index
  assert.equal(await upsertCustomer(wcOrder(`  J.SMITH.${RUN}@EXAMPLE.test `)), dotted)
})

test('aliases merge into one person even across DIFFERENT storefront customer ids (owner 2026-11-19)', { skip }, async (t) => {
  const { db, RUN, customer, cleanup } = await setup()
  t.after(cleanup)
  const { clusterOf } = await import('@/lib/domain/crm/cluster-resolver')
  const a = await customer('a', `jane.${RUN}@example.test`)
  const b = await customer('b', `jane.${RUN}+shop@example.test`)
  const guest = await customer('g', `JANE.${RUN}@example.test`)
  await db.shoppingCustomerLink.create({ data: { connector: 'woocommerce', customerId: a, externalCustomerId: `${RUN}-10` } })
  await db.shoppingCustomerLink.create({ data: { connector: 'woocommerce', customerId: b, externalCustomerId: `${RUN}-11` } })
  const expected = [a, b, guest].sort()
  for (const seed of expected) assert.deepEqual((await clusterOf(db, seed)).ids, expected)
})

test('the importer matches a storefront customer id ONLY through the customer-link table, then the email, and never through the id stored on an order', { skip }, async (t) => {
  const { db, RUN, customer, order, cleanup } = await setup()
  t.after(cleanup)
  const { upsertCustomer } = await import('@/lib/connectors/woocommerce/sync/field-mapping')
  const storefrontId = 8_000_000 + Math.floor(Math.random() * 1_000_000)
  const linked = await customer('linked', `old.${RUN}@example.test`)
  await db.shoppingCustomerLink.create({ data: { customerId: linked, connector: 'woocommerce', externalCustomerId: String(storefrontId) } })
  const emailTwin = await customer('twin', `new.${RUN}@example.test`)
  const erasedOwner = await customer('erased', null, { gdprAnonymisedAt: new Date() })
  await order('q5e', erasedOwner, { externalCustomerId: storefrontId + 1 })
  const wcOrder = (email: string, customerId: number) => ({
    customer_id: customerId,
    billing: { first_name: 'Q', last_name: RUN, email, phone: '', company: '', address_1: '1 High St', address_2: '', city: 'Town', state: '', postcode: 'AB1 2CD', country: 'GB' },
    shipping: { first_name: 'Q', last_name: RUN, company: '', phone: '', address_1: '1 High St', address_2: '', city: 'Town', state: '', postcode: 'AB1 2CD', country: 'GB' },
  }) as never
  // the account changed its email to one another customer already has: the LINK for that storefront id wins
  assert.equal(await upsertCustomer(wcOrder(`new.${RUN}@example.test`, storefrontId)), linked)
  assert.notEqual(linked, emailTwin)
  // THE REVIEW SCENARIO: an order stored under account 42 (person P, linked to 42) was moved to account 43 (person Q, no link). The id stored on P's order is NOT a
  // match source: the next order of account 43 goes to Q by email, and Q gets the link.
  const p = await customer('p', `p.${RUN}@example.test`)
  const q = await customer('q', `q.${RUN}@example.test`)
  await db.shoppingCustomerLink.create({ data: { customerId: p, connector: 'woocommerce', externalCustomerId: String(storefrontId + 10) } })
  await order('moved', p, { externalCustomerId: storefrontId + 11 }) // the stored id of the moved order names account 43
  assert.equal(await upsertCustomer(wcOrder(`q.${RUN}@example.test`, storefrontId + 11)), q, 'Q, not P')
  assert.equal((await db.shoppingCustomerLink.findFirstOrThrow({ where: { customerId: q } })).externalCustomerId, String(storefrontId + 11))
  assert.equal(await upsertCustomer(wcOrder(`q.${RUN}@example.test`, storefrontId + 11)), q, 'and every later order of account 43')
  // an erased customer is never a match target: a fresh customer is created
  const fresh = await upsertCustomer(wcOrder(`fresh.${RUN}@example.test`, storefrontId + 1))
  t.after(async () => { await db.shoppingCustomerLink.deleteMany({ where: { customerId: fresh! } }); await db.customer.deleteMany({ where: { id: fresh! } }) })
  assert.notEqual(fresh, erasedOwner)
  // no id anywhere: the email decides, as before
  assert.equal(await upsertCustomer(wcOrder(`NEW.${RUN}@example.test`, 0)), emailTwin)
})

test('the auto-merge audit is bounded: a customer joining a large cluster records at most AUTO_MERGE_AUDIT_MAX_PAIRS pairs', { skip }, async (t) => {
  const { db, RUN, customer, cleanup } = await setup()
  t.after(cleanup)
  const { recordAutoMergeAudit, AUTO_MERGE_AUDIT_MAX_PAIRS } = await import('@/lib/domain/crm/merge-service')
  const members: string[] = []
  for (let i = 0; i < AUTO_MERGE_AUDIT_MAX_PAIRS + 4; i++) members.push(await customer(`m${i}`, `many.${RUN}+${i}@example.test`))
  const newcomer = await customer('new', `many.${RUN}@example.test`)
  const written = await db.$transaction((tx) => recordAutoMergeAudit(tx, newcomer))
  assert.equal(written, AUTO_MERGE_AUDIT_MAX_PAIRS)
  assert.equal(await db.$transaction((tx) => recordAutoMergeAudit(tx, newcomer)), 0, 'idempotent')
})

test('timeline e-mails: only with the switch, only the cluster\'s orders, no subject or address, and never an erased order\'s', { skip }, async (t) => {
  const { db, RUN, customer, order, cleanup } = await setup()
  t.after(cleanup)
  const { loadTimeline } = await import('@/lib/domain/crm/timeline')
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const a = await customer('a', `${RUN}.m@example.test`)
  const b = await customer('b', `${RUN}.m+two@example.test`)
  const other = await customer('o', `${RUN}.mother@example.test`)
  const gone = await customer('g', `${RUN}.mgone@example.test`)
  const day = (n: number) => new Date(Date.UTC(2026, 1, n, 12))
  const oa = await order('1', a, { createdAt: day(1) })
  const ob = await order('2', b, { createdAt: day(2) })
  const oOther = await order('9', other, { createdAt: day(3) })
  const oGone = await order('7', gone, { createdAt: day(3) })
  const mail = (referenceId: string, extra: Record<string, unknown>) =>
    db.emailOutbox.create({ data: { kind: 'DISPATCH', toEmail: `secret.${RUN}@example.test`, subject: `Subject ${RUN}`, html: `<p>${RUN} body</p>`, referenceType: 'SalesOrder', referenceId, ...extra }, select: { id: true } })
  const sentA = await mail(oa, { status: 'SENT', sentAt: day(10), createdAt: day(9) })
  const queuedB = await mail(ob, { kind: 'INVOICE', status: 'PENDING', createdAt: day(11) })
  await mail(oOther, { status: 'SENT', sentAt: day(12), createdAt: day(12) })
  await mail(oa, { kind: 'OTHER_REF', referenceType: 'PurchaseOrder', status: 'SENT', sentAt: day(13), createdAt: day(13) })
  await mail(oGone, { status: 'SENT', sentAt: day(14), createdAt: day(14) })
  await eraseCustomerPersonalData(gone, { trigger: 'ON_REQUEST', userId })
  const ids = [a, b, gone]

  const off = await loadTimeline(db, ids)
  assert.ok(!off.events.some((e) => e.kind === 'EMAIL'), 'switch off: no EMAIL event')
  const on = await loadTimeline(db, ids, { includeEmails: true })
  const emails = on.events.filter((e) => e.kind === 'EMAIL')
  assert.deepEqual(emails.map((e) => [e.key, e.reference, e.status, e.orderId, e.at]), [
    [`EMAIL:${queuedB.id}`, 'Invoice', 'PENDING', ob, day(11).toISOString()],
    [`EMAIL:${sentA.id}`, 'Dispatch', 'SENT', oa, day(9).toISOString()],
  ], 'cluster scope, always createdAt (never sentAt), no other order, no other reference type, no erased order')
  const text = JSON.stringify(emails)
  assert.ok(!text.includes('@') && !text.includes(RUN.concat(' body')) && !text.includes(`Subject ${RUN}`), 'no address, subject or body')
  assert.ok(!on.events.some((e) => e.orderId === oOther), 'an order outside the cluster never appears')
  assert.deepEqual((await loadTimeline(db, [a], { includeEmails: true })).events.filter((e) => e.kind === 'EMAIL').map((e) => e.orderId), [oa], 'this record only')

  const seen: string[] = []
  let cursor: string | null = null
  for (let i = 0; i < 10; i++) {
    const p = await loadTimeline(db, ids, { limit: 2, cursor, includeEmails: true })
    seen.push(...p.events.map((e) => e.key))
    if (!p.nextCursor) break
    cursor = p.nextCursor
  }
  assert.deepEqual(seen, on.events.map((e) => e.key), 'pagination across the new kind: no repeat, no gap')
})

test('timeline e-mails page through more than limit + tie room rows, newest first, without a repeat or a gap, skipping placeholder, other-type and erased rows', { skip }, async (t) => {
  const { db, RUN, customer, order, cleanup } = await setup()
  t.after(cleanup)
  const { loadTimeline } = await import('@/lib/domain/crm/timeline')
  const c = await customer('p', `${RUN}.page@example.test`)
  const gone = await customer('pg', `${RUN}.pgone@example.test`)
  const o = await order('p', c, { createdAt: new Date(Date.UTC(2026, 0, 1)) })
  const oGone = await order('pg', gone, { createdAt: new Date(Date.UTC(2026, 0, 1)), erasedAt: new Date() })
  const N = 130 // > limit (2) + TIE_ROOM (50) + 1, and above one page of the query
  const at = (i: number) => new Date(Date.UTC(2026, 2, 1, 0, 0, i))
  await db.emailOutbox.createMany({ data: Array.from({ length: N }, (_, i) => ({ kind: 'INVOICE', toEmail: `s${i}.${RUN}@example.test`, subject: 's', html: 'h', referenceType: 'SalesOrder', referenceId: o, status: 'SENT' as const, createdAt: at(i), sentAt: at(i + 1000) })) })
  // rows that must never show, placed in the middle of the range
  await db.emailOutbox.createMany({ data: [
    { kind: 'INVOICE', toEmail: 'erased@erased.invalid', subject: 's', html: 'h', referenceType: 'SalesOrder', referenceId: o, status: 'SENT' as const, createdAt: at(60) },
    { kind: 'INVOICE', toEmail: `po.${RUN}@example.test`, subject: 's', html: 'h', referenceType: 'PurchaseOrder', referenceId: o, status: 'SENT' as const, createdAt: at(61) },
    { kind: 'INVOICE', toEmail: `gone.${RUN}@example.test`, subject: 's', html: 'h', referenceType: 'SalesOrder', referenceId: oGone, status: 'SENT' as const, createdAt: at(62) },
  ] })
  const expected = await db.emailOutbox.findMany({ where: { referenceType: 'SalesOrder', referenceId: o, NOT: { toEmail: 'erased@erased.invalid' } }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true } })
  assert.equal(expected.length, N)
  const seen: string[] = []
  let cursor: string | null = null
  for (let i = 0; i < N + 5; i++) {
    const p = await loadTimeline(db, [c, gone], { limit: 2, cursor, includeEmails: true })
    seen.push(...p.events.filter((e) => e.kind === 'EMAIL').map((e) => e.key))
    if (!p.nextCursor) break
    cursor = p.nextCursor
  }
  assert.deepEqual(seen, expected.map((e) => `EMAIL:${e.id}`), 'every e-mail once, newest queued first, in id order within one instant')
})

test('the timeline lists orders, invoices, payments, credit notes and returns of the whole cluster, newest first, and nothing of anyone else', { skip }, async (t) => {
  const { db, RUN, customer, order, cleanup } = await setup()
  t.after(cleanup)
  const { loadTimeline } = await import('@/lib/domain/crm/timeline')
  const { Prisma } = await import('@/app/generated/prisma/client')
  const a = await customer('a', `${RUN}.t@example.test`)
  const b = await customer('b', `${RUN}.t+two@example.test`)
  const other = await customer('o', `${RUN}.other@example.test`)
  const day = (n: number) => new Date(Date.UTC(2026, 0, n, 12))
  const o1 = await order('1', a, { createdAt: day(1), invoicedAt: day(2), invoiceNumber: `INV-${RUN}` })
  const o2 = await order('2', b, { createdAt: day(5), status: 'CANCELLED' })
  // The database stamps cancelled_at itself (now), so the cancellation is the newest event.
  const oOther = await order('9', other, { createdAt: day(3) })
  await db.payment.create({ data: { orderId: o1, amount: new Prisma.Decimal('12'), currency: 'GBP', method: 'Card', paidAt: day(3) } })
  await db.payment.create({ data: { orderId: oOther, amount: new Prisma.Decimal('12'), currency: 'GBP', method: 'Card', paidAt: day(3) } })
  const refund = await db.salesOrderRefund.create({ data: { orderId: o1, creditNoteNumber: `CN-${RUN}`, totalForeign: new Prisma.Decimal('5'), totalBase: new Prisma.Decimal('5'), createdAt: day(4) } })
  await db.payment.create({ data: { orderId: o1, refundId: refund.id, amount: new Prisma.Decimal('-5'), currency: 'GBP', method: 'Card', paidAt: day(4) } })
  await db.wmsReturnsInbox.create({ data: { connector: 'mintsoft', externalReturnId: `${RUN}-r`, orderId: o2, createdAt: day(7) } })
  const ids = [a, b]
  const page = await loadTimeline(db, ids)
  assert.deepEqual(page.events.map((e) => e.kind), ['ORDER_CANCELLED', 'WAREHOUSE_RETURN', 'ORDER_PLACED', 'REFUND_PAYMENT', 'CREDIT_NOTE', 'PAYMENT', 'INVOICE', 'ORDER_PLACED'])
  assert.ok(page.events.every((e) => e.orderId !== oOther), 'another customer’s events are never listed')
  assert.ok(!JSON.stringify(page.events).includes('@'), 'no email in a timeline event')
  // pagination: page size 3 walks the same list with no repeat and no gap
  const seen: string[] = []
  let cursor: string | null = null
  for (let i = 0; i < 10; i++) {
    const p = await loadTimeline(db, ids, { limit: 3, cursor })
    seen.push(...p.events.map((e) => e.key))
    if (!p.nextCursor) break
    cursor = p.nextCursor
  }
  assert.deepEqual(seen, page.events.map((e) => e.key))
  const mine = await loadTimeline(db, [b])
  assert.deepEqual(mine.events.map((e) => e.kind), ['ORDER_CANCELLED', 'WAREHOUSE_RETURN', 'ORDER_PLACED'])
})

test('erasing one customer erases the whole cluster, keeps the audit rows, and leaves other customers alone', { skip }, async (t) => {
  const { db, RUN, customer, order, cleanup } = await setup()
  t.after(cleanup)
  const actions = await import('@/app/actions/customer-identity')
  const customers = await import('@/app/actions/customers')
  const a = await customer('a', `${RUN}.e@example.test`, { phone: '0123' })
  const b = await customer('b', `${RUN}.e+shop@example.test`, { phone: '0456' })
  const c = await customer('c', `${RUN}.different@example.test`) // merged by an operator, different email
  const bystander = await customer('x', `${RUN}.bystander@example.test`)
  role = 'ADMIN'
  assert.equal((await actions.mergeCustomersAction(a, c, true)).success, true)
  const oa = await order('a', a, { externalCustomerId: 4242 })
  const ob = await order('b', b, { externalCustomerId: 4242 }) // same storefront account as a: still one person
  const oc = await order('c', c)
  const ox = await order('x', bystander, { externalCustomerId: 4244 })

  const result = await customers.anonymiseCustomer(b, [a, b, c].sort())
  assert.equal(result.success, true, JSON.stringify(result))
  assert.equal(result.erasedRecords, 3)
  const rows = await db.customer.findMany({ where: { id: { in: [a, b, c, bystander] } }, select: { id: true, email: true, phone: true, gdprAnonymisedAt: true } })
  const byId = new Map(rows.map((r) => [r.id, r]))
  for (const id of [a, b, c]) {
    assert.ok(byId.get(id)!.gdprAnonymisedAt, `${id} anonymised`)
    assert.equal(byId.get(id)!.email, null)
    assert.equal(byId.get(id)!.phone, null)
  }
  assert.equal(byId.get(bystander)!.gdprAnonymisedAt, null)
  assert.ok(byId.get(bystander)!.email)
  const orders = await db.salesOrder.findMany({ where: { id: { in: [oa, ob, oc, ox] } }, select: { id: true, erasedAt: true, customerEmail: true, externalCustomerId: true } })
  for (const o of orders) {
    if (o.id === ox) assert.deepEqual([o.erasedAt === null, o.externalCustomerId], [true, 4244])
    else assert.deepEqual([o.erasedAt !== null, o.customerEmail, o.externalCustomerId], [true, null, null], 'erased order lost its identity and its storefront customer id')
  }
  assert.ok((await db.customerMergeEvent.count({ where: { OR: [{ customerId: { in: [a, b, c] } }, { otherCustomerId: { in: [a, b, c] } }] } })) >= 1, 'the audit rows are kept')
  assert.equal((await customers.anonymiseCustomer(a, [a])).success, false, 'a second request refuses')
})

test('a chained cluster erasure that fails part way is FINISHED by running it again from the first member (saved member list)', { skip }, async (t) => {
  const { db, RUN, customer, order, cleanup } = await setup()
  t.after(cleanup)
  const actions = await import('@/app/actions/customer-identity')
  const { eraseCustomerClusterPersonalData } = await import('@/lib/domain/erasure/cluster-erasure')
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const { clusterOf } = await import('@/lib/domain/crm/cluster-resolver')
  const { ERASURE_IN_PROGRESS_ERROR } = await import('@/lib/domain/crm/merge-service')
  // chain a - b - c - d: a-b by email (+tag), b-c and c-d by operator merges (different emails). b and c hold the chain together.
  const a = await customer('a', `chain.${RUN}@example.test`, { phone: '1' })
  const b = await customer('b', `chain.${RUN}+x@example.test`, { phone: '2' })
  const c = await customer('c', `second.${RUN}@example.test`, { phone: '3' })
  const d = await customer('d', `third.${RUN}@example.test`, { phone: '4' })
  const stranger = await customer('s', `stranger.${RUN}@example.test`)
  const oc = await order('c', c)
  role = 'ADMIN'
  assert.equal((await actions.mergeCustomersAction(b, c, true)).success, true)
  assert.equal((await actions.mergeCustomersAction(c, d, true)).success, true)
  assert.deepEqual((await clusterOf(db, a)).ids, [a, b, c, d].sort())

  let failOnce = true
  const failingOnC = async (id: string, opts: Parameters<typeof eraseCustomerPersonalData>[1]) => {
    if (id === c && failOnce) { failOnce = false; return { success: false as const, error: 'injected failure' } }
    return eraseCustomerPersonalData(id, opts)
  }
  const chain = [a, b, c, d].sort()
  const first = await eraseCustomerClusterPersonalData(a, { trigger: 'ON_REQUEST', userId, expectedMemberIds: chain }, { eraseCustomer: failingOnC as never })
  assert.equal(first.success, false)
  const request = await db.customerClusterErasure.findFirstOrThrow({ where: { memberIds: { has: a } } })
  assert.equal(request.status, 'PENDING')
  assert.deepEqual([...request.memberIds].sort(), [a, b, c, d].sort(), 'the resolved members are saved')
  assert.equal(request.memberIds.at(-1), a, 'the requested customer is erased at the very end')
  assert.deepEqual(request.memberIds, [d, b, c, a], 'the leaf first, the linking members next, the requested customer last')
  const live = async (id: string) => (await db.customer.findUniqueOrThrow({ where: { id }, select: { gdprAnonymisedAt: true } })).gdprAnonymisedAt === null
  const erasedFirst = request.memberIds.slice(0, request.memberIds.indexOf(c))
  for (const id of erasedFirst) assert.equal(await live(id), false, 'erased before the failure')
  assert.equal(await live(c), true)
  assert.equal(await live(a), true)
  // this is the case the saved list exists for: the erased bridge member has left the cluster, so re-resolving from a finds only a
  assert.deepEqual((await clusterOf(db, a)).ids, [a])
  // while the request is pending, merge and unmerge refuse its members
  assert.equal((await actions.mergeCustomersAction(a, stranger, true) as { error?: string }).error, ERASURE_IN_PROGRESS_ERROR)
  assert.equal((await actions.mergeCustomersAction(stranger, c, true) as { error?: string }).error, ERASURE_IN_PROGRESS_ERROR)
  assert.equal((await actions.unmergeCustomerAction(c, true) as { error?: string }).error, ERASURE_IN_PROGRESS_ERROR)

  const again = await eraseCustomerClusterPersonalData(a, { trigger: 'ON_REQUEST', userId, expectedMemberIds: [] })
  assert.equal(again.success, true, JSON.stringify(again))
  for (const id of [a, b, c, d]) assert.equal(await live(id), false, `${id} erased after the re-run`)
  assert.equal(await live(stranger), true)
  const done = await db.customerClusterErasure.findUniqueOrThrow({ where: { id: request.id } })
  assert.equal(done.status, 'COMPLETE')
  assert.ok(done.completedAt)
  assert.equal((await db.customerClusterErasure.count({ where: { memberIds: { has: a } } })), 1, 'the re-run resumed the saved request, it did not make a second one')
  const erasedOrder = await db.salesOrder.findUniqueOrThrow({ where: { id: oc }, select: { erasedAt: true } })
  assert.ok(erasedOrder.erasedAt, 'the order of the member that failed first is erased')
  // finished: a third request finds nothing to do
  assert.equal((await eraseCustomerClusterPersonalData(a, { trigger: 'ON_REQUEST', userId, expectedMemberIds: [a] })).success, false)
  // and merge is possible again for people outside the finished request
  assert.equal((await actions.mergeCustomersAction(stranger, await customer('t', `t.${RUN}@example.test`), true)).success, true)
})

test('re-running from ANY member of a half-finished erasure resumes it, even from one that is already erased', { skip }, async (t) => {
  const { db, RUN, customer, cleanup } = await setup()
  t.after(cleanup)
  const { eraseCustomerClusterPersonalData } = await import('@/lib/domain/erasure/cluster-erasure')
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  // the review's exact state, written by hand: bridge b already erased, c still live, a (requested) live, saved order [b, c, a]
  const a = await customer('a', `ra.${RUN}@example.test`)
  const b = await customer('b', `ra.${RUN}+bridge@example.test`)
  const c = await customer('c', `ra.${RUN}+c@example.test`)
  assert.equal((await eraseCustomerPersonalData(b, { trigger: 'ON_REQUEST', userId })).success, true)
  const saved = await db.customerClusterErasure.create({ data: { requestedCustomerId: a, memberIds: [b, c, a], requestedByUserId: userId } })
  const result = await eraseCustomerClusterPersonalData(b, { trigger: 'ON_REQUEST', userId }) // from the member that is already erased
  assert.equal(result.success, true, JSON.stringify(result))
  assert.deepEqual((result as { erasedCustomerIds: string[] }).erasedCustomerIds, [c, a])
  for (const id of [a, b, c]) assert.ok((await db.customer.findUniqueOrThrow({ where: { id }, select: { gdprAnonymisedAt: true } })).gdprAnonymisedAt)
  assert.equal((await db.customerClusterErasure.findUniqueOrThrow({ where: { id: saved.id } })).status, 'COMPLETE')
})

test('beforeMembers (the storefront step) sees exactly the members to erase before any is erased; a refusal leaves the request PENDING and a rerun resumes it', { skip }, async (t) => {
  const { db, RUN, customer, cleanup } = await setup()
  t.after(cleanup)
  const { eraseCustomerClusterPersonalData } = await import('@/lib/domain/erasure/cluster-erasure')
  const a = await customer('a', `hook.${RUN}@example.test`)
  const b = await customer('b', `hook.${RUN}+b@example.test`)
  const live = async (id: string) => (await db.customer.findUniqueOrThrow({ where: { id }, select: { gdprAnonymisedAt: true } })).gdprAnonymisedAt === null
  const seen: string[][] = []
  const refused = await eraseCustomerClusterPersonalData(a, { trigger: 'ON_REQUEST', userId, expectedMemberIds: [a, b].sort(), beforeMembers: async (ids) => { seen.push([...ids]); assert.equal(await live(a) && await live(b), true, 'nothing is erased before the step'); return 'storefront said no' } })
  assert.deepEqual([refused.success, (refused as { error: string }).error], [false, 'storefront said no'])
  assert.deepEqual(seen[0]!.sort(), [a, b].sort())
  assert.equal((await db.customerClusterErasure.findFirstOrThrow({ where: { memberIds: { has: a } } })).status, 'PENDING', 'the request exists (it blocks merge/unmerge) and stays open')
  assert.equal(await live(a) && await live(b), true)
  const again = await eraseCustomerClusterPersonalData(a, { trigger: 'ON_REQUEST', userId, expectedMemberIds: [a, b].sort(), beforeMembers: async (ids) => { seen.push([...ids]); return null } })
  assert.equal(again.success, true, JSON.stringify(again))
  assert.deepEqual(seen[1]!.sort(), [a, b].sort(), 'the resume asks about the same saved members')
  assert.equal(await live(a) || await live(b), false)
})

test('COMPLETE is stamped only when every saved member is erased: a member another run appended and left live is erased first, never left behind under a COMPLETE request', { skip }, async (t) => {
  const { db, RUN, customer, cleanup } = await setup()
  t.after(cleanup)
  const { eraseCustomerClusterPersonalData } = await import('@/lib/domain/erasure/cluster-erasure')
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const a = await customer('a', `cmp.${RUN}@example.test`)
  const c = await customer('c', `cmp.${RUN}+c@example.test`)
  // d is a record ANOTHER run appended to the saved list (and has not erased yet): written straight to the request while this run is between its head member and the final phase
  const d = await customer('d', `cmp-other.${RUN}@example.test`)
  const request = await db.customerClusterErasure.create({ data: { requestedCustomerId: a, memberIds: [c, a], requestedByUserId: userId } })
  let appended = false
  const result = await eraseCustomerClusterPersonalData(a, { trigger: 'ON_REQUEST', userId }, {
    eraseCustomer: eraseCustomerPersonalData,
    beforeMember: async (memberId) => {
      if (memberId !== c || appended) return
      appended = true
      await db.customerClusterErasure.update({ where: { id: request.id }, data: { memberIds: [d, c, a] } })
    },
  })
  assert.equal(result.success, true, JSON.stringify(result))
  for (const id of [a, c, d]) assert.ok((await db.customer.findUniqueOrThrow({ where: { id }, select: { gdprAnonymisedAt: true } })).gdprAnonymisedAt, 'every saved member is erased by the time the request is COMPLETE')
  assert.equal((await db.customerClusterErasure.findUniqueOrThrow({ where: { id: request.id } })).status, 'COMPLETE')
  // d was already on the list, so it did not "join after the request": no 'grew' notice, its own honest one instead
  assert.equal(await db.activityLog.count({ where: { entityId: a, action: 'customer_erasure_members_grew' } }), 0)
  assert.equal(await db.activityLog.count({ where: { entityId: a, action: 'customer_erasure_members_listed_live' } }), 1)
})

test('a storefront stop-complete is a success only when the request really is COMPLETE: before members and between rounds, and a PENDING request is never reported as done', { skip }, async (t) => {
  const { db, RUN, customer, cleanup } = await setup()
  t.after(cleanup)
  const { eraseCustomerClusterPersonalData } = await import('@/lib/domain/erasure/cluster-erasure')
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const { STOREFRONT_STOP_COMPLETE } = await import('@/lib/domain/erasure/erasure-record')
  // before members: the step saw COMPLETE (set for real) -> success, the request is COMPLETE
  const a = await customer('a', `stopc.${RUN}@example.test`)
  const done = await eraseCustomerClusterPersonalData(a, { trigger: 'ON_REQUEST', userId, expectedMemberIds: [a], beforeMembers: async (_ids, requestId) => {
    await db.customerClusterErasure.update({ where: { id: requestId }, data: { status: 'COMPLETE', completedAt: new Date() } })
    return STOREFRONT_STOP_COMPLETE
  } })
  assert.equal(done.success, true, JSON.stringify(done))
  // before members, request still PENDING: the sentinel text alone is not enough -> the old error, record still live
  const b = await customer('b', `stopp.${RUN}@example.test`)
  const pending = await eraseCustomerClusterPersonalData(b, { trigger: 'ON_REQUEST', userId, expectedMemberIds: [b], beforeMembers: async () => STOREFRONT_STOP_COMPLETE })
  assert.equal(pending.success, false, JSON.stringify(pending))
  assert.equal((pending as { error: string }).error, STOREFRONT_STOP_COMPLETE)
  assert.equal((await db.customer.findUniqueOrThrow({ where: { id: b }, select: { gdprAnonymisedAt: true } })).gdprAnonymisedAt, null)
  assert.equal((await db.customerClusterErasure.findFirstOrThrow({ where: { memberIds: { has: b } } })).status, 'PENDING')
  // between rounds: an alias joins while the head member is erased, the extras call returns the sentinel
  for (const complete of [true, false]) {
    const tag = complete ? 'betc' : 'betp'
    const x = await customer(`${tag}1`, `stop${tag}.${RUN}@example.test`)
    const y = await customer(`${tag}2`, `stop${tag}.${RUN}+y@example.test`)
    let calls = 0
    const result = await eraseCustomerClusterPersonalData(x, { trigger: 'ON_REQUEST', userId, expectedMemberIds: [x, y].sort(), beforeMembers: async (_ids, requestId) => {
      calls += 1
      if (calls === 1) return null
      if (complete) await db.customerClusterErasure.update({ where: { id: requestId }, data: { status: 'COMPLETE', completedAt: new Date() } })
      return STOREFRONT_STOP_COMPLETE
    } }, {
      eraseCustomer: eraseCustomerPersonalData,
      beforeMember: async (memberId) => { if (calls === 1 && memberId === y) await customer(`${tag}e`, `stop${tag}.${RUN}+e@example.test`) },
    })
    assert.equal(calls, 2, `the extras call happened: ${JSON.stringify(result)}`)
    assert.equal(result.success, complete, JSON.stringify(result))
    if (!complete) assert.equal((result as { error: string }).error, STOREFRONT_STOP_COMPLETE)
  }
})

test('a refusal of the storefront step on the mid-run (extras) call reaches the operator as the step wrote it: no second "resumes it" prefix and no "N of M" count', { skip }, async (t) => {
  const { RUN, customer, cleanup } = await setup()
  t.after(cleanup)
  const { eraseCustomerClusterPersonalData } = await import('@/lib/domain/erasure/cluster-erasure')
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const a = await customer('a', `mid.${RUN}@example.test`)
  const c = await customer('c', `mid.${RUN}+c@example.test`)
  let calls = 0
  const result = await eraseCustomerClusterPersonalData(a, { trigger: 'ON_REQUEST', userId, expectedMemberIds: [a, c].sort(), beforeMembers: async (_ids, _request, erasedSoFar) => {
    calls += 1
    return calls === 1 ? null : `STEP TEXT after ${erasedSoFar} erased`
  } }, {
    eraseCustomer: eraseCustomerPersonalData,
    // an alias of the same mailbox joins while the head member is being erased
    beforeMember: async (memberId) => { if (memberId === c && calls === 1) await customer('e', `mid.${RUN}+e@example.test`) },
  })
  assert.equal(calls, 2, 'the extras call happened')
  assert.equal(result.success, false)
  assert.equal((result as { error: string }).error, 'STEP TEXT after 1 erased')
})

test('a record SPARED by an open erasure (excluded) is never asked about or erased by another click: the resume leaves it out and its own Anonymise is refused', { skip }, async (t) => {
  const { db, RUN, customer, cleanup } = await setup()
  t.after(cleanup)
  const { eraseCustomerClusterPersonalData, PENDING_OVERLAP_ERROR } = await import('@/lib/domain/erasure/cluster-erasure')
  const { excludeClusterErasureMember } = await import('@/lib/domain/erasure/cluster-erasure-control')
  const p = await customer('p', `spare.${RUN}@example.test`)
  const q = await customer('q', `spare.${RUN}+q@example.test`)
  const x = await customer('x', `spare.${RUN}+reseller@example.test`)
  const all = [p, q, x].sort()
  const seen: string[][] = []
  const stop = await eraseCustomerClusterPersonalData(p, { trigger: 'ON_REQUEST', userId, expectedMemberIds: all, beforeMembers: async (ids) => { seen.push([...ids]); return 'stop' } })
  assert.equal(stop.success, false)
  const request = await db.customerClusterErasure.findFirstOrThrow({ where: { memberIds: { has: p } } })
  assert.equal((await excludeClusterErasureMember(request.id, x, 'a reseller joined by mistake', userId)).success, true)
  // the spared record is still joined to the person in the live cluster; clicking Anonymise on it must not start a second request that erases it
  const onX = await eraseCustomerClusterPersonalData(x, { trigger: 'ON_REQUEST', userId, expectedMemberIds: all, beforeMembers: async (ids) => { seen.push([...ids]); return null } })
  assert.deepEqual([onX.success, (onX as { error: string }).error], [false, PENDING_OVERLAP_ERROR])
  assert.equal(seen.length, 1, 'the step was not even called for the spared record')
  assert.equal((await db.customer.findUniqueOrThrow({ where: { id: x }, select: { gdprAnonymisedAt: true } })).gdprAnonymisedAt, null)
  // the resume, with the browser's list still containing the spared record, asks about and erases only the saved members
  const resumed = await eraseCustomerClusterPersonalData(q, { trigger: 'ON_REQUEST', userId, expectedMemberIds: all, beforeMembers: async (ids) => { seen.push([...ids]); return null } })
  assert.equal(resumed.success, true, JSON.stringify(resumed))
  assert.deepEqual(seen.at(-1)!.sort(), [p, q].sort(), 'the spared record is not in the list the step is given')
  assert.ok((await db.customer.findUniqueOrThrow({ where: { id: x }, select: { gdprAnonymisedAt: true } })).gdprAnonymisedAt === null, 'the spared record is still live')
})

test('a record SPARED by an open erasure is a wall: an alias of it, a record merged into it and a merge into it are never reached, asked about or erased', { skip }, async (t) => {
  const { db, RUN, customer, cleanup } = await setup()
  t.after(cleanup)
  const { eraseCustomerClusterPersonalData } = await import('@/lib/domain/erasure/cluster-erasure')
  const { excludeClusterErasureMember } = await import('@/lib/domain/erasure/cluster-erasure-control')
  const { mergeCustomers, ERASURE_IN_PROGRESS_ERROR } = await import('@/lib/domain/crm/merge-service')
  const live = async (id: string) => (await db.customer.findUniqueOrThrow({ where: { id }, select: { gdprAnonymisedAt: true } })).gdprAnonymisedAt === null
  // the person is p + q (one mailbox, +tag); the reseller x was joined to p by an operator MERGE (a different address), then spared
  const p = await customer('p', `wall.${RUN}@example.test`)
  const q = await customer('q', `wall.${RUN}+q@example.test`)
  const x = await customer('x', `reseller.${RUN}@example.test`)
  assert.equal((await mergeCustomers(p, x, userId)).success, true)
  const seen: string[][] = []
  const stop = await eraseCustomerClusterPersonalData(p, { trigger: 'ON_REQUEST', userId, expectedMemberIds: [p, q, x].sort(), beforeMembers: async (ids) => { seen.push([...ids]); return 'stop' } })
  assert.equal(stop.success, false)
  const request = await db.customerClusterErasure.findFirstOrThrow({ where: { memberIds: { has: p } } })
  assert.equal((await excludeClusterErasureMember(request.id, x, 'a reseller joined by mistake', userId)).success, true)

  // (1) a later ALIAS of the spared record: it joins x (same loose key), and through x the person
  const x2 = await customer('x2', `RESELLER.${RUN}@example.test`)
  // (2) a record merged into the spared record BEFORE the guard existed (written straight to the audit table, as an older write or a race would have)
  const y = await customer('y', `other.${RUN}@example.test`)
  const [lo, hi] = x < y ? [x, y] : [y, x]
  await db.customerMergeEvent.create({ data: { kind: 'MERGE', source: 'OPERATOR', customerId: lo, otherCustomerId: hi, decidedByUserId: userId } })
  // (3) a NEW merge into the spared record is refused like a merge of a member
  const z = await customer('z', `third.${RUN}@example.test`)
  const refusedMerge = await mergeCustomers(z, x, userId) as { success: boolean; error?: string }
  assert.deepEqual([refusedMerge.success, refusedMerge.error], [false, ERASURE_IN_PROGRESS_ERROR])
  assert.equal((await mergeCustomers(x, z, userId) as { error?: string }).error, ERASURE_IN_PROGRESS_ERROR, 'either order')

  // the browser still sends the whole live cluster; the resume ignores it and works from the saved list
  const resumed = await eraseCustomerClusterPersonalData(q, { trigger: 'ON_REQUEST', userId, expectedMemberIds: [p, q, x, x2, y].sort(), beforeMembers: async (ids) => { seen.push([...ids]); return null } })
  assert.equal(resumed.success, true, JSON.stringify(resumed))
  for (const call of seen.slice(1)) {
    for (const spared of [x, x2, y, z]) assert.ok(!call.includes(spared), `the storefront step is never given ${spared === x ? 'the spared record' : spared === x2 ? 'its alias' : spared === y ? 'the record merged into it' : 'the refused merge'}`)
  }
  assert.deepEqual([...new Set(seen.slice(1).flat())].sort(), [p, q].sort())
  for (const id of [p, q]) assert.equal(await live(id), false, 'the person is erased')
  for (const id of [x, x2, y, z]) assert.equal(await live(id), true, 'nothing beyond the wall is erased')
})

test('a record SPARED after joining by the EMAIL rule (not a merge) is a wall too: a later case or +tag alias of its mailbox is held back, never erased, asked about or reported as erased', { skip }, async (t) => {
  const { db, RUN, customer, cleanup } = await setup()
  t.after(cleanup)
  const { eraseCustomerClusterPersonalData, ERASURE_HELD_BACK_ACTION } = await import('@/lib/domain/erasure/cluster-erasure')
  const { excludeClusterErasureMember } = await import('@/lib/domain/erasure/cluster-erasure-control')
  const live = async (id: string) => (await db.customer.findUniqueOrThrow({ where: { id }, select: { gdprAnonymisedAt: true } })).gdprAnonymisedAt === null
  // p and x share one folded mailbox (a shared office address); x is a different person, so the operator spares it
  const p = await customer('p', `shared.${RUN}@example.test`)
  const x = await customer('x', `Shared.${RUN}+sales@example.test`)
  const seen: string[][] = []
  const stop = await eraseCustomerClusterPersonalData(p, { trigger: 'ON_REQUEST', userId, expectedMemberIds: [p, x].sort(), beforeMembers: async (ids) => { seen.push([...ids]); return 'stop' } })
  assert.equal(stop.success, false)
  const request = await db.customerClusterErasure.findFirstOrThrow({ where: { memberIds: { has: p } } })
  assert.equal((await excludeClusterErasureMember(request.id, x, 'a different person on the same mailbox', userId)).success, true)
  // x places a new guest order under another case / +tag variant of its address: the importer creates x2, which links to p DIRECTLY (same folded key), not through x
  const x2 = await customer('x2', `SHARED.${RUN}+Other@Example.TEST`)
  const resumed = await eraseCustomerClusterPersonalData(p, { trigger: 'ON_REQUEST', userId, expectedMemberIds: [p, x, x2].sort(), beforeMembers: async (ids) => { seen.push([...ids]); return null } })
  assert.equal(resumed.success, true, JSON.stringify(resumed))
  assert.deepEqual([...new Set(seen.slice(1).flat())], [p], 'the storefront step is only ever given the person, never the spared record or its alias')
  assert.equal(await live(p), false)
  assert.equal(await live(x), true, 'the spared record is untouched')
  assert.equal(await live(x2), true, 'its new alias is untouched too')
  assert.deepEqual((resumed as { heldBackCustomerIds?: string[] }).heldBackCustomerIds, [x2], 'the operator is told which record was held back')
  assert.equal(await db.activityLog.count({ where: { action: ERASURE_HELD_BACK_ACTION, entityId: x2 } }), 1, 'and an audit row says so')
})

test('the resume dialog lists and counts what the resume itself does: a joined alias of a spared record\'s mailbox is held back, not "will be anonymised"', { skip }, async (t) => {
  const { db, RUN, customer, cleanup } = await setup()
  t.after(cleanup)
  const { eraseCustomerClusterPersonalData } = await import('@/lib/domain/erasure/cluster-erasure')
  const { excludeClusterErasureMember } = await import('@/lib/domain/erasure/cluster-erasure-control')
  const { getCustomerIdentity, getErasureResumeListsAction } = await import('@/app/actions/customer-identity')
  const p = await customer('p', `shared.${RUN}@example.test`)
  const x = await customer('x', `Shared.${RUN}+sales@example.test`)
  const stop = await eraseCustomerClusterPersonalData(p, { trigger: 'ON_REQUEST', userId, expectedMemberIds: [p, x].sort(), beforeMembers: async () => 'stop' })
  assert.equal(stop.success, false)
  const request = await db.customerClusterErasure.findFirstOrThrow({ where: { memberIds: { has: p } } })
  assert.equal((await excludeClusterErasureMember(request.id, x, 'a different person on the same mailbox', userId)).success, true)
  // an alias of the SPARED record's mailbox joins: it links to p directly, so the plain merged-records list shows it, but the resume holds it back
  const x2 = await customer('x2', `SHARED.${RUN}+Other@Example.TEST`)
  // and a genuine joiner (a different mailbox, merged into the person) that the resume WILL erase
  const y = await customer('y', `y.${RUN}@example.test`)
  await db.customerMergeEvent.create({ data: { kind: 'MERGE', source: 'OPERATOR', customerId: p < y ? p : y, otherCustomerId: p < y ? y : p, decidedByUserId: userId } })
  // the page load does NOT run the resume's preview (a graph walk per member): even with a genuine joiner present its `joined` list is empty and nothing is held on the fly
  const view = await getCustomerIdentity(p)
  assert.ok(view?.pendingErasure)
  assert.deepEqual([view.pendingErasure.lists.joined, view.pendingErasure.lists.held], [[], []], 'getCustomerIdentity does not run the resume preview')
  assert.deepEqual(view.pendingErasure.lists.spared.map((m) => m.id), [x])
  // the dialog asks for the full lists when it opens
  const full = await getErasureResumeListsAction(p)
  assert.equal(full.open, true)
  const lists = full.open ? full.lists : null
  assert.ok(lists)
  assert.ok(!lists.joined.some((m) => m.id === x2), 'the spared mailbox alias is NOT in the joined (will be anonymised) list')
  assert.ok(lists.held.some((m) => m.id === x2), 'it is listed as held back, as the resume will hold it')
  assert.deepEqual(lists.spared.map((m) => m.id), [x])
  // the dialog's list is the resume's: whatever it lists as joined is exactly what the resume then erases (besides the saved member)
  const seen: string[][] = []
  const resumed = await eraseCustomerClusterPersonalData(p, { trigger: 'ON_REQUEST', userId, expectedMemberIds: [p, x, x2, y].sort(), beforeMembers: async (ids) => { seen.push([...ids]); return null } })
  assert.equal(resumed.success, true, JSON.stringify(resumed))
  assert.deepEqual([...(resumed as { erasedCustomerIds: string[] }).erasedCustomerIds].sort(), [p, ...lists.joined.map((m) => m.id)].sort(), 'the dialog listed exactly the records the resume erased')
  assert.deepEqual((resumed as { heldBackCustomerIds?: string[] }).heldBackCustomerIds, lists.held.map((m) => m.id), 'and exactly the records it held back')
})

test('STOREFRONT guard against the real data: an order billing email at the shop, an IMS email edited after sparing and a held record with the same address each stop the shop step; nothing is sent or erased', { skip }, async (t) => {
  const { db, RUN, customer, order, cleanup } = await setup()
  t.after(cleanup)
  const { eraseCustomerClusterPersonalData } = await import('@/lib/domain/erasure/cluster-erasure')
  const { excludeClusterErasureMember } = await import('@/lib/domain/erasure/cluster-erasure-control')
  const { createStorefrontErasureStep } = await import('@/lib/domain/erasure/storefront-erasure')
  const { mergeCustomers } = await import('@/lib/domain/crm/merge-service')
  const live = async (id: string) => (await db.customer.findUniqueOrThrow({ where: { id }, select: { gdprAnonymisedAt: true } })).gdprAnonymisedAt === null
  const click = async (customerId: string, expected: string[]) => {
    const step = createStorefrontErasureStep(userId)
    const result = await eraseCustomerClusterPersonalData(customerId, { trigger: 'ON_REQUEST', userId, expectedMemberIds: expected.sort(), beforeMembers: (ids, requestId, erasedSoFar, heldBack) => step.run(ids, requestId, erasedSoFar, heldBack) })
    return result
  }
  const stopAt = async (customerId: string, expected: string[]) => {
    const stop = await eraseCustomerClusterPersonalData(customerId, { trigger: 'ON_REQUEST', userId, expectedMemberIds: expected.sort(), beforeMembers: async () => 'stop' })
    assert.equal(stop.success, false)
    return db.customerClusterErasure.findFirstOrThrow({ where: { memberIds: { has: customerId }, status: 'PENDING' } })
  }
  let wooId = 90_000 + Math.floor(Math.random() * 9_000)

  // (1) Woo side: x (spared, joined to p by an operator merge) has a different IMS email, but its order at the shop carries p's address
  const p1 = await customer('p1', `woo.${RUN}@example.test`)
  const x1 = await customer('x1', `x1.${RUN}@example.test`)
  await db.shoppingCustomerLink.create({ data: { connector: 'woocommerce', customerId: p1, externalCustomerId: String(wooId += 1) } })
  await order('x1', x1, { customerEmail: ` WOO.${RUN}@Example.test` })
  assert.equal((await mergeCustomers(p1, x1, userId)).success, true)
  const r1 = await stopAt(p1, [p1, x1])
  assert.equal((await excludeClusterErasureMember(r1.id, x1, 'another person', userId)).success, true)
  shop.sent.length = 0
  const refused1 = await click(p1, [p1, x1]) as { success: boolean; error?: string }
  assert.equal(refused1.success, false)
  assert.match(refused1.error ?? '', /exclude .* from this erasure request/)
  assert.match(refused1.error ?? '', new RegExp(`customer id ${x1}`), 'the colliding record is named by id')
  assert.ok(!(refused1.error ?? '').toLowerCase().includes('example.test'), 'never by email')
  assert.deepEqual(shop.sent, [], 'nothing was sent to the storefront')
  assert.equal(await live(p1) && await live(x1), true, 'nothing was erased')

  // (2) the spared record's IMS email is EDITED after it was spared (straight in the table, as any other writer could): the address it had is still protected
  const p2 = await customer('p2', `edit.${RUN}@example.test`)
  const x2 = await customer('x2', `EDIT.${RUN}@Example.test`)
  await db.shoppingCustomerLink.create({ data: { connector: 'woocommerce', customerId: p2, externalCustomerId: String(wooId += 1) } })
  const r2 = await stopAt(p2, [p2, x2])
  assert.equal((await excludeClusterErasureMember(r2.id, x2, 'another person', userId)).success, true)
  await db.customer.update({ where: { id: x2 }, data: { email: `moved.${RUN}@example.test` } })
  shop.sent.length = 0
  const refused2 = await click(p2, [p2, x2]) as { success: boolean; error?: string }
  assert.equal(refused2.success, false, JSON.stringify(refused2))
  assert.deepEqual(shop.sent, [])
  assert.equal(await live(p2) && await live(x2), true)

  // (3) a HELD record with exactly the member's address: held back from the storefront step too
  const p3 = await customer('p3', `held.${RUN}@example.test`)
  const x3 = await customer('x3', `held.${RUN}+sales@example.test`)
  await db.shoppingCustomerLink.create({ data: { connector: 'woocommerce', customerId: p3, externalCustomerId: String(wooId += 1) } })
  const r3 = await stopAt(p3, [p3, x3])
  assert.equal((await excludeClusterErasureMember(r3.id, x3, 'another person', userId)).success, true)
  const h3 = await customer('h3', `HELD.${RUN}@Example.test`)
  shop.sent.length = 0
  const refused3 = await click(p3, [p3, x3, h3]) as { success: boolean; error?: string; heldBackCustomerIds?: string[] }
  assert.equal(refused3.success, false)
  assert.deepEqual(shop.sent, [], 'the held record\'s address is never sent')
  assert.deepEqual(refused3.heldBackCustomerIds, [h3])
  assert.equal(await live(p3) && await live(h3), true)
  assert.equal(await db.activityLog.count({ where: { action: 'customer_erasure_held_back', entityId: h3 } }), 1, 'the held-back row was written in the planning transaction, before any step ran')

  // the held record is SAVED on the request (id + email hash), exactly like a spared one
  const saved3 = await db.customerClusterErasure.findFirstOrThrow({ where: { memberIds: { has: p3 }, status: 'PENDING' }, select: { memberIdentityKeys: true } })
  assert.ok(typeof (saved3.memberIdentityKeys as Record<string, unknown>)[`heldEmail:${h3}`] === 'string')
  // its email cannot be CHANGED while the request is open (a save that keeps the email, only another detail changed, is fine)
  const { updateCustomer } = await import('@/app/actions/customers')
  const edit = await updateCustomer(h3, { email: `reseller.${RUN}@example.test` })
  assert.equal(edit.success, false)
  assert.match(edit.error ?? '', /held back/)
  // a HELD record of an open request is walled off from merge and unmerge like a member or a spared record
  const { mergeCustomers: mergeHeld, ERASURE_IN_PROGRESS_ERROR: IN_PROGRESS } = await import('@/lib/domain/crm/merge-service')
  const outsider = await customer('outsider', `outsider.${RUN}@example.test`)
  assert.equal((await mergeHeld(h3, outsider, userId) as { error?: string }).error, IN_PROGRESS)
  assert.equal((await mergeHeld(outsider, h3, userId) as { error?: string }).error, IN_PROGRESS)
  assert.equal((await updateCustomer(h3, { email: ` held.${RUN}@EXAMPLE.test `, phone: '0123' })).success, true, 'an unchanged email (normalised) with another detail saves')
  // even when the email IS moved behind IMS's back, the saved hash keeps protecting it on the next click
  await db.customer.update({ where: { id: h3 }, data: { email: `moved3.${RUN}@example.test` } })
  shop.sent.length = 0
  const again3 = await click(p3, [p3, x3, h3]) as { success: boolean; error?: string }
  assert.equal(again3.success, false)
  assert.deepEqual(shop.sent, [], 'the held record\'s saved address is still never sent')
})

test('the shop is READ for the current account email of a spared record before the storefront step sends; a failed read refuses the send', { skip }, async (t) => {
  const { db, RUN, customer, cleanup } = await setup()
  t.after(cleanup)
  const { eraseCustomerClusterPersonalData } = await import('@/lib/domain/erasure/cluster-erasure')
  const { excludeClusterErasureMember } = await import('@/lib/domain/erasure/cluster-erasure-control')
  const { createStorefrontErasureStep } = await import('@/lib/domain/erasure/storefront-erasure')
  const click = (customerId: string, expected: string[]) => {
    const step = createStorefrontErasureStep(userId)
    return eraseCustomerClusterPersonalData(customerId, { trigger: 'ON_REQUEST', userId, expectedMemberIds: expected.sort(), beforeMembers: (ids, requestId, erasedSoFar, heldBack) => step.run(ids, requestId, erasedSoFar, heldBack) }) as Promise<{ success: boolean; error?: string }>
  }
  const wooId = String(95_000 + Math.floor(Math.random() * 4_000))
  const p = await customer('p', `office.${RUN}@example.test`)
  const x = await customer('x', `x.${RUN}@example.test`)
  await db.shoppingCustomerLink.create({ data: { connector: 'woocommerce', customerId: p, externalCustomerId: String(Number(wooId) + 5000) } })
  await db.shoppingCustomerLink.create({ data: { connector: 'woocommerce', customerId: x, externalCustomerId: wooId } })
  const { mergeCustomers } = await import('@/lib/domain/crm/merge-service')
  assert.equal((await mergeCustomers(p, x, userId)).success, true)
  const stop = await eraseCustomerClusterPersonalData(p, { trigger: 'ON_REQUEST', userId, expectedMemberIds: [p, x].sort(), beforeMembers: async () => 'stop' })
  assert.equal(stop.success, false)
  const request = await db.customerClusterErasure.findFirstOrThrow({ where: { memberIds: { has: p }, status: 'PENDING' } })
  assert.equal((await excludeClusterErasureMember(request.id, x, 'another person', userId)).success, true)

  // the spared account's email at the shop is now the member's address: refused, read only
  shop.sent.length = 0
  shopReads.paths.length = 0
  shopReads.reply = () => ({ data: { email: `OFFICE.${RUN}@Example.test` } })
  const refused = await click(p, [p, x])
  assert.equal(refused.success, false)
  assert.match(refused.error ?? '', new RegExp(`customer id ${x}`))
  assert.deepEqual(shopReads.paths, [`/customers/${wooId}`])
  assert.deepEqual(shop.sent, [])

  // the shop cannot be read: refused, nothing sent
  shopReads.paths.length = 0
  shopReads.reply = () => ({ data: null, error: 'WC API error: 503 down' })
  const unread = await click(p, [p, x])
  assert.equal(unread.success, false)
  assert.match(unread.error ?? '', /could not be read from the shop/)
  assert.deepEqual(shop.sent, [])
  assert.equal((await db.customer.findUniqueOrThrow({ where: { id: p }, select: { gdprAnonymisedAt: true } })).gdprAnonymisedAt, null)

  // a different account email for the spared record: the send goes ahead. The member's OWN storefront account (its own link) is read too, and answers with the member's address,
  // which is the same mailbox as its current email (so one address is sent); the spared record's account answers with another address.
  shopReads.reply = (path: string) => ({ data: { email: path === `/customers/${wooId}` ? `else.${RUN}@example.test` : `office.${RUN}@example.test` } })
  const ok = await click(p, [p, x])
  assert.equal(ok.success, true, JSON.stringify(ok))
  assert.deepEqual(shop.sent, [`office.${RUN}@example.test`])
})

test('a record reachable ONLY through a held-back record is reported held, not dropped; and an email edit of a record of an open erasure is refused', { skip }, async (t) => {
  const { db, RUN, customer, cleanup } = await setup()
  t.after(cleanup)
  const { eraseCustomerClusterPersonalData } = await import('@/lib/domain/erasure/cluster-erasure')
  const { excludeClusterErasureMember } = await import('@/lib/domain/erasure/cluster-erasure-control')
  const { mergeCustomers } = await import('@/lib/domain/crm/merge-service')
  const { updateCustomer } = await import('@/app/actions/customers')
  const live = async (id: string) => (await db.customer.findUniqueOrThrow({ where: { id }, select: { gdprAnonymisedAt: true } })).gdprAnonymisedAt === null
  const p = await customer('p', `thru.${RUN}@example.test`)
  const x = await customer('x', `thru.${RUN}+sales@example.test`)
  const stop = await eraseCustomerClusterPersonalData(p, { trigger: 'ON_REQUEST', userId, expectedMemberIds: [p, x].sort(), beforeMembers: async () => 'stop' })
  assert.equal(stop.success, false)
  const request = await db.customerClusterErasure.findFirstOrThrow({ where: { memberIds: { has: p } } })
  assert.equal((await excludeClusterErasureMember(request.id, x, 'another person', userId)).success, true)
  // an alias of the spared mailbox arrives (held), and an operator merges it with an unrelated address (neither is a member or spared, so the merge is allowed)
  const h = await customer('h', `thru.${RUN}+new@example.test`)
  const q = await customer('q', `private.${RUN}@example.test`)
  assert.equal((await mergeCustomers(h, q, userId)).success, true)
  const resumed = await eraseCustomerClusterPersonalData(p, { trigger: 'ON_REQUEST', userId, expectedMemberIds: [p, x, h, q].sort() })
  assert.equal(resumed.success, true, JSON.stringify(resumed))
  assert.deepEqual((resumed as { heldBackCustomerIds?: string[] }).heldBackCustomerIds, [h, q].sort(), 'both the held alias and the record joined only through it are reported')
  for (const id of [x, h, q]) assert.equal(await live(id), true)
  for (const id of [h, q]) assert.equal(await db.activityLog.count({ where: { action: 'customer_erasure_held_back', entityId: id } }), 1)
  assert.equal(await live(p), false)

  // email edits: refused for a member and for a spared record of an OPEN request; allowed for an unrelated record
  const a = await customer('a', `open.${RUN}@example.test`)
  const b = await customer('b', `open.${RUN}+b@example.test`)
  const free = await customer('free', `free.${RUN}@example.test`)
  const stop2 = await eraseCustomerClusterPersonalData(a, { trigger: 'ON_REQUEST', userId, expectedMemberIds: [a, b].sort(), beforeMembers: async () => 'stop' })
  assert.equal(stop2.success, false)
  const open = await db.customerClusterErasure.findFirstOrThrow({ where: { memberIds: { has: a }, status: 'PENDING' } })
  const refusedEdit = await updateCustomer(a, { email: `new.${RUN}@example.test` })
  assert.equal(refusedEdit.success, false)
  assert.match(refusedEdit.error ?? '', /open person erasure request/)
  assert.equal((await updateCustomer(a, { email: ` OPEN.${RUN}@EXAMPLE.test `, phone: '0777' })).success, true, 'a member whose email is unchanged (the dialog always sends it) can still save other details')
  // the CSV import applies the same refusal to a real email change, and still updates the rest
  const { importContactsCsv } = await import('@/app/actions/customers')
  const csv = (rows: string) => { const f = new FormData(); f.set('file', new File([`customerId,email,phone\n${rows}`], 'c.csv', { type: 'text/csv' })); return f }
  const imported = await importContactsCsv(csv(`${a},new.${RUN}@example.test,0999`))
  assert.match(JSON.stringify(imported), /open person erasure request/)
  assert.equal((await db.customer.findUniqueOrThrow({ where: { id: a }, select: { email: true } })).email?.trim().toLowerCase(), `open.${RUN}@example.test`)
  assert.equal((await db.customer.findUniqueOrThrow({ where: { id: a }, select: { phone: true } })).phone, '0999', 'the refused email does not stop the rest of the row from saving')
  const importedSame = await importContactsCsv(csv(`${a},OPEN.${RUN}@example.test,0888`))
  assert.doesNotMatch(JSON.stringify(importedSame), /open person erasure request/)
  assert.equal((await db.customer.findUniqueOrThrow({ where: { id: a }, select: { phone: true } })).phone, '0888')
  assert.equal((await excludeClusterErasureMember(open.id, b, 'another person', userId)).success, true)
  assert.equal((await updateCustomer(b, { email: `new.${RUN}@example.test` })).success, false, 'a spared record is covered too')
  assert.equal((await updateCustomer(free, { email: `free2.${RUN}@example.test` })).success, true)
  assert.equal((await db.customer.findUniqueOrThrow({ where: { id: a }, select: { email: true } })).email?.trim().toLowerCase(), `open.${RUN}@example.test`)
})

test('a cluster erasure refuses when the merged records changed since the operator was shown them, and saves nothing', { skip }, async (t) => {
  const { db, RUN, customer, cleanup } = await setup()
  t.after(cleanup)
  const { eraseCustomerClusterPersonalData, CLUSTER_CHANGED_ERROR } = await import('@/lib/domain/erasure/cluster-erasure')
  const p = await customer('p', `exp.${RUN}@example.test`)
  const q = await customer('q', `exp.${RUN}+q@example.test`)
  const refused = await eraseCustomerClusterPersonalData(p, { trigger: 'ON_REQUEST', userId, expectedMemberIds: [p] })
  assert.deepEqual([refused.success, (refused as { error: string }).error], [false, CLUSTER_CHANGED_ERROR])
  assert.equal(await db.customerClusterErasure.count({ where: { memberIds: { has: p } } }), 0)
  assert.ok((await db.customer.findUniqueOrThrow({ where: { id: q }, select: { gdprAnonymisedAt: true } })).gdprAnonymisedAt === null)
  const ok = await eraseCustomerClusterPersonalData(p, { trigger: 'ON_REQUEST', userId, expectedMemberIds: [q, p] })
  assert.equal(ok.success, true, JSON.stringify(ok))
})

test('merge, unmerge and the erasure snapshot are serialised by one advisory lock', { skip }, async (t) => {
  const { db, RUN, customer, cleanup } = await setup()
  t.after(cleanup)
  const { lockCrmIdentity } = await import('@/lib/domain/crm/identity-lock')
  const { mergeCustomers } = await import('@/lib/domain/crm/merge-service')
  const a = await customer('a', `lock.${RUN}.one@example.test`)
  const b = await customer('b', `lock.${RUN}.two@example.test`)
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  let taken!: () => void
  const lockTaken = new Promise<void>((resolve) => { taken = resolve })
  const holder = db.$transaction(async (tx) => { await lockCrmIdentity(tx); taken(); await held }, { timeout: 30_000 })
  await lockTaken
  let merged = false
  const merging = mergeCustomers(a, b, userId).then((r) => { merged = true; return r })
  await new Promise((resolve) => setTimeout(resolve, 600))
  assert.equal(merged, false, 'a merge waits while the identity lock is held (as the erasure snapshot does)')
  release()
  await holder
  assert.equal((await merging).success, true)
})

test('the stored-payload backfill fills the storefront customer id from a delivery already on file, and never from WooCommerce', { skip }, async (t) => {
  const { db, RUN, customer, order, cleanup } = await setup()
  t.after(cleanup)
  const { applyOrderCustomerIdBackfill, countBackfillableOrders } = await import('@/lib/domain/crm/order-customer-id-backfill')
  const c = await customer('bf', `${RUN}.bf@example.test`)
  const link = async (orderId: string, wcId: string) => db.shoppingOrderLink.create({ data: { orderId, connector: 'woocommerce', externalOrderId: wcId } })
  const delivery = (wcId: string, payload: Record<string, unknown>, suffix: string, receivedAt: Date) => db.shoppingWebhookEvent.create({
    data: { connector: 'woocommerce', resource: 'orders', payloadHash: `${RUN}-${suffix}`, payloadJson: { id: Number(wcId), ...payload }, status: 'PROCESSED', receivedAt },
  })
  const base = 7_000_000 + Math.floor(Math.random() * 1_000_000)
  const fill = await order('fill', c)
  const guest = await order('guest', c)
  const have = await order('have', c, { externalCustomerId: 99 })
  const erased = await order('erased', c, { erasedAt: new Date() })
  const unlinked = await order('unlinked', c)
  await link(fill, String(base)); await link(guest, String(base + 1)); await link(have, String(base + 2)); await link(erased, String(base + 3))
  // two deliveries of one order carry two different ids (the order was moved between accounts): the FIRST one is the account it was placed under
  await delivery(String(base), { customer_id: 11 }, 'old', new Date('2026-01-01'))
  await delivery(String(base), { customer_id: 12 }, 'new', new Date('2026-02-01'))
  await delivery(String(base + 1), { customer_id: 0 }, 'guest', new Date('2026-01-01'))
  await delivery(String(base + 2), { customer_id: 55 }, 'have', new Date('2026-01-01'))
  await delivery(String(base + 3), { customer_id: 66 }, 'erased', new Date('2026-01-01'))
  const stamp = async () => (await db.$queryRaw<Array<{ id: string; u: Date; e: number | null }>>`SELECT "id", "updatedAt" AS u, "external_customer_id" AS e FROM "sales_orders" WHERE "id" IN (${fill}, ${guest}, ${have}, ${erased}, ${unlinked}) ORDER BY "id"`)
  const before = await stamp()
  const dry = await db.$transaction((tx) => countBackfillableOrders(tx))
  assert.equal(dry.orders >= 1, true)
  assert.deepEqual(await stamp(), before, 'a dry run writes nothing')
  const applied = await applyOrderCustomerIdBackfill(db, { batchSize: 1 })
  assert.equal(applied.orders >= 1 && applied.batches === applied.orders, true, 'one order per batch when the batch size is 1')
  assert.ok(applied.unfillable >= 1, 'the guest order has a link and no delivery that carries a customer id: reported as unfillable')
  const after = new Map((await stamp()).map((r) => [r.id, r]))
  assert.equal(after.get(fill)!.e, 11, 'the FIRST delivery wins (the importer keeps the first id too), never the newest')
  assert.equal(after.get(guest)!.e, null, 'customer_id 0 is no evidence')
  assert.equal(after.get(have)!.e, 99, 'a stored id is never overwritten')
  assert.equal(after.get(erased)!.e, null, 'an erased order is never refilled')
  assert.equal(after.get(unlinked)!.e, null)
  for (const row of before) assert.equal(after.get(row.id)!.u.getTime(), row.u.getTime(), 'updatedAt is not raised')
})

test('a cluster erasure with no expectedMemberIds is refused (the server computes the cluster and the client must have confirmed it), also for a record shown alone', { skip }, async (t) => {
  const { db, RUN, customer, cleanup } = await setup()
  t.after(cleanup)
  const { eraseCustomerClusterPersonalData, CLUSTER_CHANGED_ERROR } = await import('@/lib/domain/erasure/cluster-erasure')
  const customers = await import('@/app/actions/customers')
  const a = await customer('a', `solo.${RUN}@example.test`)
  // the page showed ONE record (no list); a merge or an alias exists by the time the operator confirms
  const alias = await customer('alias', `solo.${RUN}+gift@example.test`)
  const missing = await eraseCustomerClusterPersonalData(a, { trigger: 'ON_REQUEST', userId })
  assert.deepEqual([missing.success, (missing as { error: string }).error], [false, CLUSTER_CHANGED_ERROR])
  const single = await customers.anonymiseCustomer(a, [a])
  assert.deepEqual([single.success, single.error], [false, CLUSTER_CHANGED_ERROR], 'the one record the page showed is not the whole person')
  assert.equal(await db.customerClusterErasure.count({ where: { memberIds: { has: a } } }), 0)
  assert.equal((await db.customer.findUniqueOrThrow({ where: { id: alias }, select: { gdprAnonymisedAt: true } })).gdprAnonymisedAt, null)
  // a lone customer with the exact list goes through
  const lone = await customer('lone', `lone.${RUN}@example.test`)
  assert.equal((await customers.anonymiseCustomer(lone, [lone])).success, true)
})

test('an alias imported AFTER the snapshot is erased with the person before the request is marked COMPLETE', { skip }, async (t) => {
  const { db, RUN, customer, cleanup } = await setup()
  t.after(cleanup)
  const { eraseCustomerClusterPersonalData } = await import('@/lib/domain/erasure/cluster-erasure')
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const a = await customer('a', `late.${RUN}@example.test`, { phone: '1' })
  const b = await customer('b', `late.${RUN}+x@example.test`, { phone: '2' })
  let late: string | undefined
  const creatingLate = async (id: string, opts: Parameters<typeof eraseCustomerPersonalData>[1]) => {
    if (!late) late = await customer('late', `late.${RUN}+gift@example.test`, { phone: '3' }) // the importer creates this customer between the snapshot and the end of the run
    return eraseCustomerPersonalData(id, opts)
  }
  const result = await eraseCustomerClusterPersonalData(a, { trigger: 'ON_REQUEST', userId, expectedMemberIds: [a, b].sort() }, { eraseCustomer: creatingLate as never })
  assert.equal(result.success, true, JSON.stringify(result))
  assert.ok(late)
  for (const id of [a, b, late!]) assert.ok((await db.customer.findUniqueOrThrow({ where: { id }, select: { gdprAnonymisedAt: true } })).gdprAnonymisedAt, `${id} erased`)
  const request = await db.customerClusterErasure.findFirstOrThrow({ where: { memberIds: { has: a } } })
  assert.equal(request.status, 'COMPLETE')
  assert.ok(request.memberIds.includes(late!), 'the late record is on the saved list')
  assert.ok(await db.activityLog.findFirst({ where: { entityId: a, action: 'customer_erasure_members_grew' } }), 'an operator notice records that the person grew')
})

test('the importer takes the shared CRM lock when it creates a customer, so it waits for a merge or an erasure snapshot', { skip }, async (t) => {
  const { db, RUN, cleanup } = await setup()
  t.after(cleanup)
  const { lockCrmIdentity } = await import('@/lib/domain/crm/identity-lock')
  const { upsertCustomer } = await import('@/lib/connectors/woocommerce/sync/field-mapping')
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  let taken!: () => void
  const lockTaken = new Promise<void>((resolve) => { taken = resolve })
  const holder = db.$transaction(async (tx) => { await lockCrmIdentity(tx); taken(); await held }, { timeout: 30_000 })
  await lockTaken
  const email = `import.${RUN}@example.test`
  const wc = { customer_id: 0, billing: { first_name: 'I', last_name: RUN, email, phone: '', company: '', address_1: '1 St', address_2: '', city: 'T', state: '', postcode: 'AB1', country: 'GB' }, shipping: { first_name: 'I', last_name: RUN, company: '', phone: '', address_1: '1 St', address_2: '', city: 'T', state: '', postcode: 'AB1', country: 'GB' } } as never
  let created: string | null | undefined
  const importing = db.$transaction(async (tx) => { created = await upsertCustomer(wc, tx); return created }, { timeout: 30_000 })
  await new Promise((resolve) => setTimeout(resolve, 600))
  assert.equal(created, undefined, 'the creation waits while the exclusive CRM lock is held')
  release()
  await holder
  const id = await importing
  assert.ok(id)
  t.after(async () => { await db.activityLog.deleteMany({ where: { entityId: id! } }); await db.customer.deleteMany({ where: { id: id! } }) })
})

test('a PENDING erasure can be cancelled (MANAGER/ADMIN, fresh sign-in, a reason, audited); records already erased stay erased and merge is unblocked', { skip }, async (t) => {
  const { db, RUN, customer, cleanup } = await setup()
  t.after(cleanup)
  const actions = await import('@/app/actions/customer-identity')
  const { eraseCustomerClusterPersonalData } = await import('@/lib/domain/erasure/cluster-erasure')
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const { ERASURE_CANCELLED_ACTION, ERASURE_REASON_REQUIRED_ERROR } = await import('@/lib/domain/erasure/cluster-erasure-control')
  const { ERASURE_IN_PROGRESS_ERROR } = await import('@/lib/domain/crm/merge-service')
  const a = await customer('a', `cx.${RUN}@example.test`)
  const b = await customer('b', `cx.${RUN}+b@example.test`)
  const c = await customer('c', `cx.${RUN}+c@example.test`)
  const stranger = await customer('s', `cxs.${RUN}@example.test`)
  const failOnC = async (id: string, opts: Parameters<typeof eraseCustomerPersonalData>[1]) => (id === c ? { success: false as const, error: 'injected failure' } : eraseCustomerPersonalData(id, opts))
  const run = await eraseCustomerClusterPersonalData(a, { trigger: 'ON_REQUEST', userId, expectedMemberIds: [a, b, c].sort() }, { eraseCustomer: failOnC as never })
  assert.equal(run.success, false)
  const request = await db.customerClusterErasure.findFirstOrThrow({ where: { memberIds: { has: a } } })
  assert.equal(request.status, 'PENDING')
  const erasedNow = async () => (await db.customer.findMany({ where: { id: { in: [a, b, c] }, gdprAnonymisedAt: { not: null } }, select: { id: true } })).map((r) => r.id).sort()
  const erasedBefore = await erasedNow()
  assert.ok(erasedBefore.length >= 1 && !erasedBefore.includes(c))
  assert.equal((await actions.mergeCustomersAction(c, stranger, true) as { error?: string }).error, ERASURE_IN_PROGRESS_ERROR)
  // refused: a role without the right, a stale sign-in, no reason
  role = 'USER'
  await assert.rejects(actions.cancelClusterErasureAction(request.id, 'wrong person'), /forbidden/)
  role = 'MANAGER'
  freshSignIn = false
  assert.equal((await actions.cancelClusterErasureAction(request.id, 'wrong person') as { success: boolean }).success, false)
  freshSignIn = true
  assert.deepEqual(await actions.cancelClusterErasureAction(request.id, '  '), { success: false, error: ERASURE_REASON_REQUIRED_ERROR })
  assert.equal((await db.customerClusterErasure.findUniqueOrThrow({ where: { id: request.id } })).status, 'PENDING')
  // allowed
  assert.deepEqual(await actions.cancelClusterErasureAction(request.id, 'c is a different end customer'), { success: true })
  const cancelled = await db.customerClusterErasure.findUniqueOrThrow({ where: { id: request.id } })
  assert.equal(cancelled.status, 'CANCELLED')
  assert.equal(cancelled.cancelledByUserId, userId)
  assert.ok(cancelled.cancelledAt)
  assert.deepEqual(await erasedNow(), erasedBefore, 'records already erased stay erased; nothing more is erased')
  const audit = await db.activityLog.findFirstOrThrow({ where: { action: ERASURE_CANCELLED_ACTION, userId } })
  assert.equal((audit.metadata as { reason: string }).reason, 'c is a different end customer')
  assert.equal((await actions.cancelClusterErasureAction(request.id, 'again please') as { success: boolean }).success, false, 'only a pending request can be cancelled')
  assert.equal((await actions.mergeCustomersAction(c, stranger, true)).success, true, 'the block is released')
})

test('a wrongly included member can be EXCLUDED from a PENDING erasure; the rest is finished and the excluded record is neither erased nor added back', { skip }, async (t) => {
  const { db, RUN, customer, cleanup } = await setup()
  t.after(cleanup)
  const actions = await import('@/app/actions/customer-identity')
  const { eraseCustomerClusterPersonalData } = await import('@/lib/domain/erasure/cluster-erasure')
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const { ERASURE_MEMBER_EXCLUDED_ACTION } = await import('@/lib/domain/erasure/cluster-erasure-control')
  const a = await customer('a', `ex.${RUN}@example.test`)
  const b = await customer('b', `ex.${RUN}+b@example.test`)
  const c = await customer('c', `ex.${RUN}+reseller@example.test`) // a different end customer that the alias rule joined
  let failing = true
  const failOnB = async (id: string, opts: Parameters<typeof eraseCustomerPersonalData>[1]) => (id === b && failing ? { success: false as const, error: 'injected failure' } : eraseCustomerPersonalData(id, opts))
  assert.equal((await eraseCustomerClusterPersonalData(a, { trigger: 'ON_REQUEST', userId, expectedMemberIds: [a, b, c].sort() }, { eraseCustomer: failOnB as never })).success, false)
  const request = await db.customerClusterErasure.findFirstOrThrow({ where: { memberIds: { has: a } } })
  role = 'ADMIN'
  assert.equal((await actions.excludeClusterErasureMemberAction(request.id, a, 'x is the requested customer') as { success: boolean }).success, false, 'the requested customer cannot be excluded')
  assert.equal((await actions.excludeClusterErasureMemberAction(request.id, c, 'no') as { success: boolean }).success, false, 'a reason is required')
  assert.deepEqual(await actions.excludeClusterErasureMemberAction(request.id, c, 'reseller is a different end customer'), { success: true })
  failing = false
  const done = await eraseCustomerClusterPersonalData(a, { trigger: 'ON_REQUEST', userId, expectedMemberIds: [] }, { eraseCustomer: failOnB as never })
  assert.equal(done.success, true, JSON.stringify(done))
  const state = async (id: string) => (await db.customer.findUniqueOrThrow({ where: { id }, select: { gdprAnonymisedAt: true } })).gdprAnonymisedAt
  assert.ok(await state(a)); assert.ok(await state(b))
  assert.equal(await state(c), null, 'the excluded record is untouched')
  const finished = await db.customerClusterErasure.findUniqueOrThrow({ where: { id: request.id } })
  assert.equal(finished.status, 'COMPLETE')
  assert.deepEqual(finished.excludedMemberIds, [c])
  assert.equal(finished.memberIds.includes(c), false, 'not added back by the re-resolve')
  assert.ok(await db.activityLog.findFirst({ where: { action: ERASURE_MEMBER_EXCLUDED_ACTION, entityId: c, userId } }), 'audited')
})

test('EXCLUDE while a run is in flight: the excluded member is NOT erased by that run (checked before each member, under the CRM lock)', { skip }, async (t) => {
  const { db, RUN, customer, cleanup } = await setup()
  t.after(cleanup)
  const actions = await import('@/app/actions/customer-identity')
  const { eraseCustomerClusterPersonalData } = await import('@/lib/domain/erasure/cluster-erasure')
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const a = await customer('a', `inflight.${RUN}@example.test`)
  const b = await customer('b', `inflight.${RUN}+b@example.test`)
  const c = await customer('c', `inflight.${RUN}+c@example.test`)
  const d = await customer('d', `inflight.${RUN}+d@example.test`)
  role = 'ADMIN'
  const done: string[] = []
  let excluded = false
  let victim = ''
  // The members are erased in the saved order; pause before the SECOND head member and exclude the one that comes after it (still live, still on the list).
  const beforeMember = async (id: string) => {
    if (done.length === 1 && !excluded) {
      const req = await db.customerClusterErasure.findFirstOrThrow({ where: { memberIds: { has: a } } })
      victim = req.memberIds.slice(0, -1).find((m) => m !== id && !done.includes(m))!
      assert.ok(victim, 'a later head member exists')
      assert.deepEqual(await actions.excludeClusterErasureMemberAction(req.id, victim, 'a different end customer'), { success: true })
      excluded = true
    }
  }
  const recording = async (id: string, opts: Parameters<typeof eraseCustomerPersonalData>[1]) => { done.push(id); return eraseCustomerPersonalData(id, opts) }
  const result = await eraseCustomerClusterPersonalData(a, { trigger: 'ON_REQUEST', userId, expectedMemberIds: [a, b, c, d].sort() }, { eraseCustomer: recording as never, beforeMember })
  assert.equal(result.success, true, JSON.stringify(result))
  assert.ok(excluded && victim)
  assert.equal((await db.customer.findUniqueOrThrow({ where: { id: victim }, select: { gdprAnonymisedAt: true } })).gdprAnonymisedAt, null, 'the excluded member is untouched')
  assert.equal(done.includes(victim), false, 'the core was never called for it')
  for (const id of [a, b, c, d].filter((m) => m !== victim)) assert.ok((await db.customer.findUniqueOrThrow({ where: { id }, select: { gdprAnonymisedAt: true } })).gdprAnonymisedAt, `${id} erased`)
  assert.equal((await db.customerClusterErasure.findFirstOrThrow({ where: { memberIds: { has: a } } })).status, 'COMPLETE')
})

test('CANCEL while a run is in flight: the remaining members are NOT erased and the run reports cancelled, not success', { skip }, async (t) => {
  const { db, RUN, customer, cleanup } = await setup()
  t.after(cleanup)
  const actions = await import('@/app/actions/customer-identity')
  const { eraseCustomerClusterPersonalData, ERASURE_CANCELLED_DURING_RUN_ERROR } = await import('@/lib/domain/erasure/cluster-erasure')
  const a = await customer('a', `inflightc.${RUN}@example.test`)
  const b = await customer('b', `inflightc.${RUN}+b@example.test`)
  const c = await customer('c', `inflightc.${RUN}+c@example.test`)
  const d = await customer('d', `inflightc.${RUN}+d@example.test`)
  role = 'MANAGER'
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  let seen = 0
  const beforeMember = async () => {
    seen += 1
    if (seen === 2) {
      const req = await db.customerClusterErasure.findFirstOrThrow({ where: { memberIds: { has: a } } })
      assert.deepEqual(await actions.cancelClusterErasureAction(req.id, 'wrong person'), { success: true })
    }
  }
  const result = await eraseCustomerClusterPersonalData(a, { trigger: 'ON_REQUEST', userId, expectedMemberIds: [a, b, c, d].sort() }, { eraseCustomer: eraseCustomerPersonalData, beforeMember })
  assert.deepEqual({ success: result.success, error: (result as { error?: string }).error }, { success: false, error: ERASURE_CANCELLED_DURING_RUN_ERROR })
  assert.equal(result.erasedCustomerIds.length, 1, 'only the member erased before the cancel')
  const erased = await db.customer.count({ where: { id: { in: [a, b, c, d] }, gdprAnonymisedAt: { not: null } } })
  assert.equal(erased, 1, 'the remaining members, the requested customer included, are live')
  assert.equal((await db.customerClusterErasure.findFirstOrThrow({ where: { memberIds: { has: a } } })).status, 'CANCELLED')
})

test('an alias imported mid-run of a member that was ALREADY ERASED is erased too (cluster joined only by a merge)', { skip }, async (t) => {
  const { db, RUN, customer, cleanup } = await setup()
  t.after(cleanup)
  const actions = await import('@/app/actions/customer-identity')
  const { eraseCustomerClusterPersonalData } = await import('@/lib/domain/erasure/cluster-erasure')
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const r = await customer('r', `root.${RUN}@example.test`)
  const x = await customer('x', `other.${RUN}@example.test`) // joined to r ONLY by the operator merge
  role = 'ADMIN'
  assert.equal((await actions.mergeCustomersAction(r, x, true)).success, true)
  let alias: string | undefined
  const order: string[] = []
  const beforeMember = async (id: string) => {
    order.push(id)
    // the importer creates the alias of x while x is still live and BEFORE x is erased; after x is erased nothing but x's saved key reaches it
    if (id === x && !alias) alias = await customer('alias', `other.${RUN}+shop@example.test`)
  }
  const result = await eraseCustomerClusterPersonalData(r, { trigger: 'ON_REQUEST', userId, expectedMemberIds: [r, x].sort() }, { eraseCustomer: eraseCustomerPersonalData, beforeMember })
  assert.equal(result.success, true, JSON.stringify(result))
  assert.ok(alias, 'x was erased in the head, before the final check (otherwise the test proves nothing)')
  assert.equal((await db.customer.findUniqueOrThrow({ where: { id: alias! }, select: { gdprAnonymisedAt: true } })).gdprAnonymisedAt !== null, true, 'the alias is erased')
  const request = await db.customerClusterErasure.findFirstOrThrow({ where: { memberIds: { has: r } } })
  assert.equal(request.status, 'COMPLETE')
  assert.deepEqual(request.memberIdentityKeys, {}, 'the saved digests are emptied when the request completes')
})

test('the company-name SQL twin gives the same group as the TypeScript key for NBSP, NFD and mixed white space', { skip }, async (t) => {
  const { db, RUN, customer, cleanup } = await setup()
  t.after(cleanup)
  const { loadCompanyGroup } = await import('@/lib/domain/crm/company-group')
  const name = `Café ${RUN} Ltd`
  const self = await customer('self', `self.${RUN}@gmail.com`, { company: name })
  const nfd = await customer('nfd', `nfd.${RUN}@gmail.com`, { company: `Café ${RUN} Limited` })
  const nbsp = await customer('nbsp', `nbsp.${RUN}@gmail.com`, { company: `Café ${RUN} LTD.` })
  const tabs = await customer('tab', `tab.${RUN}@gmail.com`, { company: `\tCafé\t${RUN}  Inc \n` })
  const other = await customer('other', `other.${RUN}@gmail.com`, { company: `Different ${RUN}` })
  const group = await loadCompanyGroup(db, self, [])
  const ids = group.peers.map((p) => p.id).sort()
  assert.deepEqual(ids, [nfd, nbsp, tabs].sort())
  assert.equal(ids.includes(other), false)
})
