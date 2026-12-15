import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

import { FakeWooStore, woo } from '../helpers/woo-tax-fakes.ts'
import { withWooTaxWorldLock } from '../helpers/woo-tax-db-lock.ts'

/**
 * AN OWNERSHIP STAMP ENDS WHEN ITS ROW STOPS MEANING WHAT IT WAS STAMPED FOR (lib/tax/storefront-mapping-write.ts), against a real database.
 *
 * The real importWcTaxRates runs with only the store's read replaced (wcFetch returns the rates the test says the store has; nothing is contacted). A stamped mapping row keeps its stamp when an
 * import changes nothing of its IMS rate or its identity snapshot (name, country, percent, class), loses it IN THE SAME WRITE when it changes any of them, and a row an import creates is born
 * unstamped. The scenario of the review: the owner replaces WooCommerce rate 10 by a different rate and imports; the planner must then see MAPPING_NOT_ADOPTED and plan no DELETE.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/storefront-mapping-stamp.test.ts would have been skipped.')
const SKIP = { skip: skip && 'set RUN_DB_RETENTION_TESTS=1' } as const

const STORE = 'https://store.example'
let wcRates: Array<Record<string, unknown>> = []
mock.module(new URL('../../lib/connectors/woocommerce/api.ts', import.meta.url).href, {
  namedExports: {
    wcFetch: async (_path: string, params: Record<string, string>) => ({ data: params.page === '1' ? wcRates : [], totalPages: 1, totalItems: wcRates.length, totalItemsPresent: true }),
  },
})

const wcRate = (id: number, name: string, rate: string, over: Record<string, unknown> = {}) => ({ id, country: 'GB', state: '', postcode: '', city: '', rate, name, priority: 1, compound: false, shipping: true, order: 1, class: 'standard', ...over })

async function modules() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const [{ db }, imp, helper, writer] = await Promise.all([
    import('../../lib/db/index.ts'),
    import('../../lib/connectors/woocommerce/sync/taxes.ts'),
    import('../../lib/tax/storefront-mapping-write.ts'),
    import('../../lib/connectors/woocommerce/tax-rate-writer.ts'),
  ])
  return { db, importWcTaxRates: imp.importWcTaxRates, helper, writer }
}

/** A run-unique name prefix, the ids of the mapping rows used, and cleanup of everything the import created. */
async function withRun(t: test.TestContext, body: (r: Awaited<ReturnType<typeof modules>> & { tag: string; ids: string[] }) => Promise<void>) {
  const m = await modules()
  await withWooTaxWorldLock(() => runLocked(m, body))
}

async function runLocked(m: Awaited<ReturnType<typeof modules>>, body: (r: Awaited<ReturnType<typeof modules>> & { tag: string; ids: string[] }) => Promise<void>) {
  const tag = `ZZ${Math.random().toString(36).slice(2, 8)}`
  const base = 6_000_000 + Math.floor(Math.random() * 90_000) * 10
  const ids = [String(base + 10), String(base + 11)]
  const others = (await m.db.taxRate.findMany({ where: { active: true }, select: { id: true } })).map((x) => x.id)
  await m.db.taxRate.updateMany({ where: { id: { in: others } }, data: { active: false } })
  const cleanup = async () => {
    await m.db.shoppingTaxRateMapping.deleteMany({ where: { externalTaxRateId: { in: ids } } })
    await m.db.taxRate.deleteMany({ where: { name: { startsWith: tag } } })
    await m.db.taxRate.updateMany({ where: { id: { in: others } }, data: { active: true } })
  }
  try {
    await body({ ...m, tag, ids })
  } finally {
    await cleanup()
  }
}
const rowOf = (m: { db: Awaited<ReturnType<typeof modules>>['db'] }, id: string) => m.db.shoppingTaxRateMapping.findUnique({ where: { connector_externalTaxRateId: { connector: 'woocommerce', externalTaxRateId: id } } })
const stamp = (m: { db: Awaited<ReturnType<typeof modules>>['db'] }, id: string) => m.db.shoppingTaxRateMapping.update({ where: { connector_externalTaxRateId: { connector: 'woocommerce', externalTaxRateId: id } }, data: { storeIdentity: STORE } })

test('IMPORT creates a new mapping row UNSTAMPED, and an import that changes nothing keeps a stamped row\'s stamp', SKIP, async (t) => {
  await withRun(t, async (r) => {
    wcRates = [wcRate(Number(r.ids[0]), `${r.tag} VAT`, '20.0000')]
    await r.importWcTaxRates()
    assert.equal((await rowOf(r, r.ids[0]!))?.storeIdentity, null, 'a created row is unstamped')
    await stamp(r, r.ids[0]!)
    const again = await r.importWcTaxRates()
    assert.equal(again.mappedRates, 1)
    assert.equal((await rowOf(r, r.ids[0]!))?.storeIdentity, STORE, 'nothing changed: the stamp stays')
  })
})

