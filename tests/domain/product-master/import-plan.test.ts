import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { mock } from 'node:test'

import { fixtureShop } from '@/tests/support/product-master-import-shop'
import type { ImportState } from '@/lib/domain/product-master/import/state'

/**
 * THE PLAN OF THE PRODUCT IMPORT (import/plan.ts) over a shop held in memory and an IMS held in memory: what is counted, and what is listed for a person. No database: the module that reads
 * it is replaced.
 */
process.env.DATABASE_URL ??= 'postgresql://nobody@127.0.0.1:1/none'

const emptyState = (): ImportState => ({
  masters: { content: 'woo', seo: 'woo', translations: 'woo', media: 'woo', taxonomy: 'woo', identifiers: 'woo' } as ImportState['masters'],
  onceIms: [], products: [], optionParents: [], copies: new Map(), media: new Map(), assignments: new Map(), categoryLinks: new Map(), tagLinks: new Map(),
  brands: [], tags: [], attributes: [], categories: [], categoryCopies: [], links: [], barcodes: [], slugs: [], webshop: [], temporarySlugs: [], published: new Set<string>(), publishedSlugs: new Map(), shopIds: [], shown: [], usedAttributes: new Set<string>(), childAssignments: [],
})
let state = emptyState()
mock.module('@/lib/domain/product-master/import/state', { namedExports: { readState: async () => state, CONNECTOR: 'woocommerce' } })

type Plan = Awaited<ReturnType<(typeof import('@/lib/domain/product-master/import/plan'))['planProductMasterImport']>>
const load = () => import('@/lib/domain/product-master/import/plan')

/** A product of the IMS, as the state holds it. */
function stored(sku: string, over: Record<string, unknown> = {}) {
  const row = { id: `id-${sku}`, sku, name: sku, type: 'SIMPLE', parentId: null, barcode: null, categoryId: null, catalogueVisible: true, brandId: null, lifecycleStatus: 'ACTIVE', shopHiddenSince: null, ...over }
  state.products.push(row as unknown as ImportState['products'][number])
  return row
}
function world() {
  state = emptyState()
  return fixtureShop()
}
const plan = async (shop: ReturnType<typeof fixtureShop>, change?: Parameters<ReturnType<typeof fixtureShop>['port']>[0]): Promise<Plan> =>
  (await load()).planProductMasterImport(shop.port(change), { shopHosts: ['shop.example'] })
const lines = (result: Plan, list: keyof Plan['findings']) => result.findings[list].map((line) => `${line.subject}: ${line.detail}`)
const listed = (result: Plan, list: keyof Plan['findings'], part: string | RegExp) => {
  const found = lines(result, list)
  assert.ok(found.some((line) => (typeof part === 'string' ? line.includes(part) : part.test(line))), `${list} has no line with ${part}: ${JSON.stringify(found)}`)
}

test('four WooCommerce products in one group become one product with four copies', async () => {
  const shop = world()
  stored('A')
  shop.family({ sku: 'A' })
  const result = await plan(shop)
  assert.equal(result.complete, true)
  assert.equal(result.products, 1)
  assert.deepEqual(result.copies, { en: 1, de: 1, fr: 1, es: 1 })
  assert.deepEqual([result.orphans, result.missingLocales], [[], []])
})

test('a German product with no English source is an orphan and is not imported', async () => {
  const shop = world()
  stored('A')
  shop.family({ sku: 'A', name: 'Nur Deutsch' }, ['de'])
  const result = await plan(shop)
  assert.deepEqual(result.orphans.map(({ sku, name, why }) => [sku, name, why]), [['A', 'Nur Deutsch de', 'no_english_source']])
  assert.deepEqual([result.products, result.copies.de], [0, 0])
})

test('a group whose copies disagree on SKU is an orphan, and so is a SKU the IMS does not have', async () => {
  const shop = world()
  stored('A')
  shop.family({ sku: 'A' }, ['en', 'de'], (locale) => (locale === 'de' ? { sku: 'B' } : {}))
  shop.family({ sku: 'NOPE' }, ['en'])
  const result = await plan(shop)
  assert.deepEqual(result.orphans.map(({ sku, why }) => [sku, why]), [['A', 'sku_differs_between_copies'], ['NOPE', 'sku_unknown_to_ims']])
  assert.equal(result.products, 0)
})

test('a product with only English lists de, fr, es as missing', async () => {
  const shop = world()
  stored('A')
  shop.family({ sku: 'A' }, ['en'])
  const result = await plan(shop)
  assert.deepEqual(result.missingLocales.map(({ sku, locales }) => [sku, locales]), [['A', ['de', 'fr', 'es']]])
})

test('the plan counts match a hand-built fixture of 6 groups', async () => {
  const shop = world()
  for (const sku of ['A', 'B', 'C', 'D']) stored(sku)
  stored('D-1', { id: 'id-D-1', type: 'VARIANT', parentId: 'id-D' })
  stored('D-2', { id: 'id-D-2', type: 'VARIANT', parentId: 'id-D' })
  shop.attribute('pa_colour', 'Colour')
  const red = shop.term('pa_colour', { en: 'Red', de: 'Rot' })
  const blue = shop.term('pa_colour', { en: 'Blue' })
  const brand = shop.term('pwb-brand', { en: 'Acme' })
  const tag = shop.term('product_tag', { en: 'New', de: 'Neu' })
  const category = shop.term('product_cat', { en: 'Filament', de: 'Filament DE' })
  const image = { id: '7', url: 'https://shop.example/a.jpg', alt: 'A spool' }
  shop.family({ sku: 'A', images: [image], brand_ids: [brand.en], tag_ids: [tag.en], category_ids: [category.en] })
  shop.family({ sku: 'B', images: [image] }, ['en', 'de'])
  shop.family({ sku: 'C' }, ['en', 'fr', 'es'])
  const d = shop.family({ sku: 'D', attributes: [shop.uses('pa_colour', [red.en!, blue.en!], true)] }, ['en'])
  shop.variations(d.en!, [
    { sku: 'D-1', variation_values: [{ key: 'pa_colour', taxonomy: 'pa_colour', term_id: red.en, value: 'red' }] },
    { sku: 'D-2', variation_values: [{ key: 'pa_colour', taxonomy: 'pa_colour', term_id: blue.en, value: 'blue' }] },
  ])
  shop.family({ sku: 'E' }, ['de'])
  shop.family({ sku: 'F' }, ['en'])
  const result = await plan(shop)
  assert.equal(result.complete, true)
  assert.deepEqual(
    { products: result.products, variants: result.variants, copies: result.copies, orphans: result.orphans.map((each) => each.why), missing: result.missingLocales.length, media: result.media, brands: result.brands, tags: result.tags, categories: result.categories, attributes: result.attributes, values: result.values },
    { products: 4, variants: 2, copies: { en: 4, de: 2, fr: 2, es: 2 }, orphans: ['no_english_source', 'sku_unknown_to_ims'], missing: 3, media: 1, brands: 1, tags: 1, categories: 1, attributes: 1, values: 2 },
  )
  assert.deepEqual(shop.asked.every((route) => ['translation-groups', 'product', 'terms'].includes(route.route)), true)
})

