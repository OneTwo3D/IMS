import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

import { PRODUCT_MASTER_GROUPS, type ProductMasterGroup } from '@/lib/domain/product-master/groups'
import type { CopyFields } from '@/lib/domain/product-master/copy/types'

/**
 * BRANDS, TAGS, CATEGORY LINKS AND ATTRIBUTES against a real database (lib/domain/product-master/taxonomy/). GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/product-taxonomy.test.ts would have been skipped')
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
    ...(await import('@/lib/domain/product-master/copy/service')),
    ...(await import('@/lib/domain/product-master/copy/publish')),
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

test('product taxonomy', { skip }, async (t) => {
  const s = await setup()
  const { db } = s
  const RUN = `tax-${process.pid}-${randomUUID().slice(0, 8)}`.toLowerCase()
  const ids = { products: [] as string[], categories: [] as string[], brands: [] as string[], tags: [] as string[], attributes: [] as string[] }
  const SETTING = 'product_master_groups'
  const previous = await db.setting.findUnique({ where: { key: SETTING } })
  const masters = async (groups: readonly ProductMasterGroup[]) => {
    const value = JSON.stringify(Object.fromEntries(groups.map((group) => [group, 'ims'])))
    await db.setting.upsert({ where: { key: SETTING }, create: { key: SETTING, value }, update: { value } })
  }
  // The activity entry names the person: a real user row.
  const { id: user } = await db.user.create({ data: { email: `${RUN}@example.test`, name: 'Taxonomy', passwordHash: 'x' }, select: { id: true } })
  t.after(async () => {
    await db.activityLog.deleteMany({ where: { userId: user } })
    await db.user.delete({ where: { id: user } })
    await db.product.deleteMany({ where: { id: { in: ids.products }, parentId: { not: null } } })
    await db.product.deleteMany({ where: { id: { in: ids.products } } })
    await db.productAttribute.deleteMany({ where: { id: { in: ids.attributes } } })
    await db.productTag.deleteMany({ where: { id: { in: ids.tags } } })
    await db.brand.deleteMany({ where: { id: { in: ids.brands } } })
    await db.productCategory.deleteMany({ where: { id: { in: ids.categories } } })
    await db.setting.deleteMany({ where: { key: SETTING } })
    if (previous) await db.setting.create({ data: { key: previous.key, value: previous.value } })
  })
  t.beforeEach(() => masters(PRODUCT_MASTER_GROUPS))

  let serial = 0
  const product = async (data: { type?: 'SIMPLE' | 'VARIABLE' | 'VARIANT' | 'KIT' | 'BOM'; parentId?: string; categoryId?: string } = {}) => {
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
  const brand = async (name: string, copy?: Record<string, unknown>) => {
    const { id } = ok(await s.saveBrand({ name: `${RUN} ${name}`, copy: copy as never }, user))
    ids.brands.push(id)
    return id
  }
  const tag = async (name: string, copy?: Record<string, unknown>) => {
    const { id } = ok(await s.saveTag({ name: `${RUN} ${name}`, copy: copy as never }, user))
    ids.tags.push(id)
    return id
  }
  const attribute = async (code: string, type: 'list' | 'text' | 'number' | 'yes_no' | 'product', over: Record<string, unknown> = {}) => {
    const { id } = ok(await s.saveAttribute({ code: `${RUN}-${code}`, label: { en: code }, type, usedForVariations: false, filterable: false, swatchKind: 'none', position: 0, ...over }, user))
    ids.attributes.push(id)
    return id
  }
  const value = async (attributeId: string, code: string, over: Record<string, unknown> = {}) => ok(await s.saveAttributeValue({ attributeId, code, label: { en: code }, ...over }, user)).id
  const slug = (suffix: string) => `${RUN}-${suffix}`
  const links = async (productId: string) => (await db.productCategoryLink.findMany({ where: { productId }, select: { categoryId: true } })).map((row) => row.categoryId).sort()
  const primary = async (productId: string) => (await db.product.findUniqueOrThrow({ where: { id: productId }, select: { categoryId: true } })).categoryId
  const logged = (entityId: string) => db.activityLog.count({ where: { entityId } })

  await t.test('the primary category must be one of the categories, and setting them writes Product.categoryId to it', async () => {
    const [a, b, c] = [await category('cat-a'), await category('cat-b'), await category('cat-c')]
    const id = await product({ categoryId: a })
    const set = (categoryIds: string[], primaryCategoryId: string | null) => s.setProductCategories({ productId: id, categoryIds, primaryCategoryId, userId: user })

    refused(await set([a, b], c), 'invalid')
    refused(await set([a, b], null), 'invalid')
    refused(await set([], a), 'invalid')
    refused(await set([a, 'no-such-category'], a), 'invalid')
    refused(await s.setProductCategories({ productId: 'no-such-product', categoryIds: [a], primaryCategoryId: a, userId: user }), 'not_found')
    assert.deepEqual(await links(id), [])

    const before = await db.product.findUniqueOrThrow({ where: { id }, select: { updatedAt: true } })
    ok(await set([a, b], a))
    assert.deepEqual(await links(id), [a, b].sort())
    assert.equal(await primary(id), a)
    // The primary did not move: what reports read is untouched.
    assert.deepEqual(await db.product.findUniqueOrThrow({ where: { id }, select: { updatedAt: true } }), before)
    assert.equal(await logged(id), 1)
    ok(await set([b, a, a], a))
    assert.equal(await logged(id), 1, 'a repeat writes nothing')

    ok(await set([b, c], c))
    assert.deepEqual([await links(id), await primary(id)], [[b, c].sort(), c])
    ok(await set([], null))
    assert.deepEqual([await links(id), await primary(id)], [[], null])
  })

  await t.test('category copy: a slug is unique per language, and the description is sanitised', async () => {
    const [a, b] = [await category('copy-a'), await category('copy-b')]
    const copy = (categoryId: string, locale: 'en' | 'de', over: Record<string, unknown> = {}) =>
      s.saveCategoryCopy({ categoryId, locale, name: '  Nozzles \n here ', slug: slug('nozzles'), description: '<p onclick="x()">Brass<script>x</script></p>', seo: { titleOverride: null, description: null, noindex: false, canonicalOverride: null, focusKeyphrase: null }, ...over } as never, user)
    ok(await copy(a, 'en'))
    assert.deepEqual(await db.productCategoryCopy.findMany({ where: { categoryId: a }, select: { name: true, description: true } }), [{ name: 'Nozzles here', description: '<p>Brass</p>' }])
    assert.equal(await logged(a), 1)
    ok(await copy(a, 'en'))
    assert.equal(await logged(a), 1, 'a repeat writes nothing')
    refused(await copy(b, 'en'), 'slug_taken')
    ok(await copy(b, 'de'))
    refused(await copy(b, 'en', { slug: 'Not A Slug' }), 'invalid')
    refused(await copy(b, 'en', { seo: { titleOverride: null, description: null, noindex: false, canonicalOverride: 'javascript:alert(1)', focusKeyphrase: null } }), 'invalid')
    refused(await copy('no-such', 'en'), 'not_found')
    assert.equal((await s.getCategoryCopies(a)).length, 1)
  })

  await t.test('a brand name is unique ignoring case and accents, and its slug per language', async () => {
    const id = await brand('Éclair', { en: { slug: slug('eclair'), description: '<p>Hi<script>x</script></p>', seo: { titleOverride: null, description: null, noindex: false, canonicalOverride: null, focusKeyphrase: null } } })
    refused(await s.saveBrand({ name: `${RUN}  ECLAIR` }, user), 'name_taken')
    const stored = await db.brand.findUniqueOrThrow({ where: { id } })
    assert.equal((stored.copy as { en: { description: string } }).en.description, '<p>Hi</p>')
    // The same create again is the same brand.
    assert.equal(ok(await s.saveBrand({ name: `${RUN} Éclair`, copy: stored.copy as never }, user)).id, id)
    assert.equal(await logged(id), 1)
    refused(await s.saveBrand({ name: `${RUN} other`, copy: { en: { slug: slug('eclair'), description: null } } as never }, user), 'slug_taken')
    const other = await brand('other', { de: { slug: slug('eclair') } })
    // A language that is not named stays; null removes one.
    ok(await s.saveBrand({ id: other, name: `${RUN} other`, copy: { en: { slug: slug('other') } } as never }, user))
    assert.deepEqual(Object.keys((await db.brand.findUniqueOrThrow({ where: { id: other } })).copy as object).sort(), ['de', 'en'])
    ok(await s.saveBrand({ id: other, name: `${RUN} other`, copy: { de: null } as never }, user))
    assert.deepEqual(Object.keys((await db.brand.findUniqueOrThrow({ where: { id: other } })).copy as object), ['en'])
    refused(await s.saveBrand({ id: 'no-such', name: 'x' }, user), 'not_found')
    refused(await s.saveBrand({ name: '   ' }, user), 'invalid')
  })

  await t.test('tags: names and slugs are unique, and a product is given a set of them', async () => {
    const [a, b] = [await tag('Brass', { en: { slug: slug('brass') }, de: { name: 'Messing', slug: slug('messing') } }), await tag('Steel')]
    refused(await s.saveTag({ name: `${RUN} bráss` }, user), 'name_taken')
    refused(await s.saveTag({ name: `${RUN} x`, copy: { en: { slug: slug('brass') } } as never }, user), 'slug_taken')
    const id = await product()
    refused(await s.setProductTags({ productId: id, tagIds: ['no-such'], userId: user }), 'invalid')
    refused(await s.setProductTags({ productId: 'no-such', tagIds: [a], userId: user }), 'not_found')
    ok(await s.setProductTags({ productId: id, tagIds: [a, b], userId: user }))
    ok(await s.setProductTags({ productId: id, tagIds: [b, a], userId: user }))
    assert.equal(await logged(id), 1)
    assert.match(refused(await s.deleteTag(a, user), 'in_use'), /\b1 product\b/)
    ok(await s.setProductTags({ productId: id, tagIds: [], userId: user }))
    ok(await s.deleteTag(a, user))
    ok(await s.deleteTag(a, user))
    assert.equal(await db.productTag.count({ where: { id: a } }), 0)
  })

  await t.test('deleting a brand in use is refused and names the count', async () => {
    const id = await brand('used')
    const [p, q] = [await product(), await product()]
    refused(await s.setProductBrand(p, 'no-such', user), 'invalid')
    refused(await s.setProductBrand('no-such', id, user), 'not_found')
    ok(await s.setProductBrand(p, id, user))
    ok(await s.setProductBrand(p, id, user))
    ok(await s.setProductBrand(q, id, user))
    assert.equal(await logged(p), 1)
    assert.match(refused(await s.deleteBrand(id, user), 'in_use'), /\b2 products\b/)
    ok(await s.setProductBrand(p, null, user))
    ok(await s.setProductBrand(q, null, user))
    ok(await s.deleteBrand(id, user))
    ok(await s.deleteBrand(id, user))
  })

  await t.test('an attribute holds what fits its type, in the service and in the database', async () => {
    const list = await attribute('compat', 'list', { filterable: true })
    const [v1, v2] = [await value(list, 'mk3'), await value(list, 'mk4')]
    const text = await attribute('material', 'text')
    const number = await attribute('length', 'number', { unit: 'mm' })
    const yesNo = await attribute('hardened', 'yes_no')
    const link = await attribute('replaces', 'product')
    const id = await product()
    const other = await product()
    const set = (assignments: unknown[]) => s.setProductAttributes(id, assignments as never, user)

    for (const [bad, what] of [
      [[{ attributeId: list, text: { en: 'x' } }], 'text for a list'],
      [[{ attributeId: list, valueId: 'no-such' }], 'unknown value'],
      [[{ attributeId: text, valueId: v1 }], 'value of another'],
      [[{ attributeId: text, text: {} }], 'no language'],
      [[{ attributeId: text, text: { en: '  ' } }], 'blank text'],
      [[{ attributeId: text, text: { en: 'x'.repeat(2001) } }], 'too long'],
      [[{ attributeId: number, number: '' }], 'empty number'],
      [[{ attributeId: number, number: 'a lot' }], 'not a number'],
      [[{ attributeId: number, number: '1', yesNo: true }], 'two things'],
      [[{ attributeId: number, number: '1' }, { attributeId: number, number: '2' }], 'two rows'],
      [[{ attributeId: yesNo, yesNo: 'yes' }], 'not a boolean'],
      [[{ attributeId: link, linkedProductId: id }], 'itself'],
      [[{ attributeId: link, linkedProductId: 'no-such' }], 'unknown product'],
      [[{ attributeId: 'no-such', yesNo: true }], 'unknown attribute'],
    ] as const) assert.ok(refused(await set(bad as unknown as unknown[]), 'invalid'), what)
    assert.equal(await db.productAttributeAssignment.count({ where: { productId: id } }), 0)

    const all = [
      { attributeId: list, valueId: v2 }, { attributeId: list, valueId: v1 }, { attributeId: text, text: { en: ' Brass\n', de: 'Messing' } },
      { attributeId: number, number: '12.50' }, { attributeId: yesNo, yesNo: false }, { attributeId: link, linkedProductId: other },
    ]
    ok(await set(all))
    assert.equal(await logged(id), 1)
    ok(await set(all))
    assert.equal(await logged(id), 1, 'a repeat writes nothing')
    const rows = await db.productAttributeAssignment.findMany({ where: { productId: id } })
    assert.equal(rows.length, 6)
    assert.deepEqual(rows.find((row) => row.attributeId === text)!.text, { en: 'Brass', de: 'Messing' })
    assert.equal(rows.find((row) => row.attributeId === number)!.number!.toString(), '12.5')

    // What a save does not name stays; naming an attribute with nothing empties it.
    ok(await set([{ attributeId: list, valueId: v1 }]))
    assert.equal(await db.productAttributeAssignment.count({ where: { productId: id } }), 5)
    ok(await set([{ attributeId: yesNo }]))
    assert.equal(await db.productAttributeAssignment.count({ where: { productId: id } }), 4)
    ok(await set([{ attributeId: text, text: { de: 'x'.repeat(2000) } }]))
    assert.deepEqual((await db.productAttributeAssignment.findFirstOrThrow({ where: { productId: id, attributeId: text } })).text, { de: 'x'.repeat(2000) })

    // The database holds the same rule.
    const raw = (attributeId: string, attributeType: string, extra: object) => db.productAttributeAssignment.create({ data: { productId: other, attributeId, attributeType, ...extra } })
    await assert.rejects(raw(yesNo, 'yes_no', { number: 1 }), /fits_type_check/)
    await assert.rejects(raw(yesNo, 'yes_no', { yesNo: true, number: 1 }), /fits_type_check/)
    await assert.rejects(raw(yesNo, 'number', { number: 1 }), /attributeId_attributeType_fkey|Foreign key/)
    await assert.rejects(raw(text, 'text', {}), /fits_type_check/)

    // A linked product that is deleted takes the assignment with it.
    await db.product.delete({ where: { id: other } })
    assert.equal(await db.productAttributeAssignment.count({ where: { productId: id, attributeId: link } }), 0)
  })

  await t.test('type and usedForVariations cannot change once used; codes are unique; a swatch colour is a 6-digit hex', async () => {
    const id = await attribute('colour', 'list', { swatchKind: 'colour' })
    const save = (over: Record<string, unknown>) => s.saveAttribute({ id, code: `${RUN}-colour`, label: { en: 'colour' }, type: 'list', usedForVariations: false, filterable: false, swatchKind: 'colour', position: 0, ...over } as never, user)
    ok(await save({ usedForVariations: true }))
    ok(await save({ usedForVariations: false }))
    refused(await s.saveAttribute({ code: `${RUN}-colour`, label: { en: 'again' }, type: 'text', usedForVariations: false, filterable: false, swatchKind: 'none', position: 0 }, user), 'name_taken')
    refused(await save({ type: 'weekday' }), 'invalid')
    refused(await s.saveAttributeValue({ attributeId: id, code: 'red', label: { en: 'Red' }, swatchHex: '#f00' }, user), 'invalid')
    refused(await s.saveAttributeValue({ attributeId: id, code: 'red', label: { en: 'Red' }, swatchHex: 'red' }, user), 'invalid')
    const red = await value(id, 'red', { swatchHex: '#FF0000' })
    assert.equal((await db.productAttributeValue.findUniqueOrThrow({ where: { id: red } })).swatchHex, '#ff0000')
    refused(await s.saveAttributeValue({ attributeId: id, code: 'red', label: { en: 'Other' } }, user), 'name_taken')
    refused(await save({ type: 'text', swatchKind: 'none' }), 'in_use')

    const p = await product()
    ok(await s.setProductAttributes(p, [{ attributeId: id, valueId: red }], user))
    refused(await save({ usedForVariations: true }), 'in_use')
    refused(await save({ type: 'text', swatchKind: 'none' }), 'in_use')
    ok(await save({ filterable: true, position: 3 }))
    assert.match(refused(await s.deleteAttributeValue(red, user), 'in_use'), /\b1 product\b/)
    assert.match(refused(await s.deleteAttribute(id, user), 'in_use'), /\b1 product\b/)
    ok(await s.setProductAttributes(p, [{ attributeId: id }], user))
    ok(await s.deleteAttributeValue(red, user))
    ok(await s.deleteAttribute(id, user))
    ok(await s.deleteAttribute(id, user))
  })

  // A bundle or a manufactured product under a variable parent is a variant too.
  for (const childType of ['VARIANT', 'KIT', 'BOM'] as const) await t.test(`the variation guard, ${childType} variant`, async () => {
    const colour = await attribute(`v-colour-${childType.toLowerCase()}`, 'list', { usedForVariations: true })
    const size = await attribute(`v-size-${childType.toLowerCase()}`, 'list', { usedForVariations: true })
    const note = await attribute(`v-note-${childType.toLowerCase()}`, 'text')
    const [red, blue, big] = [await value(colour, 'red'), await value(colour, 'blue'), await value(size, 'big')]
    const parent = await product({ type: 'VARIABLE' })
    const variant = await product({ type: childType, parentId: parent })
    ok(await s.setProductAttributes(parent, [{ attributeId: colour, valueId: red }, { attributeId: colour, valueId: blue }, { attributeId: size, valueId: big }, { attributeId: note, text: { en: 'n' } }], user))
    ok(await s.setProductAttributes(variant, [{ attributeId: colour, valueId: red }], user))

    // From the parent: not while a variant carries a value of it.
    assert.match(refused(await s.setProductAttributes(parent, [{ attributeId: colour }], user), 'variation_guard'), new RegExp(`v-colour-${childType}`, 'i'))
    // Nothing of the refused save is written.
    refused(await s.setProductAttributes(parent, [{ attributeId: note }, { attributeId: colour }], user), 'variation_guard')
    assert.equal(await db.productAttributeAssignment.count({ where: { productId: parent } }), 4)
    ok(await s.setProductAttributes(parent, [{ attributeId: size }, { attributeId: note }], user))

    // Per value: the parent keeps what a variant carries, and may drop what none does.
    assert.match(refused(await s.setProductAttributes(parent, [{ attributeId: colour, valueId: blue }], user), 'variation_guard'), /1 variant.*red|red.*1 variant/i)
    ok(await s.setProductAttributes(parent, [{ attributeId: colour, valueId: red }], user))
    // A variant cannot take a value its parent does not have.
    assert.match(refused(await s.setProductAttributes(variant, [{ attributeId: colour, valueId: blue }], user), 'variation_guard'), /blue/i)
    assert.match(refused(await s.setProductAttributes(variant, [{ attributeId: size, valueId: big }], user), 'variation_guard'), /big/i)
    ok(await s.setProductAttributes(parent, [{ attributeId: colour, valueId: red }, { attributeId: colour, valueId: blue }, { attributeId: size, valueId: big }], user))

    // On the variant: a save that does not name it leaves it; emptying it is refused.
    ok(await s.setProductAttributes(variant, [{ attributeId: size, valueId: big }], user))
    assert.equal(await db.productAttributeAssignment.count({ where: { productId: variant, attributeId: colour } }), 1)
    refused(await s.setProductAttributes(variant, [{ attributeId: colour }], user), 'variation_guard')
    ok(await s.setProductAttributes(variant, [{ attributeId: colour, valueId: blue }], user))

    // A product outside any variation family may empty it.
    const simple = await product()
    ok(await s.setProductAttributes(simple, [{ attributeId: colour, valueId: red }], user))
    ok(await s.setProductAttributes(simple, [{ attributeId: colour }], user))
  })

  await t.test('editing an attribute with what the screen sends, and the payloads of the other screens', async () => {
    const p = await import('@/components/taxonomy/payloads')
    const id = await attribute('screen', 'list', { swatchKind: 'colour' })
    await value(id, 'one')
    const row = (await s.listAttributes()).find((candidate) => candidate.id === id)!
    const input_ = (draft: Parameters<typeof p.attributeInputOf>[0]) => { const built = p.attributeInputOf(draft); assert.ok(built.ok); return built.value }
    ok(await s.saveAttribute(input_({ ...p.attributeDraftOf(row), filterable: true, position: '4' }), user))
    // An emptied position is refused, not saved as 0.
    for (const position of ['', '  ']) {
      assert.match((p.attributeInputOf({ ...p.attributeDraftOf(row), position }) as { message: string }).message, /position/i)
      assert.match((p.valueInputOf({ code: 'x', label: { en: 'x' }, swatchHex: '', position }, id) as { message: string }).message, /position/i)
    }
    assert.equal((await db.productAttribute.findUniqueOrThrow({ where: { id } })).position, 4)
    const valueRow = (await s.listAttributes()).find((candidate) => candidate.id === id)!.values[0]!
    const builtValue = p.valueInputOf({ ...p.valueDraftOf(valueRow), position: '2' }, id)
    assert.ok(builtValue.ok)
    ok(await s.saveAttributeValue(builtValue.value, user))
    // A type without values sends neither variations nor a swatch.
    assert.equal(input_({ ...p.attributeDraftOf(row), type: 'text', usedForVariations: true }).usedForVariations, false)
    assert.equal(input_({ ...p.attributeDraftOf(row), type: 'text' }).swatchKind, 'none')

    const brandId = await brand('screen')
    const listed = async () => (await s.listBrands()).find((candidate) => candidate.id === brandId)!
    const draft = p.brandDraftOf(await listed())
    draft.copy.de = { ...draft.copy.de, slug: slug('screen-de'), description: '<p>x</p>', titleOverride: 'T' }
    const input = p.brandInputOf(draft)
    assert.ok(input.ok)
    ok(await s.saveBrand(input.value, user))
    ok(await s.saveBrand((p.brandInputOf(p.brandDraftOf(await listed())) as { ok: true; value: never }).value, user))
    // An emptied address with other texts filled is refused in words, not a silent removal.
    const emptied = p.brandDraftOf(await listed())
    emptied.copy.de = { ...emptied.copy.de, slug: ' ' }
    const no = p.brandInputOf(emptied)
    assert.equal(no.ok, false)
    assert.match((no as { message: string }).message, /German/)

    const categoryId = await category('screen')
    const copyInput = p.categoryCopyInputOf(categoryId, 'en', { ...p.EMPTY_DRAFT, name: 'Shown', slug: slug('screen-cat') })
    assert.ok(copyInput.ok)
    ok(await s.saveCategoryCopy(copyInput.value, user))
    const stored = (await s.getCategoryCopies(categoryId))[0]!
    ok(await s.saveCategoryCopy((p.categoryCopyInputOf(categoryId, 'en', { ...p.draftOf(stored), name: stored.name }) as { ok: true; value: never }).value, user))
    assert.equal(p.categoryCopyInputOf(categoryId, 'fr', { ...p.EMPTY_DRAFT, name: 'N' }).ok, false)
    // A language of a category can be removed.
    ok(await s.removeCategoryCopy(categoryId, 'en', user))
    ok(await s.removeCategoryCopy(categoryId, 'en', user))
    assert.deepEqual(await s.getCategoryCopies(categoryId), [])
  })

  await t.test('keys that do nothing are refused, codes hold once used, and only a list has variations or swatches', async () => {
    refused(await s.saveBrand({ name: `${RUN} dead`, copy: { de: { name: 'x', slug: slug('dead') } } }, user), 'invalid')
    refused(await s.saveTag({ name: `${RUN} dead`, copy: { en: { name: 'x', slug: slug('dead') } } }, user), 'invalid')
    for (const over of [{ usedForVariations: true }, { swatchKind: 'colour' }]) {
      refused(await s.saveAttribute({ code: `${RUN}-notlist`, label: { en: 'x' }, type: 'text', usedForVariations: false, filterable: false, swatchKind: 'none', position: 0, ...over } as never, user), 'invalid')
    }
    const id = await attribute('coded', 'list')
    const v = await value(id, 'v')
    const p = await product()
    ok(await s.setProductAttributes(p, [{ attributeId: id, valueId: v }], user))
    refused(await s.saveAttribute({ id, code: `${RUN}-recoded`, label: { en: 'coded' }, type: 'list', usedForVariations: false, filterable: false, swatchKind: 'none', position: 0 }, user), 'in_use')
    refused(await s.saveAttributeValue({ id: v, attributeId: id, code: 'w', label: { en: 'v' } }, user), 'in_use')
  })

  await t.test('brand, tags, links and attributes do not move products.updatedAt', async () => {
    const [a, c] = [await category('still-a'), await category('still-b')]
    const id = await product({ categoryId: a })
    const at = async () => (await db.product.findUniqueOrThrow({ where: { id }, select: { updatedAt: true } })).updatedAt.getTime()
    const before = await at()
    ok(await s.setProductBrand(id, await brand('still'), user))
    const tag = await s.saveTag({ name: `${RUN} still` }, user)
    assert.ok(tag.ok)
    ok(await s.setProductTags({ productId: id, tagIds: [tag.value.id], userId: user }))
    ok(await s.setProductCategories({ productId: id, categoryIds: [a, c], primaryCategoryId: a, userId: user }))
    const attributeId = await attribute('still', 'text')
    ok(await s.setProductAttributes(id, [{ attributeId, text: { en: 'x' } }], user))
    assert.equal(await at(), before)
  })

  await t.test('with WooCommerce the master of taxonomy, the setters refuse with not_master', async () => {
    const a = await category('held')
    const id = await product({ categoryId: a })
    const b = await brand('held')
    await masters(PRODUCT_MASTER_GROUPS.filter((group) => group !== 'taxonomy'))
    refused(await s.setProductCategories({ productId: id, categoryIds: [], primaryCategoryId: null, userId: user }), 'not_master')
    refused(await s.setProductBrand(id, b, user), 'not_master')
    refused(await s.setProductTags({ productId: id, tagIds: [], userId: user }), 'not_master')
    refused(await s.setProductAttributes(id, [], user), 'not_master')
    refused(await s.saveBrand({ id: b, name: 'renamed' }, user), 'not_master')
    refused(await s.deleteBrand(b, user), 'not_master')
    refused(await s.saveTag({ name: 'x' }, user), 'not_master')
    refused(await s.saveAttribute({ code: 'x', label: { en: 'x' }, type: 'text', usedForVariations: false, filterable: false, swatchKind: 'none', position: 0 }, user), 'not_master')
    refused(await s.saveCategoryCopy({ categoryId: a, locale: 'en', name: 'x', slug: slug('held'), description: null, seo: { titleOverride: null, description: null, noindex: false, canonicalOverride: null, focusKeyphrase: null } }, user), 'not_master')
    assert.equal(await primary(id), a)
  })

  await t.test('a change of one taxonomy part alone gives a new publication version', async () => {
    const [a, b] = [await category('pub-a'), await category('pub-b')]
    const id = await product()
    const fields: CopyFields = {
      name: 'P', slug: slug('publication'), shortDescription: null, description: '<p>T</p>', specs: [],
      seo: { titleOverride: null, description: null, shareImageMediaId: null, noindex: false, canonicalOverride: null, focusKeyphrase: null },
    }
    ok(await s.saveCopyDraft({ productId: id, locale: 'en', fields, expectedVersion: 0, userId: user }))
    ok(await s.setCopyState({ productId: id, locale: 'en', to: 'APPROVED', expectedVersion: 1, userId: user }))
    let version = 0
    const publish = async (changed: boolean, what: string) => {
      const result = ok(await s.publishProduct({ productId: id, userId: user, now: new Date() }))
      version += changed ? 1 : 0
      assert.deepEqual(result, { version, changed }, what)
      return (await s.latestPublication(id))!
    }
    await publish(true, 'first')
    const brandId = await brand('pub')
    ok(await s.setProductBrand(id, brandId, user))
    assert.equal((await publish(true, 'brand')).brandId, brandId)
    ok(await s.setProductCategories({ productId: id, categoryIds: [a], primaryCategoryId: a, userId: user }))
    await publish(true, 'category')
    ok(await s.setProductCategories({ productId: id, categoryIds: [b, a], primaryCategoryId: a, userId: user }))
    assert.deepEqual((await publish(true, 'second category')).categoryIds, [a, b].sort())
    ok(await s.setProductCategories({ productId: id, categoryIds: [a, b], primaryCategoryId: b, userId: user }))
    assert.equal((await publish(true, 'primary')).primaryCategoryId, b)
    await publish(false, 'unchanged')
    const [t1, t2] = [await tag('pub-1'), await tag('pub-2')]
    ok(await s.setProductTags({ productId: id, tagIds: [t2, t1], userId: user }))
    assert.deepEqual((await publish(true, 'tags')).tagIds, [t1, t2].sort())

    const list = await attribute('pub-list', 'list', { position: 2 })
    const [late, early] = [await value(list, 'late', { position: 2 }), await value(list, 'early', { position: 1 })]
    const text = await attribute('pub-text', 'text', { position: 1 })
    const number = await attribute('pub-number', 'number', { position: 3 })
    const yesNo = await attribute('pub-yes', 'yes_no', { position: 4 })
    const link = await attribute('pub-link', 'product', { position: 5 })
    const [other, third] = [await product(), await product()]
    const step = async (assignments: unknown[], what: string) => {
      ok(await s.setProductAttributes(id, assignments as never, user))
      return publish(true, what)
    }
    await step([{ attributeId: list, valueId: late }], 'list')
    await step([{ attributeId: list, valueId: late }, { attributeId: list, valueId: early }], 'second value')
    await step([{ attributeId: text, text: { en: 'a' } }], 'text')
    await step([{ attributeId: text, text: { en: 'a', fr: 'b' } }], 'text in another language')
    await step([{ attributeId: number, number: '1.5' }], 'number')
    await step([{ attributeId: yesNo, yesNo: true }], 'yes_no')
    await step([{ attributeId: yesNo, yesNo: false }], 'yes_no changed')
    await step([{ attributeId: link, linkedProductId: other }], 'link')
    const published = await step([{ attributeId: link, linkedProductId: third }], 'link changed')
    const row = (attributeId: string, over: object) => ({ attributeId, valueId: null, text: null, number: null, yesNo: null, linkedProductId: null, ...over })
    assert.deepEqual(published.attributes, [
      row(text, { text: { en: 'a', fr: 'b' } }), row(list, { valueId: early }), row(list, { valueId: late }),
      row(number, { number: '1.5' }), row(yesNo, { yesNo: false }), row(link, { linkedProductId: third }),
    ])
    await publish(false, 'unchanged at the end')
  })
})