test('IMPORT clears the stamp in the same write when the rate behind the id changes: name (and so the IMS rate), percent, country, class', SKIP, async (t) => {
  const changes: Array<[string, (r: { tag: string }) => Record<string, unknown>]> = [
    ['percent', (r) => ({ name: `${r.tag} VAT`, rate: '21.0000' })],
    ['country', (r) => ({ name: `${r.tag} VAT`, country: 'IE' })],
    ['class', (r) => ({ name: `${r.tag} VAT`, class: 'reduced-rate' })],
    ['name and IMS rate', (r) => ({ name: `${r.tag} Replacement VAT` })],
  ]
  for (const [label, change] of changes) {
    await withRun(t, async (r) => {
      wcRates = [wcRate(Number(r.ids[0]), `${r.tag} VAT`, '20.0000')]
      await r.importWcTaxRates()
      await stamp(r, r.ids[0]!)
      wcRates = [wcRate(Number(r.ids[0]), `${r.tag} VAT`, '20.0000', change(r))]
      await r.importWcTaxRates()
      const row = await rowOf(r, r.ids[0]!)
      assert.equal(row?.storeIdentity, null, `${label}: the stamp is cleared`)
      assert.ok(row, label)
    })
  }
})

test('REPLACED RATE 10: the owner replaces the store rate by another and imports; the planner then sees MAPPING_NOT_ADOPTED and plans no DELETE', SKIP, async (t) => {
  await withRun(t, async (r) => {
    wcRates = [wcRate(Number(r.ids[0]), `${r.tag} Old VAT`, '20.0000')]
    await r.importWcTaxRates()
    const first = await rowOf(r, r.ids[0]!)
    await stamp(r, r.ids[0]!)
    await r.db.taxRate.update({ where: { id: first!.taxRateId }, data: { active: false } }) // IMS wants this rate gone: an owned mapping would be a DELETE
    // the store now has a DIFFERENT rate under the same id
    const replaced = wcRate(Number(r.ids[0]), `${r.tag} Other VAT`, '5.0000', { country: 'IE' })
    wcRates = [replaced]
    await r.importWcTaxRates()
    const row = await rowOf(r, r.ids[0]!)
    assert.equal(row?.storeIdentity, null)
    const store = new FakeWooStore([woo(r.ids[0]!, { name: replaced.name as string, rate: '5.0000', country: 'IE' })])
    const deps = { readWoo: store.readWoo, readWooRate: store.readWooRate, storeIdentity: async () => STORE, configuredStoreIdentity: async () => STORE, port: store, context: { env: { PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'woocommerce' }, now: new Date('2026-06-01T00:00:00Z') } }
    const plan = (await r.writer.readWooTaxPlan(deps)).plan!
    assert.ok(plan.findings.some((f) => f.code === 'MAPPING_NOT_ADOPTED' && f.wooId === r.ids[0]))
    assert.ok(!plan.changes.some((c) => c.kind === 'DELETE'), 'no DELETE of the replaced rate')
    assert.deepEqual(store.calls, [])
  })
})