test('a page that fails, a page that comes back short and a product that cannot be read make the plan incomplete', async () => {
  const build = () => {
    const shop = world()
    stored('A')
    shop.family({ sku: 'A' }, ['en'])
    for (let at = 0; at < 205; at += 1) shop.term('product_tag', { en: `Tag ${at}` })
    return shop
  }
  const failed = await plan(build(), (route, answer) => (route.route === 'terms' && route.page === 2 ? { ok: false, code: 'unreachable' } : answer))
  assert.equal(failed.complete, false)
  assert.ok(failed.incomplete.some((why) => why.includes('page 2')), failed.incomplete.join())
  const short = await plan(build(), (route, answer) => (route.route === 'terms' && route.page === 1 && answer.ok ? { ok: true, value: { ...answer.value, terms: (answer.value.terms as unknown[]).slice(1) } } : answer))
  assert.equal(short.complete, false)
  assert.ok(short.incomplete.some((why) => why.includes('204 entries received of the 205')), short.incomplete.join())
  const unread = await plan(build(), (route, answer) => (route.route === 'product' ? { ok: false, code: 'unreadable' } : answer))
  assert.equal(unread.complete, false)
  assert.equal(unread.findings.refused.length, 1)
})

test('a product the shop lists and then says it does not have makes the plan incomplete', async () => {
  const shop = world()
  stored('A')
  const ids = shop.family({ sku: 'A' }, ['en', 'de'])
  delete shop.shop.products[ids.de!]
  const result = await plan(shop)
  assert.equal(result.complete, false)
  listed(result, 'refused', `product ${ids.de}`)
  assert.deepEqual(result.missingLocales[0]!.locales, ['de', 'fr', 'es'])
})

test('names and codes that belong to two things are listed, and neither is imported', async () => {
  const shop = world()
  shop.term('pwb-brand', { en: 'Acme' })
  shop.term('pwb-brand', { en: 'ACME' })
  shop.attribute('pa_colour', 'Colour')
  shop.attribute('pa_filament-colour', 'Colour')
  shop.attribute('pa_size', 'Size')
  shop.attribute('pa_stars', '★')
  shop.term('pa_size', { en: '0.4' })
  shop.term('pa_size', { en: '0-4' })
  shop.term('pa_size', { en: 'Large' })
  shop.term('pa_size', { en: 'large' })
  shop.term('pa_size', { en: '★★' })
  const result = await plan(shop)
  assert.equal(result.brands, 0)
  listed(result, 'nameTaken', 'another shop term has that name')
  listed(result, 'attributeSameLabel', 'Colour (pa_colour) and Colour (pa_filament-colour)')
  listed(result, 'sameCode', '0.4')
  listed(result, 'mergedValues', 'Size: Large')
  listed(result, 'noCode', '★')
  listed(result, 'noCode', '★★')
  assert.deepEqual([result.attributes, result.values], [1, 1])
})

test('a name already stored for another shop term, and a stored label a rename would repeat, are listed', async () => {
  const shop = world()
  shop.attribute('pa_material', 'Material')
  const plus = shop.term('pa_material', { en: 'PLA+' })
  state.brands.push({ id: 'b1', name: 'Acme', nameNormalized: 'acme', copy: {} } as never)
  const acme = shop.term('pwb-brand', { en: 'Acme' })
  state.links.push({ connector: 'woocommerce', kind: 'brand', externalTermId: '1', imsId: 'b1', locale: 'en' } as never)
  shop.shop.terms.push({ id: '1', taxonomy: 'pwb-brand', locale: 'en', group: null, parent_id: null, slug: 'other', name: 'Other', description: '', order: null, swatch: null, seo: { title: null, description: null, focus_keyphrase: null, noindex: false, canonical: null } })
  state.attributes.push({ id: 'at1', code: 'material', label: { en: 'Material' }, type: 'list', usedForVariations: false, values: [
    { id: 'v1', code: 'pla', label: { en: 'PLA+' } },
  ] } as never)
  const result = await plan(shop)
  listed(result, 'nameTaken', `brand Acme (shop term ${acme.en})`)
  listed(result, 'equalLabels', `shop term ${plus.en}`)
})

test('variants: values come from the shop variation, and every variant without values is listed', async () => {
  const shop = world()
  shop.attribute('pa_colour', 'Colour')
  const red = shop.term('pa_colour', { en: 'Red' })
  stored('P', { type: 'VARIABLE' })
  for (const sku of ['P-1', 'P-2', 'P-3', 'P-4', 'P-5']) stored(sku, { type: 'VARIANT', parentId: 'id-P' })
  const ids = shop.family({ sku: 'P', attributes: [shop.uses('pa_colour', [red.en!], true)] }, ['en'])
  const value = (term_id: string | null, text: string) => [{ key: 'pa_colour', taxonomy: 'pa_colour', term_id, value: text }]
  shop.variations(ids.en!, [
    { sku: 'P-1', name: 'P - Blue', variation_values: value(red.en!, 'red') },
    { sku: 'P-2', variation_values: value(red.en!, 'red') },
    { sku: 'P-3', variation_values: value(null, '') },
    { sku: 'P-4', variation_values: value('999999', 'gone') },
    { sku: 'P-X', variation_values: [] },
  ])
  const result = await plan(shop)
  listed(result, 'repeatedValues', 'P-1, P-2')
  listed(result, 'noValues', 'P-3')
  listed(result, 'noValues', 'P-4')
  listed(result, 'noValues', /P-5 .*no such variation/)
  listed(result, 'notInIms', 'P-X')
  listed(result, 'variationsWithoutLanguage', 'P-1')
  assert.equal(result.variants, 4)
})

