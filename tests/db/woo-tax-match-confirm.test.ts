import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

import { STORE, woo } from '../helpers/woo-tax-fakes.ts'
import { buildWorld, type World } from '../helpers/woo-tax-world.ts'

/**
 * CONFIRMING SHOP TAX RATE MATCHES ON SCREEN (app/actions/tax-match-confirm.ts), against a real database and an in-memory store that counts every send.
 * Only the sign-in and the store are replaced; the action, the planner, the writer and the database are real. WooCommerce is never contacted.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/woo-tax-match-confirm.test.ts would have been skipped.')
}
const SKIP = { skip: skip && 'set RUN_DB_RETENTION_TESTS=1' } as const

const session = { userId: '', role: 'ADMIN' }
let world: World | null = null
let reachable = true
let storeReads = 0

mock.module('@/lib/auth', {
  namedExports: { auth: async () => ({ user: { id: session.userId, email: 'matches@example.test', name: 'M', role: session.role, sessionAuthTime: Math.floor(Date.now() / 1000) } }) },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/connectors/woocommerce/tax-rate-session', {
  namedExports: {
    createWooTaxWriterDeps: () => ({
      ...world!.deps({}),
      readWoo: async () => { storeReads += 1; return reachable ? world!.store.readWoo() : { ok: false as const } },
    }),
  },
})

async function modules() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const [{ db }, writer] = await Promise.all([import('../../lib/db/index.ts'), import('../../lib/connectors/woocommerce/tax-rate-writer.ts')])
  return { db, writer }
}
const actions = () => import('../../app/actions/tax-match-confirm.ts')

/** The writer's world with every mapping unconfirmed: GB agrees (clear), DE's percentage and PT-30's state differ, the old rate is inactive. */
async function withUnconfirmed(t: test.TestContext, body: (w: World) => Promise<void>): Promise<void> {
  await buildWorld(t, modules, async (w) => {
    world = w
    reachable = true
    storeReads = 0
    const user = await w.m.db.user.create({ data: { email: `matches-${w.woo.w1}@example.test`, name: 'M', passwordHash: 'x', role: 'ADMIN', active: true }, select: { id: true } })
    session.userId = user.id
    session.role = 'ADMIN'
    await w.m.db.shoppingTaxRateMapping.updateMany({ where: { externalTaxRateId: { in: Object.values(w.woo) } }, data: { storeIdentity: null } })
    try {
      await body(w)
    } finally {
      await w.m.db.activityLog.deleteMany({ where: { userId: user.id } })
      await w.m.db.user.delete({ where: { id: user.id } })
      world = null
    }
  })
}

const mine = async (w: World) => {
  const list = await (await actions()).getShopTaxMatchesToConfirm()
  assert.equal(list.error, null)
  const ids = new Set(Object.values(w.woo))
  return new Map(list.matches.filter((m) => ids.has(m.wooId)).map((m) => [m.wooId, m]))
}
const pick = (m: { wooId: string; imsRateId: string; fingerprint: string }) => ({ wooId: m.wooId, imsRateId: m.imsRateId, fingerprint: m.fingerprint })
const stamps = async (w: World) => Object.fromEntries((await w.m.db.shoppingTaxRateMapping.findMany({ where: { externalTaxRateId: { in: Object.values(w.woo) } } })).map((r) => [r.externalTaxRateId, r.storeIdentity]))
const logs = (w: World) => w.m.db.activityLog.findMany({ where: { userId: session.userId, action: 'storefront_tax_mapping_confirmed' } })

test('a clear match is confirmed in IMS only: stamped, recorded, logged with who and which pairs, and nothing is sent to the shop', SKIP, async (t) => {
  await withUnconfirmed(t, async (w) => {
    const rows = await mine(w)
    assert.deepEqual(rows.get(w.woo.w1)!.concerns, [])
    assert.ok(rows.get(w.woo.w2)!.concerns.length > 0)
    assert.ok(rows.get(w.woo.w3)!.concerns.length > 0)
    assert.ok(rows.get(w.woo.w4)!.concerns.length > 0)
    const res = await (await actions()).confirmShopTaxMatches([pick(rows.get(w.woo.w1)!)])
    assert.deepEqual([res.success, res.confirmed, res.changed, res.needsOwnConfirm], [true, 1, [], []])
    assert.deepEqual(await stamps(w), { [w.woo.w1]: STORE, [w.woo.w2]: null, [w.woo.w3]: null, [w.woo.w4]: null })
    assert.equal((await w.m.db.wooTaxRateWrite.findMany({ where: { imsTaxRateId: w.ids.gb } })).map((r) => r.kind).join(), 'ADOPT')
    const [entry, ...rest] = await logs(w)
    assert.equal(rest.length, 0)
    assert.equal(entry!.userId, session.userId)
    assert.match(entry!.description, new RegExp(`shop rate ${w.woo.w1} "GB VAT" = IMS rate "GB VAT"`))
    assert.deepEqual(w.store.calls, [], 'nothing was sent to the shop')
    assert.equal(w.store.rates.size, 5)

    // Already confirmed: a second press changes and logs nothing.
    const again = await (await actions()).confirmShopTaxMatches([pick(rows.get(w.woo.w1)!)])
    assert.deepEqual([again.success, again.confirmed, again.alreadyConfirmed], [true, 0, 1])
    assert.equal((await logs(w)).length, 1)
    assert.ok(!(await mine(w)).has(w.woo.w1))
    assert.deepEqual(w.store.calls, [])
  })
})

