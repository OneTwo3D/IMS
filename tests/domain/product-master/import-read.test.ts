import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import test from 'node:test'

import { HELPER_READ_ALLOWLIST, helperReadHopRefusal, PRODUCT_MASTER_GROUPS_PATH, PRODUCT_MASTER_PRODUCT_PATH, PRODUCT_MASTER_TERMS_PATH } from '@/lib/connectors/woocommerce/aelia-rates'
import type { CartReferenceDeps } from '@/lib/connectors/woocommerce/cart-reference'
import { signedProductMasterTransport } from '@/lib/connectors/woocommerce/product-master-read'
import { fixtureProductMasterTransport, productMasterReadPort, type ProductMasterFixtures, type ProductMasterTransport } from '@/lib/domain/product-master/import/read'

/** THE PRODUCT IMPORT'S READ PORT: what it accepts from the shop, what it refuses and by which name, and that its signed transport can only read. */

const seo = { title: null, description: null, focus_keyphrase: null, noindex: false, canonical: null }
const product = (id: string, over: Record<string, unknown> = {}) => ({
  id, locale: 'en', type: 'simple', parent_id: null, status: 'publish', password_protected: false, visibility: 'visible', menu_order: 0, sku: 'S-1', gtin: null, name: 'A', slug: 'a', short_description: '', description: '<p>x</p>',
  images: [{ id: '9', url: 'https://shop.example/a.jpg', alt: null }], category_ids: ['3'], primary_category_id: '3', brand_ids: [], primary_brand_id: null, tag_ids: [],
  attributes: [{ key: 'pa_colour', taxonomy: 'pa_colour', name: 'pa_colour', term_ids: ['4'], values: [], position: 0, visible: true, variation: true }],
  variation_values: [{ key: 'pa_colour', taxonomy: 'pa_colour', term_id: '4', value: 'red' }], variation_ids: [], swatches: null, seo, machine: { untouched: true, source_current: false }, modified_gmt: null, ...over,
})
const term = (id: string, over: Record<string, unknown> = {}) => ({ id, taxonomy: 'product_cat', locale: 'en', group: null, parent_id: null, slug: 's', name: 'Nuts &amp; bolts', description: '', order: null, swatch: null, seo, ...over })
const shop = (over: Partial<ProductMasterFixtures> = {}): ProductMasterFixtures => ({ groups: [], products: {}, terms: [], attributes: [{ taxonomy: 'pa_colour', label: 'Colour', type: 'select', order_by: 'menu_order' }], shortcodes: ['video'], ...over })
const port = (over: Partial<ProductMasterFixtures> = {}) => productMasterReadPort(fixtureProductMasterTransport(shop(over)))

function value<T>(read: { ok: true; value: T } | { ok: false; code: string; message: string }): T {
  assert.equal(read.ok, true, read.ok ? '' : `${read.code}: ${read.message}`)
  return (read as { value: T }).value
}

test('a group becomes its English source and one copy per language; a group without English has no source', async () => {
  const page = value(await port({ groups: [{ members: [{ id: '11', locale: 'fr' }, { id: '10', locale: 'en' }, { id: '12', locale: 'de' }] }, { members: [{ id: '20', locale: 'de' }] }] }).translationGroups(1))
  assert.deepEqual(page.groups, [
    { source: { externalId: '10', locale: 'en' }, copies: [{ externalId: '12', locale: 'de' }, { externalId: '11', locale: 'fr' }] },
    { source: null, copies: [{ externalId: '20', locale: 'de' }] },
  ])
  assert.deepEqual([page.pages, page.total, page.refused], [1, 2, []])
})

test('a group that does not hold what it should is named and left out, the others pass', async () => {
  const page = value(await port({
    groups: [
      { members: [{ id: '1', locale: 'en' }, { id: '2', locale: 'en' }] },
      { members: [{ id: '3', locale: null }] },
      { members: [{ id: '4', locale: 'it' }] },
      { members: [{ id: '5', locale: 'en', sku: 'x' }] },
      'nonsense',
      { members: [{ id: '6', locale: 'en' }] },
    ],
  }).translationGroups(1))
  assert.deepEqual(page.groups.map((g) => g.source?.externalId), ['6'])
  assert.deepEqual(page.refused, [
    { externalId: '1', why: 'two products of the group are in the language en' },
    { externalId: '3', why: 'product 3 has no shop language' },
    { externalId: '4', why: 'product 4 has no shop language' },
    { externalId: '5', why: 'the group does not hold what it should in members.0.sku' },
    { externalId: 'unknown', why: 'the group does not hold what it should in answer' },
  ])
})