test('old variant options of products the shop does not have: ambiguous, repeated and unreadable names, and refused products', async () => {
  const shop = world()
  const option = (name: string, values: string, sortOrder = 0) => ({ name, values, sortOrder })
  const parent = (sku: string, options: ReturnType<typeof option>[], names: string[]) => {
    const variants = names.map((name, index) => stored(`${sku}-${index + 1}`, { name, type: 'VARIANT', parentId: `id-${sku}` }))
    const row = stored(sku, { name: sku, type: 'VARIABLE' })
    state.optionParents.push({ ...row, options, variants } as never)
  }
  parent('KIT', [option('Primary', 'Red,Black'), option('Accent', 'Red,Black', 1)], ['KIT - Red Black', 'KIT - Red Red', 'KIT - Red Red', 'KIT - Green'])
  parent('BAD', [option('Material', 'PLA,PLA!')], [])
  // A shop with no product at all is not believed: old options are read only beside a whole, non-empty list.
  stored('OTHER')
  shop.family({ sku: 'OTHER' }, ['en'])
  const result = await plan(shop)
  listed(result, 'ambiguousNames', /KIT-1 \(of KIT\): reads, or may read, as /)
  listed(result, 'repeatedValues', 'KIT-2')
  listed(result, 'noValues', /KIT-4 .*no combination/)
  listed(result, 'noValues', /KIT-1 .*more than one reading/)
  listed(result, 'attributesRefused', 'BAD')
})

test('what a person must know about pages, barcodes, pictures and text is listed by SKU', async () => {
  const shop = world()
  stored('A', { barcode: '4006381333931' })
  state.barcodes.push({ id: 'id-A', sku: 'A', barcode: '4006381333931' })
  stored('B')
  stored('C')
  const brand = shop.term('pwb-brand', { en: 'Acme' })
  const other = shop.term('pwb-brand', { en: 'Other' })
  shop.family({
    sku: 'A', gtin: '5012345678900', visibility: 'catalog', status: 'draft', brand_ids: [brand.en, other.en],
    swatches: { kind: 'image' },
    seo: { title: null, description: null, focus_keyphrase: null, noindex: true, canonical: null },
    description: '<p>Hello [gallery ids="1"] [nope a="1"]</p><video src="https://youtu.be/abc?secret=1"></video><iframe src="http://bad.example/x"></iframe><marquee>moving</marquee>',
    images: [{ id: '1', url: null, alt: null }],
  }, ['en', 'de'], (locale) => (locale === 'de' ? { machine: null, images: [{ id: '2', url: 'https://shop.example/de.jpg', alt: null }] } : { slug: 'A_Slug' }))
  shop.family({ sku: 'B', gtin: '123', slug: 'same' }, ['en', 'fr'], (locale) => (locale === 'fr' ? { machine: { untouched: false, source_current: false } } : { slug: 'same' }))
  shop.family({ sku: 'C', gtin: '4006381333931' }, ['en'], () => ({ slug: 'same' }))
  const result = await plan(shop)
  listed(result, 'gtinDifferent', 'A (')
  listed(result, 'gtinRefused', /123 is not a GTIN/)
  listed(result, 'gtinRefused', 'already the barcode of A')
  listed(result, 'visibility', 'catalog')
  listed(result, 'unpublishedInShop', 'draft')
  listed(result, 'severalBrands', 'Acme, Other')
  listed(result, 'swatches', 'image')
  listed(result, 'noindex', 'A (')
  listed(result, 'shortcodesRemoved', 'gallery')
  listed(result, 'shortcodesUnknown', 'nope')
  listed(result, 'videos', 'https://youtu.be/abc')
  listed(result, 'videosLeftOut', 'http://bad.example/x')
  listed(result, 'textLost', 'marquee')
  listed(result, 'slugChanged', 'A_Slug is written a-slug')
  listed(result, 'slugTaken', 'C (')
  listed(result, 'picturesWithoutFile', 'shop picture 1')
  listed(result, 'picturesOnlyInCopy', 'de.jpg')
  listed(result, 'translationStateUnknown', 'A (')
  listed(result, 'staleTranslations', 'B (')
  assert.ok(!JSON.stringify(result).includes('secret=1'), 'the query of an address is not listed')
})

test('terms: no English page, one slug in two languages, a changed category name, a primary category that changes', async () => {
  const shop = world()
  stored('A', { categoryId: 'c-old' })
  state.categories.push({ id: 'c-old', name: 'Old', nameNormalized: 'old' } as never, { id: 'c-kept', name: 'Kept', nameNormalized: 'kept' } as never)
  shop.attribute('pa_colour', 'Colour')
  shop.term('pa_colour', { en: 'Red' }, { slug: 'same' })
  shop.term('pa_colour', { de: 'Rot' }, { slug: 'same' })
  const category = shop.term('product_cat', { en: 'Renamed' })
  state.links.push({ connector: 'woocommerce', kind: 'category', externalTermId: category.en!, imsId: 'c-kept', locale: 'en' } as never)
  shop.family({ sku: 'A', category_ids: [category.en], primary_category_id: category.en }, ['en'])
  const result = await plan(shop)
  listed(result, 'notImported', 'no English term')
  listed(result, 'slugTwoLanguages', 'pa_colour same')
  listed(result, 'categoryRenamed', 'kept')
  listed(result, 'primaryChanges', 'from old to renamed')
})

test("a product's own attributes: stored differences and the translations that differ between products", async () => {
  const shop = world()
  for (const sku of ['A', 'B', 'C']) stored(sku)
  state.attributes.push({ id: 'at1', code: 'length', label: { en: 'Length' }, type: 'list', usedForVariations: true, values: [] } as never)
  const german = ['Länge', 'Länge', 'Laenge']
  for (const [index, sku] of ['A', 'B', 'C'].entries()) {
    shop.family({ sku, attributes: [shop.uses('Length', ['1 m'])] }, ['en', 'de'], (locale) => (locale === 'de' ? { attributes: [{ ...shop.uses('Length', ['1 m']), name: german[index]! }] } : {}))
  }
  const result = await plan(shop)
  listed(result, 'ownTranslationsDiffer', 'Länge (2), Laenge (1)')
  listed(result, 'storedDiffers', 'type list, not text')
})