test('unclear matches are never confirmed together with others; one on its own is', SKIP, async (t) => {
  await withUnconfirmed(t, async (w) => {
    const rows = await mine(w)
    const res = await (await actions()).confirmShopTaxMatches([...rows.values()].map(pick))
    assert.equal(res.confirmed, 1)
    assert.deepEqual(res.needsOwnConfirm.sort(), [w.woo.w2, w.woo.w3, w.woo.w4].sort())
    assert.deepEqual(await stamps(w), { [w.woo.w1]: STORE, [w.woo.w2]: null, [w.woo.w3]: null, [w.woo.w4]: null })
    const own = await (await actions()).confirmShopTaxMatches([pick((await mine(w)).get(w.woo.w2)!)])
    assert.equal(own.confirmed, 1)
    assert.equal((await stamps(w))[w.woo.w2], STORE)
    assert.deepEqual(w.store.calls, [])
  })
})

test('a row whose shop side or IMS side changed since it was shown is refused', SKIP, async (t) => {
  await withUnconfirmed(t, async (w) => {
    const rows = await mine(w)
    w.store.rates.set(w.woo.w2, woo(w.woo.w2, { name: 'DE VAT', country: 'DE', rate: '7.0000' }))
    await w.m.db.taxRate.update({ where: { id: w.ids.gb }, data: { rate: '0.2100' } })
    for (const id of [w.woo.w1, w.woo.w2]) {
      const res = await (await actions()).confirmShopTaxMatches([pick(rows.get(id)!)])
      assert.deepEqual([res.success, res.confirmed, res.changed], [true, 0, [id]])
    }
    // A match re-pointed at another IMS rate is refused too.
    await w.m.db.shoppingTaxRateMapping.updateMany({ where: { externalTaxRateId: w.woo.w3 }, data: { taxRateId: w.ids.fr } })
    assert.deepEqual((await (await actions()).confirmShopTaxMatches([pick(rows.get(w.woo.w3)!)])).changed, [w.woo.w3])
    assert.deepEqual(await stamps(w), { [w.woo.w1]: null, [w.woo.w2]: null, [w.woo.w3]: null, [w.woo.w4]: null })
    assert.equal((await logs(w)).length, 0)
    assert.deepEqual(w.store.calls, [])
  })
})

test('a role without `sync` can neither list nor confirm, and the shop is not read', SKIP, async (t) => {
  await withUnconfirmed(t, async (w) => {
    const rows = await mine(w)
    session.role = 'WAREHOUSE'
    storeReads = 0
    const a = await actions()
    await assert.rejects(() => a.getShopTaxMatchesToConfirm(), /sync/)
    await assert.rejects(() => a.confirmShopTaxMatches([pick(rows.get(w.woo.w1)!)]), /ADMIN|Forbidden/)
    assert.equal(storeReads, 0)
    assert.equal((await stamps(w))[w.woo.w1], null)
    assert.equal((await logs(w)).length, 0)
  })
})

test('a manager sees the list but cannot confirm: only an administrator can', SKIP, async (t) => {
  await withUnconfirmed(t, async (w) => {
    session.role = 'MANAGER'
    const rows = await mine(w)
    storeReads = 0
    await assert.rejects(async () => (await actions()).confirmShopTaxMatches([pick(rows.get(w.woo.w1)!)]), /ADMIN|Forbidden/)
    assert.equal(storeReads, 0)
    assert.equal((await stamps(w))[w.woo.w1], null)
    assert.equal((await logs(w)).length, 0)
  })
})

test('a shop that cannot be read, or moved meanwhile, changes nothing', SKIP, async (t) => {
  await withUnconfirmed(t, async (w) => {
    const rows = await mine(w)
    reachable = false
    const a = await actions()
    const list = await a.getShopTaxMatchesToConfirm()
    assert.deepEqual(list.matches, [])
    assert.match(list.error!, /could not be read/)
    const res = await a.confirmShopTaxMatches([pick(rows.get(w.woo.w1)!)])
    assert.equal(res.success, false)
    assert.match(res.error!, /could not be read/)
    reachable = true
    w.configured.value = 'https://other-store.example'
    const moved = await a.confirmShopTaxMatches([pick(rows.get(w.woo.w1)!)])
    assert.match(moved.error!, /shop address changed/)
    assert.equal((await stamps(w))[w.woo.w1], null)
    assert.equal((await logs(w)).length, 0)
    assert.deepEqual(w.store.calls, [])
  })
})