test('THE HELPER (lib/tax/storefront-mapping-write.ts): an upsert or a re-point of a stamped row clears the stamp when the IMS rate or the identity changes and keeps it when not; a created row and an unstamped row stay unstamped; re-pointing a missing row is an error', SKIP, async (t) => {
  await withRun(t, async (r) => {
    const a = await r.db.taxRate.create({ data: { name: `${r.tag} A`, rate: '0.2000', usedFor: 'SALES' } })
    const b = await r.db.taxRate.create({ data: { name: `${r.tag} B`, rate: '0.2000', usedFor: 'SALES' } })
    const key = { connector: 'woocommerce', externalTaxRateId: r.ids[1]! }
    const fields = { externalName: `${r.tag} A`, externalCountry: 'GB', externalRatePct: '20.0000', externalClass: 'standard', taxRateId: a.id }
    const stampOf = async () => (await rowOf(r, r.ids[1]!))?.storeIdentity
    assert.deepEqual(await r.db.$transaction((tx) => r.helper.upsertStorefrontTaxMapping(tx, key, fields)), { created: true, applied: true })
    assert.equal(await stampOf(), null, 'a created row is unstamped')
    await stamp(r, r.ids[1]!)
    assert.deepEqual(await r.db.$transaction((tx) => r.helper.upsertStorefrontTaxMapping(tx, key, fields)), { created: false, applied: true })
    assert.equal(await stampOf(), STORE, 'an upsert that changes nothing keeps the stamp')
    await r.db.$transaction((tx) => r.helper.upsertStorefrontTaxMapping(tx, key, { ...fields, externalName: `  ${r.tag.toLowerCase()}   a `, externalCountry: 'uk', externalRatePct: '20', externalClass: '' }))
    assert.equal(await stampOf(), STORE, 'the same rate by R13\'s comparisons keeps it')
    await r.db.$transaction((tx) => r.helper.repointStorefrontTaxMapping(tx, key, a.id))
    assert.equal(await stampOf(), STORE, 're-pointing to the same IMS rate keeps it')
    for (const over of [{ externalRatePct: '21.0000' }, { externalCountry: 'IE' }, { externalClass: 'zero-rate' }, { externalName: `${r.tag} A2` }, { taxRateId: b.id }]) {
      await stamp(r, r.ids[1]!)
      await r.db.$transaction((tx) => r.helper.upsertStorefrontTaxMapping(tx, key, { ...fields, ...over }))
      assert.equal(await stampOf(), null, `an upsert that changes ${Object.keys(over)[0]} clears it`)
      await r.db.$transaction((tx) => r.helper.upsertStorefrontTaxMapping(tx, key, fields))
    }
    await stamp(r, r.ids[1]!)
    await r.db.$transaction((tx) => r.helper.repointStorefrontTaxMapping(tx, key, b.id))
    assert.equal(await stampOf(), null, 're-pointing to another IMS rate clears it')
    await r.db.$transaction((tx) => r.helper.repointStorefrontTaxMapping(tx, key, a.id))
    assert.equal(await stampOf(), null, 'an unstamped row stays unstamped')
    await assert.rejects(() => r.db.$transaction((tx) => r.helper.repointStorefrontTaxMapping(tx, { connector: 'woocommerce', externalTaxRateId: '1' }, a.id)), /no storefront tax-rate mapping/)
  })
})

test('DIFFERENTIAL: the SQL decision and mappingKeepsStamp agree over a matrix of names, countries, percents and classes (SQL may only be stricter)', SKIP, async (t) => {
  await withRun(t, async (r) => {
    const a = await r.db.taxRate.create({ data: { name: `${r.tag} A`, rate: '0.2000', usedFor: 'SALES' } })
    const key = { connector: 'woocommerce', externalTaxRateId: r.ids[1]! }
    const base = { externalName: `${r.tag} Alpha VAT`, externalCountry: 'GB' as string | null, externalRatePct: '20.0000', externalClass: 'standard' as string | null, taxRateId: a.id }
    const names = [base.externalName, `  ${r.tag.toLowerCase()}  alpha   vat `, `${r.tag} Alpha  VAT`, `${r.tag} Beta VAT`, `${r.tag} alpha vat.`]
    const countries: Array<string | null> = ['GB', 'gb', ' GB ', 'UK', 'uk', null, '', 'IE', 'EL', 'GR']
    const pcts = ['20.0000', '20', '20.00', '20.0001', '19.9999', '0']
    const classes: Array<string | null> = ['standard', '', null, ' Standard ', 'zero-rate', 'reduced-rate']
    let compared = 0
    let sqlStricter = 0
    for (const externalName of names) for (const externalCountry of countries) for (const externalRatePct of pcts.slice(0, 4)) for (const externalClass of classes) {
      const next = { ...base, externalName, externalCountry, externalRatePct, externalClass }
      await r.db.$transaction((tx) => r.helper.upsertStorefrontTaxMapping(tx, key, base))
      await stamp(r, r.ids[1]!)
      await r.db.$transaction((tx) => r.helper.upsertStorefrontTaxMapping(tx, key, next))
      const sqlKept = (await rowOf(r, r.ids[1]!))?.storeIdentity === STORE
      const jsKept = r.helper.mappingKeepsStamp(base, next)
      compared += 1
      if (sqlKept && !jsKept) assert.fail(`SQL kept a stamp the reference rule clears: ${JSON.stringify(next)}`)
      if (!sqlKept && jsKept) sqlStricter += 1
      if (compared > 400) break
    }
    console.log(`# differential: ${compared} combinations, SQL stricter in ${sqlStricter}`)
    assert.ok(compared >= 200)
    assert.ok(sqlStricter <= 4, `SQL should differ from the reference rule only in rare whitespace corners, differed in ${sqlStricter}`)
  })
})