test('a product is read into the IMS names', async () => {
  const read = value(await port({ products: { '7': product('7') } }).product('7'))
  assert.deepEqual(
    [read.externalId, read.shortDescriptionHtml, read.descriptionHtml, read.images, read.categoryExternalIds, read.primaryCategoryExternalId, read.machine],
    ['7', '', '<p>x</p>', [{ externalImageId: '9', url: 'https://shop.example/a.jpg', alt: null }], ['3'], '3', { untouched: true, sourceCurrent: false }],
  )
  assert.deepEqual(read.attributes, [{ key: 'pa_colour', taxonomy: 'pa_colour', name: 'pa_colour', termExternalIds: ['4'], values: [], position: 0, visible: true, variation: true }])
  assert.deepEqual(read.variationValues, [{ key: 'pa_colour', taxonomy: 'pa_colour', termExternalId: '4', value: 'red' }])
  assert.deepEqual(read.seo, { title: null, description: null, focusKeyphrase: null, noindex: false, canonical: null })
})

test('a product that does not hold what it should fails by its own name, without repeating a value', async () => {
  const products = {
    '1': product('1', { customer_email: 'someone@example.test' }),
    '2': product('2', { sku: 12 }),
    '3': product('3', { locale: 'it' }),
    '4': product('5'),
  }
  const p = port({ products })
  assert.deepEqual(await p.product('1'), { ok: false, code: 'unreadable', message: 'Product 1: the answer of the shop does not hold what it should in customer_email.' })
  assert.deepEqual(await p.product('2'), { ok: false, code: 'unreadable', message: 'Product 2: the answer of the shop does not hold what it should in sku.' })
  assert.deepEqual(await p.product('3'), { ok: false, code: 'unreadable', message: 'Product 3: the answer of the shop does not hold what it should in locale.' })
  // Another product's answer is not taken for this one's.
  assert.deepEqual(await p.product('4'), { ok: false, code: 'unreadable', message: 'Product 4: The answer of the shop could not be read.' })
  assert.deepEqual(await p.product('9'), { ok: false, code: 'not_found', message: 'Product 9: the shop has no such product.' })
  assert.equal((await p.product('x/../1')).ok, false)
})

test('a term that does not hold what it should is named and left out; names lose their HTML entities', async () => {
  const page = value(await port({ terms: [term('3'), term('4', { taxonomy: 'nav_menu' }), term('5', { extra: 1 })] }).terms(1))
  assert.deepEqual(page.terms.map((t) => [t.externalId, t.name]), [['3', 'Nuts & bolts']])
  assert.deepEqual(page.refused, [
    { externalId: '4', why: 'the term does not hold what it should in taxonomy' },
    { externalId: '5', why: 'the term does not hold what it should in extra' },
  ])
  assert.deepEqual(page.attributes, [{ taxonomy: 'pa_colour', label: 'Colour', type: 'select', orderBy: 'menu_order' }])
  assert.deepEqual(page.shortcodes, ['video'])
})

test('page 1 of the terms without the shortcode names fails, so that no shortcode is read as text', async () => {
  const transport: ProductMasterTransport = async () => ({ ok: true, value: { ok: true, default_language: 'en', page: 1, pages: 1, total: 0, terms: [], helper_version: '1.8.1', attributes: [] } })
  const read = await productMasterReadPort(transport).terms(1)
  assert.equal(!read.ok && read.code, 'unreadable')
})

test('a page other than the one asked for is refused', async () => {
  const transport: ProductMasterTransport = async () => ({ ok: true, value: { ok: true, default_language: 'en', page: 2, pages: 3, total: 201, groups: [] } })
  assert.equal((await productMasterReadPort(transport).translationGroups(1)).ok, false)
})

// --- the signed transport ---

