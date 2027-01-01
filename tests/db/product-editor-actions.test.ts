import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

import { PRODUCT_MASTER_GROUPS, type ProductMasterGroup } from '@/lib/domain/product-master/groups'
import type { Role } from '@/lib/permissions'

/**
 * WHAT THE WEBSHOP TAB SAVES AT ONCE (brand, tags, attributes, whether the shop lists name the product), against a real database with a replaced session: rights, the switch, who masters it, two people at once, and the activity
 * entry. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/product-editor-actions.test.ts would have been skipped')
}

const state: { role: Role | null; userId: string } = { role: 'ADMIN', userId: '' }
type Result = { ok: true; value: unknown } | { ok: false; code: string; message: string }
const ok = (result: Result) => assert.equal(result.ok, true, result.ok ? '' : `${result.code}: ${result.message}`)
const refused = (result: Result, code: string) => {
  assert.equal(result.ok, false, 'expected a refusal')
  const failure = result as Extract<Result, { ok: false }>
  assert.equal(failure.code, code, failure.message)
}

test('brand, tags and attributes of one product from the webshop tab', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { hasPermission } = await import('@/lib/permissions')
  mock.module('@/lib/auth/server', {
    namedExports: {
      requirePermission: async (permission: Parameters<typeof hasPermission>[1]) => {
        if (!state.role || !hasPermission(state.role, permission)) throw new Error(`Forbidden: missing permission ${permission}`)
        return { user: { id: state.userId, role: state.role } }
      },
    },
  })
  mock.module('next/cache', { namedExports: { revalidatePath: () => {}, unstable_cache: (f: unknown) => f, revalidateTag: () => {} } })
  const { db } = await import('@/lib/db')
  const actions = await import('@/app/actions/product-taxonomy')
  const master = await import('@/app/actions/product-master')
  const { shopStatuses } = await import('@/lib/domain/product-master/list-status')

  const RUN = `edt-${randomUUID().slice(0, 8)}`
  state.userId = (await db.user.create({ data: { email: `${RUN}@example.test`, name: 'Editor', passwordHash: 'x' }, select: { id: true } })).id
  const SETTINGS = ['product_master_groups', 'product_editor_enabled']
  const previous = await db.setting.findMany({ where: { key: { in: SETTINGS } } })
  const set = (key: string, value: string) => db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  const masters = (ims: readonly ProductMasterGroup[]) => set('product_master_groups', JSON.stringify(Object.fromEntries(ims.map((group) => [group, 'ims']))))

  const brand = async (name: string) => (await db.brand.create({ data: { name: `${RUN} ${name}`, nameNormalized: `${RUN} ${name}`.toLowerCase(), copy: {} }, select: { id: true } })).id
  const tag = async (name: string) => (await db.productTag.create({ data: { name: `${RUN} ${name}`, nameNormalized: `${RUN} ${name}`.toLowerCase(), copy: {} }, select: { id: true } })).id
  const [one, two] = [await brand('one'), await brand('two')]
  const [red, blue] = [await tag('red'), await tag('blue')]
  const colour = await db.productAttribute.create({ data: { code: `${RUN}-colour`, label: { en: 'Colour' }, type: 'list', position: 1 }, select: { id: true } })
  const [first, second] = await Promise.all(['a', 'b'].map((code) => db.productAttributeValue.create({ data: { attributeId: colour.id, code, label: { en: code }, position: 0 }, select: { id: true } })))
  const product = (await db.product.create({ data: { sku: `${RUN}-p`, name: 'Product' }, select: { id: true } })).id

  t.after(async () => {
    await db.product.deleteMany({ where: { id: product } })
    await db.productAttribute.deleteMany({ where: { id: colour.id } })
    await db.productTag.deleteMany({ where: { id: { in: [red, blue] } } })
    await db.brand.deleteMany({ where: { id: { in: [one, two] } } })
    await db.user.deleteMany({ where: { id: state.userId } })
    await db.setting.deleteMany({ where: { key: { in: SETTINGS } } })
    for (const row of previous) await db.setting.create({ data: { key: row.key, value: row.value } })
  })
  t.beforeEach(async () => {
    state.role = 'ADMIN'
    await set('product_editor_enabled', 'true')
    await masters(PRODUCT_MASTER_GROUPS)
    await db.product.update({ where: { id: product }, data: { brandId: null } })
    await db.productTagLink.deleteMany({ where: { productId: product } })
    await db.productAttributeAssignment.deleteMany({ where: { productId: product } })
  })

  const stored = async () => ({
    brand: (await db.product.findUniqueOrThrow({ where: { id: product }, select: { brandId: true } })).brandId,
    tags: (await db.productTagLink.findMany({ where: { productId: product } })).map((row) => row.tagId).sort(),
    values: (await db.productAttributeAssignment.findMany({ where: { productId: product } })).map((row) => row.valueId).sort(),
  })
  const entries = () => db.activityLog.count({ where: { entityId: product, userId: state.userId } })
  const value = (id: string) => [{ attributeId: colour.id, valueId: id }]
  const NOTHING = { brand: null, tags: [], values: [] }

  await t.test('rights, the switch and the taxonomy mastered by WooCommerce write nothing', async () => {
    const all = () => [actions.setProductBrand(product, one, null), actions.setProductTags(product, [red], []), actions.setProductAttributes(product, value(first!.id), [{ attributeId: colour.id }])]
    state.role = 'VIEWER' as Role
    for (const call of [actions.setProductBrand(product, one, null), actions.getProductTaxonomy(product)]) await assert.rejects(call, /Forbidden/)
    state.role = 'ADMIN'
    await set('product_editor_enabled', 'false')
    for (const result of await Promise.all(all())) refused(result, 'not_found')
    await set('product_editor_enabled', 'true')
    await masters(PRODUCT_MASTER_GROUPS.filter((group) => group !== 'taxonomy'))
    for (const result of await Promise.all(all())) refused(result, 'not_master')
    assert.deepEqual(await stored(), NOTHING)
  })

  await t.test('what another person has set since the screen was read is not written over', async () => {
    const before = await entries()
    ok(await actions.setProductBrand(product, one, null))
    ok(await actions.setProductTags(product, [red], []))
    ok(await actions.setProductAttributes(product, value(first!.id), [{ attributeId: colour.id }]))
    assert.deepEqual(await stored(), { brand: one, tags: [red], values: [first!.id] })
    assert.equal(await entries(), before + 3)
    // A second person whose screen still shows nothing.
    refused(await actions.setProductBrand(product, two, null), 'conflict')
    refused(await actions.setProductTags(product, [blue], []), 'conflict')
    refused(await actions.setProductAttributes(product, value(second!.id), [{ attributeId: colour.id }]), 'conflict')
    assert.deepEqual(await stored(), { brand: one, tags: [red], values: [first!.id] })
    assert.equal(await entries(), before + 3)
    // With what is stored they go through; the same again writes nothing and is no conflict, whatever the screen showed.
    ok(await actions.setProductBrand(product, two, one))
    ok(await actions.setProductTags(product, [blue], [red]))
    ok(await actions.setProductAttributes(product, value(second!.id), value(first!.id)))
    ok(await actions.setProductBrand(product, two, null))
    ok(await actions.setProductTags(product, [blue], []))
    ok(await actions.setProductAttributes(product, value(second!.id), [{ attributeId: colour.id }]))
    assert.equal(await entries(), before + 6)
    ok(await actions.setProductAttributes(product, [{ attributeId: colour.id }], value(second!.id)))
    assert.deepEqual((await stored()).values, [])
  })

  await t.test('the tab reads the product’s brand, tags and attributes with what there is to choose from', async () => {
    ok(await actions.setProductBrand(product, one, null))
    ok(await actions.setProductTags(product, [blue], []))
    ok(await actions.setProductAttributes(product, value(first!.id), [{ attributeId: colour.id }]))
    const result = await actions.getProductTaxonomy(product)
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.value.brandId, one)
    assert.deepEqual(result.value.tagIds, [blue])
    assert.ok(result.value.brands.some((row) => row.id === two) && result.value.tags.some((row) => row.id === red))
    assert.deepEqual(result.value.held, [{ attributeId: colour.id, valueId: first!.id }])
    assert.equal(result.value.variant, false)
    assert.deepEqual(result.value.attributes.find((row) => row.id === colour.id)?.values.map((row) => row.label), ['a', 'b'])
  })

  await t.test('shown in shop lists: rights, the switch, content mastered by WooCommerce, the entry, and the publication that carries it', async () => {
    const visible = async () => (await db.product.findUniqueOrThrow({ where: { id: product }, select: { catalogueVisible: true, updatedAt: true } }))
    const start = await visible()
    assert.equal(start.catalogueVisible, true)
    state.role = 'VIEWER' as Role
    await assert.rejects(master.setShownInShopLists(product, false), /Forbidden/)
    state.role = 'ADMIN'
    await set('product_editor_enabled', 'false')
    refused(await master.setShownInShopLists(product, false), 'not_found')
    await set('product_editor_enabled', 'true')
    await masters(PRODUCT_MASTER_GROUPS.filter((group) => group !== 'content'))
    refused(await master.setShownInShopLists(product, false), 'not_master')
    // The same value again is no change, and so no refusal.
    ok(await master.setShownInShopLists(product, true))
    assert.equal((await visible()).catalogueVisible, true)
    await masters(PRODUCT_MASTER_GROUPS)

    const before = await entries()
    const saved = await master.saveProductCopy({ productId: product, locale: 'en', expectedVersion: 0, fields: { name: `${RUN} listed`, slug: `${RUN}-listed`, shortDescription: null, description: '<p>A text.</p>', specs: [], seo: { titleOverride: null, description: null, shareImageMediaId: null, noindex: false, canonicalOverride: null, focusKeyphrase: null } } })
    ok(saved)
    ok(await master.approveCopy({ productId: product, locale: 'en', expectedVersion: (saved as { ok: true; value: { version: number } }).value.version }))
    const publish = async () => {
      const plans = await master.getPublicationPlan([product])
      assert.equal(plans.ok, true)
      if (!plans.ok) return
      ok(await master.publishProductAction([product], Object.fromEntries(plans.value.map((plan) => [plan.productId, plan.token]))))
    }
    await publish()
    assert.deepEqual(await shopStatuses([product]), { [product]: 'published' })

    const written = await entries()
    ok(await master.setShownInShopLists(product, false))
    const after = await visible()
    assert.equal(after.catalogueVisible, false)
    // Past Prisma, as the other facts of the page: the product's own change stamp does not move.
    assert.equal(after.updatedAt.getTime(), start.updatedAt.getTime())
    assert.equal(await entries(), written + 1)
    assert.equal(await db.activityLog.count({ where: { entityId: product, action: 'shop_lists_changed' } }), 1)
    ok(await master.setShownInShopLists(product, false))
    assert.equal(await entries(), written + 1)
    assert.ok(written > before)

    const plans = await master.getPublicationPlan([product])
    assert.equal(plans.ok && plans.value[0]!.product, true)
    assert.deepEqual(await shopStatuses([product]), { [product]: 'changes_waiting' })
    await publish()
    assert.deepEqual(await shopStatuses([product]), { [product]: 'published_unlisted' })
  })

  await t.test('a "loaded" state of the wrong shape is a refusal, not an exception', async () => {
    for (const bad of ['x', [null], [{}], 5, { a: 1 }]) {
      refused(await actions.setProductTags(product, [red], bad as never), 'invalid')
      refused(await actions.setProductAttributes(product, value(first!.id), bad as never), 'invalid')
    }
    for (const bad of ['x', { categoryIds: 'x' }, { categoryIds: {} }]) refused(await actions.setProductCategories(product, [], null, bad as never), 'invalid')
    assert.deepEqual(await stored(), NOTHING)
  })

  await t.test('the editor reads each variant with its own VAT basis, and each picture with its public address where there is one', async () => {
    const child = (await db.product.create({ data: { sku: `${RUN}-v`, name: 'Variant', type: 'VARIANT', parentId: product, salesPriceTaxInclusive: true }, select: { id: true } })).id
    await db.product.update({ where: { id: product }, data: { salesPriceTaxInclusive: false } })
    const media = (await db.productMedia.create({ data: { productId: product, kind: 'image', position: 0, storageKey: `p/${product}/abc/a-name_01.webp`, mime: 'image/webp', bytes: 10, width: 700, height: 700, bytesSha256: 'a'.repeat(64), alt: {}, title: {} }, select: { id: true } })).id
    const before = process.env.PRODUCT_MEDIA_PUBLIC_BASE_URL
    const read = async () => {
      const result = await master.getProductEditor(product)
      assert.equal(result.ok, true)
      return (result as Extract<typeof result, { ok: true }>).value
    }
    try {
      process.env.PRODUCT_MEDIA_PUBLIC_BASE_URL = 'https://media.example/files'
      const value = await read()
      assert.deepEqual(value.data.variants.map((variant) => variant.taxInclusive), [true])
      assert.equal(value.media.items[0]!.publicUrl, `https://media.example/files/p/${product}/abc/a-name_01-640.webp`)
      // Which descriptions show the picture, in a working copy or on the published page: what "Delete picture" warns of.
      assert.deepEqual(value.media.items[0]!.textIn, [])
      const shown = `<p><img src="https://media.example/files/p/${product}/abc/a-name_01-640.webp" alt=""></p>`
      await db.productCopy.create({ data: { productId: product, locale: 'de', name: 'n', slug: `${RUN}-textin-de`, description: shown, specs: [], seo: {}, state: 'DRAFT', origin: 'person' } })
      assert.deepEqual((await read()).media.items[0]!.textIn, ['de'])
      await db.productCopy.deleteMany({ where: { productId: product, locale: 'de' } })
      // A text may only name an https picture: an address the cleaning would drop is none.
      for (const base of ['http://media.example', '']) {
        process.env.PRODUCT_MEDIA_PUBLIC_BASE_URL = base
        assert.equal((await read()).media.items[0]!.publicUrl, null)
      }
    } finally {
      if (before === undefined) delete process.env.PRODUCT_MEDIA_PUBLIC_BASE_URL
      else process.env.PRODUCT_MEDIA_PUBLIC_BASE_URL = before
      await db.productMedia.deleteMany({ where: { id: media } })
      await db.product.deleteMany({ where: { id: child } })
    }
  })
})
