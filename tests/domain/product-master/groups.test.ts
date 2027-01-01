import assert from 'node:assert/strict'
import test, { beforeEach, mock } from 'node:test'

import { decideWcProductPush } from '@/lib/connectors/woocommerce/sync/product-push-gate'
import { COPY_FIELD_KEYS, SEO_FIELD_KEYS, SHOP_LOCALES, SOURCE_LOCALE, type ShopLocale } from '@/lib/domain/product-master/copy/types'
import {
  PRODUCT_MASTER_FIELDS,
  PRODUCT_MASTER_GROUPS,
  canMasterInIms,
  groupOfField,
  parseProductMasterMap,
  type ProductMasterGroup,
  type ProductMasterMap,
} from '@/lib/domain/product-master/groups'
import { reservedSettingKeyRefusal } from '@/lib/domain/settings/reserved-setting-keys'
import { findSwitch, resolveSwitchKey } from '@/lib/domain/settings/system-switches'
import { settingKeyWriteRefusal } from '@/lib/domain/settings/writable-setting-keys'

const stored = new Map<string, string>()
const reads: string[] = []
mock.module('@/lib/settings-store', {
  namedExports: {
    getSettingValue: async (key: string) => { reads.push(key); return stored.get(key) ?? null },
    SENSITIVE_SETTING_KEYS: new Set<string>(),
  },
})

const settings = () => import('@/lib/domain/product-master/settings')

beforeEach(() => { stored.clear(); reads.length = 0 })

const ALL_WOO: ProductMasterMap = {
  identity: 'woo', content: 'woo', media: 'woo', taxonomy: 'woo', seo: 'woo',
  translations: 'woo', prices: 'woo', identifiers: 'woo', customs: 'woo',
}

test('the nine groups, in this order', () => {
  assert.deepEqual([...PRODUCT_MASTER_GROUPS], ['identity', 'content', 'media', 'taxonomy', 'seo', 'translations', 'prices', 'identifiers', 'customs'])
  assert.deepEqual([...SHOP_LOCALES], ['en', 'de', 'fr', 'es'])
  assert.equal(SOURCE_LOCALE, 'en')
})

test('the switch reads on only for the exact string true, from product_editor_enabled', async () => {
  const { isProductEditorEnabled, PRODUCT_EDITOR_SWITCH_KEY } = await settings()
  assert.equal(PRODUCT_EDITOR_SWITCH_KEY, 'product_editor_enabled')
  assert.equal(await isProductEditorEnabled(), false, 'absent')
  for (const value of ['false', 'TRUE', '1', 'yes', ' true', '']) {
    stored.set(PRODUCT_EDITOR_SWITCH_KEY, value)
    assert.equal(await isProductEditorEnabled(), false, JSON.stringify(value))
  }
  stored.set(PRODUCT_EDITOR_SWITCH_KEY, 'true')
  assert.equal(await isProductEditorEnabled(), true)
  assert.ok(reads.every((key) => key === 'product_editor_enabled'))
  assert.deepEqual([findSwitch(PRODUCT_EDITOR_SWITCH_KEY)?.kind, findSwitch(PRODUCT_EDITOR_SWITCH_KEY)?.defaultValue, findSwitch(PRODUCT_EDITOR_SWITCH_KEY)?.adminOnly], ['boolean', 'false', true])
})

test('an absent, empty or malformed setting gives every group woo', async () => {
  for (const value of [null, undefined, '', '   ', '{', 'ims', '"ims"', '42', 'true', 'null', '[]', '["content"]', '{"content":']) {
    assert.deepEqual(parseProductMasterMap(value), ALL_WOO, JSON.stringify(value))
  }
  const { getProductMasterMap, PRODUCT_MASTER_SETTING } = await settings()
  assert.equal(PRODUCT_MASTER_SETTING, 'product_master_groups')
  assert.deepEqual(await getProductMasterMap(), ALL_WOO, 'no row')
  stored.set(PRODUCT_MASTER_SETTING, 'not json')
  assert.deepEqual(await getProductMasterMap(), ALL_WOO, 'unreadable row')
  stored.set(PRODUCT_MASTER_SETTING, '{"media":"ims"}')
  assert.deepEqual(await getProductMasterMap(), { ...ALL_WOO, media: 'ims' }, 'the row is read')
})

test('a group missing from the stored object is woo', () => {
  assert.deepEqual(parseProductMasterMap('{"content":"ims"}'), { ...ALL_WOO, content: 'ims' })
  for (const bad of ['"IMS"', '" ims"', 'true', '1', 'null', '{}']) {
    assert.deepEqual(parseProductMasterMap(`{"content":${bad},"media":"ims"}`), { ...ALL_WOO, media: 'ims' }, bad)
  }
})

test('an unknown group name in the stored object is ignored and the rest still parses', () => {
  const map = parseProductMasterMap('{"stock":"ims","__proto__":"ims","constructor":"ims","prices":"ims","seo":"woo"}')
  assert.deepEqual(map, { ...ALL_WOO, prices: 'ims' })
  assert.deepEqual(Object.keys(map).sort(), [...PRODUCT_MASTER_GROUPS].sort())
})

test('a parsed map is a new object each time', () => {
  parseProductMasterMap(null).content = 'ims'
  assert.equal(parseProductMasterMap(null).content, 'woo')
})