test('DELETE ENDS THE STAMP: a deleted rate\'s mapping row stays (historic orders) but is unstamped, so a store that reuses the id for a look-alike rate gets no DELETE', SKIP, async (t) => {
  const { buildWorld } = await import('../helpers/woo-tax-world.ts')
  await buildWorld(t, async () => { const m = await modules(); return { db: m.db, writer: m.writer } }, async (w) => {
    const live = { env: { PRODUCER_HOLD_ENFORCED_DESTINATIONS: 'woocommerce', WC_WRITEBACK_ALLOWED_ORIGIN: 'https://stage.example.com', WC_WRITES_LIVE_FROM: '2026-01-01T00:00:00Z' } }
    const plan = (await w.m.writer.readWooTaxPlan(w.deps(live.env))).plan!
    const r = await w.m.writer.applyWooTaxPlan(w.deps(live.env), { confirm: plan.digest })
    assert.equal(r.outcome, 'DONE')
    const row = await rowOf({ db: w.m.db }, w.woo.w4)
    assert.ok(row, 'the mapping row of the deleted rate is kept')
    assert.equal(row.storeIdentity, null, 'but its stamp is gone')
    // The store gives that id to a rate that looks identical (same name, country, percent, class). IMS never adopted it.
    w.store.rates.set(w.woo.w4, woo(w.woo.w4, { name: 'XX Old VAT', country: 'XX', rate: '10.0000' }))
    const next = (await w.m.writer.readWooTaxPlan(w.deps(live.env))).plan!
    assert.ok(!next.changes.some((c) => c.kind === 'DELETE' && c.wooId === w.woo.w4), 'the look-alike is not deleted')
    assert.ok(next.findings.some((f) => f.code === 'MAPPING_NOT_ADOPTED' && f.wooId === w.woo.w4))
    const calls = w.store.calls.length
    await w.m.writer.applyWooTaxPlan(w.deps(live.env), { confirm: next.digest })
    assert.equal(w.store.calls.length, calls)
    assert.equal(w.store.rates.has(w.woo.w4), true)
    // and it can be adopted explicitly
    const adoption = (await w.m.writer.readWooAdoptionPlan(w.deps(live.env))).plan!
    assert.ok(adoption.rows.some((x) => x.wooId === w.woo.w4 && x.reason === 'UNSTAMPED'))
  })
})

test('PURE: the stamp is kept only for the same IMS rate and the same name, country, percent and class (R13\'s comparisons)', SKIP, async () => {
  const { helper } = await modules()
  const base = { externalName: 'GB VAT', externalCountry: 'GB', externalRatePct: '20.0000', externalClass: 'standard', taxRateId: 'r1' }
  assert.equal(helper.mappingKeepsStamp(base, { ...base }), true)
  assert.equal(helper.mappingKeepsStamp(base, { ...base, externalName: '  gb   vat ', externalClass: null, externalCountry: 'UK', externalRatePct: '20' }), true, 'R13 treats these as the same rate')
  for (const over of [{ taxRateId: 'r2' }, { externalName: 'GB VAT 2' }, { externalCountry: 'IE' }, { externalRatePct: '20.0001' }, { externalClass: 'zero-rate' }]) {
    assert.equal(helper.mappingKeepsStamp(base, { ...base, ...over }), false, JSON.stringify(over))
  }
})

