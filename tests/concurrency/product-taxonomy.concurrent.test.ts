import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * TAXONOMY UNDER CONCURRENCY: two saves of one name or slug give one a code, a thing that comes into use while it is deleted is not lost, and two saves of one product happen one after the
 * other. Gated behind RUN_DB_CONCURRENCY_TESTS=1.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'

test('product taxonomy under concurrency', { skip: !RUN }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  const brands = await import('@/lib/domain/product-master/taxonomy/brands')
  const tags = await import('@/lib/domain/product-master/taxonomy/tags')
  const categories = await import('@/lib/domain/product-master/taxonomy/categories')
  const attributes = await import('@/lib/domain/product-master/taxonomy/attributes')
  const tag = `taxc-${process.pid}-${randomUUID().slice(0, 8)}`.toLowerCase()
  const SETTING = 'product_master_groups'
  const previous = await db.setting.findUnique({ where: { key: SETTING } })
  const value = '{"taxonomy":"ims","translations":"ims"}'
  await db.setting.upsert({ where: { key: SETTING }, create: { key: SETTING, value }, update: { value } })
  const { id: user } = await db.user.create({ data: { email: `${tag}@example.test`, name: 'Taxonomy', passwordHash: 'x' }, select: { id: true } })
  t.after(async () => {
    await db.activityLog.deleteMany({ where: { userId: user } })
    await db.user.delete({ where: { id: user } })
    const mine = { startsWith: tag }
    await db.product.deleteMany({ where: { sku: mine, parentId: { not: null } } })
    await db.product.deleteMany({ where: { sku: mine } })
    await db.productAttribute.deleteMany({ where: { code: mine } })
    await db.productTag.deleteMany({ where: { nameNormalized: mine } })
    await db.brand.deleteMany({ where: { nameNormalized: mine } })
    await db.productCategory.deleteMany({ where: { nameNormalized: mine } })
    await db.setting.deleteMany({ where: { key: SETTING } })
    if (previous) await db.setting.create({ data: { key: previous.key, value: previous.value } })
  })
  const warm = () => Promise.all(Array.from({ length: 6 }, () => db.$queryRaw`SELECT pg_sleep(0.05)::text`))
  let serial = 0
  const product = async (data: { type?: 'VARIABLE' | 'VARIANT'; parentId?: string } = {}) => {
    serial += 1
    return (await db.product.create({ data: { sku: `${tag}-${serial}`, name: tag, ...data }, select: { id: true } })).id
  }
  const codes = (results: { ok: boolean; code?: string }[]) => results.map((result) => (result.ok ? 'ok' : result.code)).sort()

  await t.test('two saves of one name, and of one slug: one is refused', async () => {
    for (let round = 0; round < 5; round++) {
      await warm()
      const names = await Promise.all([brands.saveBrand({ name: `${tag} N${round}` }, user), brands.saveBrand({ name: `${tag} n${round}`, copy: { en: { slug: `${tag}-n${round}`, description: null } } as never }, user)])
      assert.deepEqual(codes(names), ['name_taken', 'ok'], `round ${round}`)
      await warm()
      const slugs = await Promise.all(['x', 'y'].map((x) => brands.saveBrand({ name: `${tag} S${round}${x}`, copy: { en: { slug: `${tag}-s${round}`, description: null } } as never }, user)))
      assert.deepEqual(codes(slugs), ['ok', 'slug_taken'], `round ${round}`)
      await warm()
      const tagged = await Promise.all(['x', 'y'].map((x) => tags.saveTag({ name: `${tag} T${round}${x}`, copy: { fr: { slug: `${tag}-t${round}` } } as never }, user)))
      assert.deepEqual(codes(tagged), ['ok', 'slug_taken'], `round ${round}`)
      const two = await Promise.all(['x', 'y'].map((x) => db.productCategory.create({ data: { name: x, nameNormalized: `${tag}-c${round}${x}` } })))
      await warm()
      const copies = await Promise.all(two.map((category) => categories.saveCategoryCopy({ categoryId: category.id, locale: 'en', name: 'C', slug: `${tag}-c${round}`, description: null, seo: { titleOverride: null, description: null, noindex: false, canonicalOverride: null, focusKeyphrase: null } }, user)))
      assert.deepEqual(codes(copies), ['ok', 'slug_taken'], `round ${round}`)
    }
  })

  await t.test('a delete against a save that brings the thing into use: never a dangling reference', async () => {
    for (let round = 0; round < 10; round++) {
      const productId = await product()
      const brand = await brands.saveBrand({ name: `${tag} D${round}` }, user)
      const label = await tags.saveTag({ name: `${tag} D${round}` }, user)
      const attribute = await attributes.saveAttribute({ code: `${tag}-d${round}`, label: { en: 'a' }, type: 'list', usedForVariations: false, filterable: false, swatchKind: 'none', position: 0 }, user)
      assert.ok(brand.ok && label.ok && attribute.ok)
      const made = await attributes.saveAttributeValue({ attributeId: attribute.value.id, code: 'v', label: { en: 'v' } }, user)
      assert.ok(made.ok)
      await warm()
      const [deletedBrand, setBrand, deletedTag, setTag, deletedValue, setValue] = await Promise.all([
        brands.deleteBrand(brand.value.id, user), brands.setProductBrand(productId, brand.value.id, user),
        tags.deleteTag(label.value.id, user), tags.setProductTags({ productId, tagIds: [label.value.id], userId: user }),
        attributes.deleteAttributeValue(made.value.id, user), attributes.setProductAttributes(productId, [{ attributeId: attribute.value.id, valueId: made.value.id }], user),
      ])
      for (const [deleted, set, name] of [[deletedBrand, setBrand, 'brand'], [deletedTag, setTag, 'tag'], [deletedValue, setValue, 'value']] as const) {
        assert.equal([deleted, set].filter((result) => result.ok).length, 1, `${name} round ${round}: ${JSON.stringify([deleted, set])}`)
        if (!deleted.ok) assert.equal(deleted.code, 'in_use', name)
        if (!set.ok) assert.equal(set.code, 'invalid', name)
      }
      const row = await db.product.findUniqueOrThrow({ where: { id: productId }, select: { brandId: true } })
      if (row.brandId) assert.equal(await db.brand.count({ where: { id: row.brandId } }), 1, `round ${round}`)
    }
  })

  await t.test('two saves of one product, and of a variation family, happen one after the other', async () => {
    const two = await Promise.all(['a', 'b'].map((x) => db.productCategory.create({ data: { name: x, nameNormalized: `${tag}-two-${x}` } })))
    const colour = await attributes.saveAttribute({ code: `${tag}-colour`, label: { en: 'c' }, type: 'list', usedForVariations: true, filterable: false, swatchKind: 'none', position: 0 }, user)
    assert.ok(colour.ok)
    const red = await attributes.saveAttributeValue({ attributeId: colour.value.id, code: 'red', label: { en: 'Red' } }, user)
    assert.ok(red.ok)
    const colourId: string = colour.value.id
    const assignment = { attributeId: colourId, valueId: red.value.id as string }
    for (let round = 0; round < 10; round++) {
      const productId = await product()
      await warm()
      const results = await Promise.all(two.map((category) => categories.setProductCategories({ productId, categoryIds: [category.id], primaryCategoryId: category.id, userId: user })))
      assert.deepEqual(codes(results), ['ok', 'ok'], `round ${round}`)
      const row = await db.product.findUniqueOrThrow({ where: { id: productId }, select: { categoryId: true, categoryLinks: true } })
      assert.deepEqual(row.categoryLinks.map((link) => link.categoryId), [row.categoryId], `round ${round}`)

      const parent = await product({ type: 'VARIABLE' })
      const variant = await product({ type: 'VARIANT', parentId: parent })
      assert.ok((await attributes.setProductAttributes(parent, [assignment], user)).ok)
      await warm()
      const [removed, carried] = await Promise.all([
        attributes.setProductAttributes(parent, [{ attributeId: colourId }], user),
        attributes.setProductAttributes(variant, [assignment], user),
      ])
      assert.ok(carried.ok, `round ${round}`)
      // Either the parent emptied first, or the variant carried first and the removal is refused.
      const left = await db.productAttributeAssignment.count({ where: { productId: parent } })
      assert.equal(left, removed.ok ? 0 : 1, `round ${round}`)
      if (!removed.ok) assert.equal(removed.code, 'variation_guard')
    }
  })
})