// The English group of every editable product field, named as literals (the SeoFields keys as `seo.<key>`).
const ENGLISH: Record<string, ProductMasterGroup> = {
  name: 'content', shortDescription: 'content', description: 'content', specs: 'content', catalogueVisible: 'content', discontinuedRule: 'content', successorProductId: 'content',
  slug: 'seo', seo: 'seo', 'seo.titleOverride': 'seo', 'seo.description': 'seo', 'seo.shareImageMediaId': 'seo', 'seo.noindex': 'seo', 'seo.canonicalOverride': 'seo', 'seo.focusKeyphrase': 'seo',
  brandId: 'taxonomy', categoryId: 'taxonomy', categoryIds: 'taxonomy', primaryCategoryId: 'taxonomy', tagIds: 'taxonomy', attributes: 'taxonomy',
  mediaIds: 'media', imageUrl: 'media', downloads: 'media', 'media.alt': 'media', 'media.title': 'media',
  salesPriceBase: 'prices', salePriceBase: 'prices', salesPriceTaxInclusive: 'prices', saleStartsAt: 'prices', saleEndsAt: 'prices',
  barcode: 'identifiers', mpn: 'identifiers',
  hsCode: 'customs', countryOfOrigin: 'customs', customsDescription: 'customs', wcUsHsCode: 'customs',
  weight: 'customs', widthCm: 'customs', heightCm: 'customs', depthCm: 'customs',
  sku: 'identity', type: 'identity', parentId: 'identity', lifecycleStatus: 'identity', active: 'identity',
}
/** The fields that exist once per language: in de, fr and es they are all `translations`. Every other field has no language of its own. */
const PER_LANGUAGE = ['name', 'shortDescription', 'description', 'specs', 'slug', 'seo', 'seo.titleOverride', 'seo.description', 'seo.shareImageMediaId', 'seo.noindex', 'seo.canonicalOverride', 'seo.focusKeyphrase', 'media.alt', 'media.title']

test('every editable product field maps to exactly one group', () => {
  assert.deepEqual([...PRODUCT_MASTER_FIELDS].sort(), Object.keys(ENGLISH).sort(), 'the field list, each name once')
  for (const [field, group] of Object.entries(ENGLISH)) {
    assert.equal(groupOfField(field, 'en'), group, `${field} in en`)
    for (const locale of ['de', 'fr', 'es'] as const) {
      assert.equal(groupOfField(field, locale), PER_LANGUAGE.includes(field) ? 'translations' : group, `${field} in ${locale}`)
    }
  }
})

test('every key of CopyFields and SeoFields has a group in every language', () => {
  assert.deepEqual(COPY_FIELD_KEYS, ['name', 'slug', 'shortDescription', 'description', 'specs', 'seo'])
  assert.deepEqual(SEO_FIELD_KEYS, ['titleOverride', 'description', 'shareImageMediaId', 'noindex', 'canonicalOverride', 'focusKeyphrase'])
  for (const locale of SHOP_LOCALES) {
    for (const field of [...COPY_FIELD_KEYS, ...SEO_FIELD_KEYS.map((key) => `seo.${key}`)]) assert.ok(groupOfField(field, locale), `${field} in ${locale}`)
  }
})

test('the German name, description, slug and meta description are translations, not content or seo', () => {
  for (const field of ['name', 'description', 'slug', 'seo.description']) assert.equal(groupOfField(field, 'de'), 'translations', field)
})

test('a field or a language the map does not know has no group', () => {
  for (const field of ['', 'stockUnit', 'reorderPoint', 'seo.unknown', 'Name', 'constructor', '__proto__', 'toString']) {
    for (const locale of SHOP_LOCALES) assert.equal(groupOfField(field, locale), null, `${field} in ${locale}`)
  }
  for (const field of ['name', 'barcode']) assert.equal(groupOfField(field, 'it' as ShopLocale), null, field)
})

test('identity, prices and identifiers cannot be mastered in the IMS while the push gate says disabled or direction_from_wc', () => {
  const closed = [decideWcProductPush('false', 'to_wc'), decideWcProductPush(null, 'both'), decideWcProductPush('true', 'from_wc'), decideWcProductPush('true', null), decideWcProductPush('true', 'sideways')]
  for (const push of closed) {
    assert.equal(push.allowed, false)
    for (const group of ['identity', 'prices', 'identifiers'] as const) {
      assert.deepEqual(canMasterInIms(group, push), { ok: false, why: push.allowed ? '' : push.message }, group)
    }
  }
  for (const direction of ['to_wc', 'both']) {
    for (const group of PRODUCT_MASTER_GROUPS) assert.deepEqual(canMasterInIms(group, decideWcProductPush('true', direction)), { ok: true }, group)
  }
})

test('the other groups are not held by the push gate', () => {
  const push = decideWcProductPush('false', 'from_wc')
  for (const group of ['content', 'media', 'taxonomy', 'seo', 'translations', 'customs'] as const) assert.deepEqual(canMasterInIms(group, push), { ok: true }, group)
})

test('settings:set refuses product_master_groups and says who writes it', async () => {
  const { PRODUCT_MASTER_SETTING } = await settings()
  const refused = resolveSwitchKey(PRODUCT_MASTER_SETTING)
  assert.equal(refused.ok, false)
  assert.match(refused.ok ? '' : refused.error, /product master cut-over/)
  const reason = reservedSettingKeyRefusal(PRODUCT_MASTER_SETTING)
  assert.ok(reason, 'a named owner')
  assert.match(reason!, /product master cut-over/)
  assert.equal(settingKeyWriteRefusal(PRODUCT_MASTER_SETTING), reason)
})