test('IMPORT never maps a store rate to an inactive IMS rate: an ACTIVE namesake wins over a retired one; a re-key replacement is followed; with only an inactive one the row is NOT written and the rate is reported', SKIP, async (t) => {
  await withRun(t, async (r) => {
    // 1. an inactive and an active rate share the name: the mapping goes to the active one, whichever is older.
    const retired = await r.db.taxRate.create({ data: { name: `${r.tag} VAT`, rate: '0.2000', usedFor: 'BOTH', active: false, accountingTaxType: 'OUTPUT2' } })
    const active = await r.db.taxRate.create({ data: { name: `${r.tag} VAT`, rate: '0.2000', usedFor: 'BOTH', active: true, accountingTaxType: 'OUTPUT2' } })
    wcRates = [wcRate(Number(r.ids[0]), `${r.tag} VAT`, '20.0000')]
    const first = await r.importWcTaxRates()
    assert.equal((await rowOf(r, r.ids[0]!))?.taxRateId, active.id, 'mapped to the active namesake')
    assert.notEqual((await rowOf(r, r.ids[0]!))?.taxRateId, retired.id)
    assert.equal(first.mappedRates, 1)
    assert.deepEqual(first.errors, [])

    // 1b. an existing mapping is NEVER moved by an import: re-point it by hand to another active duplicate, import again, and it stays.
    const hand = await r.db.taxRate.create({ data: { name: `${r.tag} Hand`, rate: '0.2000', usedFor: 'BOTH', active: true, accountingTaxType: 'OUTPUT2' } })
    await r.db.shoppingTaxRateMapping.update({ where: { connector_externalTaxRateId: { connector: 'woocommerce', externalTaxRateId: r.ids[0]! } }, data: { taxRateId: hand.id, storeIdentity: STORE } })
    await r.importWcTaxRates()
    const kept = await rowOf(r, r.ids[0]!)
    assert.equal(kept?.taxRateId, hand.id, 'the operator\'s re-point survives an import')
    assert.equal(kept?.storeIdentity, STORE, 'and so does its adoption (nothing about the store rate changed)')

    // 1c. a NEW store rate is not mapped to an unsuitable namesake: purchase-only, another percentage, no Xero type.
    await r.db.taxRate.create({ data: { name: `${r.tag} Bad`, rate: '0.2000', usedFor: 'PURCHASE', active: true, accountingTaxType: 'OUTPUT2' } })
    await r.db.taxRate.create({ data: { name: `${r.tag} Bad`, rate: '0.0500', usedFor: 'BOTH', active: true, accountingTaxType: 'OUTPUT2' } })
    wcRates = [wcRate(Number(r.ids[1]), `${r.tag} Bad`, '20.0000')]
    const bad = await r.importWcTaxRates()
    assert.equal(await rowOf(r, r.ids[1]!), null)
    assert.equal(bad.errors.length, 1)

    // 2. a rate a re-key replaced: the mapping follows the replacement.
    const replacement = await r.db.taxRate.create({ data: { name: `${r.tag} Other`, rate: '0.2000', usedFor: 'BOTH', active: true, accountingTaxType: 'OUTPUT2' } })
    await r.db.taxRate.create({ data: { name: `${r.tag} Rekeyed`, rate: '0.2000', usedFor: 'BOTH', active: false, replacedById: replacement.id } })
    wcRates = [wcRate(Number(r.ids[1]), `${r.tag} Rekeyed`, '20.0000')]
    await r.importWcTaxRates()
    assert.equal((await rowOf(r, r.ids[1]!))?.taxRateId, replacement.id, 'mapped to the replacement')

    // 3. only an inactive rate with no replacement: nothing is written, the rate is reported, an older row is left as it is.
    const dead = await r.db.taxRate.create({ data: { name: `${r.tag} Dead`, rate: '0.0000', usedFor: 'BOTH', active: false } })
    await r.db.shoppingTaxRateMapping.deleteMany({ where: { externalTaxRateId: r.ids[1]! } })
    const before = null
    wcRates = [wcRate(Number(r.ids[1]), `${r.tag} Dead`, '0.0000'), wcRate(Number(r.ids[0]), `${r.tag} VAT`, '20.0000')]
    const third = await r.importWcTaxRates()
    assert.equal(third.mappedRates, 1, 'the existing mapping (kept) is counted')
    assert.equal(third.errors.length, 1)
    assert.match(third.errors[0]!, new RegExp(`${r.ids[1]}.*not mapped`))
    assert.equal(await rowOf(r, r.ids[1]!), before, 'the refused rate wrote no row')
    assert.ok(dead.id)
  })
})

test('IMPORT: one name, two percentages / countries, never share one IMS rate (a first load with "VAT" 20% GB and "VAT" 19% DE)', SKIP, async (t) => {
  await withRun(t, async (r) => {
    wcRates = [wcRate(Number(r.ids[0]), `${r.tag} VAT`, '20.0000', { country: 'GB' }), wcRate(Number(r.ids[1]), `${r.tag} VAT`, '19.0000', { country: 'DE' })]
    const result = await r.importWcTaxRates()
    const gb = await rowOf(r, r.ids[0]!)
    const de = await rowOf(r, r.ids[1]!)
    assert.notEqual(gb?.taxRateId, de?.taxRateId, 'two rates')
    const deRate = await r.db.taxRate.findUniqueOrThrow({ where: { id: de!.taxRateId } })
    assert.equal(Number(deRate.rate), 0.19)
    assert.equal(deRate.countryCode, 'DE')
    assert.equal(result.mappedRates, 2)
    assert.deepEqual(result.errors, [])
  })
})

test('IMPORT: a mapping another writer re-pointed after the import read it is NOT overwritten (the write is conditional on the row as read), and the helper reports applied:false', SKIP, async (t) => {
  await withRun(t, async (r) => {
    const a = await r.db.taxRate.create({ data: { name: `${r.tag} A`, rate: '0.2000', usedFor: 'BOTH' } })
    const b = await r.db.taxRate.create({ data: { name: `${r.tag} B`, rate: '0.2000', usedFor: 'BOTH' } })
    const key = { connector: 'woocommerce', externalTaxRateId: r.ids[1]! }
    const fields = { externalName: `${r.tag} A`, externalCountry: 'GB', externalRatePct: '20.0000', externalClass: 'standard', taxRateId: a.id }
    assert.deepEqual(await r.db.$transaction((tx) => r.helper.upsertStorefrontTaxMapping(tx, key, fields, 'absent')), { created: true, applied: true })
    assert.deepEqual(await r.db.$transaction((tx) => r.helper.upsertStorefrontTaxMapping(tx, key, fields, 'absent')), { created: false, applied: false }, 'a row that appeared meanwhile is not overwritten')
    await r.db.shoppingTaxRateMapping.update({ where: { connector_externalTaxRateId: { connector: 'woocommerce', externalTaxRateId: r.ids[1]! } }, data: { taxRateId: b.id } })
    const stale = await r.db.$transaction((tx) => r.helper.upsertStorefrontTaxMapping(tx, key, fields, { taxRateId: a.id }))
    assert.equal(stale.applied, false)
    assert.equal((await rowOf(r, r.ids[1]!))?.taxRateId, b.id, 'the other writer\'s value stands')
    assert.equal((await r.db.$transaction((tx) => r.helper.upsertStorefrontTaxMapping(tx, key, { ...fields, taxRateId: a.id }, { taxRateId: b.id }))).applied, true)
  })
})

