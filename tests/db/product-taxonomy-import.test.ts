import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

import { PRODUCT_MASTER_GROUPS, type ProductMasterGroup } from '@/lib/domain/product-master/groups'

/**
 * THE IMPORT'S WAY INTO THE TAXONOMY AND THE TERM LINKS against a real database (lib/domain/product-master/import/). GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/product-taxonomy-import.test.ts would have been skipped')
}

async function setup() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  return {
    db,
    ...(await import('@/lib/domain/product-master/taxonomy/brands')),
    ...(await import('@/lib/domain/product-master/taxonomy/attributes')),
    ...(await import('@/lib/domain/product-master/import/taxonomy')),
    ...(await import('@/lib/domain/product-master/import/term-links')),
  }
}

type Result<T> = { ok: true; value: T } | { ok: false; code: string; message: string }
function ok<T>(result: Result<T>): T {
  assert.equal(result.ok, true, result.ok ? '' : `${result.code}: ${result.message}`)
  return (result as { ok: true; value: T }).value
}
function refused<T>(result: Result<T>, code: string): string {
  assert.equal(result.ok, false, 'expected a refusal')
  const failure = result as { ok: false; code: string; message: string }
  assert.equal(failure.code, code, failure.message)
  return failure.message
}

test('the import of the taxonomy', { skip }, async (t) => {
  const s = await setup()
  const { db } = s
  const RUN = `imp-${process.pid}-${randomUUID().slice(0, 8)}`.toLowerCase()
  const shop = `shop-${RUN}`
  const ids = { products: [] as string[], categories: [] as string[] }
  const SETTING = 'product_master_groups'
  const previous = await db.setting.findUnique({ where: { key: SETTING } })
  const masters = async (ims: readonly ProductMasterGroup[]) => {
    const value = JSON.stringify(Object.fromEntries(ims.map((group) => [group, 'ims'])))
    await db.setting.upsert({ where: { key: SETTING }, create: { key: SETTING, value }, update: { value } })
  }
  t.after(async () => {
    await db.product.deleteMany({ where: { id: { in: ids.products }, parentId: { not: null } } })
    await db.product.deleteMany({ where: { id: { in: ids.products } } })
    await db.productAttribute.deleteMany({ where: { code: { startsWith: RUN } } })
    await db.productTag.deleteMany({ where: { name: { startsWith: RUN } } })
    await db.brand.deleteMany({ where: { name: { startsWith: RUN } } })
    await db.productCategory.deleteMany({ where: { id: { in: ids.categories } } })
    await db.shoppingTermLink.deleteMany({ where: { connector: shop } })
    await db.setting.deleteMany({ where: { key: SETTING } })
    if (previous) await db.setting.create({ data: { key: previous.key, value: previous.value } })
  })
  // Every group mastered by WooCommerce, which is how an import runs.
  t.beforeEach(() => masters([]))

  let serial = 0
  const product = async (data: { type?: 'SIMPLE' | 'VARIABLE' | 'VARIANT'; parentId?: string; categoryId?: string } = {}) => {
    serial += 1
    const created = await db.product.create({ data: { sku: `${RUN}-${serial}`, name: `${RUN} ${serial}`, ...data }, select: { id: true } })
    ids.products.push(created.id)
    return created.id
  }
  const category = async (label: string) => {
    const created = await db.productCategory.create({ data: { name: label, nameNormalized: `${RUN}-${label}`.toLowerCase() }, select: { id: true } })
    ids.categories.push(created.id)
    return created.id
  }
  const terms = (...pairs: [('en' | 'de' | 'fr' | 'es'), string][]) => pairs.map(([locale, id]) => ({ locale, externalTermId: `${RUN}-${id}` }))
  const linksTo = async (imsId: string) => (await db.shoppingTermLink.findMany({ where: { connector: shop, imsId }, orderBy: { externalTermId: 'asc' } })).map((row) => `${row.kind} ${row.locale} ${row.externalTermId.replace(`${RUN}-`, '')}`)
  const seo = { titleOverride: null, description: null, noindex: false, canonicalOverride: null, focusKeyphrase: null }
  const textIn = (slug: string, name?: string) => ({ ...(name ? { name } : {}), slug: `${RUN}-${slug}`, description: null, seo })

  await t.test('a brand is created and linked while WooCommerce is master, and a repeat writes nothing', async () => {
    const input = { connector: shop, terms: terms(['en', 'b1'], ['de', 'b1de']), name: `${RUN} Acme`, copy: { en: textIn('acme'), de: textIn('acme-de') } }
    refused(await s.saveBrand({ name: input.name }, undefined as never), 'not_master')
    const first = ok(await s.importBrand(input))
    assert.deepEqual(first.kept, [])
    assert.deepEqual(await linksTo(first.id), ['brand en b1', 'brand de b1de'])
    const stamps = async () => JSON.stringify([await db.brand.findUnique({ where: { id: first.id } }), await db.shoppingTermLink.findMany({ where: { connector: shop }, orderBy: { id: 'asc' } })])
    const before = await stamps()
    assert.equal(ok(await s.importBrand(input)).id, first.id)
    assert.equal(await stamps(), before, 'a second run writes nothing')
    // A rename in the shop is found by the link.
    assert.equal(ok(await s.importBrand({ ...input, name: `${RUN} Acme Ltd` })).id, first.id)
    assert.equal((await db.brand.findUniqueOrThrow({ where: { id: first.id } })).name, `${RUN} Acme Ltd`)
  })

  await t.test('two terms of one language under one name: the second is refused and overwrites nothing', async () => {
    const input = { connector: shop, terms: terms(['en', 't1']), name: `${RUN} Printer`, copy: { en: textIn('printer') } }
    const first = ok(await s.importTag(input))
    refused(await s.importTag({ ...input, terms: terms(['en', 't2']), copy: { en: textIn('printer-2') } }), 'name_taken')
    assert.equal(((await db.productTag.findUniqueOrThrow({ where: { id: first.id } })).copy as { en: { slug: string } }).en.slug, `${RUN}-printer`)
    assert.deepEqual(await linksTo(first.id), ['tag en t1'])
  })

  await t.test('what the IMS masters is kept, the rest is written, and a save of nothing else is refused', async () => {
    const input = { connector: shop, terms: terms(['en', 'b2']), name: `${RUN} Borealis`, copy: { en: textIn('borealis'), de: textIn('borealis-de') } }
    const { id } = ok(await s.importBrand(input))
    const stored = () => db.brand.findUniqueOrThrow({ where: { id } })
    await masters(['translations'])
    const mixed = ok(await s.importBrand({ ...input, name: `${RUN} Borealis Two`, copy: { en: textIn('borealis'), de: textIn('borealis-neu') } }))
    assert.deepEqual(mixed.kept, ['de'])
    assert.equal((await stored()).name, `${RUN} Borealis Two`)
    assert.equal(((await stored()).copy as { de: { slug: string } }).de.slug, `${RUN}-borealis-de`)
    refused(await s.importBrand({ ...input, name: `${RUN} Borealis Two`, copy: { de: textIn('borealis-neu') } }), 'ims_master')

    await masters(['taxonomy'])
    refused(await s.importBrand({ ...input, name: `${RUN} Borealis Three` }), 'ims_master')
    refused(await s.importBrand({ connector: shop, terms: terms(['en', 'b3']), name: `${RUN} New` }), 'ims_master')
    assert.equal(await db.brand.count({ where: { name: `${RUN} New` } }), 0)
  })

  await t.test('an attribute keeps what WooCommerce does not know, and a value keeps its colour', async () => {
    const attribute = { code: `${RUN}-colour`, label: { en: 'Colour' }, type: 'list' as const, usedForVariations: true, filterable: false, swatchKind: 'none' as const, unit: null, position: 0 }
    const { id } = ok(await s.importAttribute({ connector: shop, taxonomy: `${RUN}-pa_colour`, attribute }))
    assert.deepEqual(await linksTo(id), ['attribute en pa_colour'])
    await db.productAttribute.update({ where: { id }, data: { filterable: true, swatchKind: 'colour', label: { en: 'Colour', de: 'Farbe' } } })
    ok(await s.importAttribute({ connector: shop, taxonomy: `${RUN}-pa_colour`, attribute: { ...attribute, label: { en: 'Color' } } }))
    const stored = await db.productAttribute.findUniqueOrThrow({ where: { id } })
    assert.deepEqual([stored.filterable, stored.swatchKind, stored.label], [true, 'colour', { en: 'Color', de: 'Farbe' }])

    const value = { attributeId: id, code: `${RUN}-red`, label: { en: 'Red' }, swatchHex: '#ff0000', position: 1 }
    const red = ok(await s.importAttributeValue({ connector: shop, terms: terms(['en', 'v1']), value }))
    ok(await s.importAttributeValue({ connector: shop, terms: terms(['en', 'v1']), value: { ...value, swatchHex: null } }))
    assert.equal((await db.productAttributeValue.findUniqueOrThrow({ where: { id: red.id } })).swatchHex, '#ff0000')
    await masters(['taxonomy'])
    refused(await s.importAttributeValue({ connector: shop, terms: terms(['en', 'v1']), value: { ...value, position: 9 } }), 'ims_master')
    assert.equal((await db.productAttributeValue.findUniqueOrThrow({ where: { id: red.id } })).position, 1)
  })

  await t.test('a category text is written through the same door and links the term', async () => {
    const categoryId = await category('Kits')
    const text = { connector: shop, externalTermId: `${RUN}-c1`, categoryId, locale: 'de' as const, name: 'Bausatz', slug: `${RUN}-bausatz`, description: null }
    ok(await s.importCategoryText(text))
    ok(await s.importCategoryText(text))
    assert.deepEqual(await linksTo(categoryId), ['category de c1'])
    await masters(['translations'])
    refused(await s.importCategoryText({ ...text, name: 'Set' }), 'ims_master')
    ok(await s.importCategoryText(text))
  })

  await t.test('what a product holds is written, refused only where an IMS-mastered product would change, and keeps the variation guard', async () => {
    const [first, second] = [await category('A'), await category('B')]
    const brand = ok(await s.importBrand({ connector: shop, terms: terms(['en', 'b4']), name: `${RUN} Cinder` })).id
    const tag = ok(await s.importTag({ connector: shop, terms: terms(['en', 't3']), name: `${RUN} Spare` })).id
    const axis = ok(await s.importAttribute({ connector: shop, taxonomy: `${RUN}-pa_size`, attribute: { code: `${RUN}-size`, label: { en: 'Size' }, type: 'list', usedForVariations: true, filterable: true, swatchKind: 'none', unit: null, position: 1 } })).id
    const value = ok(await s.importAttributeValue({ connector: shop, terms: terms(['en', 'v2']), value: { attributeId: axis, code: `${RUN}-small`, label: { en: 'Small' } } })).id
    const parent = await product({ type: 'VARIABLE' })
    const variant = await product({ type: 'VARIANT', parentId: parent })
    const write = async () => [
      await s.importProductBrand({ productId: parent, brandId: brand }),
      await s.importProductTags({ productId: parent, tagIds: [tag] }),
      await s.importProductCategories({ productId: parent, categoryIds: [first, second], primaryCategoryId: second }),
      await s.importProductAttributes({ productId: parent, assignments: [{ attributeId: axis, valueId: value }] }),
    ]
    refused(await s.importProductAttributes({ productId: variant, assignments: [{ attributeId: axis, valueId: value }] }), 'variation_guard')
    for (const result of await write()) ok(result)
    ok(await s.importProductAttributes({ productId: variant, assignments: [{ attributeId: axis, valueId: value }] }))
    refused(await s.importProductAttributes({ productId: parent, assignments: [{ attributeId: axis }] }), 'variation_guard')
    const read = () => db.product.findUniqueOrThrow({ where: { id: parent }, select: { brandId: true, categoryId: true, updatedAt: true, categoryLinks: { select: { categoryId: true } }, tagLinks: { select: { tagId: true } } } })
    const written = await read()
    assert.deepEqual([written.brandId, written.categoryId, written.categoryLinks.length, written.tagLinks.length], [brand, second, 2, 1])

    // No category found: the product in categories is left as it is.
    ok(await s.importProductCategories({ productId: parent, categoryIds: [], primaryCategoryId: null }))
    assert.deepEqual(await read(), written)

    await masters(['taxonomy'])
    for (const result of await write()) ok(result)
    refused(await s.importProductBrand({ productId: parent, brandId: null }), 'ims_master')
    refused(await s.importProductTags({ productId: parent, tagIds: [] }), 'ims_master')
    refused(await s.importProductCategories({ productId: parent, categoryIds: [first], primaryCategoryId: first }), 'ims_master')
    refused(await s.importProductAttributes({ productId: variant, assignments: [{ attributeId: axis }] }), 'variation_guard')
    assert.deepEqual(await read(), written)
  })

  await t.test('a link goes with its row, however the row is deleted', async () => {
    const brand = ok(await s.importBrand({ connector: shop, terms: terms(['en', 'x-brand']), name: `${RUN} Gone` })).id
    const tag = ok(await s.importTag({ connector: shop, terms: terms(['en', 'x-tag']), name: `${RUN} Gone` })).id
    const attribute = ok(await s.importAttribute({ connector: shop, taxonomy: `${RUN}-pa_gone`, attribute: { code: `${RUN}-gone`, label: { en: 'Gone' }, type: 'list', usedForVariations: false, filterable: false, swatchKind: 'none', unit: null, position: 0 } })).id
    const value = ok(await s.importAttributeValue({ connector: shop, terms: terms(['en', 'x-value']), value: { attributeId: attribute, code: 'x', label: { en: 'X' } } })).id
    const categoryId = await category('Gone')
    ok(await s.linkTerm({ connector: shop, kind: 'category', locale: 'en', externalTermId: `${RUN}-x-category`, imsId: categoryId }))
    const count = () => db.shoppingTermLink.count({ where: { connector: shop, imsId: { in: [brand, tag, attribute, value, categoryId] } } })
    assert.equal(await count(), 5, 'PRECONDITION: all five are linked')
    await db.brand.delete({ where: { id: brand } })
    await db.productTag.delete({ where: { id: tag } })
    await db.productCategory.delete({ where: { id: categoryId } })
    assert.equal(await count(), 2)
    // The value goes by the database's cascade from its attribute, and its link with it.
    await db.productAttribute.delete({ where: { id: attribute } })
    assert.equal(await count(), 0)
  })

  await t.test('a link is not made to nothing, does not move, and takes only the five kinds', async () => {
    const link = { connector: shop, kind: 'brand' as const, locale: 'en' as const, externalTermId: `${RUN}-l1`, imsId: 'no-such-brand' }
    refused(await s.linkTerm(link), 'not_found')
    const one = ok(await s.importBrand({ connector: shop, terms: terms(['en', 'l2']), name: `${RUN} One` })).id
    const two = ok(await s.importBrand({ connector: shop, terms: terms(['en', 'l3']), name: `${RUN} Two` })).id
    assert.deepEqual(ok(await s.linkTerm({ ...link, imsId: one })), { written: true })
    assert.deepEqual(ok(await s.linkTerm({ ...link, imsId: one })), { written: false })
    refused(await s.linkTerm({ ...link, imsId: two }), 'conflict')
    refused(await s.importBrand({ connector: shop, terms: terms(['en', 'l2'], ['de', 'l3']), name: `${RUN} One` }), 'conflict')
    await assert.rejects(db.shoppingTermLink.create({ data: { connector: shop, kind: 'colour', locale: 'en', externalTermId: `${RUN}-l9`, imsId: one } }), /kind_check/)
    assert.deepEqual([...(await s.readTermLinks(shop, 'brand', [`${RUN}-l1`, `${RUN}-nothing`])).entries()], [[`${RUN}-l1`, { imsId: one, locale: 'en' }]])
  })
})
