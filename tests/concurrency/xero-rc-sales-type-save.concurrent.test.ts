import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, mock } from 'node:test'
import { config } from 'dotenv'

/**
 * THE REVERSE-CHARGE SALES TAX TYPE SAVE (saveXeroSettings): a taxable code is refused (Xero would add VAT the reconciliation models at 0%), a zero-rated active one is stored and takes ownership of the mapping,
 * an unchanged value is not re-judged, clearing it is allowed, and a save composed for another organisation's page is refused by the mapping gate.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'

mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireRole: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireFreshPermission: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    freshAuthFailureResult: () => null,
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })

config({ path: '.env.local', quiet: true })
config({ quiet: true })

const SWAP_KEY = 'accounting_reverse_charge_sales_tax_type'
const STAMP_KEY = 'xero_account_mapping_tenant_id'
const LIST_KEYS = [SWAP_KEY, STAMP_KEY, 'xero_sync_attach_pdf']
const TENANT = 'tenant-rc-swap-save'

async function loadDeps() {
  const [{ db }, actions, store, drift] = await Promise.all([
    import('../../lib/db/index.ts'),
    import('../../app/actions/xero-sync.ts'),
    import('../../lib/connectors/xero/tax-rate-store.ts'),
    import('../../lib/connectors/xero/tax-rate-drift-sweeper.ts'),
  ])
  return { db, saveXeroSettings: actions.saveXeroSettings, replaceXeroTaxRateList: store.replaceXeroTaxRateList, stampKey: drift.TAX_RATE_DRIFT_LAST_CHECKED_SETTING }
}
type Deps = Awaited<ReturnType<typeof loadDeps>>

const row = (taxType: string, rate: string) => ({ taxType, name: taxType, status: 'ACTIVE' as const, reportTaxType: null, effectiveRate: rate, displayTaxRate: rate, components: [], canApply: { assets: false, equity: false, expenses: false, liabilities: false, revenue: true } })

async function seed(d: Deps) {
  await d.db.setting.deleteMany({ where: { key: { in: [...LIST_KEYS, 'xero_sync_enabled'] } } })
  // A save takes ownership of the mapping only while no mapping of unknown owner is stored, so remove any that an earlier file left behind.
  const { XERO_ACCOUNT_MAPPING_KEYS, XERO_ACCOUNT_MAPPING_UNCONFIRMED_KEY, TAX_RATE_TYPE_HELD } = await import('../../lib/connectors/xero/account-mapping-rebind.ts')
  await d.db.setting.deleteMany({ where: { key: { in: [...XERO_ACCOUNT_MAPPING_KEYS, XERO_ACCOUNT_MAPPING_UNCONFIRMED_KEY] } } })
  await d.db.taxRate.updateMany({ where: TAX_RATE_TYPE_HELD, data: { accountingTaxType: null, schemePostingTaxType: null } })
  await d.db.taxRateComponent.updateMany({ where: { accountingTaxType: { not: null } }, data: { accountingTaxType: null } })
  await d.db.accountingToken.deleteMany({ where: { connector: 'xero' } })
  await d.db.accountingToken.create({ data: { connector: 'xero', accessToken: 'a', expiresAt: new Date(Date.now() + 3_600_000), tenantId: TENANT, tenantName: `Org ${randomUUID().slice(0, 6)}` } })
  const now = new Date()
  await d.db.$transaction(async (tx) => {
    await d.replaceXeroTaxRateList(tx, { tenantId: TENANT, fetchedAt: now, rows: [row('OUTPUT2', '20.000000'), row('ECOUTPUTSERVICES', '0.000000')] })
    await tx.setting.upsert({ where: { key: d.stampKey }, create: { key: d.stampKey, value: now.toISOString() }, update: { value: now.toISOString() } })
  })
}
const stored = async (d: Deps, key: string) => (await d.db.setting.findUnique({ where: { key } }))?.value ?? null

after(async () => {
  if (!RUN) return
  const d = await loadDeps()
  await d.db.setting.deleteMany({ where: { key: { in: [...LIST_KEYS, d.stampKey] } } })
  await d.db.xeroTaxRateList.deleteMany({ where: { tenantId: TENANT } })
  await d.db.xeroTaxRate.deleteMany({ where: { tenantId: TENANT } })
  await d.db.accountingToken.deleteMany({ where: { connector: 'xero' } })
})

test('[rc swap save] a TAXABLE code is refused and nothing is stored', { skip: !RUN }, async () => {
  const d = await loadDeps()
  await seed(d)
  const result = await d.saveXeroSettings({ [SWAP_KEY]: 'OUTPUT2' }, TENANT)
  assert.equal(result.success, false)
  assert.match(result.error ?? '', /OUTPUT2 is 20% in Xero, not zero-rated/)
  assert.equal(await stored(d, SWAP_KEY), null)
})

test('[rc swap save] a code the stored Xero list does not hold is refused', { skip: !RUN }, async () => {
  const d = await loadDeps()
  await seed(d)
  const result = await d.saveXeroSettings({ [SWAP_KEY]: 'NOSUCHCODE' }, TENANT)
  assert.equal(result.success, false)
  assert.match(result.error ?? '', /not in the stored Xero tax-rate list/)
  assert.equal(await stored(d, SWAP_KEY), null)
})

test('[rc swap save] a zero-rated active code is stored, and the save takes ownership of the mapping for the bound organisation', { skip: !RUN }, async () => {
  const d = await loadDeps()
  await seed(d)
  const result = await d.saveXeroSettings({ [SWAP_KEY]: 'ECOUTPUTSERVICES' }, TENANT)
  assert.deepEqual(result, { success: true })
  assert.equal(await stored(d, SWAP_KEY), 'ECOUTPUTSERVICES')
  assert.equal(await stored(d, STAMP_KEY), TENANT, 'the reverse-charge key counts as a mapping write: the ownership stamp is set')
})

test('[rc swap save] an UNCHANGED value is not judged again and clearing it is allowed', { skip: !RUN }, async () => {
  const d = await loadDeps()
  await seed(d)
  assert.equal((await d.saveXeroSettings({ [SWAP_KEY]: 'ECOUTPUTSERVICES' }, TENANT)).success, true)
  // The stored list goes stale (the drift job is down): the same value saved again with other settings is not refused.
  await d.db.setting.deleteMany({ where: { key: d.stampKey } })
  assert.equal((await d.saveXeroSettings({ [SWAP_KEY]: 'ECOUTPUTSERVICES' }, TENANT)).success, true)
  assert.equal((await d.saveXeroSettings({ [SWAP_KEY]: '' }, TENANT)).success, true)
  assert.equal(await stored(d, SWAP_KEY), '')
})

test('[rc swap save] a save composed for ANOTHER organisation\'s page is refused by the mapping gate and stores nothing', { skip: !RUN }, async () => {
  const d = await loadDeps()
  await seed(d)
  const result = await d.saveXeroSettings({ [SWAP_KEY]: 'ECOUTPUTSERVICES' }, 'some-other-tenant')
  assert.equal(result.success, false)
  assert.match(result.error ?? '', /connected Xero organisation changed after this page was loaded/)
  assert.equal(await stored(d, SWAP_KEY), null)
})

test('[rc swap save] a STALE stored list says it is not up to date yet (not "choose a zero-rated code"), and the other settings in the same save are still stored', { skip: !RUN }, async () => {
  const d = await loadDeps()
  await seed(d)
  await d.db.setting.deleteMany({ where: { key: d.stampKey } })
  const result = await d.saveXeroSettings({ [SWAP_KEY]: 'ECOUTPUTSERVICES', xero_sync_attach_pdf: 'true' } as never, TENANT)
  assert.equal(result.success, false)
  assert.match(result.error ?? '', /stored Xero tax-rate list is not up to date yet; it refreshes hourly, so try again after it has run/)
  assert.doesNotMatch(result.error ?? '', /Choose a zero-rated/)
  assert.equal(await stored(d, SWAP_KEY), null)
  assert.equal(await stored(d, 'xero_sync_attach_pdf'), 'true', 'the unrelated setting was stored')
  assert.match(result.error ?? '', /The other changes in this save were stored/)
})

test('[rc swap save] a code created in Xero within the hour (not in the stored list yet) gets the same "not up to date" advice', { skip: !RUN }, async () => {
  const d = await loadDeps()
  await seed(d)
  const result = await d.saveXeroSettings({ [SWAP_KEY]: 'BRANDNEWCODE' }, TENANT)
  assert.equal(result.success, false)
  assert.match(result.error ?? '', /not in the stored Xero tax-rate list/)
  assert.match(result.error ?? '', /not up to date yet; it refreshes hourly/)
})

test('[rc swap save] a taxable code still says to choose a zero-rated one', { skip: !RUN }, async () => {
  const d = await loadDeps()
  await seed(d)
  const result = await d.saveXeroSettings({ [SWAP_KEY]: 'OUTPUT2' }, TENANT)
  assert.match(result.error ?? '', /Choose a zero-rated, active Xero tax type/)
  assert.doesNotMatch(result.error ?? '', /not up to date yet/)
})

test('[rc swap save] with NO Xero organisation connected the advice is to connect Xero, not to wait for an hourly refresh, and the other settings are still stored', { skip: !RUN }, async () => {
  const d = await loadDeps()
  await seed(d)
  await d.db.accountingToken.deleteMany({ where: { connector: 'xero' } })
  const result = await d.saveXeroSettings({ [SWAP_KEY]: 'ECOUTPUTSERVICES', xero_sync_attach_pdf: 'true' } as never, null as never)
  assert.equal(result.success, false)
  assert.match(result.error ?? '', /XERO_NOT_CONNECTED/)
  assert.match(result.error ?? '', /No Xero organisation is connected; connect Xero/)
  assert.doesNotMatch(result.error ?? '', /refreshes hourly/)
  assert.equal(await stored(d, SWAP_KEY), null)
  assert.equal(await stored(d, 'xero_sync_attach_pdf'), 'true')
})

test('[rc swap save] a list stamped for ANOTHER organisation says it is for a different organisation, to wait for the hourly refresh or reconnect', { skip: !RUN }, async () => {
  const d = await loadDeps()
  await seed(d)
  await d.db.accountingToken.update({ where: { connector: 'xero' }, data: { tenantId: 'tenant-rc-swap-other' } })
  const result = await d.saveXeroSettings({ [SWAP_KEY]: 'ECOUTPUTSERVICES' }, 'tenant-rc-swap-other')
  assert.equal(result.success, false)
  assert.match(result.error ?? '', /XERO_LIST_WRONG_ORGANISATION/)
  assert.match(result.error ?? '', /different organisation[\s\S]*hourly refresh[\s\S]*reconnect the organisation you intended/)
  assert.equal(await stored(d, SWAP_KEY), null)
})

test('[rc swap save] a refused swap does not stamp mapping ownership, even when a mapping-neutral setting is saved with it', { skip: !RUN }, async () => {
  const d = await loadDeps()
  await seed(d)
  const result = await d.saveXeroSettings({ [SWAP_KEY]: 'OUTPUT2', xero_sync_attach_pdf: 'true' } as never, TENANT)
  assert.equal(result.success, false)
  assert.equal(await stored(d, SWAP_KEY), null)
  assert.equal(await stored(d, STAMP_KEY), null, 'a refused swap is not a mapping write')
})