// [mutation: the guarded write back to INSERT ... ON CONFLICT -> the removed row is re-created and applied:true]
test('IMPORT: a mapping REMOVED after the import read it is NOT re-created by the guarded write (a conditional UPDATE), and the stamp rule still holds for the guarded overwrite', SKIP, async (t) => {
  await withRun(t, async (r) => {
    const a = await r.db.taxRate.create({ data: { name: `${r.tag} A`, rate: '0.2000', usedFor: 'BOTH' } })
    const b = await r.db.taxRate.create({ data: { name: `${r.tag} B`, rate: '0.2000', usedFor: 'BOTH' } })
    const key = { connector: 'woocommerce', externalTaxRateId: r.ids[1]! }
    const fields = { externalName: `${r.tag} A`, externalCountry: 'GB', externalRatePct: '20.0000', externalClass: 'standard', taxRateId: a.id }
    const gone = await r.db.$transaction((tx) => r.helper.upsertStorefrontTaxMapping(tx, key, fields, { taxRateId: a.id }))
    assert.deepEqual(gone, { created: false, applied: false })
    assert.equal(await rowOf(r, r.ids[1]!), null, 'no row was created')
    await r.db.$transaction((tx) => r.helper.upsertStorefrontTaxMapping(tx, key, fields, 'absent'))
    await stamp(r, r.ids[1]!)
    // unchanged meaning keeps the stamp; a changed percentage ends it, in the same write
    assert.equal((await r.db.$transaction((tx) => r.helper.upsertStorefrontTaxMapping(tx, key, fields, { taxRateId: a.id }))).applied, true)
    assert.equal((await rowOf(r, r.ids[1]!))?.storeIdentity, STORE)
    assert.equal((await r.db.$transaction((tx) => r.helper.upsertStorefrontTaxMapping(tx, key, { ...fields, externalRatePct: '19.0000', externalCountry: null }, { taxRateId: a.id }))).applied, true)
    const after = await rowOf(r, r.ids[1]!)
    assert.equal(after?.storeIdentity, null)
    assert.equal(after?.externalCountry, null)
    assert.equal(after?.taxRateId, a.id)
    void b
  })
})

// [mutation: the zero-rate country exemption removed -> a Germany 0% store rate is not mapped to the UK zero rate and a new rate is created]
test('IMPORT: a 0% store rate of another country is mapped to the existing UK zero rate (no new rate); a 20% store rate of another country is NOT mapped to the UK 20% rate', SKIP, async (t) => {
  await withRun(t, async (r) => {
    const zero = await r.db.taxRate.create({ data: { name: `${r.tag} Zero`, rate: '0.0000', countryCode: 'gb', usedFor: 'BOTH', accountingTaxType: 'ZERORATEDOUTPUT' } })
    await r.db.taxRate.create({ data: { name: `${r.tag} VAT`, rate: '0.2000', countryCode: 'GB', usedFor: 'BOTH', accountingTaxType: 'OUTPUT2' } })
    wcRates = [wcRate(Number(r.ids[0]), `${r.tag} Zero`, '0.0000', { country: 'DE' }), wcRate(Number(r.ids[1]), `${r.tag} VAT`, '20.0000', { country: 'FR' })]
    const result = await r.importWcTaxRates()
    assert.equal((await rowOf(r, r.ids[0]!))?.taxRateId, zero.id)
    assert.equal(result.importedRates, 1, 'only the FR 20% got a new rate')
    const fr = await rowOf(r, r.ids[1]!)
    assert.notEqual(fr?.taxRateId, undefined)
    const frRate = await r.db.taxRate.findUniqueOrThrow({ where: { id: fr!.taxRateId } })
    assert.equal(frRate.countryCode, 'FR')
  })
})