test('a group the IMS masters or once mastered: the rows that differ are listed, and a once-mastered one asks for a confirmation', async () => {
  const shop = world()
  state.masters = { ...state.masters, content: 'ims' }
  state.onceIms = ['taxonomy']
  stored('A', { brandId: 'b-old', catalogueVisible: false })
  state.brands.push({ id: 'b-old', name: 'Old', nameNormalized: 'old', copy: {} } as never)
  state.copies.set('id-A', [{ locale: 'en', name: 'Entered in the IMS', slug: 'a-en', shortDescription: null, description: null, specs: [], titleOverride: null, seoDescription: null, shareImageMediaId: null, noindex: false, canonicalOverride: null, focusKeyphrase: null } as never])
  const brand = shop.term('pwb-brand', { en: 'Acme' })
  shop.family({ sku: 'A', brand_ids: [brand.en] }, ['en'])
  const result = await plan(shop)
  assert.deepEqual(result.imsGroups, ['content'])
  assert.deepEqual(result.confirmationNeeded, ['taxonomy'])
  listed(result, 'imsDifferences', /content: name/)
  listed(result, 'imsDifferences', /content: catalogueVisible/)
  listed(result, 'imsDifferences', /taxonomy: brand/)
})

test('every list of the plan and of a run is explained in the documentation', async () => {
  const { PLAN_LISTS } = await load()
  const { APPLY_LISTS } = await import('@/lib/domain/product-master/import/apply')
  const docs = readFileSync(new URL('../../../docs/product-master.md', import.meta.url), 'utf8')
  for (const list of [...Object.keys(PLAN_LISTS), ...Object.keys(APPLY_LISTS)]) assert.ok(docs.includes(`\`${list}\``), `${list} is not in docs/product-master.md`)
})

const analyse = async (shop: ReturnType<typeof fixtureShop>) => (await load()).analyseProductMasterImport(shop.port(), { shopHosts: ['shop.example'] })

test('a choice for an attribute the parent does not use for variations is ignored, as the shop does, and counted once per parent', async () => {
  const shop = world()
  shop.attribute('pa_colour', 'Colour')
  shop.attribute('pa_material', 'Material')
  const red = shop.term('pa_colour', { en: 'Red' })
  const blue = shop.term('pa_colour', { en: 'Blue' })
  const pla = shop.term('pa_material', { en: 'PLA' })
  stored('P', { type: 'VARIABLE' })
  for (const sku of ['P-1', 'P-2', 'P-3']) stored(sku, { type: 'VARIANT', parentId: 'id-P' })
  const attributes = (length: string) => [shop.uses('pa_colour', [red.en!, blue.en!], true), shop.uses('pa_material', [pla.en!]), shop.uses('Length', [length])]
  const ids = shop.family({ sku: 'P', attributes: attributes('1 m') }, ['en', 'de'], (locale) => (locale === 'de' ? { attributes: attributes('ein Meter') } : {}))
  const choice = (key: string, taxonomy: string | null, term_id: string | null, value: string) => ({ key, taxonomy, term_id, value })
  const colour = (term: string) => choice('pa_colour', 'pa_colour', term, 'x')
  for (const locale of ['en', 'de'] as const) {
    const length = choice('length', null, null, locale === 'en' ? '1 m' : 'falsch')
    shop.variations(ids[locale]!, [
      { sku: 'P-1', variation_values: [colour(red.en!), choice('pa_material', 'pa_material', null, ''), length] },
      { sku: 'P-2', variation_values: [colour(blue.en!), choice('gone', null, null, '9 m'), choice('pa_material', 'pa_material', pla.en!, 'pla')] },
      // Only leftovers: the attribute it needs has no choice.
      { sku: 'P-3', variation_values: [choice('pa_material', 'pa_material', pla.en!, 'pla'), choice('length', null, null, '7 m')] },
    ])
  }
  // Another product uses the own attribute for variations, so it has values, and their translations come from the variations of products that do.
  stored('Q')
  shop.family({ sku: 'Q', attributes: [shop.uses('Length', ['1 m'], true)] }, ['en'])
  const { plan: result, intents } = await analyse(shop)
  const [family] = intents.families
  assert.deepEqual(family!.variants.map((variant) => [variant.sku, variant.holds.map((hold) => hold.attribute)]), [['P-1', ['pa_colour']], ['P-2', ['pa_colour']], ['P-3', []]])
  assert.deepEqual(lines(result, 'noValues').map((line) => line.split(' ')[0]), ['P-3'])
  assert.equal(result.findings.leftoverChoices.length, 1)
  listed(result, 'leftoverChoices', /^P \(P en\): 6 choices of its variations .*gone, Length, Material/)
  const length = intents.attributes.find((attribute) => attribute.key === 'own:length')!
  assert.deepEqual([length.usedForVariations, [...length.values.keys()]], [true, ['1-m']])
  // Nor does a leftover choice pair a translation.
  assert.equal(length.values.get('1-m')!.label.de, undefined)
  const { NEEDS_PERSON } = await load()
  assert.ok(!NEEDS_PERSON.includes('leftoverChoices'))
})

/** A shop with one attribute whose terms carry equal English labels. */
function twins(shop: ReturnType<typeof fixtureShop>) {
  shop.attribute('pa_colour', 'Colour')
  const first = shop.term('pa_colour', { en: 'Black', de: 'Schwarz' }, { swatch: { colour: '#000000' } })
  const second = shop.term('pa_colour', { en: 'black', de: 'Tiefschwarz' }, { swatch: { colour: '#111111' } })
  return { first, second }
}