const SECRET = 'shared-secret'
function fake(respond: () => Response) {
  const sent: { url: URL; init: RequestInit; options: { hopGate?: (hop: { method: string; url: URL; redirectCount: number }) => string | null; refuseRedirects?: boolean } }[] = []
  const deps: CartReferenceDeps = {
    settings: { url: 'https://shop.example.com', secret: SECRET },
    now: () => 1_700_000_000_000,
    nonce: () => 'ab'.repeat(16),
    fetchImpl: (async (url: URL, init: RequestInit, options: never) => { sent.push({ url, init, options }); return respond() }) as never,
  }
  return { sent, port: productMasterReadPort(signedProductMasterTransport(deps)) }
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

test('the signed transport only gets, signs the page with the path, and passes its own gate', async () => {
  const { sent, port } = fake(() => json({}, 404))
  await port.translationGroups(2)
  await port.product('12')
  await port.terms(3)
  assert.deepEqual(sent.map((s) => s.url.pathname + s.url.search), [`${PRODUCT_MASTER_GROUPS_PATH}?page=2`, `${PRODUCT_MASTER_PRODUCT_PATH}/12`, `${PRODUCT_MASTER_TERMS_PATH}?page=3`])
  for (const request of sent) {
    assert.equal(request.init.method, 'GET')
    assert.equal(request.init.body, undefined)
    assert.equal(request.options.refuseRedirects, true)
    assert.equal(request.options.hopGate!({ method: 'GET', url: request.url, redirectCount: 0 }), null)
    assert.equal(request.options.hopGate!({ method: 'POST', url: request.url, redirectCount: 0 }), 'method')
    const signed = createHmac('sha256', SECRET).update(`1700000000\nGET\n${request.url.pathname}${request.url.search}\n${'ab'.repeat(16)}`).digest('hex')
    assert.equal((request.init.headers as Record<string, string>)['X-OTI-Signature'], signed)
  }
})

test('the allowlist lets the product read carry one id and nothing else', () => {
  assert.deepEqual(HELPER_READ_ALLOWLIST.map((rule) => rule.path).slice(6), [PRODUCT_MASTER_GROUPS_PATH, PRODUCT_MASTER_PRODUCT_PATH, PRODUCT_MASTER_TERMS_PATH])
  const gate = (path: string) => helperReadHopRefusal(new URL('https://shop.example.com'), { method: 'GET', url: new URL(`https://shop.example.com${path}`), redirectCount: 0 })
  assert.equal(gate(`${PRODUCT_MASTER_PRODUCT_PATH}/12`), null)
  for (const path of ['', '/', '/0', '/12x', '/12/edit', '/12/']) assert.equal(gate(`${PRODUCT_MASTER_PRODUCT_PATH}${path}`), 'path', path)
  assert.equal(gate(`${PRODUCT_MASTER_PRODUCT_PATH}/12?page=1`), 'parameter')
  assert.equal(gate(`${PRODUCT_MASTER_TERMS_PATH}?page=0`), 'parameter')
  assert.equal(gate(`${PRODUCT_MASTER_GROUPS_PATH}?ids=1`), 'parameter')
})

test('a shop with an older helper plugin is refused by the version it needs; the plugin\'s own failure is unreadable', async () => {
  const old = await fake(() => json({ code: 'rest_no_route' }, 404)).port.translationGroups(1)
  assert.deepEqual(old, { ok: false, code: 'helper_too_old', message: 'Translation groups, page 1: The onetwoInventory Helper plugin of the shop is older than 1.8.1, which the product import needs, or is not active.' })
  const failed = await fake(() => json({ code: 'oti_pm_product_unreadable' }, 500)).port.product('5')
  assert.equal(!failed.ok && failed.code, 'unreadable')
  const refused = await fake(() => json({}, 401)).port.terms(1)
  assert.equal(!refused.ok && refused.code, 'unauthorised')
})

test('plain text is read without its HTML entities wherever it comes; HTML stays as it is', async () => {
  const encoded = 'Nuts &amp; bolts'
  const read = value(await port({
    products: {
      '7': product('7', {
        name: encoded, description: '<p>a &amp; b</p>', images: [{ id: '9', url: null, alt: encoded }],
        attributes: [{ key: 'thread', taxonomy: null, name: encoded, term_ids: [], values: [encoded], position: 0, visible: true, variation: true }],
        variation_values: [{ key: 'thread', taxonomy: null, term_id: null, value: encoded }],
        seo: { ...seo, title: encoded, description: encoded, focus_keyphrase: encoded },
      }),
    },
  }).product('7'))
  const plain = 'Nuts & bolts'
  assert.deepEqual(
    [read.name, read.images[0]!.alt, read.attributes[0]!.name, read.attributes[0]!.values[0], read.variationValues[0]!.value, read.seo.title, read.seo.description, read.seo.focusKeyphrase, read.descriptionHtml],
    [plain, plain, plain, plain, plain, plain, plain, plain, '<p>a &amp; b</p>'],
  )
  const terms = value(await port({ terms: [term('1', { seo: { ...seo, title: encoded } })], attributes: [{ taxonomy: 'pa_colour', label: encoded, type: 'select', order_by: 'name' }] }).terms(1))
  assert.deepEqual([terms.terms[0]!.name, terms.terms[0]!.seo.title, terms.attributes![0]!.label], [plain, plain, plain])
})

test('names are cleaned as the product sync cleans them: one line, no markup', async () => {
  const marked = '<strong>Nuts</strong>&nbsp; &amp;\n bolts &lt;5 mm'
  const read = value(await port({
    products: {
      '7': product('7', {
        name: marked, attributes: [{ key: 'thread', taxonomy: null, name: marked, term_ids: [], values: [marked], position: 0, visible: true, variation: true }],
        variation_values: [{ key: 'thread', taxonomy: null, term_id: null, value: marked }],
      }),
    },
  }).product('7'))
  const clean = 'Nuts & bolts <5 mm'
  assert.deepEqual([read.name, read.attributes[0]!.name, read.attributes[0]!.values[0], read.variationValues[0]!.value], [clean, clean, clean, clean])
  const terms = value(await port({ terms: [term('1', { name: marked })], attributes: [{ taxonomy: 'pa_colour', label: marked, type: 'select', order_by: 'name' }] }).terms(1))
  assert.deepEqual([terms.terms[0]!.name, terms.attributes![0]!.label], [clean, clean])
})