// [mutation: the retired-namesake fallback back to retired[0] regardless of identity, or the final-rate check removed -> a DE 19% store rate is mapped to a 20% GB rate]
test('IMPORT: when every namesake is retired the fallback only considers a namesake that fits the store rate, and the replacement it resolves to is validated', SKIP, async (t) => {
  await withRun(t, async (r) => {
    const gbRepl = await r.db.taxRate.create({ data: { name: `${r.tag} Other`, rate: '0.2000', countryCode: 'GB', usedFor: 'BOTH', accountingTaxType: 'OUTPUT2' } })
    // (a) the only retired namesake is 20% GB (replaced): it does not fit a DE 19% store rate, so it is not even a candidate
    await r.db.taxRate.create({ data: { name: `${r.tag} VAT`, rate: '0.2000', countryCode: 'GB', usedFor: 'BOTH', accountingTaxType: 'OUTPUT2', active: false, replacedById: gbRepl.id } })
    wcRates = [wcRate(Number(r.ids[0]), `${r.tag} VAT`, '19.0000', { country: 'DE' })]
    const a = await r.importWcTaxRates()
    assert.equal(await rowOf(r, r.ids[0]!), null)
    assert.equal(a.errors.length, 1)
    // (b) a fitting retired namesake (DE 19%) whose replacement is a 20% GB rate: the resolved rate is validated and refused
    await r.db.taxRate.create({ data: { name: `${r.tag} Mixed`, rate: '0.1900', countryCode: 'DE', usedFor: 'BOTH', accountingTaxType: 'OUTPUT2', active: false, replacedById: gbRepl.id } })
    wcRates = [wcRate(Number(r.ids[1]), `${r.tag} Mixed`, '19.0000', { country: 'DE' })]
    const b = await r.importWcTaxRates()
    assert.equal(await rowOf(r, r.ids[1]!), null, 'not mapped to the 20% GB replacement')
    assert.equal(b.errors.length, 1)
    assert.match(b.errors[0]!, /replacement of the retired IMS rate/)
  })
})

