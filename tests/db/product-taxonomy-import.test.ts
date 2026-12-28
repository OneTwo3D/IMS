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
    ...(await import('@/lib/domain/product-master/taxonomy/tags')),
    ...(await import('@/lib/domain/product-master/taxonomy/categories')),
    ...(await import('@/lib/domain/product-master/taxonomy/attributes')),
    ...(await import('@/lib/domain/product-master/import/taxonomy')),
    ...(await import('@/lib/domain/product-master/import/term-links')),
    ...(await import('@/lib/domain/product-master/import/door')),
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
    // Again, and with nothing but the kept part: the same answer, with the id.
    assert.deepEqual(ok(await s.importBrand({ ...input, name: `${RUN} Borealis Two`, copy: { de: textIn('borealis-neu') } })), { id, kept: ['de'] })
    // A row that is there is linked even when nothing of it is written.
    await db.shoppingTermLink.deleteMany({ where: { connector: shop, imsId: id } })
    assert.deepEqual(ok(await s.importBrand({ ...input, name: `${RUN} Borealis Two`, copy: { de: textIn('borealis-neu') } })), { id, kept: ['de'] })
    assert.deepEqual(await linksTo(id), ['brand en b2'])

    await masters(['taxonomy'])
    assert.deepEqual(ok(await s.importBrand({ ...input, name: `${RUN} Borealis Three`, copy: {} })), { id, kept: ['name'] })
    assert.equal((await stored()).name, `${RUN} Borealis Two`)
    refused(await s.importBrand({ connector: shop, terms: terms(['en', 'b3']), name: `${RUN} New` }), 'ims_master')
    assert.equal(await db.brand.count({ where: { name: `${RUN} New` } }), 0)
  })

  await t.test('an attribute keeps what WooCommerce does not know, and a value keeps its colour', async () => {
    const attribute = { label: { en: `${RUN} Colour` }, type: 'list' as const, usedForVariations: true, filterable: false, swatchKind: 'none' as const, unit: null, position: 0 }
    const { id } = ok(await s.importAttribute({ connector: shop, taxonomy: `${RUN}-pa_colour`, attribute }))
    assert.deepEqual(await linksTo(id), ['attribute en pa_colour'])
    await db.productAttribute.update({ where: { id }, data: { filterable: true, swatchKind: 'colour', label: { en: `${RUN} Colour`, de: 'Farbe' } } })
    ok(await s.importAttribute({ connector: shop, taxonomy: `${RUN}-pa_colour`, attribute: { ...attribute, label: { en: `${RUN} Color` } } }))
    const stored = await db.productAttribute.findUniqueOrThrow({ where: { id } })
    assert.deepEqual([stored.code, stored.filterable, stored.swatchKind, stored.label], [`${RUN}-colour`, true, 'colour', { en: `${RUN} Color`, de: 'Farbe' }])

    const value = { attributeId: id, label: { en: 'Red' }, swatchHex: '#ff0000', position: 1 }
    const red = ok(await s.importAttributeValue({ connector: shop, terms: terms(['en', 'v1']), value }))
    ok(await s.importAttributeValue({ connector: shop, terms: terms(['en', 'v1']), value: { ...value, swatchHex: null } }))
    assert.equal((await db.productAttributeValue.findUniqueOrThrow({ where: { id: red.id } })).swatchHex, '#ff0000')
    await masters(['taxonomy'])
    assert.deepEqual(ok(await s.importAttributeValue({ connector: shop, terms: terms(['en', 'v1']), value: { ...value, position: 9 } })), { id: red.id, kept: ['settings'] })
    assert.equal((await db.productAttributeValue.findUniqueOrThrow({ where: { id: red.id } })).position, 1)
  })

  await t.test('a category text is written through the same door and links the term', async () => {
    const categoryId = await category('Kits')
    const text = { connector: shop, externalTermId: `${RUN}-c1`, categoryId, locale: 'de' as const, name: 'Bausatz', slug: `${RUN}-bausatz`, description: null }
    ok(await s.importCategoryText(text))
    ok(await s.importCategoryText(text))
    assert.deepEqual(await linksTo(categoryId), ['category de c1'])
    await masters(['translations'])
    await db.shoppingTermLink.deleteMany({ where: { connector: shop, imsId: categoryId } })
    assert.deepEqual(ok(await s.importCategoryText({ ...text, name: 'Set' })), { kept: ['de'] })
    assert.equal((await db.productCategoryCopy.findFirstOrThrow({ where: { categoryId, locale: 'de' } })).name, 'Bausatz')
    assert.deepEqual(await linksTo(categoryId), ['category de c1'])
    assert.deepEqual(ok(await s.importCategoryText(text)), { kept: [] })
  })

  await t.test('a category term that is linked elsewhere writes no text, in the wrong category or any other', async () => {
    const [mine, other] = [await category('Linked'), await category('Other')]
    const text = { connector: shop, externalTermId: `${RUN}-c2`, categoryId: mine, locale: 'en' as const, name: 'Linked', slug: `${RUN}-linked`, description: null }
    ok(await s.importCategoryText(text))
    refused(await s.importCategoryText({ ...text, categoryId: other, name: 'Wrong', slug: `${RUN}-wrong` }), 'conflict')
    assert.equal(await db.productCategoryCopy.count({ where: { categoryId: other } }), 0)
    assert.deepEqual(await linksTo(other), [])
    // A text that is refused links nothing.
    refused(await s.importCategoryText({ ...text, externalTermId: `${RUN}-c3`, categoryId: other }), 'slug_taken')
    assert.deepEqual(await linksTo(other), [])
  })

  await t.test('search fields the import does not give stay', async () => {
    const kept = { ...seo, description: 'by hand' }
    const input = { connector: shop, terms: terms(['en', 'b5']), name: `${RUN} Seo` }
    const { id } = ok(await s.importBrand({ ...input, copy: { en: { ...textIn('seo'), seo: kept } } }))
    ok(await s.importBrand({ ...input, copy: { en: { slug: `${RUN}-seo-2`, description: null } } }))
    assert.deepEqual(((await db.brand.findUniqueOrThrow({ where: { id } })).copy as { en: unknown }).en, { slug: `${RUN}-seo-2`, description: null, seo: kept })
    const categoryId = await category('Seo')
    const text = { connector: shop, externalTermId: `${RUN}-c4`, categoryId, locale: 'en' as const, name: 'S', slug: `${RUN}-cat-seo`, description: null }
    ok(await s.importCategoryText({ ...text, seo: kept }))
    ok(await s.importCategoryText({ ...text, name: 'T' }))
    assert.deepEqual((await db.productCategoryCopy.findFirstOrThrow({ where: { categoryId } })).seo, kept)
  })

  await t.test('rows found by code are not renamed: another English label is refused, and what a product names itself changes none that is there', async () => {
    const attribute = { label: { en: `${RUN} Material` }, type: 'list' as const, usedForVariations: false, filterable: false, swatchKind: 'none' as const, unit: null, position: 2 }
    const { id } = ok(await s.importAttribute({ connector: shop, taxonomy: null, attribute }))
    const stored = () => db.productAttribute.findUniqueOrThrow({ where: { id } })
    const made = await stored()
    // No label in any language, type or position: what differs is only named.
    const again = { ...attribute, label: { en: ` ${RUN} MATERIAL `, de: 'Werkstoff' }, usedForVariations: true, position: 7 }
    assert.deepEqual(ok(await s.importAttribute({ connector: shop, taxonomy: null, attribute: again })), { id, kept: ['en', 'de', 'settings'] })
    assert.deepEqual(await stored(), made, 'nothing of it was written')
    assert.deepEqual(ok(await s.importAttribute({ connector: shop, taxonomy: null, attribute })), { id, kept: [] }, 'and nothing is named where nothing differs')
    const other = refused(await s.importAttribute({ connector: shop, taxonomy: null, attribute: { ...attribute, label: { en: `${RUN} Material!` } } }), 'name_taken')
    assert.ok(other.includes(`${RUN} Material!`), other)
    refused(await s.importAttribute({ connector: shop, taxonomy: `${RUN}-pa_material`, attribute: { ...attribute, label: { en: `${RUN} Material!` } } }), 'name_taken')

    // Two products whose own values come to one code.
    const value = { attributeId: id, label: { en: 'PLA matte' }, position: 0 }
    const first = ok(await s.importAttributeValue({ connector: shop, terms: [], value }))
    const read = () => db.productAttributeValue.findUniqueOrThrow({ where: { id: first.id } })
    const before = await read()
    refused(await s.importAttributeValue({ connector: shop, terms: [], value: { ...value, label: { en: 'PLA-matte' }, position: 3 } }), 'name_taken')
    assert.deepEqual(ok(await s.importAttributeValue({ connector: shop, terms: [], value: { ...value, label: { en: 'pla MATTE', de: 'Matt' }, swatchHex: '#000000', position: 3 } })), { id: first.id, kept: ['en', 'de', 'settings'] })
    assert.deepEqual(await read(), before, 'nothing of it was written')
  })

  await t.test('a term and an old option come to one code, made from the name and never from the shop\'s slug', async () => {
    const attributeId = ok(await s.importAttribute({ connector: shop, taxonomy: `${RUN}-pa_plus`, attribute: { label: { en: `${RUN} Plus` }, type: 'list', usedForVariations: false, filterable: false, swatchKind: 'none', unit: null, position: 0 } })).id
    // The shop's slug of "PLA+" is `pla`; an entry that was handed it must not use it.
    const fromShop = { attributeId, code: 'pla', label: { en: 'PLA+' } }
    const term = ok(await s.importAttributeValue({ connector: shop, terms: terms(['en', 'plus']), value: fromShop }))
    assert.equal(ok(await s.importAttributeValue({ connector: shop, terms: [], value: { attributeId, label: { en: 'PLA+' } } })).id, term.id)
    const plain = ok(await s.importAttributeValue({ connector: shop, terms: [], value: { attributeId, label: { en: 'PLA' } } }))
    assert.notEqual(plain.id, term.id)
    assert.deepEqual((await db.productAttributeValue.findMany({ where: { attributeId }, orderBy: { code: 'asc' } })).map((row) => row.code), ['pla', 'pla-plus'])
  })

  await t.test('a part that is not written refuses nothing: a name or a code that the IMS keeps', async () => {
    ok(await s.importBrand({ connector: shop, terms: terms(['en', 'k1']), name: `${RUN} Kept One` }))
    const two = ok(await s.importBrand({ connector: shop, terms: terms(['en', 'k2']), name: `${RUN} Kept Two` })).id
    const attributeId = ok(await s.importAttribute({ connector: shop, taxonomy: `${RUN}-pa_held`, attribute: { label: { en: `${RUN} Held` }, type: 'list', usedForVariations: false, filterable: false, swatchKind: 'none', unit: null, position: 0 } })).id
    const value = { attributeId, label: { en: 'Old' }, swatchHex: null, position: 0 }
    const valueId = ok(await s.importAttributeValue({ connector: shop, terms: terms(['en', 'held']), value })).id
    ok(await s.importProductAttributes({ productId: await product(), assignments: [{ attributeId, valueId }] }))
    await masters(['taxonomy'])
    assert.deepEqual(ok(await s.importBrand({ connector: shop, terms: terms(['en', 'k2']), name: `${RUN} Kept One` })), { id: two, kept: ['name'] })
    assert.deepEqual(ok(await s.saveAttributeValue({ ...value, id: valueId, code: 'other' }, undefined, s.IMPORT_DOOR)), { id: valueId, kept: ['settings'] })
    assert.equal((await db.productAttributeValue.findUniqueOrThrow({ where: { id: valueId } })).code, 'old')
  })

  await t.test('only the mark itself opens the import door', async () => {
    refused(await s.saveBrand({ name: `${RUN} Forged` }, 'x', 'import' as never), 'not_master')
    refused(await s.saveBrand({ name: `${RUN} Forged` }, 'x', Symbol('product import') as never), 'not_master')
    assert.equal(await db.brand.count({ where: { name: `${RUN} Forged` } }), 0)
  })

  await t.test('a save waits for a switch of the map under way and judges by the stored map', async () => {
    const { id } = ok(await s.importBrand({ connector: shop, terms: terms(['en', 'b6']), name: `${RUN} Held` }))
    let pending: ReturnType<typeof s.importBrand> | undefined
    await db.$transaction(async (tx) => {
      await tx.setting.update({ where: { key: SETTING }, data: { value: '{"taxonomy":"ims"}' } })
      pending = s.importBrand({ connector: shop, terms: terms(['en', 'b6']), name: `${RUN} Held Two` })
      await new Promise((resolve) => setTimeout(resolve, 500))
    })
    assert.deepEqual(ok(await pending!), { id, kept: ['name'] })
    assert.equal((await db.brand.findUniqueOrThrow({ where: { id } })).name, `${RUN} Held`)
  })

  await t.test('links of terms that a complete list no longer has are removed, and nothing for a list that is short', async () => {
    const own = `${shop}-gone`
    const brandId = ok(await s.importBrand({ connector: shop, terms: terms(['en', 'b7']), name: `${RUN} Listed` })).id
    for (const externalTermId of ['1', '2', '3']) ok(await s.linkTerm({ connector: own, kind: 'brand', locale: 'en', externalTermId, imsId: brandId }))
    const left = async () => (await db.shoppingTermLink.findMany({ where: { connector: own }, orderBy: { externalTermId: 'asc' } })).map((row) => row.externalTermId)
    const gone = { connector: own, kinds: ['brand' as const, 'tag' as const] }
    refused(await s.removeLinksOfGoneTerms({ ...gone, externalTermIds: ['1'], total: 2 }), 'conflict')
    refused(await s.removeLinksOfGoneTerms({ ...gone, externalTermIds: ['1', '1'], total: 2 }), 'conflict')
    refused(await s.removeLinksOfGoneTerms({ ...gone, externalTermIds: [], total: 0 }), 'conflict')
    ok(await s.linkTerm({ connector: own, kind: 'brand', locale: 'en', externalTermId: '2', imsId: brandId }))
    refused(await s.removeLinksOfGoneTerms({ connector: own, kinds: ['brand', 'attribute' as never], externalTermIds: ['1'], total: 1 }), 'invalid')
    assert.deepEqual(await left(), ['1', '2', '3'])
    assert.deepEqual(ok(await s.removeLinksOfGoneTerms({ ...gone, externalTermIds: ['1', '3'], total: 2 })), { removed: 1 })
    assert.deepEqual(await left(), ['1', '3'])
    await db.shoppingTermLink.deleteMany({ where: { connector: own } })
  })

  await t.test('what a product holds is written, refused only where an IMS-mastered product would change, and keeps the variation guard', async () => {
    const [first, second] = [await category('A'), await category('B')]
    const brand = ok(await s.importBrand({ connector: shop, terms: terms(['en', 'b4']), name: `${RUN} Cinder` })).id
    const tag = ok(await s.importTag({ connector: shop, terms: terms(['en', 't3']), name: `${RUN} Spare` })).id
    const axis = ok(await s.importAttribute({ connector: shop, taxonomy: `${RUN}-pa_size`, attribute: { label: { en: `${RUN} Size` }, type: 'list', usedForVariations: true, filterable: true, swatchKind: 'none', unit: null, position: 1 } })).id
    const value = ok(await s.importAttributeValue({ connector: shop, terms: terms(['en', 'v2']), value: { attributeId: axis, label: { en: 'Small' } } })).id
    const parent = await product({ type: 'VARIABLE' })
    const variant = await product({ type: 'VARIANT', parentId: parent })
    const write = async () => [
      await s.importProductBrand({ productId: parent, brandId: brand }),
      await s.importProductTags({ productId: parent, tagIds: [tag] }),
      await s.importProductCategories({ productId: parent, categoryIds: [first, second], primaryCategoryId: second }),
      await s.importProductAttributes({ productId: parent, assignments: [{ attributeId: axis, valueId: value }] }),
    ]
    refused(await s.importProductAttributes({ productId: variant, assignments: [{ attributeId: axis, valueId: value }] }), 'variation_guard')
    for (const result of await write()) assert.deepEqual(ok(result), { kept: [] })
    ok(await s.importProductAttributes({ productId: variant, assignments: [{ attributeId: axis, valueId: value }] }))
    refused(await s.importProductAttributes({ productId: parent, assignments: [{ attributeId: axis }] }), 'variation_guard')
    const read = () => db.product.findUniqueOrThrow({ where: { id: parent }, select: { brandId: true, categoryId: true, updatedAt: true, categoryLinks: { select: { categoryId: true } }, tagLinks: { select: { tagId: true } } } })
    const written = await read()
    assert.deepEqual([written.brandId, written.categoryId, written.categoryLinks.length, written.tagLinks.length], [brand, second, 2, 1])

    // No category found: the product in categories is left as it is, and the answer says so.
    assert.deepEqual(ok(await s.importProductCategories({ productId: parent, categoryIds: [], primaryCategoryId: null })), { kept: ['categories'] })
    assert.deepEqual(await read(), written)
    // So is a product that has a category and no links.
    const unlinked = await product({ categoryId: first })
    assert.deepEqual(ok(await s.importProductCategories({ productId: unlinked, categoryIds: [], primaryCategoryId: null })), { kept: ['categories'] })
    assert.equal((await db.product.findUniqueOrThrow({ where: { id: unlinked } })).categoryId, first)
    // A product in no category had nothing to keep.
    assert.deepEqual(ok(await s.importProductCategories({ productId: await product(), categoryIds: [], primaryCategoryId: null })), { kept: [] })

    await masters(['taxonomy'])
    for (const result of await write()) ok(result)
    refused(await s.importProductBrand({ productId: parent, brandId: null }), 'ims_master')
    refused(await s.importProductTags({ productId: parent, tagIds: [] }), 'ims_master')
    refused(await s.importProductCategories({ productId: parent, categoryIds: [first], primaryCategoryId: first }), 'ims_master')
    refused(await s.importProductAttributes({ productId: variant, assignments: [{ attributeId: axis }] }), 'variation_guard')
    assert.deepEqual(await read(), written)
  })

  await t.test('a person still saves with a user, the import without one', async () => {
    await masters(PRODUCT_MASTER_GROUPS)
    const productId = await product()
    refused(await s.setProductTags({ productId, tagIds: [], userId: undefined }), 'invalid')
    refused(await s.setProductCategories({ productId, categoryIds: [], primaryCategoryId: null, userId: undefined }), 'invalid')
  })

  await t.test('a link goes with its row, however the row is deleted', async () => {
    const brand = ok(await s.importBrand({ connector: shop, terms: terms(['en', 'x-brand']), name: `${RUN} Gone` })).id
    const tag = ok(await s.importTag({ connector: shop, terms: terms(['en', 'x-tag']), name: `${RUN} Gone` })).id
    const attribute = ok(await s.importAttribute({ connector: shop, taxonomy: `${RUN}-pa_gone`, attribute: { label: { en: `${RUN} Gone` }, type: 'list', usedForVariations: false, filterable: false, swatchKind: 'none', unit: null, position: 0 } })).id
    const value = ok(await s.importAttributeValue({ connector: shop, terms: terms(['en', 'x-value']), value: { attributeId: attribute, label: { en: 'X' } } })).id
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
