import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

import type { CopyFields, CopyResult } from '@/lib/domain/product-master/copy/types'
import { PRODUCT_MASTER_GROUPS } from '@/lib/domain/product-master/groups'

/**
 * THE LIFECYCLE STATUS COMPONENT (a part that is never sold on its own) in the webshop: not shown, not published, refused by the cart as a line of its
 * own and allowed inside a kit. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/product-component-status.test.ts would have been skipped')
}

async function setup() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  const service = await import('@/lib/domain/product-master/copy/service')
  const publish = await import('@/lib/domain/product-master/copy/publish')
  const list = await import('@/lib/products/list-filter')
  const quote = await import('@/lib/domain/cart/quote/gather-facts')
  return { db, ...service, ...publish, ...list, ...quote }
}

const fields = (slug: string): CopyFields => ({
  name: 'A screw', slug, shortDescription: '<p>Short</p>', description: '<p>Long</p>', specs: [],
  seo: { titleOverride: null, description: null, shareImageMediaId: null, noindex: false, canonicalOverride: null, focusKeyphrase: null },
})

function ok<T>(result: CopyResult<T>): T {
  assert.equal(result.ok, true, result.ok ? '' : `${result.code}: ${result.message}`)
  return (result as { ok: true; value: T }).value
}

test('a Component in the webshop', { skip }, async (t) => {
  const { db, saveCopyDraft, setCopyState, publishProduct, publishImportedProduct, takeLanguageOff, isShownToPublic, whyNotShown, buildProductListWhere, readProducts } = await setup()
  const RUN = `comp-${process.pid}-${randomUUID().slice(0, 8)}`.toLowerCase()
  const productIds: string[] = []
  const SETTING = 'product_master_groups'
  const previous = await db.setting.findMany({ where: { key: { in: [SETTING, 'product_editor_enabled'] } } })
  await db.setting.upsert({ where: { key: 'product_editor_enabled' }, create: { key: 'product_editor_enabled', value: 'true' }, update: { value: 'true' } })
  const masters = async (ims: boolean) => {
    const value = JSON.stringify(Object.fromEntries(PRODUCT_MASTER_GROUPS.map((group) => [group, ims ? 'ims' : 'woo'])))
    await db.setting.upsert({ where: { key: SETTING }, create: { key: SETTING, value }, update: { value } })
  }
  t.after(async () => {
    await db.productComponent.deleteMany({ where: { productId: { in: productIds } } })
    await db.product.deleteMany({ where: { id: { in: [...productIds].reverse() } } })
    await db.setting.deleteMany({ where: { key: { in: [SETTING, 'product_editor_enabled'] } } })
    for (const row of previous) await db.setting.create({ data: { key: row.key, value: row.value } })
  })
  t.beforeEach(() => masters(true))

  const product = async (suffix: string, data: Record<string, unknown> = {}): Promise<string> => {
    const created = await db.product.create({ data: { sku: `${RUN}-${suffix}`, name: `Stock name ${suffix}`, ...data }, select: { id: true } })
    productIds.push(created.id)
    return created.id
  }
  const approve = async (productId: string, locale: 'en' | 'de' = 'en') => {
    const saved = ok(await saveCopyDraft({ productId, locale, fields: fields(`${RUN}-${productId}-${locale}`), expectedVersion: 0, userId: 'staff-1', ...(locale === 'en' ? {} : { sourceHash: null }) }))
    ok(await setCopyState({ productId, locale, to: 'APPROVED', expectedVersion: saved.version, userId: 'staff-1' }))
  }
  const publishNow = (productId: string) => publishProduct({ productId, userId: 'staff-1', now: new Date() })
  const setStatus = (productId: string, lifecycleStatus: 'ACTIVE' | 'COMPONENT') => db.product.update({ where: { id: productId }, data: { lifecycleStatus } })
  const listed = async (productId: string) => (await db.product.count({ where: { AND: [buildProductListWhere({ type: 'ALL', shopVisibility: 'listed' }), { id: productId }] } })) === 1

  await t.test('a published product that becomes a Component leaves the shop, and comes back when Active', async () => {
    const id = await product('leaves')
    await approve(id)
    ok(await publishNow(id))
    assert.deepEqual([await isShownToPublic(id), await listed(id)], [true, true])
    await setStatus(id, 'COMPONENT')
    assert.deepEqual([await isShownToPublic(id), await listed(id)], [false, false])
    assert.deepEqual((await whyNotShown(id))?.map((reason) => reason.code), ['component'])
    await setStatus(id, 'ACTIVE')
    assert.deepEqual([await isShownToPublic(id), await listed(id)], [true, true])
  })

  await t.test('a variation of its own Component status, and one under a Component parent, are not shown', async () => {
    const parent = await product('parent', { type: 'VARIABLE' })
    const variation = await product('variation', { type: 'VARIANT', parentId: parent })
    for (const id of [parent, variation]) { await approve(id); ok(await publishNow(id)) }
    assert.equal(await isShownToPublic(variation), true)
    await setStatus(variation, 'COMPONENT')
    assert.deepEqual([await isShownToPublic(parent), await isShownToPublic(variation)], [true, false])
    await setStatus(variation, 'ACTIVE')
    await setStatus(parent, 'COMPONENT')
    assert.deepEqual([await isShownToPublic(parent), await isShownToPublic(variation)], [false, false])
  })

  await t.test('publishing a Component is refused with the reason, by hand and by the import', async () => {
    const id = await product('refused')
    await approve(id)
    await setStatus(id, 'COMPONENT')
    const result = await publishNow(id)
    assert.equal(result.ok, false)
    assert.match(result.ok ? '' : result.message, /is a Component in the IMS, a part that is never sold on its own/)
    await masters(false)
    const byImport = await publishImportedProduct({ productId: id, languages: ['en'], now: new Date() })
    assert.equal(byImport.ok, false)
    assert.match(byImport.ok ? '' : byImport.message, /Component/)
    assert.equal(await db.productPublication.count({ where: { productId: id } }), 0)
  })

  await t.test('a language can still be taken off the page of a product that became a Component', async () => {
    const id = await product('takeoff')
    await approve(id)
    await approve(id, 'de')
    ok(await publishNow(id))
    await setStatus(id, 'COMPONENT')
    assert.equal(ok(await takeLanguageOff({ productId: id, locale: 'de', userId: 'staff-1', now: new Date() })).changed, true)
  })

  await t.test('the cart does not sell a Component on its own, and sells a kit that holds one', async () => {
    const part = await product('part', { lifecycleStatus: 'COMPONENT', salesPriceBase: 1 })
    const kit = await product('kit', { type: 'KIT', salesPriceBase: 5 })
    await db.productComponent.create({ data: { productId: kit, componentId: part, qty: 2 } })
    const facts = new Map((await readProducts(db, [part, kit])).map((fact) => [fact.productId, fact]))
    assert.equal(facts.get(part)!.sellable, false)
    assert.equal(facts.get(part)!.lifecycleStatus, 'COMPONENT')
    assert.equal(facts.get(kit)!.sellable, true)
  })
})
