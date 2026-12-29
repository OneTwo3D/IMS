import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { translatedShop } from './helpers/wc-translated-categories.ts'

/** On a shop with translations (Polylang) only the source language's terms become IMS categories. */

type Term = { id: number; name: string; slug: string; parent: number; lang?: unknown; translations?: unknown }
type Node = { id: string; name: string; nameNormalized: string; parentId: string | null }

const shop = { terms: [] as Term[], reads: 0 }
const rows: Node[] = []
const settings = new Map<string, string>()
const logged: Array<{ action: string; level?: string; description: string }> = []

mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: {
    wcFetch: async (_path: string, params: { page: string }) => {
      if (params.page === '1') shop.reads += 1
      return { data: params.page === '1' ? shop.terms : [], totalPages: 1, totalItems: 0, error: undefined }
    },
  },
})
mock.module('@/lib/activity-log', { namedExports: { logActivity: async (entry: (typeof logged)[number]) => { logged.push(entry) } } })
mock.module('@/lib/settings-store', { namedExports: { getSettingValue: async (key: string) => settings.get(key) ?? null } })
mock.module('@/lib/db', {
  namedExports: {
    db: {
      productCategory: {
        upsert: async ({ where, create }: { where: { nameNormalized: string }; create: Omit<Node, 'id'> }) => {
          let row = rows.find((r) => r.nameNormalized === where.nameNormalized)
          if (!row) rows.push(row = { id: `ims-${rows.length + 1}`, ...create })
          return { id: row.id }
        },
      },
    },
  },
})

async function mirrorOf(terms: Term[], version: string | null = null) {
  const { ensureWcCategoryTreeMirrored, clearWcCategoryMirrorCache } = await import('@/lib/connectors/woocommerce/sync/category-mirror')
  clearWcCategoryMirrorCache()
  shop.terms = terms
  return ensureWcCategoryTreeMirrored(null, version)
}

function reset() {
  rows.length = 0
  logged.length = 0
  settings.clear()
  shop.reads = 0
}

const paths = () => rows.map((r) => r.nameNormalized).sort()
const idOfPath = (path: string) => rows.find((r) => r.nameNormalized === path)?.id

const EN_PATHS = ['s filament', 's filament>pla', 's filament>pla>silk', 's parts']

test('only the source language becomes IMS categories; every language leads to them, at their depth', async () => {
  reset()
  // Translations first, so nothing depends on the order the shop lists the terms in.
  const mirror = await mirrorOf([...translatedShop('S')].reverse())
  assert.ok(mirror)
  assert.deepEqual(paths(), EN_PATHS)
  for (const lang of [0, 1, 2, 3]) {
    assert.equal(mirror.wcToIms.get(lang * 100 + 3), idOfPath('s filament>pla>silk'), `silk, language ${lang}`)
    assert.equal(mirror.wcDepth.get(lang * 100 + 3), 2)
    assert.equal(mirror.wcToIms.get(lang * 100 + 4), idOfPath('s parts'))
  }
})

test('a product carrying only German term ids lands in the deepest English category', async () => {
  reset()
  const { resolveImsCategoryId } = await import('@/lib/connectors/woocommerce/sync/category-mirror')
  const mirror = await mirrorOf(translatedShop('S'))
  assert.equal(resolveImsCategoryId([{ id: 101 }, { id: 103 }, { id: 104 }], [], mirror!), idOfPath('s filament>pla>silk'))
})

test('the primary category may be a term of another language than the product\'s categories', async () => {
  reset()
  const { resolveImsCategoryId } = await import('@/lib/connectors/woocommerce/sync/category-mirror')
  const mirror = await mirrorOf(translatedShop('S'))
  const primary = [{ key: '_yoast_wpseo_primary_product_cat', value: '204' }] // Parts, French
  assert.equal(resolveImsCategoryId([{ id: 4 }, { id: 3 }], primary, mirror!), idOfPath('s parts'), 'French primary, English categories')
  assert.equal(resolveImsCategoryId([{ id: 204 }, { id: 203 }], primary, mirror!), idOfPath('s parts'), 'French primary, French categories')
})

test('a shop without translations is mirrored as before', async () => {
  reset()
  const mirror = await mirrorOf([
    { id: 1, name: 'Filament', slug: 'f', parent: 0 },
    { id: 2, name: 'Teile', slug: 't', parent: 0, translations: [], lang: '' },
    { id: 3, name: 'PLA', slug: 'p', parent: 1 },
  ])
  assert.deepEqual(paths(), ['filament', 'filament>pla', 'teile'])
  assert.equal(mirror!.unmapped, undefined)
})

