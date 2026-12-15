import assert from 'node:assert/strict'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * THE OPERATOR RE-POINT (lib/tax/storefront-mapping-repoint.ts), against a real database: an unadopted mapping to an inactive rate is re-pointed to an active rate of the same Xero tax type
 * in one transaction, with its stamp cleared and one ActivityLog row per mapping; inactive, replaced and other-Xero-type targets are refused and leave every row as it was.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/storefront-mapping-repoint.test.ts would have been skipped.')
const SKIP = { skip: skip && 'set RUN_DB_RETENTION_TESTS=1' } as const

async function modules() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const [{ db }, lib] = await Promise.all([import('../../lib/db/index.ts'), import('../../lib/tax/storefront-mapping-repoint.ts')])
  return { db, lib }
}

test('REPOINT: dry run writes nothing; apply re-points, clears the stamp, logs once per mapping; unsafe targets are refused with nothing changed', SKIP, async () => {
  const { db, lib } = await modules()
  const tag = `ZZ${Math.random().toString(36).slice(2, 8)}`
  const ids = [`${7_000_000 + Math.floor(Math.random() * 90_000) * 10}`, `${7_000_001 + Math.floor(Math.random() * 90_000) * 10}`]
  const type = `ZT${tag}`
  const mk = (name: string, over: Record<string, unknown> = {}) => db.taxRate.create({ data: { name: `${tag} ${name}`, rate: '0.2000', usedFor: 'BOTH', accountingTaxType: type, ...over } })
  const old = await mk('old', { active: false })
  const good = await mk('good')
  const otherType = await mk('other', { accountingTaxType: `${type}X` })
  const otherPct = await mk('pct', { rate: '0.0500' })
  const gone = await mk('gone', { active: false })
  const replaced = await mk('replaced', { active: false, replacedById: good.id })
  try {
    for (const id of ids) await db.shoppingTaxRateMapping.create({ data: { connector: 'woocommerce', externalTaxRateId: id, externalName: `${tag} ${id}`, externalCountry: 'GB', externalRatePct: '20.0000', taxRateId: old.id, storeIdentity: 'https://store.example' } })
    const rowOf = (id: string) => db.shoppingTaxRateMapping.findUniqueOrThrow({ where: { connector_externalTaxRateId: { connector: 'woocommerce', externalTaxRateId: id } } })
    const logs = () => db.activityLog.count({ where: { action: 'storefront_tax_mapping_repointed', description: { contains: `${tag}` } } })

    const choices = [{ externalTaxRateId: ids[0]!, targetTaxRateId: good.id }, { externalTaxRateId: ids[1]!, targetTaxRateId: good.id }]
    const plan = await lib.previewStorefrontMappingRepoint(db as never, choices)
    assert.equal(plan.applicable, 2)
    assert.equal((await rowOf(ids[0]!)).taxRateId, old.id, 'the dry run wrote nothing')

    for (const bad of [gone.id, replaced.id, otherType.id, otherPct.id]) {
      const refused = await lib.applyStorefrontMappingRepoint(db as never, [{ externalTaxRateId: ids[0]!, targetTaxRateId: bad }], 'f'.repeat(64))
      assert.equal(refused.outcome, 'REFUSED')
      assert.equal((await rowOf(ids[0]!)).taxRateId, old.id)
    }
    const wrong = await lib.applyStorefrontMappingRepoint(db as never, choices, 'f'.repeat(64))
    assert.equal(wrong.outcome === 'REFUSED' && wrong.code, 'DIGEST_MISMATCH')
    assert.equal(await logs(), 0)

    const done = await lib.applyStorefrontMappingRepoint(db as never, choices, plan.digest)
    assert.equal(done.outcome, 'APPLIED')
    for (const id of ids) {
      const row = await rowOf(id)
      assert.equal(row.taxRateId, good.id)
      assert.equal(row.storeIdentity, null, 'the stamp is cleared: adopt again')
    }
    assert.equal(await logs(), 2, 'one ActivityLog row per mapping')
    // a mapping whose store rate is gone: dropped while unadopted (logged), refused once adopted
    const drop = [{ externalTaxRateId: ids[1]!, targetTaxRateId: null }]
    await db.shoppingTaxRateMapping.update({ where: { connector_externalTaxRateId: { connector: 'woocommerce', externalTaxRateId: ids[1]! } }, data: { storeIdentity: 'https://store.example' } })
    const adopted = await lib.previewStorefrontMappingRepoint(db as never, drop)
    assert.equal(adopted.rows[0]!.refusal, 'DROP_ADOPTED')
    await db.shoppingTaxRateMapping.update({ where: { connector_externalTaxRateId: { connector: 'woocommerce', externalTaxRateId: ids[1]! } }, data: { storeIdentity: null } })
    const dropPlan = await lib.previewStorefrontMappingRepoint(db as never, drop)
    assert.equal((await lib.applyStorefrontMappingRepoint(db as never, drop, dropPlan.digest, { osUser: 'test', host: 'h' })).outcome, 'APPLIED')
    assert.equal(await db.shoppingTaxRateMapping.findUnique({ where: { connector_externalTaxRateId: { connector: 'woocommerce', externalTaxRateId: ids[1]! } } }), null)
    assert.equal(await db.activityLog.count({ where: { action: 'storefront_tax_mapping_dropped', description: { contains: tag } } }), 1)
    const again = await lib.applyStorefrontMappingRepoint(db as never, [choices[0]!], plan.digest)
    assert.equal(again.outcome, 'REFUSED', 'a re-run is refused (ALREADY_THERE), nothing is written twice')
    assert.equal(await logs(), 2)
  } finally {
    await db.activityLog.deleteMany({ where: { action: { in: ['storefront_tax_mapping_repointed', 'storefront_tax_mapping_dropped'] }, description: { contains: tag } } })
    await db.shoppingTaxRateMapping.deleteMany({ where: { externalTaxRateId: { in: ids } } })
    await db.taxRate.deleteMany({ where: { name: { startsWith: tag } } })
    await db.$disconnect()
  }
})