test('terms of one attribute with the same English label become one value of the term with the most uses', async () => {
  const shop = world()
  const { first, second } = twins(shop)
  stored('A')
  stored('B')
  stored('P', { type: 'VARIABLE' })
  stored('P-1', { type: 'VARIANT', parentId: 'id-P' })
  shop.family({ sku: 'A', attributes: [shop.uses('pa_colour', [second.en!])] }, ['en'])
  shop.family({ sku: 'B', attributes: [shop.uses('pa_colour', [second.en!])] }, ['en'])
  const ids = shop.family({ sku: 'P', attributes: [shop.uses('pa_colour', [first.en!, second.en!], true)] }, ['en'])
  shop.variations(ids.en!, [{ sku: 'P-1', variation_values: [{ key: 'pa_colour', taxonomy: 'pa_colour', term_id: first.en, value: 'x' }] }])
  const { plan: result, intents } = await analyse(shop)
  const colour = intents.attributes.find((attribute) => attribute.key === 'pa_colour')!
  assert.equal(result.values, 1)
  const [value] = [...colour.values.values()]
  assert.deepEqual([value!.key, value!.label.en, value!.swatchHex, value!.skip], [second.en, 'black', '#111111', null])
  assert.deepEqual(value!.terms.map((term) => term.externalTermId).sort(), [first.en, first.de, second.en, second.de].sort())
  // Every German term is used by nothing: the lowest id.
  assert.equal(value!.label.de, 'Schwarz')
  const holds = intents.families.flatMap((family) => [family, ...family.variants]).map((item) => [item.sku, item.holds])
  assert.deepEqual(holds, ['A', 'B', 'P', 'P-1'].map((sku) => [sku, [{ attribute: 'pa_colour', values: [second.en] }]]))
  assert.deepEqual([lines(result, 'equalLabels'), lines(result, 'noValues'), lines(result, 'notAssigned')], [[], [], []])
  listed(result, 'mergedValues', /Colour: black .*de Schwarz, Tiefschwarz.*#111111, #000000/)
  const { NEEDS_PERSON } = await load()
  assert.ok(!NEEDS_PERSON.includes('mergedValues'))
})

test('equal labels whose terms are linked to two stored values are not merged', async () => {
  const shop = world()
  const { first, second } = twins(shop)
  state.attributes.push({ id: 'at1', code: 'colour', label: { en: 'Colour' }, type: 'list', usedForVariations: false, values: [{ id: 'v1', code: 'black', label: { en: 'Black' } }, { id: 'v2', code: 'noir', label: { en: 'Noir' } }] } as never)
  for (const [externalTermId, imsId] of [[first.en!, 'v1'], [second.en!, 'v2']]) state.links.push({ connector: 'woocommerce', kind: 'value', externalTermId, imsId, locale: 'en' } as never)
  const { plan: result, intents } = await analyse(shop)
  const values = [...intents.attributes.find((attribute) => attribute.key === 'pa_colour')!.values.values()]
  assert.deepEqual([values.length, values.filter((value) => !value.skip).length, result.values], [2, 0, 0])
  listed(result, 'equalLabels', /linked to two stored values/)
  assert.deepEqual(lines(result, 'mergedValues'), [])
})

/** Two terms linked to one stored value `Black`, as a merge left them. */
function renamedApart(shop: ReturnType<typeof fixtureShop>, one: string, other: string) {
  shop.attribute('pa_colour', 'Colour')
  const first = shop.term('pa_colour', { en: one, de: `${one} de` })
  const second = shop.term('pa_colour', { en: other })
  state.attributes.push({ id: 'at1', code: 'colour', label: { en: 'Colour' }, type: 'list', usedForVariations: false, values: [{ id: 'v1', code: 'black', label: { en: 'Black' } }] } as never)
  for (const externalTermId of [first.en!, first.de!, second.en!]) state.links.push({ connector: 'woocommerce', kind: 'value', externalTermId, imsId: 'v1', locale: externalTermId === first.de ? 'de' : 'en' } as never)
  return { first, second }
}
const valuesOf = (intents: Awaited<ReturnType<typeof analyse>>['intents']) => intents.attributes.find((attribute) => attribute.key === 'pa_colour')!.values

test('a term renamed away from a value it shares becomes a value of its own, and loses its link', async () => {
  const shop = world()
  const { first, second } = renamedApart(shop, 'Onyx', 'Black')
  const { plan: result, intents } = await analyse(shop)
  const [kept, renamed] = [valuesOf(intents).get(second.en!)!, valuesOf(intents).get(first.en!)!]
  assert.deepEqual([kept.skip, kept.storedId, kept.unlink], [null, 'v1', []])
  assert.deepEqual([renamed.skip, renamed.storedId, renamed.unlink.sort()], [null, null, [first.en!, first.de!].sort()])
  assert.deepEqual(lines(result, 'nameTaken'), [])
  listed(result, 'mergedValues', /Onyx.*value of its own/)
})

test('where no term keeps the label of the shared value, nothing is unlinked and each is named', async () => {
  const shop = world()
  const { first, second } = renamedApart(shop, 'Onyx', 'Jet')
  const { plan: result, intents } = await analyse(shop)
  for (const id of [first.en!, second.en!]) assert.deepEqual([!!valuesOf(intents).get(id)!.skip, valuesOf(intents).get(id)!.unlink], [true, []])
  listed(result, 'nameTaken', 'Onyx')
  listed(result, 'nameTaken', 'Jet')
})

test('a respelling with the same code leaves the value to the term that kept its label', async () => {
  const shop = world()
  const { first, second } = renamedApart(shop, 'Black!', 'Black')
  const { plan: result, intents } = await analyse(shop)
  assert.deepEqual([valuesOf(intents).get(second.en!)!.skip, !!valuesOf(intents).get(first.en!)!.skip], [null, true])
  listed(result, 'sameCode', 'Black!')
})

test('a use for variations that cannot change any more is kept as stored, and named for a person', async () => {
  const shop = world()
  shop.attribute('pa_colour', 'Colour')
  const red = shop.term('pa_colour', { en: 'Red' })
  state.attributes.push({ id: 'at1', code: 'colour', label: { en: 'Colour' }, type: 'list', usedForVariations: false, values: [] } as never)
  state.usedAttributes.add('at1')
  stored('A')
  shop.family({ sku: 'A', attributes: [shop.uses('pa_colour', [red.en!], true)] }, ['en'])
  const { plan: result, intents } = await analyse(shop)
  const colour = intents.attributes.find((attribute) => attribute.key === 'pa_colour')!
  assert.deepEqual([colour.skip, colour.usedForVariations], [null, false])
  listed(result, 'storedRefused', /Colour: .*used for variations/)
  assert.deepEqual(intents.families[0]!.holds.length, 1)
  const { NEEDS_PERSON } = await load()
  assert.ok(NEEDS_PERSON.includes('storedRefused'))
})

test('an attribute stored with a type that cannot take the values is refused by the plan, with what products hold of it', async () => {
  const shop = world()
  state.attributes.push({ id: 'at1', code: 'length', label: { en: 'Length' }, type: 'text', usedForVariations: false, values: [] } as never)
  stored('A')
  shop.family({ sku: 'A', attributes: [shop.uses('Length', ['1 m'], true)] }, ['en'])
  const { plan: result, intents } = await analyse(shop)
  assert.ok(intents.attributes.find((attribute) => attribute.key === 'own:length')!.skip)
  listed(result, 'storedRefused', /Length: .*type text/)
  listed(result, 'notAssigned', 'Length')
})

test('a category whose parent is not imported is not imported either, and its products are told', async () => {
  const shop = world()
  const orphaned = shop.term('product_cat', { de: 'Nur Deutsch' })
  const child = shop.term('product_cat', { en: 'Child' })
  const grandchild = shop.term('product_cat', { en: 'Grandchild' })
  for (const term of shop.shop.terms as { id: string; parent_id: string | null }[]) {
    if (term.id === child.en) term.parent_id = orphaned.de!
    if (term.id === grandchild.en) term.parent_id = child.en!
  }
  stored('A')
  shop.family({ sku: 'A', category_ids: [grandchild.en] }, ['en'])
  const { plan: result, intents } = await analyse(shop)
  assert.deepEqual(intents.categories, [])
  listed(result, 'notImported', /category Child: its parent category is not imported/)
  listed(result, 'notImported', /category Grandchild: its parent category is not imported/)
  listed(result, 'notAssigned', 'categories')
})

test('a slug that another brand or category keeps is decided by the plan', async () => {
  const shop = world()
  state.brands.push({ id: 'b-old', name: 'Gone', nameNormalized: 'gone', copy: { en: { slug: 'acme', description: null, seo: {} } } } as never)
  state.categories.push({ id: 'c-old', name: 'Gone', nameNormalized: 'gone' } as never)
  state.categoryCopies.push({ categoryId: 'c-old', locale: 'en', name: 'Gone', slug: 'spools', description: null, seo: {} } as never)
  const brand = shop.term('pwb-brand', { en: 'Acme' })
  shop.term('product_cat', { en: 'Spools' })
  stored('A')
  shop.family({ sku: 'A', brand_ids: [brand.en] }, ['en'])
  const { plan: result, intents } = await analyse(shop)
  assert.ok(intents.brands[0]!.skip)
  assert.deepEqual(intents.categories.map((category) => [category.name, category.texts.length]), [['Spools', 0]])
  listed(result, 'slugTaken', /brand Acme.*acme/)
  listed(result, 'slugTaken', /category Spools.*spools/)
  listed(result, 'notAssigned', 'brand')
})

test('a brand whose terms are linked to two brands is refused by the plan', async () => {
  const shop = world()
  const brand = shop.term('pwb-brand', { en: 'Acme', de: 'Acme' })
  for (const [externalTermId, imsId, locale] of [[brand.en!, 'b1', 'en'], [brand.de!, 'b2', 'de']]) state.links.push({ connector: 'woocommerce', kind: 'brand', externalTermId, imsId, locale } as never)
  const { plan: result, intents } = await analyse(shop)
  assert.ok(intents.brands[0]!.skip)
  listed(result, 'nameTaken', 'linked to different brands')
})

test('a left-over choice of a translated variation pairs no translation', async () => {
  const shop = world()
  stored('P', { type: 'VARIABLE' })
  stored('P-1', { type: 'VARIANT', parentId: 'id-P' })
  const ids = shop.family({ sku: 'P', attributes: [shop.uses('Length', ['1 m'], true)] }, ['en', 'de'], (locale) => (locale === 'de' ? { attributes: [shop.uses('Length', ['ein Meter'])] } : {}))
  for (const locale of ['en', 'de'] as const) {
    shop.variations(ids[locale]!, [{ sku: 'P-1', variation_values: [{ key: 'length', taxonomy: null, term_id: null, value: locale === 'en' ? '1 m' : 'falsch' }] }])
  }
  const { intents } = await analyse(shop)
  assert.equal(intents.attributes.find((attribute) => attribute.key === 'own:length')!.values.get('1-m')!.label.de, undefined)
})

/** A simple product Z and a variant of A-V that the shop gives one slug. */
function slugClash(shop: ReturnType<typeof fixtureShop>, more: Record<string, unknown>[] = []) {
  stored('A-V', { type: 'VARIABLE' })
  stored('A-V 1', { id: 'id-V1', type: 'VARIANT', parentId: 'id-A-V' })
  stored('Z')
  const ids = shop.family({ sku: 'A-V' }, ['en'])
  shop.variations(ids.en!, [{ sku: 'A-V 1', slug: 'same', description: '<p>Own</p>', variation_values: [] }])
  shop.family({ sku: 'Z' }, ['en'], () => ({ slug: 'same' }))
  for (const over of more) shop.family(over, ['en'], () => over)
}
const slugsIn = (families: { sku: string; copies: { fields: { slug: string } }[]; variants: { sku: string; copies: { fields: { slug: string } }[] }[] }[]) =>
  Object.fromEntries(families.flatMap((family) => [family, ...family.variants]).map((item) => [item.sku, item.copies[0]?.fields.slug]))
/** A copy the IMS holds, as an import left it. */
function copy(productId: string, slug: string, editedHere = false) {
  state.copies.set(productId, [{ productId, locale: 'en', name: slug, slug, shortDescription: null, description: null, specs: [], seo: {}, editedHere } as never])
  state.slugs.push({ productId, locale: 'en', slug } as never)
}

test('a variant never takes a slug from a product: it gets its SKU behind it', async () => {
  const shop = world()
  slugClash(shop)
  const { plan: result, intents } = await analyse(shop)
  assert.deepEqual([slugsIn(intents.families).Z, slugsIn(intents.families)['A-V 1']], ['same', 'same-a-v-1'])
  assert.deepEqual(lines(result, 'slugTaken'), [])
  listed(result, 'slugChanged', 'same is written same-a-v-1')
  assert.deepEqual(intents.families[0]!.variants[0]!.incompleteFor.filter((why) => why.includes('slug')), [])
})

test('where the address with the SKU is taken too, the copy of the variant is not saved', async () => {
  const shop = world()
  stored('Y')
  slugClash(shop, [{ sku: 'Y', slug: 'same-a-v-1' }])
  const { plan: result, intents } = await analyse(shop)
  assert.equal(slugsIn(intents.families)['A-V 1'], undefined)
  listed(result, 'slugTaken', 'en: same-a-v-1')
})

test('a variant keeps the address with its SKU once stored, also when nobody wants the other any more', async () => {
  const shop = world()
  slugClash(shop)
  shop.shop.groups.pop()
  copy('id-V1', 'same-a-v-1')
  const { plan: result, intents } = await analyse(shop)
  assert.equal(slugsIn(intents.families)['A-V 1'], 'same-a-v-1')
  assert.deepEqual([intents.slugMoves, lines(result, 'slugTaken')], [[], []])
})

test('a variant that holds the address a product now wants gives it up', async () => {
  const shop = world()
  slugClash(shop)
  copy('id-V1', 'same')
  const { plan: result, intents } = await analyse(shop)
  assert.deepEqual([slugsIn(intents.families).Z, slugsIn(intents.families)['A-V 1']], ['same', 'same-a-v-1'])
  assert.deepEqual(intents.slugMoves.flat().map((move) => [move.productId, move.from, move.to]), [['id-V1', 'same', 'same-a-v-1']])
  assert.deepEqual(lines(result, 'slugTaken'), [])
})

test('a variant copy a person edited keeps its address, and the product is told it is taken', async () => {
  const shop = world()
  slugClash(shop)
  copy('id-V1', 'same', true)
  const { plan: result, intents } = await analyse(shop)
  assert.deepEqual([intents.slugMoves, slugsIn(intents.families)['A-V 1']], [[], 'same'])
  listed(result, 'slugTaken', 'Z (')
})

test('a picture the shop has no file for does not hold the first publication back', async () => {
  const shop = world()
  stored('A')
  shop.family({ sku: 'A', images: [{ id: '1', url: null, alt: null }] }, ['en'])
  const { plan: result, intents } = await analyse(shop)
  assert.deepEqual(intents.families[0]!.incompleteFor, [])
  listed(result, 'picturesWithoutFile', 'shop picture 1')
})

test('a product of the shop that this run does not write still has first right to its slug', async () => {
  const shop = world()
  slugClash(shop)
  const { intents } = await (await load()).analyseProductMasterImport(shop.port(), { shopHosts: ['shop.example'], onlySkus: ['A-V'] })
  assert.equal(slugsIn(intents.families)['A-V 1'], 'same-a-v-1')
})

test('a holder whose move a person\'s copy holds keeps its slug, and the variant takes the form with its SKU', async () => {
  const shop = world()
  slugClash(shop)
  for (const raw of Object.values(shop.shop.products) as { sku: string | null; slug: string }[]) if (raw.sku === 'Z') raw.slug = 'moved'
  copy('id-Z', 'same')
  state.copies.get('id-Z')!.push({ productId: 'id-Z', locale: 'de', name: 'x', slug: 'eigen', shortDescription: null, description: null, specs: [], seo: {}, editedHere: true } as never)
  state.slugs.push({ productId: 'id-Z', locale: 'de', slug: 'eigen' } as never)
  shop.shop.groups.pop()
  shop.family({ sku: 'Z' }, ['en', 'de'], (locale) => ({ slug: locale === 'en' ? 'moved' : 'andere' }))
  const { plan: result, intents } = await analyse(shop)
  assert.equal(slugsIn(intents.families)['A-V 1'], 'same-a-v-1')
  assert.deepEqual(lines(result, 'slugTaken'), [])
})

test('a category term linked to another category is left out by the plan', async () => {
  const shop = world()
  state.categories.push({ id: 'c1', name: 'Spools', nameNormalized: 'spools' } as never, { id: 'c2', name: 'Other', nameNormalized: 'other' } as never)
  const category = shop.term('product_cat', { en: 'Spools', de: 'Spulen' })
  for (const [externalTermId, imsId, locale] of [[category.en!, 'c1', 'en'], [category.de!, 'c2', 'de']]) state.links.push({ connector: 'woocommerce', kind: 'category', externalTermId, imsId, locale } as never)
  const { plan: result, intents } = await analyse(shop)
  assert.deepEqual(intents.categories[0]!.texts.map((text) => text.locale), ['en'])
  listed(result, 'nameTaken', /category Spools.*linked to another category/)
})

test('a product of the shop that the IMS does not have still has first right to its slug', async () => {
  const shop = world()
  stored('A-V', { type: 'VARIABLE' })
  stored('A-V 1', { id: 'id-V1', type: 'VARIANT', parentId: 'id-A-V' })
  const ids = shop.family({ sku: 'A-V' }, ['en'])
  shop.variations(ids.en!, [{ sku: 'A-V 1', slug: 'same', description: '<p>Own</p>', variation_values: [] }])
  shop.family({ sku: 'UNKNOWN' }, ['en'], () => ({ slug: 'same' }))
  const { intents } = await analyse(shop)
  assert.equal(slugsIn(intents.families)['A-V 1'], 'same-a-v-1')
})

test('a holder whose move waits for another product that a person\'s copy holds keeps its slug', async () => {
  const shop = world()
  slugClash(shop)
  stored('Y')
  for (const raw of Object.values(shop.shop.products) as { sku: string | null; slug: string }[]) if (raw.sku === 'Z') raw.slug = 'taken-by-y'
  shop.family({ sku: 'Y' }, ['en'], () => ({ slug: 'elsewhere' }))
  copy('id-Z', 'same')
  copy('id-Y', 'taken-by-y', true)
  const { plan: result, intents } = await analyse(shop)
  assert.equal(slugsIn(intents.families)['A-V 1'], 'same-a-v-1')
  assert.deepEqual(lines(result, 'slugTaken'), [])
})

test('what the IMS refuses in a term is decided by the plan', async () => {
  const shop = world()
  stored('A')
  shop.attribute('pa_colour', 'Colour')
  const value = shop.term('pa_colour', { en: 'Red\u202e' })
  const brand = shop.term('pwb-brand', { en: 'B'.repeat(600) })
  const long = shop.term('product_cat', { en: 'C'.repeat(101) })
  const child = shop.term('product_cat', { en: 'Child' })
  for (const term of shop.shop.terms as { id: string; parent_id: string | null }[]) if (term.id === child.en) term.parent_id = long.en!
  shop.family({ sku: 'A', brand_ids: [brand.en], category_ids: [long.en], attributes: [shop.uses('pa_colour', [value.en!]), shop.uses('Note', ['x\u202e'])] }, ['en'])
  const { plan: result, intents } = await analyse(shop)
  assert.deepEqual(intents.categories, [])
  assert.ok(intents.brands[0]!.skip)
  listed(result, 'invalidText', /category C+.*longer than 100/)
  listed(result, 'invalidText', 'brand B')
  listed(result, 'invalidText', 'value Red')
  listed(result, 'invalidText', 'category Child')
  listed(result, 'notAssigned', 'attribute Colour')
  listed(result, 'notAssigned', 'attribute Note')
  assert.deepEqual(intents.families[0]!.holds, [])
})

test('a term taken off a shared value that is then refused is not said to become a value of its own', async () => {
  const shop = world()
  renamedApart(shop, 'Red', 'Black')
  const other = shop.term('pa_colour', { en: 'Red' })
  state.attributes[0]!.values.push({ id: 'v2', code: 'red', label: { en: 'Red' } } as never)
  state.links.push({ connector: 'woocommerce', kind: 'value', externalTermId: other.en!, imsId: 'v2', locale: 'en' } as never)
  const { plan: result } = await analyse(shop)
  listed(result, 'equalLabels', 'Red')
  listed(result, 'mergedValues', 'no longer has the label')
  assert.deepEqual(lines(result, 'mergedValues').filter((line) => line.includes('becomes a value of its own')), [])
})

test('a setter that refuses what it is given leaves a line for a person, not a failure', async () => {
  const { runner } = await import('@/lib/domain/product-master/import/apply')
  const r = runner({})
  await r.step('A (a)', 'attributes', async () => ({ ok: false as const, code: 'invalid', message: 'too long' }), { item: 'id-A' })
  assert.deepEqual([r.run.failed, r.run.refusedByIms.length, [...r.blocked.keys()]], [[], 1, ['id-A']])
})

test('a Component in the IMS is listed as not published, like an archived product', async () => {
  const shop = world()
  stored('A', { lifecycleStatus: 'COMPONENT' })
  shop.family({ sku: 'A' })
  const result = await plan(shop)
  listed(result, 'unpublishedInShop', 'a Component in the IMS')
})

test("a variation's own status keeps it from being published although its effective status would not", async () => {
  const shop = world()
  stored('P', { type: 'VARIABLE', lifecycleStatus: 'EOL' })
  stored('P-1', { type: 'VARIANT', parentId: 'id-P', lifecycleStatus: 'EOL', ownLifecycleStatus: 'COMPONENT' })
  stored('P-2', { type: 'VARIANT', parentId: 'id-P', lifecycleStatus: 'EOL', ownLifecycleStatus: 'ARCHIVED' })
  stored('P-3', { type: 'VARIANT', parentId: 'id-P', lifecycleStatus: 'EOL', ownLifecycleStatus: 'ACTIVE' })
  shop.attribute('pa_colour', 'Colour')
  const values = ['Red', 'Blue', 'Green'].map((name) => shop.term('pa_colour', { en: name }).en!)
  const ids = shop.family({ sku: 'P', attributes: [shop.uses('pa_colour', values, true)] }, ['en'])
  shop.variations(ids.en!, values.map((term_id, index) => ({ sku: `P-${index + 1}`, variation_values: [{ key: 'pa_colour', taxonomy: 'pa_colour', term_id, value: 'x' }] })))
  const { plan: result, intents } = await analyse(shop)
  assert.deepEqual(intents.families[0]!.variants.map((variant) => [variant.sku, variant.publishable]), [['P-1', false], ['P-2', false], ['P-3', true]])
  listed(result, 'unpublishedInShop', /P-1.*a Component in the IMS/)
  listed(result, 'unpublishedInShop', /P-2.*archived in the IMS/)
})

test('a variation archived itself is not reported as missing in the shop, also where its row is not re-derived yet', async () => {
  const shop = world()
  stored('P', { type: 'VARIABLE', lifecycleStatus: 'EOL' })
  stored('P-1', { type: 'VARIANT', parentId: 'id-P', lifecycleStatus: 'EOL' })
  stored('P-2', { type: 'VARIANT', parentId: 'id-P', lifecycleStatus: 'EOL', ownLifecycleStatus: 'ARCHIVED' })
  stored('P-3', { type: 'VARIANT', parentId: 'id-P', lifecycleStatus: 'EOL', ownLifecycleStatus: 'ACTIVE' })
  shop.attribute('pa_colour', 'Colour')
  const red = shop.term('pa_colour', { en: 'Red' }).en!
  const ids = shop.family({ sku: 'P', attributes: [shop.uses('pa_colour', [red], true)] }, ['en'])
  shop.variations(ids.en!, [{ sku: 'P-1', variation_values: [{ key: 'pa_colour', taxonomy: 'pa_colour', term_id: red, value: 'x' }] }])
  const missing = lines(await plan(shop), 'noValues').filter((line) => line.includes('no such variation'))
  assert.deepEqual(missing.map((line) => line.split(' ')[0]), ['P-3'])
})

test('a category name is cleaned once, by the one function the category mirror uses', async () => {
  const shop = world()
  const { cleanProductCategoryName, buildProductCategoryPathNormalized } = await import('@/lib/products/categories')
  const tagged = 'Nozzles <em>hardened</em>'
  const encoded = 'Nuts &amp;amp; bolts'
  const parent = shop.term('product_cat', { en: tagged, de: encoded })
  const child = shop.term('product_cat', { en: encoded }, { parent_id: parent.en })
  stored('A')
  shop.family({ sku: 'A', category_ids: [child.en] })
  const { intents } = await analyse(shop)
  const [first, second] = intents.categories
  assert.deepEqual([first!.name, second!.name], [cleanProductCategoryName(tagged), cleanProductCategoryName(encoded)])
  assert.equal(second!.path, buildProductCategoryPathNormalized([cleanProductCategoryName(tagged)!, cleanProductCategoryName(encoded)!]))
  assert.deepEqual(first!.texts.map((text) => [text.locale, text.name]), [['en', cleanProductCategoryName(tagged)], ['de', cleanProductCategoryName(encoded)]])
})