test('a translation without a source-language term is neither created nor mapped', async () => {
  reset()
  const mirror = await mirrorOf([
    { id: 1, name: 'Parts', slug: 'p', parent: 0, lang: 'en' },
    { id: 2, name: 'Waise', slug: 'o', parent: 0, lang: 'de', translations: {} },
    { id: 3, name: 'Weg', slug: 'g', parent: 0, lang: 'de', translations: { en: 999 } }, // counterpart not in the list
    { id: 4, name: 'Liste', slug: 'l', parent: 0, lang: 'de', translations: [] },
    { id: 5, name: 'Falsch', slug: 'x', parent: 0, lang: 'de', translations: { en: 2 } }, // counterpart is not English
    { id: 6, name: 'Teile', slug: 't', parent: 0, lang: 'DE', translations: { en: '1' } }, // a string id, an upper-case language
    { id: 7, name: 'Sans', slug: 's', parent: 0 }, // no language among terms that have one
  ])
  assert.deepEqual(paths(), ['parts'])
  assert.equal(mirror!.wcToIms.get(6), idOfPath('parts'))
  assert.deepEqual([...mirror!.unmapped!].sort((a, b) => a - b), [2, 3, 4, 5, 7])
  assert.deepEqual([2, 3, 4, 5, 7].filter((id) => mirror!.wcToIms.has(id)), [])
})

test('a source-language term under a translated parent goes under that parent\'s source-language term', async () => {
  reset()
  await mirrorOf([
    { id: 1, name: 'Parts', slug: 'p', parent: 0, lang: 'en' },
    { id: 2, name: 'Teile', slug: 't', parent: 0, lang: 'de', translations: { en: 1 } },
    { id: 3, name: 'Nozzle', slug: 'n', parent: 2, lang: 'en' },
  ])
  assert.deepEqual(paths(), ['parts', 'parts>nozzle'])
})

test('a source-language term under a translated parent that has no source term is left out, with what is under it', async () => {
  reset()
  const mirror = await mirrorOf([
    { id: 1, name: 'Parts', slug: 'p', parent: 0, lang: 'en' },
    { id: 2, name: 'Waise', slug: 'o', parent: 0, lang: 'de' },
    { id: 3, name: 'Nozzle', slug: 'n', parent: 2, lang: 'en' },
    { id: 4, name: 'Brass', slug: 'b', parent: 3, lang: 'en' },
  ])
  assert.deepEqual(paths(), ['parts'])
  assert.deepEqual([...mirror!.unmapped!].sort((a, b) => a - b), [2, 3, 4])
})

test('two terms with one path across languages lead to one category', async () => {
  reset()
  const mirror = await mirrorOf(translatedShop('S'))
  assert.equal(mirror!.wcToIms.get(1), mirror!.wcToIms.get(101))
  assert.equal(mirror!.wcToIms.get(2), mirror!.wcToIms.get(102))
  assert.equal(rows.length, 4)
})

test('the source language is the setting\'s', async () => {
  reset()
  settings.set('wc_source_language', 'de')
  await mirrorOf(translatedShop('S'))
  assert.deepEqual(paths(), ['s filament', 's filament>pla', 's filament>pla>seide', 's teile'])
})

test('no term of the source language: nothing is created, null, and one error says so', async () => {
  reset()
  const terms = translatedShop('S').filter((t) => t.lang !== 'en')
  assert.equal(await mirrorOf(terms, '1'), null)
  assert.equal(rows.length, 0)
  const { ensureWcCategoryTreeMirrored } = await import('@/lib/connectors/woocommerce/sync/category-mirror')
  assert.equal(await ensureWcCategoryTreeMirrored(null, '1'), null)
  assert.equal(shop.reads, 1, 'kept, so one wrong setting is not read and reported once per product')
  assert.deepEqual(logged.map((l) => [l.action, l.level]), [['wc_category_source_language_missing', 'ERROR']])
  assert.match(logged[0].description, /source language "en".*de, es, fr.*wc_source_language/)
})

test('the kept mirror is for one settings version, and a second read creates nothing', async () => {
  reset()
  const { ensureWcCategoryTreeMirrored } = await import('@/lib/connectors/woocommerce/sync/category-mirror')
  const first = await mirrorOf(translatedShop('S'), '1')
  assert.equal(await ensureWcCategoryTreeMirrored(null, '1'), first)
  assert.equal(shop.reads, 1)
  const second = await ensureWcCategoryTreeMirrored(null, '2')
  assert.notEqual(second, first)
  assert.equal(shop.reads, 2)
  assert.equal(rows.length, 4)
  assert.deepEqual(second!.wcToIms, first!.wcToIms)
})