// [mutation: the throw of ImportWriteNotApplied dropped (the 'changed' outcome returned and the transaction committed) -> the created rate stays as a codeless orphan]
test('IMPORT: a mapping that appears between the import\'s read and its write is not overwritten AND the IMS rate the import created for it is rolled back (no orphan)', SKIP, async (t) => {
  await withRun(t, async (r) => {
    const other = await r.db.taxRate.create({ data: { name: `${r.tag} Other`, rate: '0.2000', usedFor: 'BOTH', accountingTaxType: 'OUTPUT2' } })
    const name = `${r.tag} Fresh`
    // A trigger stands in for the other writer: the moment the import creates its rate, a mapping row for the same store rate id exists (in this transaction, standing in for a committed one), so the guarded INSERT ... DO NOTHING does not land.
    const fn = `zz_${r.tag.toLowerCase()}_fn`
    await r.db.$executeRawUnsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN INSERT INTO shopping_tax_rate_mappings (id, connector, "externalTaxRateId", "externalName", "externalCountry", "externalRatePct", "taxRateId", "createdAt", "updatedAt") VALUES (gen_random_uuid()::text, 'woocommerce', '${r.ids[0]}', 'someone else', 'GB', 20, '${other.id}', now(), now()); RETURN NEW; END $f$`)
    await r.db.$executeRawUnsafe(`CREATE TRIGGER ${fn} AFTER INSERT ON tax_rates FOR EACH ROW WHEN (NEW.name = '${name}') EXECUTE FUNCTION ${fn}()`)
    try {
      wcRates = [wcRate(Number(r.ids[0]), name, '20.0000')]
      const result = await r.importWcTaxRates()
      assert.equal(result.mappedRates, 0)
      assert.equal(result.importedRates, 0)
      assert.equal(result.reusedRates, 0)
      assert.match(result.errors[0] ?? '', /changed by someone else/)
      assert.equal(await rowOf(r, r.ids[0]!), null, 'the whole transaction (rate, stand-in row) rolled back')
      assert.equal(await r.db.taxRate.count({ where: { name } }), 0, 'no orphan rate was left behind')
    } finally {
      await r.db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${fn} ON tax_rates`)
      await r.db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${fn}()`)
    }
  })
})

// [mutation: the import refresh stops setting last_seen_in_store_at, or a re-point starts setting it]
test('GATE INPUT: a writer-deleted row stays accepted after a re-point (updatedAt moves, last_seen does not) and is listed once an import refreshes it from the store', SKIP, async (t) => {
  await withRun(t, async (r) => {
    const { readStorefrontTaxMappingInput, assessStorefrontTaxMappings } = await import('../../lib/tax/storefront-mapping-readiness.ts')
    const a = await r.db.taxRate.create({ data: { name: `${r.tag} A`, rate: '0.2000', usedFor: 'BOTH', accountingTaxType: 'OUTPUT2' } })
    const b = await r.db.taxRate.create({ data: { name: `${r.tag} B`, rate: '0.2000', usedFor: 'BOTH', accountingTaxType: 'OUTPUT2' } })
    await r.db.shoppingTaxRateMapping.create({ data: { connector: 'woocommerce', externalTaxRateId: r.ids[0]!, externalName: `${r.tag} A`, externalCountry: 'GB', externalRatePct: '20.0000', taxRateId: a.id } })
    const rec = await r.db.wooTaxRateWrite.create({ data: { planDigest: 'f'.repeat(64), kind: 'DELETE', changeKey: `delete:${r.ids[0]}`, wooTaxRateId: r.ids[0]!, imsTaxRateId: a.id, status: 'APPLIED', storeIdentity: STORE, change: {} } })
    const mine = async () => assessStorefrontTaxMappings(await readStorefrontTaxMappingInput(r.db, STORE)).findings.filter((f) => f.externalTaxRateId === r.ids[0])
    try {
      assert.deepEqual(await mine(), [], 'the writer-kept row is accepted')
      // a re-key / re-point style write long after the delete
      await new Promise((resolve) => setTimeout(resolve, 50))
      await r.db.$transaction((tx) => r.helper.repointStorefrontTaxMapping(tx, { connector: 'woocommerce', externalTaxRateId: r.ids[0]! }, b.id))
      assert.deepEqual(await mine(), [], 'a re-point is not evidence that the store has the id again')
      // an import refresh from the store IS
      await new Promise((resolve) => setTimeout(resolve, 50))
      wcRates = [wcRate(Number(r.ids[0]), `${r.tag} A`, '20.0000')]
      await r.importWcTaxRates()
      const row = await rowOf(r, r.ids[0]!)
      assert.ok(row !== null)
      assert.ok(((await r.db.$queryRaw<Array<{ ok: boolean }>>`SELECT last_seen_in_store_at > ${rec.createdAt} AS ok FROM shopping_tax_rate_mappings WHERE id = ${row.id}`)[0]?.ok) === true, 'the import refresh stamped last_seen_in_store_at')
      assert.ok((await mine()).some((f) => f.code === 'MAPPING_NOT_ADOPTED'))
    } finally {
      await r.db.wooTaxRateWrite.delete({ where: { id: rec.id } })
    }
  })
})

// [mutation: the importer stamps now() again instead of the fetch time -> a stale import un-accepts a writer-deleted row for good]
test('GATE INPUT: an import whose store list was FETCHED before the writer DELETE does not un-accept the row, even though it writes after the delete; the import stamps its fetch time', SKIP, async (t) => {
  await withRun(t, async (r) => {
    const { readStorefrontTaxMappingInput, assessStorefrontTaxMappings } = await import('../../lib/tax/storefront-mapping-readiness.ts')
    const a = await r.db.taxRate.create({ data: { name: `${r.tag} A`, rate: '0.2000', usedFor: 'BOTH', accountingTaxType: 'OUTPUT2' } })
    await r.db.shoppingTaxRateMapping.create({ data: { connector: 'woocommerce', externalTaxRateId: r.ids[0]!, externalName: `${r.tag} A`, externalCountry: 'GB', externalRatePct: '20.0000', taxRateId: a.id } })
    const fetched = new Date(Date.now() - 60_000)
    const rec = await r.db.wooTaxRateWrite.create({ data: { planDigest: 'e'.repeat(64), kind: 'DELETE', changeKey: `delete:${r.ids[0]}`, wooTaxRateId: r.ids[0]!, imsTaxRateId: a.id, status: 'APPLIED', storeIdentity: STORE, change: {} } })
    const mine = async () => assessStorefrontTaxMappings(await readStorefrontTaxMappingInput(r.db, STORE)).findings.filter((f) => f.externalTaxRateId === r.ids[0])
    try {
      const key = { connector: 'woocommerce', externalTaxRateId: r.ids[0]! }
      const fields = { externalName: `${r.tag} A`, externalCountry: 'GB', externalRatePct: '20.0000', externalClass: null, taxRateId: a.id }
      assert.equal((await r.db.$transaction((tx) => r.helper.upsertStorefrontTaxMapping(tx, key, fields, { taxRateId: a.id }, fetched))).applied, true)
      const seen = (await r.db.$queryRaw<Array<{ at: Date }>>`SELECT last_seen_in_store_at AS at FROM shopping_tax_rate_mappings WHERE "externalTaxRateId" = ${r.ids[0]!}`)[0]!.at
      assert.equal(seen.getTime(), fetched.getTime(), 'the fetch time is stamped, not the write time')
      assert.deepEqual(await mine(), [], 'accepted: the list predates the delete')
      // a list fetched AFTER the delete is proof
      const later = new Date(rec.createdAt.getTime() + 5_000)
      await r.db.$transaction((tx) => r.helper.upsertStorefrontTaxMapping(tx, key, fields, { taxRateId: a.id }, later))
      assert.ok((await mine()).some((f) => f.code === 'MAPPING_NOT_ADOPTED'))
    } finally {
      await r.db.wooTaxRateWrite.delete({ where: { id: rec.id } })
    }
  })
})
