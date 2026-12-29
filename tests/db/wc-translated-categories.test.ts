import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'
import { translatedShop } from '../helpers/wc-translated-categories.ts'

/**
 * The category mirror, the product pull and the cleanup of translated categories on a shop with translations,
 * against a real database. Every name carries this run's prefix; every assertion is scoped to it.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/wc-translated-categories.test.ts would have been skipped')
}

const shop = { terms: [] as unknown[], variations: [] as unknown[], error: undefined as string | undefined, declared: undefined as number | undefined, requests: [] as string[] }

mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: {
    wcFetch: async (path: string, params?: { page?: string }) => {
      shop.requests.push(path)
      const first = (params?.page ?? '1') === '1'
      const rows = path === '/products/categories' ? shop.terms : path.endsWith('/variations') ? shop.variations : []
      return {
        data: first ? rows : [], totalPages: 1, totalItems: shop.declared ?? rows.length,
        totalItemsPresent: shop.declared !== undefined, error: shop.error,
      }
    },
    wcPut: async () => { throw new Error('the shop is only read') },
    wcPost: async () => { throw new Error('the shop is only read') },
  },
})

test('a shop with four languages', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  const { ensureWcCategoryTreeMirrored, clearWcCategoryMirrorCache } = await import('@/lib/connectors/woocommerce/sync/category-mirror')
  const { syncWcProductToIms } = await import('@/lib/connectors/woocommerce/sync/product-sync')
  const { cleanupTranslatedWcCategories } = await import('@/lib/connectors/woocommerce/sync/translated-category-cleanup')

  const RUN = `tc${process.pid}${randomUUID().slice(0, 6)}`
  const own = { nameNormalized: { startsWith: RUN } }
  const categories = () => db.productCategory.findMany({ where: own, orderBy: { nameNormalized: 'asc' } })
  const byPath = async (path: string) => (await db.productCategory.findUnique({ where: { nameNormalized: `${RUN} ${path}` } }))
  const settingKey = `test_${RUN}_category_ids`

  t.after(async () => {
    const ids = (await db.product.findMany({ where: { sku: { startsWith: RUN } }, select: { id: true } })).map((p) => p.id)
    const categoryIds = (await categories()).map((c) => c.id)
    await db.activityLog.deleteMany({ where: { OR: [{ entityId: { in: [...ids, ...categoryIds] } }, { description: { contains: RUN } }] } })
    await db.shoppingSyncLog.deleteMany({ where: { entityId: { in: ids } } })
    await db.productSyncMark.deleteMany({ where: { productId: { in: ids } } })
    await db.product.deleteMany({ where: { parentId: { in: ids } } })
    await db.product.deleteMany({ where: { id: { in: ids } } })
    await db.productCategory.deleteMany({ where: own })
    await db.setting.deleteMany({ where: { key: settingKey } })
  })

  shop.terms = translatedShop(RUN)
  const wcId = () => randomInt(100_000_000, 2_000_000_000)
  const product = (sku: string, extra: Record<string, unknown>) => ({
    id: wcId(), sku, name: `${sku} name`, type: 'simple', status: 'publish', description: '', short_description: '',
    regular_price: '10.00', sale_price: '', weight: '', dimensions: { length: '', width: '', height: '' }, images: [],
    categories: [], attributes: [], variations: [], meta_data: [], ...extra,
  }) as unknown as Parameters<typeof syncWcProductToIms>[0]

  await t.test('the mirror creates the English tree only, and a second run changes nothing', async () => {
    clearWcCategoryMirrorCache()
    assert.ok(await ensureWcCategoryTreeMirrored())
    const first = await categories()
    assert.deepEqual(first.map((c) => c.nameNormalized), ['filament', 'filament>pla', 'filament>pla>silk', 'parts'].map((p) => `${RUN} ${p}`))
    assert.equal((await byPath('filament>pla>silk'))!.parentId, (await byPath('filament>pla'))!.id)
    clearWcCategoryMirrorCache()
    await ensureWcCategoryTreeMirrored()
    assert.deepEqual(await categories(), first, 'no new row, and no row touched')
  })

  await t.test('the pull: a German product is not created; an English one is; German term ids find the English category', async () => {
    const german = await syncWcProductToIms(product(`${RUN}-DE`, { lang: 'de', categories: [{ id: 103 }] }))
    assert.deepEqual(german, { success: true, otherLanguage: true })
    assert.equal(await db.product.count({ where: { sku: `${RUN}-DE` } }), 0)
    // A variable one is skipped before its variations are read: a failing read must not hold up the pull.
    shop.requests.length = 0
    assert.deepEqual(await syncWcProductToIms(product(`${RUN}-DEV`, { lang: 'de', type: 'variable', variations: [9], categories: [] })), { success: true, otherLanguage: true })
    assert.deepEqual(shop.requests.filter((path) => path.endsWith('/variations')), [])
    for (const [suffix, extra] of [['EN', { lang: 'en' }], ['NONE', {}]] as const) {
      assert.equal((await syncWcProductToIms(product(`${RUN}-${suffix}`, { ...extra, categories: [{ id: 101 }, { id: 103 }] }))).success, true)
      const row = await db.product.findFirstOrThrow({ where: { sku: `${RUN}-${suffix}` } })
      assert.equal(row.categoryId, (await byPath('filament>pla>silk'))!.id)
    }
  })

  await t.test('an existing row is updated by a translation as before, and gets no new variation from it', async () => {
    const silk = (await byPath('filament>pla>silk'))!.id
    const row = await db.product.create({ data: { sku: `${RUN}-V`, name: `${RUN}-V`, type: 'VARIABLE', categoryId: silk } })
    shop.variations = [{ ...(product(`${RUN}-V1`, {}) as object), lang: undefined }]
    const result = await syncWcProductToIms(product(`${RUN}-V`, { lang: 'de', type: 'variable', variations: [1], categories: [{ id: 104 }] }))
    shop.variations = []
    assert.equal(result.success, true, result.error)
    const after = await db.product.findUniqueOrThrow({ where: { id: row.id } })
    assert.equal(after.name, `${RUN}-V name`)
    assert.equal(after.categoryId, (await byPath('parts'))!.id)
    assert.equal(await db.product.count({ where: { sku: `${RUN}-V1` } }), 0)
  })

  await t.test('a category that only a term without a source stands for is not cleared', async () => {
    const parts = (await byPath('parts'))!.id
    await db.product.create({ data: { sku: `${RUN}-O`, name: `${RUN}-O`, categoryId: parts } })
    shop.terms = [...translatedShop(RUN), { id: 900, name: `${RUN} Waise`, slug: 'w', parent: 0, lang: 'de' }]
    clearWcCategoryMirrorCache()
    assert.equal((await syncWcProductToIms(product(`${RUN}-O`, { categories: [{ id: 900 }] }))).success, true)
    assert.equal((await db.product.findFirstOrThrow({ where: { sku: `${RUN}-O` } })).categoryId, parts)
    shop.terms = translatedShop(RUN)
  })

  await t.test('cleanup: a dry run writes nothing, apply deletes only unused translations, a second apply nothing', async () => {
    // What the mirror made before it looked at languages: one category per translated path.
    async function add(path: string, parentPath?: string) {
      const parentId = parentPath ? (await byPath(parentPath))!.id : null
      return db.productCategory.create({ data: { name: path.split('>').at(-1)!, nameNormalized: `${RUN} ${path}`, parentId } })
    }
    await add('filament fr')
    await add('filament fr>pla fr', 'filament fr')
    await add('filament fr>pla fr>soie', 'filament fr>pla fr') // unused: deleted, then its parents
    await add('filamento')
    await add('filamento>pla es', 'filamento') // a child that stays below it keeps both
    await add('filamento>pla es>seda', 'filamento>pla es')
    const seda = (await byPath('filamento>pla es>seda'))!
    await db.product.create({ data: { sku: `${RUN}-S`, name: `${RUN}-S`, categoryId: seda.id } })
    const teile = await add('teile') // named by a setting
    const pieces = await add('pieces') // made by a person
    const piezas = await add('piezas') // changed after it was made
    await add('filament>pla>seide', 'filament>pla') // unused, under a shared (English) parent
    await add('own') // not a shop path at all
    await db.setting.create({ data: { key: settingKey, value: JSON.stringify({ categories: { [teile.id]: '20.00' } }) } })
    await db.activityLog.create({ data: { entityType: 'SETTING', entityId: pieces.id, action: 'created', tag: 'inventory', description: `Created product category: ${RUN}` } })
    await db.productCategory.update({ where: { id: piezas.id }, data: { updatedAt: new Date(piezas.createdAt.getTime() + 60_000) } })

    const state = async () => ({
      categories: await categories(),
      logs: await db.activityLog.count({ where: { entityId: { in: (await categories()).map((c) => c.id) } } }),
    })
    const before = await state()
    shop.requests.length = 0
    const dry = await cleanupTranslatedWcCategories({ apply: false })
    assert.ok(dry.ok)
    assert.deepEqual(await state(), before, 'the dry run writes nothing')
    assert.deepEqual([...new Set(shop.requests)], ['/products/categories'])

    const ours = new Set(before.categories.map((c) => c.id))
    const mine = dry.rows.filter((row) => ours.has(row.id))
    const short = (row: (typeof mine)[number]) => before.categories.find((c) => c.id === row.id)!.nameNormalized.slice(RUN.length + 1)
    const gone = ['filament fr', 'filament fr>pla fr', 'filament fr>pla fr>soie', 'filament>pla>seide']
    assert.deepEqual(mine.filter((r) => r.keptBecause.length === 0).map(short).sort(), gone)
    const kept = Object.fromEntries(mine.filter((r) => r.keptBecause.length > 0).map((r) => [short(r), r.keptBecause.join('; ')]))
    assert.deepEqual(Object.keys(kept).sort(), ['filamento', 'filamento>pla es', 'filamento>pla es>seda', 'pieces', 'piezas', 'teile'])
    assert.equal(kept['filamento>pla es>seda'], '1 product(s) are in it')
    assert.equal(kept.filamento, '1 category(ies) under it stay')
    assert.equal(kept.teile, `the setting(s) ${settingKey} name it`)
    assert.equal(kept.pieces, 'a person created or edited it (activity log)')
    assert.equal(kept.piezas, 'it was changed after it was created')
    const seide = mine.find((r) => short(r) === 'filament>pla>seide')!
    assert.deepEqual([seide.languages, seide.sourceNames], [['de'], ['Silk']])

    // Only the list a person has read can be deleted: no code, or a list that has grown since, deletes nothing.
    const unread = await db.productCategory.create({ data: { name: 'Seda', parentId: (await byPath('filament>pla'))!.id, nameNormalized: `${RUN} filament>pla>seda` } })
    shop.terms = [...translatedShop(RUN), { id: 900, name: 'Seda', slug: 'x', parent: 2, lang: 'es', translations: {} }]
    for (const confirm of [undefined, dry.digest]) {
      const refused = await cleanupTranslatedWcCategories({ apply: true, confirm })
      assert.match(refused.ok ? '' : refused.error, /not the ones of the confirmed dry run/)
      assert.equal((await categories()).length, before.categories.length + 1, 'nothing was deleted')
    }
    shop.terms = translatedShop(RUN)
    await db.productCategory.delete({ where: { id: unread.id } })

    const applied = await cleanupTranslatedWcCategories({ apply: true, confirm: dry.digest })
    assert.ok(applied.ok && applied.applied)
    const left = new Set((await categories()).map((c) => c.id))
    assert.deepEqual(before.categories.filter((c) => !left.has(c.id)).map((c) => c.nameNormalized.slice(RUN.length + 1)).sort(), gone)
    const deletedIds = before.categories.filter((c) => !left.has(c.id)).map((c) => c.id)
    assert.equal(await db.activityLog.count({ where: { entityId: { in: deletedIds }, action: 'deleted' } }), gone.length)
    await db.activityLog.deleteMany({ where: { entityId: { in: deletedIds } } })

    const redo = await cleanupTranslatedWcCategories({ apply: false })
    assert.ok(redo.ok)
    const again = await cleanupTranslatedWcCategories({ apply: true, confirm: redo.digest })
    assert.ok(again.ok)
    assert.deepEqual(again.rows.filter((r) => ours.has(r.id) && r.keptBecause.length === 0), [])
    assert.equal((await categories()).length, left.size)
  })

  await t.test('cleanup refuses a shop list it cannot read completely, or in the wrong language', async () => {
    const count = (await categories()).length
    const refused = async () => {
      const result = await cleanupTranslatedWcCategories({ apply: true })
      assert.equal(result.ok, false)
      return result.ok ? '' : result.error
    }
    shop.error = 'WC API error: 500'
    assert.match(await refused(), /could not be read/)
    shop.error = undefined
    shop.declared = shop.terms.length + 1
    assert.match(await refused(), /incomplete: 16 read of 17/)
    shop.declared = undefined
    shop.terms = []
    assert.match(await refused(), /no category at all/)
    shop.terms = translatedShop(RUN).filter((term) => term.lang !== 'en')
    assert.match(await refused(), /source language "en"/)
    shop.terms = translatedShop(RUN)
    assert.equal((await categories()).length, count)
  })
})
