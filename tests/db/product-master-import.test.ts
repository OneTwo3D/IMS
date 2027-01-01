import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { chmod, link, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import type { LookupAddress } from 'node:dns'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

import type { ProductMasterGroup } from '@/lib/domain/product-master/groups'
import { plain } from '@/tests/support/product-media-fixtures'
import { fixtureShop, LANGS, type Lang } from '@/tests/support/product-master-import-shop'

/**
 * THE IMPORT OF PRODUCT MASTER DATA against a real database: a shop held in memory, pictures served by a replaced `node:https` (so nothing leaves). GATED on RUN_DB_RETENTION_TESTS
 * (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/product-master-import.test.ts would have been skipped')
}

const pictures = new Map<string, Buffer>()
/** Every picture that was asked for, by its path. */
const downloads: string[] = []
const hosts: string[] = []
/** A path that answers with another status than 200 or 404, and one that redirects. */
const statuses = new Map<string, number>()
const redirects = new Map<string, string>()
function request(options: { hostname: string; path: string; lookup: (host: string, o: unknown, cb: (e: Error | null, address: string, family: number) => void) => void }, onResponse: (message: EventEmitter) => void) {
  const req = Object.assign(new EventEmitter(), {
    write: () => {},
    destroy: (error: Error) => { queueMicrotask(() => { req.emit('error', error); req.emit('close') }) },
    end: () => {
      options.lookup(options.hostname, {}, (error) => {
        if (error) return req.destroy(error)
        downloads.push(options.path)
        hosts.push(options.hostname)
        const location = redirects.get(options.path)
        const status = statuses.get(options.path) ?? (location ? 302 : pictures.has(options.path) ? 200 : 404)
        const body = status === 200 ? pictures.get(options.path) : undefined
        const message = Object.assign(new EventEmitter(), { statusCode: status, statusMessage: '', headers: location ? { location } : {}, destroy: () => {} })
        queueMicrotask(() => { void onResponse(message); message.emit('data', body ?? Buffer.alloc(0)); message.emit('end'); req.emit('close') })
      })
    },
  })
  return req
}
mock.module('node:https', { namedExports: { request } })
const PUBLIC = async (): Promise<LookupAddress[]> => [{ address: '93.184.216.34', family: 4 }]

const TABLES = ['products', 'product_copies', 'product_publications', 'product_media', 'brands', 'product_tags', 'product_tag_links', 'product_categories', 'product_category_copies', 'product_category_links', 'product_attributes', 'product_attribute_values', 'product_attribute_assignments', 'shopping_term_links', 'activity_logs'] as const

test('the import of product master data', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  const { applyProductMasterImport, ImportRefused } = await import('@/lib/domain/product-master/import/apply')
  const { planProductMasterImport } = await import('@/lib/domain/product-master/import/plan')
  const { ingestMediaFromUrl } = await import('@/lib/domain/product-master/media/ingest')
  const { runImportCli } = await import('@/scripts/import-product-master')
  const { acquirePinnedAdvisoryLockOrNull } = await import('@/lib/db/pinned-advisory-lock')
  const { PRODUCT_IMPORT_LOCK_KEY } = await import('@/lib/db/advisory-locks')

  const root = await mkdtemp(path.join(tmpdir(), 'product-import-'))
  process.env.PRODUCT_MEDIA_STORAGE_DIR = root
  const SETTINGS = ['product_master_groups', 'product_master_groups_once_ims']
  const previous = await db.setting.findMany({ where: { key: { in: SETTINGS } } })
  const set = async (key: string, value: unknown) => {
    await db.setting.upsert({ where: { key }, create: { key, value: JSON.stringify(value) }, update: { value: JSON.stringify(value) } })
  }
  const masters = (ims: readonly ProductMasterGroup[]) => set('product_master_groups', Object.fromEntries(ims.map((group) => [group, 'ims'])))
  t.after(async () => {
    await db.setting.deleteMany({ where: { key: { in: SETTINGS } } })
    for (const row of previous) await db.setting.create({ data: { key: row.key, value: row.value } })
    await rm(root, { recursive: true, force: true })
  })
  t.beforeEach(async () => {
    await db.setting.deleteMany({ where: { key: { in: SETTINGS } } })
    downloads.length = 0
    hosts.length = 0
    // Nor a temporary slug of another test: it needs a person on every run.
    await db.$executeRaw`DELETE FROM "product_copies" WHERE "slug" LIKE 'moving-%'`
    await db.$executeRaw`UPDATE "products" SET "shop_hidden_since" = now() WHERE "shop_hidden_since" IS NULL AND EXISTS (SELECT 1 FROM "product_publications" p WHERE p."productId" = "products"."id")`
  })

  const contents = async () => {
    const all: Record<string, string> = {}
    for (const table of TABLES) all[table] = JSON.stringify(await db.$queryRawUnsafe(`SELECT t::text AS row FROM "${table}" t ORDER BY 1`))
    return all
  }
  const unchanged = async (before: Record<string, string>) => {
    const after = await contents()
    for (const table of TABLES) assert.ok(after[table] === before[table], `${table} changed`)
  }
  const ingest: typeof ingestMediaFromUrl = (args, options) => ingestMediaFromUrl(args, { ...options, lookup: PUBLIC })
  const pause = async () => {}

  /** A shop and the IMS products for it, everything named for this run. */
  async function world() {
    const RUN = `pi-${randomUUID().slice(0, 8)}`
    const shop = fixtureShop(randomInt(1, 2_000_000) * 1000)
    const sku = (suffix: string) => `${RUN}-${suffix}`
    const make = async (suffix: string, data: Record<string, unknown> = {}) =>
      (await db.product.create({ data: { sku: sku(suffix), name: sku(suffix), ...data }, select: { id: true } })).id
    const picture = async (name: string, red: number) => {
      const at = `/wp-content/uploads/${RUN}-${name}.png`
      pictures.set(at, await plain(40, 30, { r: red, g: 40, b: 40 }).png().toBuffer())
      return `https://shop.example.test${at}`
    }
    const run = (extra: Parameters<typeof applyProductMasterImport>[1] = {}, change?: Parameters<typeof shop.port>[0]) =>
      applyProductMasterImport(shop.port(change), { ingest, pause, shopHosts: ['shop.example.test'], ...extra })
    return { RUN, shop, sku, make, picture, run }
  }

  async function catalogue() {
    const w = await world()
    const { shop, sku, RUN } = w
    const taxonomy = `pa_${RUN}`
    shop.attribute(taxonomy, `${RUN} Colour`)
    const red = shop.term(taxonomy, { en: 'Red', de: 'Rot' })
    const blue = shop.term(taxonomy, { en: 'Blue' })
    const brand = shop.term('pwb-brand', { en: `${RUN} Acme`, de: `${RUN} Acme` })
    const tag = shop.term('product_tag', { en: `${RUN} New`, de: `${RUN} Neu` })
    const parentCategory = shop.term('product_cat', { en: `${RUN} Filament`, de: `${RUN} Filament DE` })
    const childCategory = shop.term('product_cat', { en: `${RUN} Matte`, de: `${RUN} Matt` }, {})
    for (const term of shop.shop.terms as { id: string; parent_id: string | null }[]) if (term.id === childCategory.en) term.parent_id = parentCategory.en!

    const front = await w.picture('front', 200)
    const back = await w.picture('back', 100)
    const images = (alt: string) => [{ id: '71', url: front, alt }, { id: '72', url: back, alt: null }]
    const simple = await w.make('A')
    shop.family(
      { sku: sku('A'), gtin: null, brand_ids: [brand.en], tag_ids: [tag.en], category_ids: [childCategory.en], attributes: [shop.uses(taxonomy, [red.en!])], images: images('Front'), description: '<p onclick="x()">Strong <b>filament</b></p><script>alert(1)</script>' },
      LANGS,
      (locale: Lang) => ({
        images: images(locale === 'de' ? 'Vorn' : `Front ${locale}`),
        seo: { title: locale === 'en' ? 'Own title' : null, description: `About ${locale}`, focus_keyphrase: 'filament', noindex: locale === 'fr', canonical: locale === 'es' ? 'https://shop.example.test/es/a' : null },
        ...(locale === 'fr' ? { machine: { untouched: false, source_current: true } } : {}),
        ...(locale === 'es' ? { machine: { untouched: true, source_current: false } } : {}),
      }),
    )
    const hidden = await w.make('H')
    shop.family({ sku: sku('H'), visibility: 'hidden' }, ['en'])
    const catalogOnly = await w.make('C')
    shop.family({ sku: sku('C'), visibility: 'catalog' }, ['en'])
    const variable = await w.make('V', { type: 'VARIABLE' })
    const v1 = await w.make('V1', { type: 'VARIANT', parentId: variable })
    const v2 = await w.make('V2', { type: 'VARIANT', parentId: variable })
    const ids = shop.family({ sku: sku('V'), attributes: [shop.uses(taxonomy, [red.en!, blue.en!], true)], description: '<p>Parent text</p>' }, ['en', 'de'])
    const variation = (id: string, slug: string, description: string, translated?: string) => (locale: 'en' | 'de') =>
      ({ sku: sku(slug), description: locale === 'en' ? description : (translated ?? description), variation_values: [{ key: taxonomy, taxonomy, term_id: id, value: slug }] })
    for (const locale of ['en', 'de'] as const) {
      shop.variations(ids[locale]!, [variation(red.en!, 'V1', '<p>Parent text</p>')(locale), variation(blue.en!, 'V2', '<p>Only blue</p>', '<p>Nur blau</p>')(locale)])
    }
    const options = await w.make('O', { type: 'VARIABLE', options: { create: [{ name: `${RUN} Size`, values: 'S,L', sortOrder: 0 }] } })
    const o1 = await w.make('O1', { type: 'VARIANT', parentId: options, name: `${sku('O')} - S` })
    const o2 = await w.make('O2', { type: 'VARIANT', parentId: options, name: `${sku('O')} - L` })
    return { ...w, ids: { simple, hidden, catalogOnly, variable, v1, v2, options, o1, o2 }, terms: { red, blue, brand, tag, childCategory, parentCategory }, taxonomy, front, back }
  }

  const copies = async (productId: string) => Object.fromEntries((await db.productCopy.findMany({ where: { productId } })).map((copy) => [copy.locale, copy]))
  const assigned = async (productId: string) => (await db.productAttributeAssignment.findMany({ where: { productId }, include: { value: true, attribute: true } }))
    .map((row) => `${(row.attribute.label as { en: string }).en.split(' ').pop()}=${(row.value?.label as { en?: string } | undefined)?.en}`).sort()

  await t.test('everything the shop says arrives, and a second run changes no table', async () => {
    const c = await catalogue()
    const first = await c.run()
    assert.deepEqual([first.run.failed, first.run.busy, first.run.keptByPerson, first.run.keptByIms], [[], [], [], []])
    assert.ok(first.written > 0)

    const a = await copies(c.ids.simple)
    assert.deepEqual(Object.keys(a).sort(), ['de', 'en', 'es', 'fr'])
    assert.deepEqual(['en', 'de', 'fr', 'es'].map((locale) => [a[locale]!.state, a[locale]!.origin, a[locale]!.lockedByPerson, a[locale]!.stale]), [
      ['APPROVED', 'imported', false, false], ['APPROVED', 'machine', false, false], ['APPROVED', 'person', true, false], ['APPROVED', 'machine', false, true],
    ])
    assert.ok(a.en!.description!.includes('<strong>filament</strong>') || a.en!.description!.includes('<b>filament</b>'))
    assert.ok(!/onclick|script|alert/.test(a.en!.description!))
    const search = (locale: string) => a[locale]!.seo as { titleOverride: string | null; description: string | null; focusKeyphrase: string | null; noindex: boolean; canonicalOverride: string | null }
    assert.deepEqual([search('en').titleOverride, search('de').titleOverride, search('en').description, search('de').focusKeyphrase, search('fr').noindex, search('es').canonicalOverride], ['Own title', null, 'About en', 'filament', true, 'https://shop.example.test/es/a'])

    const media = await db.productMedia.findMany({ where: { productId: c.ids.simple }, orderBy: { sourceUrl: 'asc' } })
    assert.deepEqual(media.map((row) => row.sourceUrl), [c.back, c.front])
    assert.equal(downloads.length, 2)
    assert.deepEqual(media[1]!.alt, { en: 'Front en', de: 'Vorn', fr: 'Front fr', es: 'Front es' })

    const product = await db.product.findUniqueOrThrow({ where: { id: c.ids.simple }, include: { category: { include: { parent: true } } } })
    assert.equal((await db.brand.findUniqueOrThrow({ where: { id: product.brandId! } })).name, `${c.RUN} Acme`)
    assert.equal(await db.productTagLink.count({ where: { productId: c.ids.simple } }), 1)
    assert.equal(product.category!.name, `${c.RUN} Matte`)
    assert.equal(product.category!.parent!.name, `${c.RUN} Filament`)
    assert.deepEqual(await assigned(c.ids.simple), ['Colour=Red'])

    const visible = async (id: string) => (await db.product.findUniqueOrThrow({ where: { id }, select: { catalogueVisible: true } })).catalogueVisible
    assert.deepEqual([await visible(c.ids.hidden), await visible(c.ids.catalogOnly)], [false, true])
    assert.ok(first.findings.visibility.some((line) => line.subject.startsWith(c.sku('C'))))
    for (const id of [c.ids.simple, c.ids.hidden, c.ids.catalogOnly, c.ids.variable]) assert.equal(await db.productPublication.count({ where: { productId: id } }), 1)

    // Variants: a copy only where the text differs, and their values from the shop's variation.
    assert.deepEqual(Object.keys(await copies(c.ids.v1)), [])
    assert.deepEqual(Object.keys(await copies(c.ids.v2)).sort(), ['de', 'en'])
    assert.equal(await db.productPublication.count({ where: { productId: c.ids.v2 } }), 1)
    assert.deepEqual([await assigned(c.ids.variable), await assigned(c.ids.v1), await assigned(c.ids.v2)], [['Colour=Blue', 'Colour=Red'], ['Colour=Red'], ['Colour=Blue']])
    // A product the shop does not have: its old options.
    assert.deepEqual([await assigned(c.ids.options), await assigned(c.ids.o1), await assigned(c.ids.o2)], [['Size=L', 'Size=S'], ['Size=S'], ['Size=L']])

    const before = await contents()
    downloads.length = 0
    const second = await c.run()
    assert.deepEqual([second.written, second.published, second.linksRemoved, downloads.length], [0, 0, 0, 0])
    assert.deepEqual([second.run.failed, second.run.busy], [[], []])
    await unchanged(before)
    assert.ok(c.shop.asked.every((route) => ['translation-groups', 'product', 'terms'].includes(route.route)))
  })

  await t.test('a plan writes nothing', async () => {
    const c = await catalogue()
    const before = await contents()
    await planProductMasterImport(c.shop.port())
    await unchanged(before)
    assert.equal(downloads.length, 0)
  })

  await t.test('an incomplete read is refused before anything is written', async () => {
    const c = await catalogue()
    const before = await contents()
    await assert.rejects(c.run({}, (route, answer) => (route.route === 'product' ? { ok: false, code: 'unreachable' } : answer)), ImportRefused)
    await assert.rejects(c.run({ limit: 1 }, (route, answer) => (route.route === 'terms' && answer.ok ? { ok: true, value: { ...answer.value, total: (answer.value.total as number) + 1 } } : answer)), ImportRefused)
    await unchanged(before)
  })

  await t.test('a group the IMS masters is never written', async () => {
    const c = await catalogue()
    await masters(['content', 'taxonomy'])
    const result = await c.run()
    assert.ok(result.run.keptByIms.length > 0)
    // Not a failure: the run ends well.
    assert.deepEqual(result.run.failed, [])
    assert.equal(await db.brand.count({ where: { name: `${c.RUN} Acme` } }), 0)
    assert.equal((await db.product.findUniqueOrThrow({ where: { id: c.ids.hidden } })).catalogueVisible, true)
    assert.deepEqual(await assigned(c.ids.simple), [])
  })

  await t.test('a group the IMS once mastered is written only after its name is given', async () => {
    const c = await catalogue()
    await set('product_master_groups_once_ims', ['content'])
    const before = await contents()
    await assert.rejects(c.run(), (error: Error) => error instanceof ImportRefused && error.message.includes('content'))
    await assert.rejects(c.run({ confirmOnceIms: ['taxonomy'] }), ImportRefused)
    await assert.rejects(c.run({ confirmOnceIms: ['content', 'nonsense'] }), ImportRefused)
    await unchanged(before)
    const result = await c.run({ confirmOnceIms: ['content'] })
    assert.ok(result.written > 0)
  })

  await t.test('--product and --limit restrict the products; the attributes are still decided over all', async () => {
    const c = await catalogue()
    await assert.rejects(c.run({ onlySkus: [c.sku('nope')] }), ImportRefused)
    const one = await c.run({ onlySkus: [c.sku('A')] })
    assert.equal(one.applied, 1)
    assert.equal(await db.productCopy.count({ where: { productId: c.ids.hidden } }), 0)
    const attribute = await db.productAttribute.findFirstOrThrow({ where: { code: `${c.RUN}-colour` } })
    assert.equal(attribute.usedForVariations, true)
    const limited = await c.run({ limit: 2 })
    assert.equal(limited.applied, 2)
  })

  await t.test('a later run takes the shop as it is then, and what a person edited is kept', async () => {
    const c = await catalogue()
    await c.run()
    for (const raw of Object.values(c.shop.shop.products) as { sku: string | null; locale: string | null; name: string }[]) {
      if (raw.sku === c.sku('A') && (raw.locale === 'en' || raw.locale === 'de')) raw.name = `Renamed ${raw.locale}`
    }
    await db.productCopy.updateMany({ where: { productId: c.ids.simple, locale: 'de' }, data: { lockedByPerson: true, editedHere: true } })
    const result = await c.run()
    const a = await copies(c.ids.simple)
    assert.equal(a.en!.name, 'Renamed en')
    assert.notEqual(a.de!.name, 'Renamed de')
    assert.ok(result.run.keptByPerson.some((line) => line.subject.startsWith(c.sku('A'))))
    assert.deepEqual(result.run.failed, [])
    // Only a first publication is made.
    assert.equal(result.published, 0)
  })

  await t.test('a busy step is repeated, one that stays busy is listed apart, and one product that fails stops nothing', async () => {
    const c = await catalogue()
    let refusals = 2
    // A transaction that ran out of time counts as busy.
    const flaky: typeof ingestMediaFromUrl = async (args, options) => {
      refusals -= 1
      if (refusals === 1) throw Object.assign(new Error('timed out'), { code: 'P2028' })
      return refusals === 0 ? { ok: false, code: 'busy' as never } : ingest(args, options)
    }
    const repeated = await c.run({ ingest: flaky })
    assert.deepEqual([repeated.run.busy, repeated.run.failed], [[], []])
    assert.equal(await db.productMedia.count({ where: { productId: c.ids.simple } }), 2)

    const d = await catalogue()
    const stuck = await d.run({ ingest: async () => ({ ok: false, code: 'busy' as never }) })
    assert.ok(stuck.run.busy.length >= 2)
    assert.deepEqual(stuck.run.failed, [])

    const e = await catalogue()
    const broken = await e.run({ ingest: async () => { throw Object.assign(new Error('secret://address?key=1'), { name: 'BrokenError' }) } })
    assert.ok(broken.run.failed.some((line) => line.detail.includes('BrokenError')))
    assert.ok(!JSON.stringify(broken).includes('secret://'))
    assert.equal(await db.productPublication.count({ where: { productId: e.ids.hidden } }), 1)

    const f = await catalogue()
    const large = await f.run({ ingest: async () => ({ ok: false, code: 'too_large' }) })
    assert.ok(large.run.skipped.every((line) => line.detail.includes('too_large')))
    assert.deepEqual([large.run.skipped.length, large.run.failed.length], [2, 0])
    assert.equal((await copies(f.ids.simple)).es!.state, 'APPROVED')
  })

  await t.test('a link to a term the shop no longer has is removed', async () => {
    const c = await catalogue()
    await c.run()
    c.shop.shop.terms = (c.shop.shop.terms as { id: string }[]).filter((term) => term.id !== c.terms.tag.de)
    const result = await c.run()
    assert.ok(result.linksRemoved >= 1)
    assert.equal(await db.shoppingTermLink.count({ where: { externalTermId: c.terms.tag.de! } }), 0)
  })

  await t.test('the script: a plan by default, the report in a file, refused while off, in maintenance or while another runs', async () => {
    const c = await catalogue()
    const out: string[] = []
    const say = (line: string) => { out.push(line) }
    const base = { stdout: { log: say }, stderr: { error: say }, port: () => c.shop.port(), shopHosts: async () => ['shop.example.test'], enabled: async () => true, maintenance: async () => ({ enabled: false }), ingest, disconnect: async () => {} }
    const report = path.join(root, `${c.RUN}.json`)
    const before = await contents()
    assert.equal(await runImportCli({ ...base, argv: ['--report', report] }), 0)
    await unchanged(before)
    assert.ok(Array.isArray((JSON.parse(await readFile(report, 'utf8')) as { findings: { visibility: unknown[] } }).findings.visibility))
    c.shop.asked.length = 0
    assert.equal(await runImportCli({ ...base, enabled: async () => false, argv: ['--apply'] }), 3)
    assert.equal(await runImportCli({ ...base, maintenance: async () => ({ enabled: true }), argv: ['--apply'] }), 3)
    const held = await acquirePinnedAdvisoryLockOrNull(PRODUCT_IMPORT_LOCK_KEY)
    assert.ok(held)
    try {
      assert.equal(await runImportCli({ ...base, argv: ['--apply'] }), 3)
    } finally {
      await held.release()
    }
    assert.equal(c.shop.asked.length, 0)
    await unchanged(before)
    out.length = 0
    assert.equal(await runImportCli({ ...base, argv: ['--apply', '--product', c.sku('A')] }), 0)
    assert.ok(out.some((line) => line.includes('products handled 1')), out.join('\n'))
    const d = await catalogue()
    const cli = (ingestWith: typeof ingestMediaFromUrl, extra: { signal?: AbortSignal } = {}) =>
      runImportCli({ ...base, ...extra, port: () => d.shop.port(), ingest: ingestWith, argv: ['--apply', '--product', d.sku('A'), '--report', report] })
    assert.equal(await cli(async () => ({ ok: false, code: 'too_large' })), 6)
    const e = await catalogue()
    d.shop.shop.products = e.shop.shop.products
    d.shop.shop.groups = e.shop.shop.groups
    d.shop.shop.terms = e.shop.shop.terms
    d.shop.shop.attributes = e.shop.shop.attributes
    const picture = async (code: 'timeout' | 'busy') => runImportCli({ ...base, port: () => e.shop.port(), ingest: async () => ({ ok: false, code: code as never }), argv: ['--apply', '--product', e.sku('A')] })
    assert.equal(await picture('busy'), 4)
    assert.equal(await picture('timeout'), 5)
  })

  await t.test('a row changed between its reading and its saving answers busy', async () => {
    const w = await world()
    const { importAttribute, importProductAttributes } = await import('@/lib/domain/product-master/import/taxonomy')
    const connector = `shop-${w.RUN}`
    const real = db.$transaction
    /**
     * The next transaction: `meddle` runs just before it, and `reread` changes what its first reading of a row of `model` by id gives, as a save made between two readings would.
     */
    const after = async <T>(meddle: () => Promise<unknown>, call: () => Promise<T>, reread?: { model: 'productAttribute' | 'product'; row: Record<string, unknown> }): Promise<T> => {
      let done = false
      const next = async (work: (tx: unknown) => Promise<unknown>, options?: unknown) => {
        Object.assign(db, { $transaction: real })
        done = true
        await meddle()
        let changed = false
        type Delegate = { findUnique: (args: { where: { id?: string } }) => Promise<object | null> }
        return (real as (...inner: unknown[]) => Promise<unknown>).call(db, (tx: Record<string, Delegate>) => work(!reread ? tx : new Proxy(tx, {
          get: (target, key) => (key !== reread.model ? Reflect.get(target, key) : new Proxy(target[reread.model]!, {
            get: (model, method) => (method !== 'findUnique' ? Reflect.get(model, method) : async (args: { where: { id?: string } }) => {
              const row = await model.findUnique(args)
              if (changed || !args.where.id || !row) return row
              changed = true
              return { ...row, ...reread.row }
            }),
          })),
        })), options)
      }
      Object.assign(db, { $transaction: next })
      try {
        return await call()
      } finally {
        assert.equal(done, true)
        Object.assign(db, { $transaction: real })
      }
    }
    // Made by someone else after the import looked for it, and given another code before it is locked.
    const busy = await after(
      () => db.productAttribute.create({ data: { code: `${w.RUN}-finish`, label: { en: `${w.RUN} Finish` }, type: 'list' } }),
      () => importAttribute({ connector, taxonomy: `pa_${w.RUN}`, attribute: { label: { en: `${w.RUN} Finish` }, type: 'list', unit: null, usedForVariations: false, filterable: false, swatchKind: 'none', position: 0 } }),
      { model: 'productAttribute', row: { code: 'another' } },
    )
    assert.equal(busy.ok ? 'ok' : busy.code, 'busy')

    const parent = await w.make('P', { type: 'VARIABLE' })
    const child = await w.make('P1', { type: 'VARIANT', parentId: parent })
    // Read as the variant of one parent, locked and read again as the variant of another.
    const moved = await after(async () => {}, () => importProductAttributes({ productId: child, assignments: [] }), { model: 'product', row: { parentId: 'another' } })
    assert.equal(moved.ok ? 'ok' : moved.code, 'busy')
  })

  /* ---- what the review of the import found ---- */

  type Raw = { id: string; sku: string | null; locale: string | null; status: string; password_protected: boolean; name: string; slug: string; gtin: string | null; description: string }
  const raws = (shop: { shop: { products: Record<string, unknown> } }, sku: string, locale?: string | null) =>
    (Object.values(shop.shop.products) as Raw[]).filter((raw) => raw.sku === sku && (locale === undefined || raw.locale === locale))
  const publications = (productId: string) => db.productPublication.count({ where: { productId } })
  const latest = async (productId: string) => (await db.productPublication.findFirst({ where: { productId }, orderBy: { version: 'desc' } }))?.snapshot as { locales: Record<string, unknown> } | undefined
  const listedUnder = (lines: { subject: string; detail: string }[] | undefined, sku: string) => (lines ?? []).filter((line) => line.subject.startsWith(`${sku} `))

  /** A parent with two variations (V1 red, V2 blue) in English and German. */
  async function variableShop(over: { description?: [string, string] } = {}) {
    const w = await world()
    const { shop, sku, RUN } = w
    const taxonomy = `pa_${RUN}`
    shop.attribute(taxonomy, `${RUN} Colour`)
    const red = shop.term(taxonomy, { en: 'Red', de: 'Rot' })
    const blue = shop.term(taxonomy, { en: 'Blue', de: 'Blau' })
    const parent = await w.make('V', { type: 'VARIABLE' })
    const v1 = await w.make('V1', { type: 'VARIANT', parentId: parent })
    const v2 = await w.make('V2', { type: 'VARIANT', parentId: parent })
    const ids = shop.family({ sku: sku('V'), attributes: [shop.uses(taxonomy, [red.en!, blue.en!], true)], description: '<p>Parent text</p>' }, ['en', 'de'])
    for (const locale of ['en', 'de'] as const) {
      shop.variations(ids[locale]!, [red, blue].map((term, index) => ({
        sku: sku(`V${index + 1}`), description: `<p>${(over.description ?? ['One', 'Two'])[index]} ${locale}</p>`, variation_values: [{ key: taxonomy, taxonomy, term_id: term.en, value: 'x' }],
      })))
    }
    return { ...w, ids: { parent, v1, v2 }, taxonomy, red, blue }
  }

  await t.test('I1 (R260): nothing that is not public in the shop gets a publication, and its copies are drafts', async () => {
    const w = await world()
    const cases = [['D', { status: 'draft' }], ['PV', { status: 'private' }], ['PE', { status: 'pending' }], ['PW', { password_protected: true }], ['U', { status: 'something-new' }]] as const
    const ids: Record<string, string> = {}
    for (const [suffix, over] of cases) {
      ids[suffix] = await w.make(suffix)
      w.shop.family({ sku: w.sku(suffix), ...over }, ['en'])
    }
    ids.AR = await w.make('AR', { lifecycleStatus: 'ARCHIVED' })
    w.shop.family({ sku: w.sku('AR') }, ['en'])
    ids.T = await w.make('T')
    w.shop.family({ sku: w.sku('T') }, ['en', 'de'], (locale: Lang) => (locale === 'de' ? { status: 'draft' } : {}))
    const result = await w.run()
    for (const suffix of ['D', 'PV', 'PE', 'PW', 'U', 'AR']) {
      assert.equal(await publications(ids[suffix]!), 0, `${suffix} was published`)
      assert.ok(listedUnder(result.findings.unpublishedInShop, w.sku(suffix)).length > 0, `${suffix} is not listed`)
    }
    for (const suffix of ['D', 'PV', 'PE', 'PW', 'U']) assert.equal((await copies(ids[suffix]!)).en!.state, 'DRAFT', `${suffix} is approved`)
    const translated = await copies(ids.T!)
    assert.deepEqual([translated.en!.state, translated.de!.state], ['APPROVED', 'DRAFT'])
    assert.deepEqual(Object.keys((await latest(ids.T!))!.locales), ['en'])
    assert.ok(listedUnder(result.findings.unpublishedInShop, w.sku('T')).some((line) => /de/.test(line.subject) && /draft/.test(line.detail)))

    // Approved by a person while the shop still keeps it a draft: the import still publishes nothing.
    const { setCopyState } = await import('@/lib/domain/product-master/copy/service')
    const drafted = (await copies(ids.D!)).en!
    assert.equal((await setCopyState({ productId: ids.D!, locale: 'en', to: 'APPROVED', expectedVersion: drafted.version, userId: 'person' })).ok, true)
    await w.run()
    assert.equal(await publications(ids.D!), 0)

    // Published in the shop afterwards: the import's own drafts are approved, and the first publication is made.
    for (const [suffix] of cases) for (const raw of raws(w.shop, w.sku(suffix))) Object.assign(raw, { status: 'publish', password_protected: false })
    await w.run()
    for (const suffix of ['D', 'PV', 'PE', 'PW', 'U']) assert.deepEqual([(await copies(ids[suffix]!)).en!.state, await publications(ids[suffix]!)], ['APPROVED', 1], suffix)
  })

  await t.test('I1 (R260): a private variation, and the variations of a draft or an archived parent, get no publication', async () => {
    const a = await variableShop()
    for (const raw of raws(a.shop, a.sku('V2'), null)) raw.status = 'publish'
    const hidden = (Object.values(a.shop.shop.products) as (Raw & { parent_id: string | null })[]).filter((raw) => raw.sku === a.sku('V2'))
    hidden[0]!.status = 'private'
    await a.run()
    assert.deepEqual([await publications(a.ids.parent), await publications(a.ids.v1), await publications(a.ids.v2)], [1, 1, 0])
    assert.equal((await copies(a.ids.v2)).en!.state, 'DRAFT')

    const b = await variableShop()
    for (const raw of raws(b.shop, b.sku('V'), 'en')) raw.status = 'draft'
    const result = await b.run()
    assert.deepEqual([await publications(b.ids.parent), await publications(b.ids.v1), await publications(b.ids.v2)], [0, 0, 0])
    assert.equal((await copies(b.ids.v1)).en!.state, 'DRAFT')
    assert.ok(listedUnder(result.findings.unpublishedInShop, b.sku('V1')).length > 0)

    const c = await variableShop()
    await db.product.update({ where: { id: c.ids.parent }, data: { lifecycleStatus: 'ARCHIVED' } })
    await c.run()
    assert.deepEqual([await publications(c.ids.parent), await publications(c.ids.v1)], [0, 0])
  })

  await t.test('I1 (R260): archived while the run goes on is seen by the transaction that would publish', async () => {
    const w = await world()
    const id = await w.make('A')
    w.shop.family({ sku: w.sku('A'), images: [{ id: '5', url: await w.picture('p', 40), alt: null }] }, ['en'])
    await w.run({ ingest: async (args, options) => {
      await db.product.update({ where: { id }, data: { lifecycleStatus: 'ARCHIVED' } })
      return ingest(args, options)
    } })
    assert.equal(await publications(id), 0)
  })

  await t.test('I2 (R261): a failed step holds the first publication back, and a later clean run makes it', async () => {
    const w = await world()
    const id = await w.make('A')
    w.shop.family({ sku: w.sku('A'), images: [{ id: '5', url: await w.picture('p', 41), alt: null }] }, ['en'])
    const failed = await w.run({ ingest: async () => ({ ok: false, code: 'fetch_failed' }) })
    assert.equal(await publications(id), 0)
    assert.ok(listedUnder(failed.run.notPublished, w.sku('A')).some((line) => /picture/.test(line.detail)))
    await w.run()
    assert.equal(await publications(id), 1)
  })

  await t.test('I2 (R261), M8: a visibility that could not be written holds the publication; a serialisation failure counts as busy', async () => {
    const w = await world()
    const id = await w.make('H')
    w.shop.family({ sku: w.sku('H'), visibility: 'hidden' }, ['en'])
    const name = `a5b_serial_${w.RUN.replaceAll('-', '_')}`
    await db.$executeRawUnsafe(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no' USING ERRCODE = '40001'; END $$`)
    await db.$executeRawUnsafe(`CREATE TRIGGER ${name} BEFORE UPDATE OF "catalogueVisible" ON "products" FOR EACH ROW WHEN (OLD.id = '${id}') EXECUTE FUNCTION ${name}()`)
    try {
      const result = await w.run()
      assert.equal(listedUnder(result.run.busy, w.sku('H')).length, 1)
      assert.equal(listedUnder(result.run.failed, w.sku('H')).length, 0)
      assert.equal(await publications(id), 0)
      assert.ok(listedUnder(result.run.notPublished, w.sku('H')).some((line) => /visibility/.test(line.detail)))
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER ${name} ON "products"`)
      await db.$executeRawUnsafe(`DROP FUNCTION ${name}()`)
    }
    await w.run()
    assert.equal(await publications(id), 1)
  })

  await t.test('I2 (R261): a picture refused for good is listed and does not hold the publication', async () => {
    for (const code of ['too_large', 'bad_type', 'gone'] as const) {
      const w = await world()
      const id = await w.make('A')
      w.shop.family({ sku: w.sku('A'), images: [{ id: '5', url: await w.picture('p', 42), alt: null }] }, ['en'])
      if (code === 'gone') statuses.set(`/wp-content/uploads/${w.RUN}-p.png`, 404)
      const result = await w.run(code === 'gone' ? {} : { ingest: async () => ({ ok: false, code }) })
      assert.equal(await publications(id), 1, code)
      assert.equal(listedUnder(result.run.skipped, w.sku('A')).length, 1, code)
      assert.deepEqual(result.run.failed, [], code)
    }
  })

  await t.test('I2 (R261): a failed step of the parent holds its variants back too', async () => {
    const w = await variableShop()
    ;(raws(w.shop, w.sku('V'), 'en')[0] as unknown as { images: unknown[] }).images.push({ id: '5', url: await w.picture('p', 43), alt: null })
    await w.run({ ingest: async () => ({ ok: false, code: 'timeout' }) })
    assert.deepEqual([await publications(w.ids.parent), await publications(w.ids.v1), await publications(w.ids.v2)], [0, 0, 0])
    await w.run()
    assert.deepEqual([await publications(w.ids.parent), await publications(w.ids.v1), await publications(w.ids.v2)], [1, 1, 1])
  })

  await t.test('I3: a refused group, a product that is gone and an empty list make the plan incomplete, and no old options are read', async () => {
    const w = await world()
    const parent = await w.make('O', { type: 'VARIABLE', options: { create: [{ name: `${w.RUN} Size`, values: 'S,L', sortOrder: 0 }] } })
    await w.make('O1', { type: 'VARIANT', parentId: parent, name: `${w.sku('O')} - S` })
    const ids = w.shop.family({ sku: w.sku('O') }, ['en', 'de'])
    await w.make('A')
    w.shop.family({ sku: w.sku('A') }, ['en'])
    const groups = w.shop.shop.groups as { members: { id: string; locale: string }[] }[]
    const mine = (plan: { findings: Record<string, { subject: string }[]> }) => plan.findings.notAssigned!.concat(plan.findings.noValues!).filter((line) => line.subject.startsWith(w.sku('O')))
    const incomplete = async (change: Parameters<typeof w.shop.port>[0], what: string) => {
      const before = await contents()
      const plan = await planProductMasterImport(w.shop.port(change))
      assert.equal(plan.complete, false, what)
      assert.deepEqual(mine(plan), [], what)
      await assert.rejects(w.run({}, change), ImportRefused, what)
      await unchanged(before)
    }
    await incomplete((route, answer) => (route.route === 'product' && route.externalId === ids.en ? { ok: true, value: { ok: true, product: null } } : answer), 'a product that is gone')
    await incomplete((route, answer) => (route.route === 'translation-groups' && answer.ok ? { ok: true, value: { ...answer.value, total: 0, pages: 1, groups: [] } } : answer), 'an empty list')
    const own = groups.find((group) => group.members.some((member) => member.id === ids.en))!
    own.members.push({ id: '999999999', locale: 'xx' })
    await incomplete(undefined, 'a refused group')
  })

  await t.test('I4: decisions are taken over every product of the shop, matched in the IMS or not; only matched products are written', async () => {
    const w = await world()
    const id = await w.make('A')
    const size = `${w.RUN} Size`
    const extra = `${w.RUN} Extra`
    w.shop.family({ sku: w.sku('A'), attributes: [w.shop.uses(size, ['Big'])] }, ['en'])
    w.shop.family({ sku: w.sku('NOT-THERE'), attributes: [w.shop.uses(size, ['Small'], true), w.shop.uses(extra, ['Thing'])] }, ['en'])
    await w.run()
    const attribute = await db.productAttribute.findFirstOrThrow({ where: { code: `${w.RUN}-size` }, include: { values: true } })
    assert.deepEqual([attribute.type, attribute.usedForVariations], ['list', true])
    assert.deepEqual(attribute.values.map((value) => (value.label as { en: string }).en), ['Big'])
    assert.equal(await db.productAttribute.count({ where: { code: `${w.RUN}-extra` } }), 0)
    assert.equal(await db.productAttributeAssignment.count({ where: { productId: id } }), 1)
  })

  await t.test('I5: everything a confirmed overwrite would change is listed before', async () => {
    const c = await catalogue()
    await c.run()
    // What the IMS holds afterwards, different from the shop in every way an import writes.
    const categories = await db.productCategoryCopy.findMany({ where: { name: { startsWith: c.RUN } } })
    for (const row of categories) await db.productCategoryCopy.update({ where: { id: row.id }, data: { seo: { ...(row.seo as object), titleOverride: 'typed here' } } })
    const brand = await db.brand.findFirstOrThrow({ where: { name: `${c.RUN} Acme` } })
    await db.brand.update({ where: { id: brand.id }, data: { copy: { ...(brand.copy as Record<string, object>), en: { ...(brand.copy as Record<string, object>).en, seo: { titleOverride: 'typed here' } } } } })
    await db.productCopy.deleteMany({ where: { productId: c.ids.simple, locale: 'de' } })
    await db.productAttributeAssignment.deleteMany({ where: { productId: c.ids.v1 } })
    const red = await db.productAttributeValue.findFirstOrThrow({ where: { code: 'red', attribute: { code: `${c.RUN}-colour` } } })
    await db.productAttributeValue.update({ where: { id: red.id }, data: { swatchHex: '#123456', position: 9 } })
    for (const raw of raws(c.shop, c.sku('H'))) raw.gtin = '5012345678900'
    await db.product.update({ where: { id: c.ids.hidden }, data: { barcode: null } })
    // The shop no longer lists the attribute of A.
    for (const raw of raws(c.shop, c.sku('A')) as unknown as { attributes: unknown[] }[]) raw.attributes = []
    await set('product_master_groups_once_ims', ['content', 'media', 'taxonomy', 'seo', 'translations', 'identifiers'])
    const lines = (await planProductMasterImport(c.shop.port(), { shopHosts: ['shop.example.test'] })).findings.imsDifferences.map((line) => `${line.subject} | ${line.detail}`)
    const has = (...parts: string[]) => assert.ok(lines.some((line) => parts.every((part) => line.includes(part))), `${parts.join(' + ')} is not listed:\n${lines.join('\n')}`)
    has(`category ${c.RUN} Matte`, 'en page')
    has(`brand ${c.RUN} Acme`, 'en page')
    has(c.sku('A'), 'de', 'new copy')
    has(c.sku('V1'), 'attribute')
    has('value Red', 'swatch')
    has('value Red', 'position')
    has(c.sku('H'), 'barcode')
    has(c.sku('A'), 'emptied')
  })

  await t.test('I6: an English copy that is skipped leaves its translations unapproved, and the run says it needs a person', async () => {
    const w = await world()
    const other = await w.make('X')
    await db.productCopy.create({ data: { productId: other, locale: 'en', name: 'x', slug: `${w.RUN.toLowerCase()}-a-en`, seo: {}, specs: [] } })
    const id = await w.make('A')
    w.shop.family({ sku: w.sku('A') }, ['en', 'de'])
    const result = await w.run()
    assert.deepEqual([(await copies(id)).de?.state, await publications(id)], ['DRAFT', 0])
    assert.ok(result.needsPerson > 0)
    assert.ok(listedUnder(result.run.notPublished, w.sku('A')).length > 0)
    const script = (argv: string[]) => runImportCli({ argv, stdout: { log: () => {} }, stderr: { error: () => {} }, port: () => w.shop.port(), shopHosts: async () => ['shop.example.test'], enabled: async () => true, maintenance: async () => ({ enabled: false }), ingest, disconnect: async () => {} })
    assert.equal(await script(['--apply', '--product', w.sku('A')]), 6)
  })

  await t.test('I7: a timeout, a connection fault, 429 and 5xx are read again; nothing else is', async () => {
    const w = await world()
    await w.make('A')
    const ids = w.shop.family({ sku: w.sku('A') }, ['en'])
    let failures = 2
    const flaky = (transient: boolean): Parameters<typeof w.shop.port>[0] => (route, answer) =>
      route.route === 'product' && route.externalId === ids.en && failures-- > 0 ? { ok: false, code: 'unreachable', ...(transient && { transient: true }) } : answer
    w.shop.asked.length = 0
    const plan = await planProductMasterImport(w.shop.port(flaky(true)), { pause })
    assert.equal(plan.complete, true)
    assert.equal(w.shop.asked.filter((route) => route.route === 'product').length, 3)
    failures = 2
    w.shop.asked.length = 0
    assert.equal((await planProductMasterImport(w.shop.port(flaky(false)), { pause })).complete, false)
    assert.equal(w.shop.asked.filter((route) => route.route === 'product').length, 1)
    failures = 99
    w.shop.asked.length = 0
    assert.equal((await planProductMasterImport(w.shop.port(flaky(true)), { pause })).complete, false)
    assert.equal(w.shop.asked.filter((route) => route.route === 'product').length, 3)
  })

  await t.test('I8: an empty barcode is filled from the GTIN and an existing one stays', async () => {
    const w = await world()
    const empty = await w.make('E')
    const held = await w.make('K', { barcode: `kept-${w.RUN}` })
    const gtin = `20${String(randomInt(0, 10_000_000_000)).padStart(10, '0')}`
    const check = (10 - [...gtin].reduce((sum, digit, index) => sum + Number(digit) * (index % 2 === 0 ? 1 : 3), 0) % 10) % 10
    w.shop.family({ sku: w.sku('E'), gtin: `${gtin}${check}` }, ['en'])
    w.shop.family({ sku: w.sku('K'), gtin: '5012345678900' }, ['en'])
    // And one a person gives a barcode while the run goes on.
    const late = await w.make('L')
    const next = `21${gtin.slice(2)}`
    const digit = (10 - [...next].reduce((sum, each, index) => sum + Number(each) * (index % 2 === 0 ? 1 : 3), 0) % 10) % 10
    w.shop.family({ sku: w.sku('L'), gtin: `${next}${digit}`, images: [{ id: '5', url: await w.picture('p', 44), alt: null }] }, ['en'])
    await w.run({ ingest: async (args, options) => {
      await db.product.update({ where: { id: late }, data: { barcode: `typed-${w.RUN}` } })
      return ingest(args, options)
    } })
    assert.equal((await db.product.findUniqueOrThrow({ where: { id: late } })).barcode, `typed-${w.RUN}`)
    const barcode = async (id: string) => (await db.product.findUniqueOrThrow({ where: { id } })).barcode
    assert.deepEqual([await barcode(empty), await barcode(held)], [`${gtin}${check}`, `kept-${w.RUN}`])
  })

  await t.test('I8, M1 (R263): where the IMS is the master nothing is written and nothing created, what is missing is listed, and a second run writes nothing', async () => {
    const c = await catalogue()
    for (const raw of raws(c.shop, c.sku('H'))) raw.gtin = '5012345678900'
    await masters(['content', 'seo', 'translations', 'media', 'identifiers', 'taxonomy'])
    const first = await c.run()
    for (const id of Object.values(c.ids)) {
      assert.equal(await db.productCopy.count({ where: { productId: id } }), 0)
      assert.equal(await db.productMedia.count({ where: { productId: id } }), 0)
      assert.equal(await publications(id), 0)
    }
    assert.equal((await db.product.findUniqueOrThrow({ where: { id: c.ids.hidden } })).barcode, null)
    assert.equal(downloads.length, 0)
    assert.ok(listedUnder(first.run.keptByIms, c.sku('A')).some((line) => /en copy/.test(line.detail)))
    assert.deepEqual(first.run.failed, [])
    const before = await contents()
    const second = await c.run()
    assert.equal(second.written, 0)
    await unchanged(before)
  })

  await t.test('I8: a second run over refused rows, an own attribute that differs and an own attribute of the shop writes nothing', async () => {
    const w = await world()
    const size = `${w.RUN} Size`
    await db.productAttribute.create({ data: { code: `${w.RUN}-size`, label: { en: size, de: 'Anders' }, type: 'list', usedForVariations: true } })
    await w.make('A')
    w.shop.family({ sku: w.sku('A'), attributes: [w.shop.uses(size, ['Big'])] }, ['en', 'de'])
    w.shop.term('product_tag', { de: `${w.RUN} only German` })
    const first = await w.run()
    assert.ok(first.run.ownDiffers.length > 0)
    const before = await contents()
    const second = await w.run()
    assert.deepEqual([second.written, second.published], [0, 0])
    await unchanged(before)
  })

  await t.test('M2: translations locked because their origin is unknown are counted on their own', async () => {
    const w = await world()
    await w.make('A')
    w.shop.family({ sku: w.sku('A') }, ['en', 'de', 'fr'], (locale: Lang) => (locale === 'en' ? {} : { machine: null }))
    assert.equal((await planProductMasterImport(w.shop.port())).lockedUnknownOrigin, 2)
    assert.equal((await w.run()).lockedUnknownOrigin, 2)
  })

  await t.test('M3: a copy a person set back to draft stays draft, also when its text changes', async () => {
    const w = await world()
    const id = await w.make('A')
    w.shop.family({ sku: w.sku('A') }, ['en'])
    await w.run()
    const { setCopyState } = await import('@/lib/domain/product-master/copy/service')
    const copy = (await copies(id)).en!
    assert.equal((await setCopyState({ productId: id, locale: 'en', to: 'DRAFT', expectedVersion: copy.version, userId: 'person' })).ok, true)
    await w.run()
    assert.equal((await copies(id)).en!.state, 'DRAFT')
    for (const raw of raws(w.shop, w.sku('A'))) raw.name = 'New name'
    const result = await w.run()
    const after = (await copies(id)).en!
    assert.deepEqual([after.name, after.state], ['New name', 'DRAFT'])
    assert.ok(listedUnder(result.run.keptByPerson, w.sku('A')).some((line) => /draft/.test(line.detail)))
    await w.run()
    assert.equal((await copies(id)).en!.state, 'DRAFT')
  })

  await t.test('M4: a variation with a partial or a repeated set of values gets none, and is listed', async () => {
    const w = await variableShop()
    const variations = (Object.values(w.shop.shop.products) as (Raw & { variation_values: { term_id: string | null; value: string }[] })[])
    for (const raw of variations.filter((each) => each.sku === w.sku('V2'))) raw.variation_values = [{ ...raw.variation_values[0]!, term_id: w.red.en!, value: 'x' }]
    const result = await w.run()
    assert.deepEqual([await assigned(w.ids.v1), await assigned(w.ids.v2)], [[], []])
    assert.equal(listedUnder(result.findings.repeatedValues, w.sku('V')).length, 1)
    assert.equal(await publications(w.ids.v1), 0)
  })

  await t.test('M5, M21: what the shop no longer has stays, and is listed by SKU', async () => {
    const w = await variableShop()
    const front = await w.picture('front', 60)
    ;(raws(w.shop, w.sku('V'), 'en')[0] as unknown as { images: unknown[] }).images.push({ id: '5', url: front, alt: null })
    await w.run()
    ;(raws(w.shop, w.sku('V'), 'en')[0] as unknown as { images: unknown[] }).images.length = 0
    for (const raw of raws(w.shop, w.sku('V1')) as unknown as { variation_values: unknown[]; description: string }[]) {
      raw.variation_values = []
      raw.description = ''
    }
    const plan = await planProductMasterImport(w.shop.port())
    const details = (sku: string) => listedUnder(plan.findings.keptNotInShop, sku).map((line) => line.detail).join(' ')
    assert.match(details(w.sku('V')), /picture/)
    assert.match(details(w.sku('V1')), /value/)
    assert.match(details(w.sku('V1')), /copy/)
  })

  await t.test('M6: a slug that moves from one product to another is written in one run', async () => {
    const w = await world()
    const ids = [await w.make('A'), await w.make('B')]
    const [a, b] = [w.shop.family({ sku: w.sku('A') }, ['en']), w.shop.family({ sku: w.sku('B') }, ['en'])]
    await w.run()
    const slugs = async () => Promise.all(ids.map(async (id) => (await copies(id)).en!.slug))
    const [first, second] = await slugs()
    w.shop.raw(a.en!).slug = second
    w.shop.raw(b.en!).slug = first
    const swapped = await w.run()
    assert.deepEqual(await slugs(), [second, first])
    assert.deepEqual(swapped.run.failed, [])
    assert.equal((await w.run()).written, 0)
    // A chain, the taker before the giver in the order of the run.
    w.shop.raw(a.en!).slug = first
    w.shop.raw(b.en!).slug = `${first}-moved`
    await w.run()
    assert.deepEqual(await slugs(), [first, `${first}-moved`])
    assert.equal((await w.run()).written, 0)
  })

  await t.test('M7: translations of own attributes are paired by identity, never by position', async () => {
    const w = await world()
    const parent = await w.make('V', { type: 'VARIABLE' })
    await w.make('V1', { type: 'VARIANT', parentId: parent })
    await w.make('V2', { type: 'VARIANT', parentId: parent })
    const finish = `${w.RUN} Finish`
    const ids = w.shop.family({ sku: w.sku('V') }, ['en', 'de'])
    w.shop.raw(ids.en!).attributes = [w.shop.uses(finish, ['Matte', 'Gloss'], true)]
    // The same key, the values in the other order.
    w.shop.raw(ids.de!).attributes = [{ ...w.shop.uses(finish, ['Glanz', 'Matt'], true), name: 'Oberfläche' }]
    const key = (w.shop.uses(finish, []) as { key: string }).key
    for (const [locale, values] of [['en', ['Matte', 'Gloss']], ['de', ['Matt', 'Glanz']]] as const) {
      w.shop.variations(ids[locale]!, values.map((value, index) => ({ sku: w.sku(`V${index + 1}`), variation_values: [{ key, taxonomy: null, term_id: null, value }] })))
    }
    await w.run()
    const attribute = await db.productAttribute.findFirstOrThrow({ where: { code: `${w.RUN}-finish` }, include: { values: true } })
    assert.equal((attribute.label as { de?: string }).de, 'Oberfläche')
    assert.deepEqual(Object.fromEntries(attribute.values.map((value) => [(value.label as { en: string }).en, (value.label as { de?: string }).de])), { Matte: 'Matt', Gloss: 'Glanz' })

    // No variations to say which value is which: none is taken, and it is listed.
    const x = await world()
    await x.make('A')
    const colour = `${x.RUN} Hue`
    const two = x.shop.family({ sku: x.sku('A') }, ['en', 'de'])
    x.shop.raw(two.en!).attributes = [x.shop.uses(colour, ['Green', 'Grey'], true)]
    x.shop.raw(two.de!).attributes = [{ ...x.shop.uses(colour, ['Grau', 'Grün'], true), name: 'Farbton' }]
    const result = await x.run()
    const values = (await db.productAttribute.findFirstOrThrow({ where: { code: `${x.RUN}-hue` }, include: { values: true } })).values
    assert.deepEqual(values.map((value) => (value.label as { de?: string }).de), [undefined, undefined])
    assert.ok(result.findings.translationsNotPaired.some((line) => line.subject.includes(x.sku('A'))))
  })

  await t.test('M9: a fault in the taxonomy part ends that item only; a removal of links that fails is listed', async () => {
    const c = await catalogue()
    await c.run()
    c.shop.shop.terms = (c.shop.shop.terms as { id: string }[]).filter((term) => term.id !== c.terms.tag.de)
    const name = 'a5b_nolink'
    await db.$executeRawUnsafe(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no'; END $$`)
    await db.$executeRawUnsafe(`CREATE TRIGGER ${name} BEFORE DELETE ON "shopping_term_links" FOR EACH STATEMENT EXECUTE FUNCTION ${name}()`)
    const real = db.productAttribute.findUnique
    let thrown = false
    // The one reading of an attribute that asks for its type alone is outside every setter.
    Object.assign(db.productAttribute, { findUnique: async (args: { select?: Record<string, unknown> }) => {
      if (!thrown && args.select && Object.keys(args.select).join() === 'type') { thrown = true; throw Object.assign(new Error('x'), { name: 'BrokenError' }) }
      return (real as (a: unknown) => Promise<unknown>).call(db.productAttribute, args)
    } })
    try {
      const result = await c.run()
      assert.ok(result.applied > 3)
      assert.ok(result.run.failed.some((line) => line.subject.startsWith('attribute ') && line.detail.includes('BrokenError')))
      assert.ok(result.run.failed.some((line) => line.subject.startsWith('links of terms')))
    } finally {
      Object.assign(db.productAttribute, { findUnique: real })
      await db.$executeRawUnsafe(`DROP TRIGGER ${name} ON "shopping_term_links"`)
      await db.$executeRawUnsafe(`DROP FUNCTION ${name}()`)
    }
  })

  await t.test('M10: a category is created once, with a line in the log, and counted only when something changed', async () => {
    const w = await world()
    await w.make('A')
    const category = w.shop.term('product_cat', { en: `${w.RUN} Solo` })
    w.shop.family({ sku: w.sku('A'), category_ids: [category.en] }, ['en'])
    const logged = () => db.activityLog.count({ where: { description: { contains: `product category: ${w.RUN} Solo` } } })
    await w.run()
    assert.equal(await logged(), 1)
    assert.equal((await w.run()).written, 0)
    assert.equal(await logged(), 1)
  })

  await t.test('M11: a failing picture is tried once in a run; the same bytes at two addresses are not downloaded again', async () => {
    const w = await variableShop()
    const broken = await w.picture('broken', 61)
    statuses.set(`/wp-content/uploads/${w.RUN}-broken.png`, 500)
    const one = await w.picture('one', 62)
    const two = `https://shop.example.test/wp-content/uploads/${w.RUN}-two.png`
    pictures.set(`/wp-content/uploads/${w.RUN}-two.png`, pictures.get(`/wp-content/uploads/${w.RUN}-one.png`)!)
    ;(raws(w.shop, w.sku('V'), 'en')[0] as unknown as { images: unknown[] }).images.push({ id: '6', url: one, alt: null }, { id: '7', url: two, alt: null })
    for (const sku of [w.sku('V1'), w.sku('V2')]) (raws(w.shop, sku).find((raw) => (raw as { description: string }).description.includes(' en'))! as unknown as { images: unknown[] }).images = [{ id: '8', url: broken, alt: null }]
    await w.run()
    assert.equal(downloads.filter((at) => at.endsWith('-broken.png')).length, 1)
    statuses.clear()
    await w.run()
    downloads.length = 0
    await w.run()
    assert.deepEqual(downloads, [])
  })

  await t.test('M12, M13 (R264): pictures only from the shop host, with and without www, and from named hosts; also after a redirect', async () => {
    const w = await world()
    const id = await w.make('A')
    const at = (host: string, name: string) => `https://${host}/wp-content/uploads/${w.RUN}-${name}.png`
    const names = ['www', 'cdn', 'named', 'away', 'bounce', 'follow'] as const
    for (const [index, name] of names.entries()) pictures.set(`/wp-content/uploads/${w.RUN}-${name}.png`, await plain(40, 30, { r: 10 + index * 30, g: 1, b: 1 }).png().toBuffer())
    redirects.set(`/wp-content/uploads/${w.RUN}-bounce.png`, at('elsewhere.example.test', 'away'))
    redirects.set(`/wp-content/uploads/${w.RUN}-follow.png`, at('www.shop.example.test', 'www'))
    const images = [at('www.shop.example.test', 'www'), at('cdn.other.test', 'cdn'), at('media.example.test', 'named'), at('evil.example.test', 'away'), at('shop.example.test', 'bounce'), at('shop.example.test', 'follow')]
    w.shop.family({ sku: w.sku('A'), images: images.map((url, index) => ({ id: String(index + 1), url, alt: null })) }, ['en'])
    const result = await w.run({ pictureHosts: ['media.example.test'] })
    assert.ok(!hosts.includes('cdn.other.test') && !hosts.includes('evil.example.test') && !hosts.includes('elsewhere.example.test'), hosts.join(' '))
    assert.deepEqual([...new Set(result.findings.pictureHosts.map((line) => line.subject))].sort(), ['cdn.other.test', 'evil.example.test'])
    const stored = (await db.productMedia.findMany({ where: { productId: id } })).map((row) => new URL(row.sourceUrl!).hostname).sort()
    assert.deepEqual(stored, ['media.example.test', 'www.shop.example.test'])
  })

  await t.test('M14, M16: the report is opened before the run, written when it ends early, 0600, and holds no query of an address', async () => {
    const w = await world()
    await w.make('A')
    w.shop.family({ sku: w.sku('A'), description: '<iframe src="https://www.youtube.com/embed/abc?key=secret#frag"></iframe>', images: [{ id: '5', url: `${await w.picture('p', 63)}?token=secret`, alt: null }] }, ['en'])
    const say: string[] = []
    const base = { stdout: { log: (line: string) => { say.push(line) } }, stderr: { error: (line: string) => { say.push(line) } }, port: () => w.shop.port(), shopHosts: async () => ['shop.example.test'], enabled: async () => true, maintenance: async () => ({ enabled: false }), ingest, disconnect: async () => {} }
    const before = await contents()
    assert.equal(await runImportCli({ ...base, argv: ['--apply', '--report', path.join(root, 'no-such-folder', 'r.json')] }), 3)
    await unchanged(before)
    const report = path.join(root, `${w.RUN}.json`)
    await writeFile(report, 'old', { mode: 0o644 })
    await chmod(report, 0o644)
    const stop = new AbortController()
    await w.make('B')
    w.shop.family({ sku: w.sku('B') }, ['en'])
    assert.equal(await runImportCli({ ...base, signal: stop.signal, ingest: async (args, options) => { stop.abort(); return ingest(args, options) }, argv: ['--apply', '--product', w.sku('A'), '--product', w.sku('B'), '--report', report] }), 5)
    assert.equal((JSON.parse(await readFile(report, 'utf8')) as { endedEarly: boolean; applied: number }).applied, 1)
    const written = await readFile(report, 'utf8')
    assert.ok((JSON.parse(written) as { findings?: unknown }).findings)
    assert.ok(!written.includes('secret'), 'a query of an address is in the report')
    assert.equal((await stat(report)).mode & 0o777, 0o600)
  })

  await t.test('M18: a picture that went away during the run is taken again, not counted as there', async () => {
    const w = await world()
    const id = await w.make('A')
    const front = await w.picture('p', 64)
    const other = await w.picture('q', 65)
    w.shop.family({ sku: w.sku('A'), images: [{ id: '5', url: other, alt: null }, { id: '6', url: front, alt: 'Front' }] }, ['en'])
    await w.run()
    for (const raw of raws(w.shop, w.sku('A')) as unknown as { images: { id: string; url: string }[] }[]) raw.images.unshift({ id: '9', url: await w.picture('r', 66), alt: null } as never)
    await w.run({ ingest: async (args, options) => {
      await db.productMedia.deleteMany({ where: { productId: id, sourceUrl: front } })
      return ingest(args, options)
    } })
    assert.equal(await db.productMedia.count({ where: { productId: id, sourceUrl: front } }), 1)
  })

  await t.test('M19: after the sync has filed a product under the renamed category, the import leaves its primary category there', async () => {
    const w = await world()
    const id = await w.make('A')
    const category = w.shop.term('product_cat', { en: `${w.RUN} Old` })
    w.shop.family({ sku: w.sku('A'), category_ids: [category.en], primary_category_id: category.en }, ['en'])
    await w.run()
    for (const term of w.shop.shop.terms as { id: string; name: string }[]) if (term.id === category.en) term.name = `${w.RUN} Renamed`
    await w.run()
    // What the WooCommerce product sync does (sync/category-mirror.ts): the category at the shop's path, made if need be, becomes the primary one.
    const { buildProductCategoryPathNormalized } = await import('@/lib/products/categories')
    const nameNormalized = buildProductCategoryPathNormalized([`${w.RUN} Renamed`])
    const synced = await db.productCategory.upsert({ where: { nameNormalized }, create: { name: `${w.RUN} Renamed`, nameNormalized }, update: {}, select: { id: true } })
    await db.product.update({ where: { id }, data: { categoryId: synced.id } })
    await w.run()
    assert.equal((await db.product.findUniqueOrThrow({ where: { id } })).categoryId, synced.id)
    assert.equal((await w.run()).written, 0)
  })

  /** Everything about these products that does not depend on ids. */
  const shape = async (ids: readonly string[]) => Promise.all(ids.map(async (id) => ({
    copies: (await db.productCopy.findMany({ where: { productId: id }, orderBy: { locale: 'asc' } })).map((copy) => [copy.locale, copy.state]),
    media: await db.productMedia.count({ where: { productId: id } }),
    publications: await publications(id),
    assignments: await db.productAttributeAssignment.count({ where: { productId: id } }),
    tags: await db.productTagLink.count({ where: { productId: id } }),
  })))

  await t.test('a run killed halfway (the database takes no further write) is completed by the next run', async () => {
    const clean = await catalogue()
    await clean.run()
    const c = await catalogue()
    const name = 'a5b_dead'
    const written = ['product_copies', 'product_media', 'product_publications', 'product_attribute_assignments', 'product_tag_links', 'product_category_links', 'products', 'brands', 'product_categories', 'product_attributes', 'product_attribute_values']
    await db.$executeRawUnsafe(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'dead'; END $$`)
    const kill = async () => { for (const table of written) await db.$executeRawUnsafe(`CREATE OR REPLACE TRIGGER ${name} BEFORE INSERT OR UPDATE OR DELETE ON "${table}" FOR EACH STATEMENT EXECUTE FUNCTION ${name}()`) }
    let taken = 0
    try {
      const dead = await c.run({ ingest: async (args, options) => {
        const result = await ingest(args, options)
        if ((taken += 1) === 1) await kill()
        return result
      } })
      assert.ok(dead.run.failed.length > 3)
    } finally {
      for (const table of written) await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${name} ON "${table}"`)
      await db.$executeRawUnsafe(`DROP FUNCTION ${name}()`)
    }
    const all = (w: typeof c) => Object.values(w.ids)
    assert.notDeepEqual(await shape(all(c)), await shape(all(clean)))
    const next = await c.run()
    assert.deepEqual([next.run.failed, next.run.busy], [[], []])
    assert.deepEqual(await shape(all(c)), await shape(all(clean)))
    assert.equal((await c.run()).written, 0)
  })

  await t.test('two imports at once, ten times: no publication twice, nothing left undone', async () => {
    for (let round = 0; round < 10; round += 1) {
      const c = await catalogue()
      const results = await Promise.all([c.run(), c.run()])
      for (const result of results) assert.deepEqual(result.run.failed, [], `round ${round}`)
      await c.run()
      for (const id of [c.ids.simple, c.ids.hidden, c.ids.variable, c.ids.v2]) assert.equal(await publications(id), 1, `round ${round}`)
      assert.equal(await db.productMedia.count({ where: { productId: c.ids.simple } }), 2)
      assert.deepEqual(await assigned(c.ids.simple), ['Colour=Red'])
      assert.equal((await c.run()).written, 0, `round ${round}`)
    }
  })

  await t.test("a person's save during an import, ten times: it is never lost", async () => {
    const { saveCopyDraft, fieldsOf, sourceHashOf } = await import('@/lib/domain/product-master/copy/service')
    for (let round = 0; round < 10; round += 1) {
      const c = await catalogue()
      await c.run()
      for (const raw of raws(c.shop, c.sku('A'))) raw.name = `Shop again ${raw.locale}`
      // The IMS masters nothing, so the save is of a translation's text as stored plus what the person may change: a machine-free edit of the German name.
      await masters(['translations'])
      const stored = await db.productCopy.findUniqueOrThrow({ where: { productId_locale: { productId: c.ids.simple, locale: 'de' } } })
      const english = await db.productCopy.findUniqueOrThrow({ where: { productId_locale: { productId: c.ids.simple, locale: 'en' } } })
      const person = () => saveCopyDraft({ productId: c.ids.simple, locale: 'de', fields: { ...fieldsOf(stored), name: `Typed ${round}` }, expectedVersion: stored.version, userId: 'person', sourceHash: sourceHashOf(fieldsOf(english)) })
      await set('product_master_groups', {})
      const [saved] = await Promise.all([
        (async () => { await new Promise((resolve) => setTimeout(resolve, round * 5)); await masters(['translations']); return person() })(),
        c.run(),
      ])
      const after = await db.productCopy.findUniqueOrThrow({ where: { productId_locale: { productId: c.ids.simple, locale: 'de' } } })
      if (saved.ok) assert.deepEqual([after.name, after.lockedByPerson], [`Typed ${round}`, true], `round ${round}`)
      else assert.equal(saved.code, 'conflict', `round ${round}`)
      await set('product_master_groups', {})
      await c.run()
      const last = await db.productCopy.findUniqueOrThrow({ where: { productId_locale: { productId: c.ids.simple, locale: 'de' } } })
      assert.equal(last.name, saved.ok ? `Typed ${round}` : 'Shop again de', `round ${round}`)
    }
  })

  /* ---- what the second review found ---- */

  const shown = async (productId: string) => (await import('@/lib/domain/product-master/copy/publish')).isShownToPublic(productId)
  const hiddenSince = async (productId: string) => (await db.product.findUniqueOrThrow({ where: { id: productId }, select: { shopHiddenSince: true } })).shopHiddenSince
  const slugsOf = async (ids: readonly string[], locale = 'en') => Promise.all(ids.map(async (id) => (await db.productCopy.findUniqueOrThrow({ where: { productId_locale: { productId: id, locale } } })).slug))
  const images = (url: string | null) => [{ id: '5', url, alt: null }]

  await t.test('N1 (R266, R297): a picture at an unnamed host or not fetched for a passing reason holds the publication; one without a file or refused for good does not', async () => {
    const w = await world()
    const id = await w.make('A')
    w.shop.family({ sku: w.sku('A'), images: images(`https://cdn.other.test/wp-content/uploads/${w.RUN}-c.png`) }, ['en'])
    pictures.set(`/wp-content/uploads/${w.RUN}-c.png`, await plain(40, 30, { r: 9, g: 9, b: 9 }).png().toBuffer())
    const unnamed = await w.run()
    assert.equal(await publications(id), 0, 'published without the picture of an unnamed host')
    assert.ok(listedUnder(unnamed.run.notPublished, w.sku('A')).some((line) => /picture/.test(line.detail)))
    await w.run({ pictureHosts: ['cdn.other.test'] })
    assert.equal((await latest(id) as unknown as { media: unknown[] }).media.length, 1)

    const cases: [string, (at: string) => void, boolean][] = [
      ['nofile', () => {}, true],
      ['redirect', (at) => { redirects.set(at, 'https://elsewhere.example.test/x.png') }, false],
      ['corrupt', (at) => { pictures.set(at, Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.from('broken')])) }, true],
      ['server', (at) => { statuses.set(at, 503) }, false],
      ['maintenance', (at) => { pictures.set(at, Buffer.from('<!DOCTYPE html><html><body>Briefly unavailable</body></html>')) }, false],
      ['gone', (at) => { pictures.delete(at) }, true],
      ['bmp', (at) => { pictures.set(at, Buffer.concat([Buffer.from('BM'), Buffer.alloc(60)])) }, true],
      ['large', (at) => { pictures.set(at, Buffer.alloc(21 * 1024 * 1024, 1)) }, true],
    ]
    for (const [name, arrange, published] of cases) {
      const x = await world()
      const product = await x.make('A')
      const url = name === 'nofile' ? null : await x.picture(name, 11)
      if (url) arrange(new URL(url).pathname)
      x.shop.family({ sku: x.sku('A'), images: images(url) }, ['en'])
      const result = await x.run()
      assert.equal(await publications(product), published ? 1 : 0, name)
      const listed = [...result.run.skipped, ...result.run.failed, ...result.findings.picturesWithoutFile]
      assert.ok(listed.some((line) => line.subject.startsWith(`${x.sku('A')} `)), `${name} is not listed`)
    }
  })

  await t.test('N2 (R265): the import withdraws what the shop no longer shows, and brings it back', async () => {
    const w = await world()
    const [a, b] = [await w.make('A'), await w.make('B')]
    w.shop.family({ sku: w.sku('A') }, ['en', 'de'])
    w.shop.family({ sku: w.sku('B') }, ['en'])
    await w.run()
    assert.deepEqual([await shown(a), await hiddenSince(a)], [true, null])
    const publication = await latest(a)
    const { setCopyState } = await import('@/lib/domain/product-master/copy/service')
    const en = (await copies(a)).en!
    await setCopyState({ productId: a, locale: 'en', to: 'DRAFT', expectedVersion: en.version, userId: 'person' })
    await setCopyState({ productId: a, locale: 'en', to: 'APPROVED', expectedVersion: en.version + 1, userId: 'person' })
    for (const raw of raws(w.shop, w.sku('A'))) raw.status = 'draft'
    for (const raw of raws(w.shop, w.sku('B'))) raw.password_protected = true

    const plan = await planProductMasterImport(w.shop.port())
    assert.equal(listedUnder(plan.findings.withdrawn, w.sku('A')).length, 1)
    // A step of B fails as well: the withdrawal does not wait for it.
    for (const raw of raws(w.shop, w.sku('B')) as unknown as { images: unknown[] }[]) raw.images = images(await w.picture('later', 12))
    const result = await w.run({ ingest: async () => ({ ok: false, code: 'timeout' }) })
    assert.ok(result.run.failed.length > 0)
    assert.equal(listedUnder(result.findings.withdrawn, w.sku('A')).length, 1)
    assert.deepEqual([await shown(a), await shown(b)], [false, false])
    assert.deepEqual(await latest(a), publication)
    const since = await hiddenSince(a)
    assert.ok(since)
    const second = await w.run()
    assert.equal(second.findings.withdrawn.length, 0)
    assert.equal(second.needsPerson, 0)
    assert.deepEqual(await hiddenSince(a), since)

    for (const raw of raws(w.shop, w.sku('A'))) raw.status = 'publish'
    // Another master of the copy: neither set nor cleared.
    await masters(['content'])
    await w.run()
    assert.deepEqual(await hiddenSince(a), since)
    for (const raw of raws(w.shop, w.sku('B'))) raw.password_protected = false
    await w.run()
    assert.ok(await hiddenSince(b))
    await set('product_master_groups', {})
    const back = await w.run()
    assert.deepEqual([await shown(a), await shown(b)], [true, true])
    assert.equal(listedUnder(back.findings.returned, w.sku('A')).length, 1)
    assert.equal(back.needsPerson, 0)
  })

  await t.test('N2 (R265): a product a complete list lacks, a variation that is off and the variations of a draft parent are withdrawn; an incomplete list withdraws nothing', async () => {
    const w = await variableShop()
    const id = await w.make('Z')
    w.shop.family({ sku: w.sku('Z') }, ['en'])
    await w.run()
    const off = (Object.values(w.shop.shop.products) as Raw[]).filter((raw) => raw.sku === w.sku('V2') && raw.locale === null)
    off[0]!.status = 'private'
    await w.run()
    assert.deepEqual([await shown(w.ids.parent), await shown(w.ids.v1), await shown(w.ids.v2)], [true, true, false])
    for (const raw of raws(w.shop, w.sku('V'), 'en')) raw.status = 'draft'
    await w.run()
    assert.deepEqual([await shown(w.ids.parent), await shown(w.ids.v1)], [false, false])
    const zed = raws(w.shop, w.sku('Z')).map((raw) => (raw as unknown as { id: string }).id)
    w.shop.shop.groups = (w.shop.shop.groups as { members: { id: string }[] }[]).filter((group) => !group.members.some((member) => zed.includes(member.id)))
    for (const each of zed) delete w.shop.shop.products[each]
    const unread = await planProductMasterImport(w.shop.port((route, answer) => (route.route === 'product' ? { ok: false, code: 'unreadable' } : answer)))
    assert.equal(unread.findings.withdrawn.length, 0)
    const result = await w.run()
    assert.equal(listedUnder(result.findings.withdrawn, w.sku('Z')).length, 1)
    assert.equal(await shown(id), false)
  })

  await t.test('N3: a swap of slugs is one transaction; a copy a person locked moves nothing; no temporary slug is committed', async () => {
    const w = await world()
    const ids = [await w.make('A'), await w.make('B')]
    const [a, b] = [w.shop.family({ sku: w.sku('A') }, ['en', 'de']), w.shop.family({ sku: w.sku('B') }, ['en', 'de'])]
    await w.run()
    const name = `a5b_seen_${w.RUN.replaceAll('-', '_')}`
    await db.$executeRawUnsafe(`CREATE TABLE ${name} (slug text)`)
    // Asked at commit: what the row holds then.
    await db.$executeRawUnsafe(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO ${name} SELECT slug FROM product_copies WHERE id = NEW.id AND slug LIKE 'moving-%'; RETURN NULL; END $$`)
    await db.$executeRawUnsafe(`CREATE CONSTRAINT TRIGGER ${name} AFTER UPDATE ON "product_copies" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${name}()`)
    const swap = () => {
      for (const locale of ['en', 'de'] as const) {
        const [x, y] = [w.shop.raw(a[locale]!).slug, w.shop.raw(b[locale]!).slug]
        w.shop.raw(a[locale]!).slug = y
        w.shop.raw(b[locale]!).slug = x
      }
    }
    try {
      const before = await slugsOf(ids)
      const versions = async () => (await db.productCopy.findMany({ where: { productId: { in: ids }, locale: 'en' }, orderBy: { productId: 'asc' } })).map((copy) => copy.version)
      const old = await versions()
      swap()
      const result = await w.run()
      assert.deepEqual(result.run.failed, [])
      assert.deepEqual(await slugsOf(ids), [...before].reverse())
      assert.ok((await versions()).every((version, index) => version > old[index]!))
      assert.deepEqual(await db.$queryRawUnsafe(`SELECT * FROM ${name}`), [])

      // A person takes one of the two in hand while the run goes on: after its plan, before the swap.
      const brand = w.shop.term('pwb-brand', { en: `${w.RUN} Late` })
      assert.ok(brand.en)
      const lock = `${name}_lock`
      await db.$executeRawUnsafe(`CREATE FUNCTION ${lock}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE product_copies SET "lockedByPerson" = true, "edited_here" = true WHERE "productId" = '${ids[1]}'; RETURN NULL; END $$`)
      await db.$executeRawUnsafe(`CREATE TRIGGER ${lock} AFTER INSERT ON "brands" FOR EACH STATEMENT EXECUTE FUNCTION ${lock}()`)
      const held = await slugsOf(ids)
      swap()
      try {
        const stopped = await w.run()
        assert.deepEqual(await slugsOf(ids), held)
        assert.deepEqual(await slugsOf(ids, 'de'), [`${w.sku('B').toLowerCase()}-de`, `${w.sku('A').toLowerCase()}-de`])
        assert.ok(stopped.run.keptByPerson.some((line) => /slug/.test(line.detail)), JSON.stringify(stopped.run))
      } finally {
        await db.$executeRawUnsafe(`DROP TRIGGER ${lock} ON "brands"`)
        await db.$executeRawUnsafe(`DROP FUNCTION ${lock}()`)
      }
      assert.deepEqual(await db.$queryRawUnsafe(`SELECT * FROM ${name}`), [])

      // The database refuses the write: the run goes on, nothing is moved.
      await db.productCopy.updateMany({ where: { productId: ids[1] }, data: { lockedByPerson: false, editedHere: false } })
      await db.$executeRawUnsafe(`CREATE FUNCTION ${lock}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no'; END $$`)
      await db.$executeRawUnsafe(`CREATE TRIGGER ${lock} BEFORE UPDATE OF slug ON "product_copies" FOR EACH ROW WHEN (NEW.slug = '${held[1]}') EXECUTE FUNCTION ${lock}()`)
      try {
        const faulted = await w.run()
        assert.ok(faulted.applied >= 2)
        assert.ok(faulted.run.failed.length > 0)
        assert.deepEqual(await slugsOf(ids), held)
      } finally {
        await db.$executeRawUnsafe(`DROP TRIGGER ${lock} ON "product_copies"`)
        await db.$executeRawUnsafe(`DROP FUNCTION ${lock}()`)
      }
      assert.deepEqual(await db.$queryRawUnsafe(`SELECT * FROM ${name}`), [])
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER ${name} ON "product_copies"`)
      await db.$executeRawUnsafe(`DROP FUNCTION ${name}()`)
      await db.$executeRawUnsafe(`DROP TABLE ${name}`)
    }
  })

  /** Waits until a session of this database waits for a row lock, or `done` has settled. */
  const waitsForLock = async (done: Promise<unknown>) => {
    let settled = false
    void done.finally(() => { settled = true }).catch(() => {})
    for (let i = 0; i < 400 && !settled; i += 1) {
      const [row] = await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
      if (row!.n > 0) return true
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    return false
  }

  await t.test("N3: a person locks a copy while the run waits for that product: the swap judges it after the lock, and moves neither", async () => {
    const w = await world()
    const ids = [await w.make('A'), await w.make('B')]
    const [a, b] = [w.shop.family({ sku: w.sku('A') }, ['en']), w.shop.family({ sku: w.sku('B') }, ['en'])]
    await w.run()
    const before = await slugsOf(ids)
    w.shop.raw(a.en!).slug = before[1]
    w.shop.raw(b.en!).slug = before[0]
    let running: ReturnType<typeof w.run> | null = null
    let waited = false
    await db.$transaction(async (tx) => {
      // The lock every writer of copies takes. (A foreign key check does not wait for it, so the run can wait here only by taking it itself.)
      await tx.$queryRaw`SELECT id FROM "products" WHERE id = ${ids[1]} FOR NO KEY UPDATE`
      running = w.run()
      waited = await waitsForLock(running)
      await tx.productCopy.updateMany({ where: { productId: ids[1] }, data: { lockedByPerson: true, editedHere: true } })
    }, { timeout: 30_000 })
    const result = await running!
    assert.ok(waited, 'the run never waited for the product')
    assert.deepEqual(await slugsOf(ids), before)
    assert.ok(result.run.keptByPerson.some((line) => /slug/.test(line.detail)), JSON.stringify(result.run))
  })

  await t.test('N3: a temporary slug that is there is listed, and is not published', async () => {
    const w = await world()
    const id = await w.make('A')
    await db.productCopy.create({ data: { productId: id, locale: 'en', name: 'x', slug: 'x', seo: {}, specs: [], state: 'APPROVED', lockedByPerson: true, editedHere: true } })
    const copy = (await copies(id)).en!
    await db.productCopy.update({ where: { id: copy.id }, data: { slug: `moving-${copy.id}` } })
    w.shop.family({ sku: w.sku('A') }, ['en'])
    const result = await w.run()
    assert.equal(listedUnder(result.findings.temporarySlugs, w.sku('A')).length, 1)
    assert.ok(result.needsPerson > 0)
    assert.equal(await publications(id), 0)
    const { publishImportedProduct } = await import('@/lib/domain/product-master/copy/publish')
    assert.equal((await publishImportedProduct({ productId: id, languages: ['en', 'de'], now: new Date() })).ok, false)
  })

  await t.test('N4 (R267): an address another publication holds is not published again, also not by two publishes at once', async () => {
    const w = await world()
    const a = await w.make('A')
    const shopA = w.shop.family({ sku: w.sku('A') }, ['en'])
    await w.run()
    const taken = w.shop.raw(shopA.en!).slug as string
    w.shop.raw(shopA.en!).slug = `${taken}-new`
    const b = await w.make('B')
    w.shop.family({ sku: w.sku('B') }, ['en'], () => ({ slug: taken }))
    const result = await w.run()
    assert.deepEqual(await slugsOf([a, b]), [`${taken}-new`, taken])
    assert.equal(await publications(b), 0)
    assert.ok(listedUnder(result.run.addressTaken, w.sku('B')).some((line) => line.detail.includes(w.sku('A'))), JSON.stringify(result.run))
    const { publishImportedProduct, publishProduct } = await import('@/lib/domain/product-master/copy/publish')
    const refused = await publishImportedProduct({ productId: b, languages: ['en'], now: new Date() })
    assert.equal(refused.ok ? 'ok' : refused.code, 'address_taken')
    await masters(['content'])
    const person = await publishProduct({ productId: b, userId: 'person', now: new Date() })
    assert.equal(person.ok ? 'ok' : person.code, 'address_taken')

    await masters(['taxonomy'])
    for (let round = 0; round < 10; round += 1) {
      const x = await world()
      const [one, two] = [await x.make('A'), await x.make('B')]
      const slug = `${x.RUN}-address`
      await db.productCopy.create({ data: { productId: one, locale: 'en', name: 'one', slug, seo: {}, specs: [], state: 'APPROVED' } })
      await Promise.all([
        publishProduct({ productId: one, userId: 'person', now: new Date() }),
        (async () => {
          await new Promise((resolve) => setTimeout(resolve, round % 4))
          // As every writer of a slug does it: under the product's lock.
          const { saveImportedCopy } = await import('@/lib/domain/product-master/copy/service')
          const fields = { shortDescription: null, description: null, specs: [], seo: { titleOverride: null, description: null, shareImageMediaId: null, noindex: false, canonicalOverride: null, focusKeyphrase: null } }
          assert.equal((await saveImportedCopy({ productId: one, locale: 'en', fields: { ...fields, name: 'one', slug: `${slug}-moved` }, approve: true })).ok, true)
          assert.equal((await saveImportedCopy({ productId: two, locale: 'en', fields: { ...fields, name: 'two', slug }, approve: true })).ok, true)
          await publishProduct({ productId: two, userId: 'person', now: new Date() })
        })(),
      ])
      const held = [await latest(one), await latest(two)].flatMap((snapshot) => (snapshot ? [(snapshot.locales.en as { slug: string }).slug] : []))
      assert.equal(new Set(held).size, held.length, `round ${round}: ${held}`)
    }
    await set('product_master_groups', {})
  })

  await t.test('N5: a slug held by a product outside the selection is said by the plan and does not fail the run', async () => {
    const w = await world()
    const ids = [await w.make('A'), await w.make('B')]
    const [a, b] = [w.shop.family({ sku: w.sku('A') }, ['en']), w.shop.family({ sku: w.sku('B') }, ['en'])]
    await w.run()
    const before = await slugsOf(ids)
    w.shop.raw(a.en!).slug = before[1]
    w.shop.raw(b.en!).slug = `${before[1]}-moved`
    const result = await w.run({ onlySkus: [w.sku('A')] })
    assert.deepEqual(result.run.failed, [])
    assert.ok(result.findings.slugTaken.some((line) => line.subject.startsWith(`${w.sku('A')} `) && line.detail.includes(w.sku('B'))), JSON.stringify(result.findings.slugTaken))
    assert.deepEqual(await slugsOf(ids), before)
  })

  await t.test('N7: an older plugin is refused once, before the first product, in words', async () => {
    const w = await world()
    await w.make('A')
    w.shop.family({ sku: w.sku('A') }, ['en'])
    w.shop.asked.length = 0
    await assert.rejects(w.run({}, (route, answer) => {
      if (route.route === 'terms' && answer.ok) delete (answer.value as { helper_version?: string }).helper_version
      return answer
    }), (error: Error) => error instanceof ImportRefused && /older than 1\.8\.1/.test(error.message))
    assert.deepEqual(w.shop.asked.map((route) => route.route), ['terms'])
  })

  await t.test('N8, N10: a skipped English copy leaves the translations as they are; a draft carries no approval', async () => {
    const w = await world()
    const id = await w.make('A')
    const ids = w.shop.family({ sku: w.sku('A') }, ['en', 'de'])
    await w.run()
    const before = (await copies(id)).de!
    const other = await w.make('X')
    await db.productCopy.create({ data: { productId: other, locale: 'en', name: 'x', slug: `${w.RUN}-x`, seo: {}, specs: [] } })
    w.shop.raw(ids.en!).slug = `${w.RUN}-x`
    w.shop.raw(ids.de!).name = 'Neu'
    await w.run()
    assert.deepEqual((await copies(id)).de, before)

    const x = await world()
    const draft = await x.make('A')
    const shop = x.shop.family({ sku: x.sku('A') }, ['en'])
    await x.run()
    x.shop.raw(shop.en!).status = 'draft'
    await x.run()
    const restated = (await copies(draft)).en!
    assert.deepEqual([restated.state, restated.approvedAt, restated.approvedById], ['DRAFT', null, null])
    x.shop.raw(shop.en!).name = 'Renamed'
    await x.run()
    const saved = (await copies(draft)).en!
    assert.deepEqual([saved.name, saved.state, saved.approvedAt, saved.approvedById], ['Renamed', 'DRAFT', null, null])
  })

  await t.test('N9: an English copy a person approved counts, unless its text is no longer the shop\'s (R278); one a person left as a draft holds the publication and says so', async () => {
    const { saveCopyDraft, setCopyState, fieldsOf } = await import('@/lib/domain/product-master/copy/service')
    for (const [approved, renamed] of [[true, false], [true, true], [false, false]] as const) {
      const w = await world()
      const id = await w.make('A')
      const ids = w.shop.family({ sku: w.sku('A') }, ['en'])
      await w.run()
      await db.productPublication.deleteMany({ where: { productId: id } })
      await masters(['content', 'seo'])
      const copy = await db.productCopy.findUniqueOrThrow({ where: { productId_locale: { productId: id, locale: 'en' } } })
      const saved = await saveCopyDraft({ productId: id, locale: 'en', fields: { ...fieldsOf(copy), name: 'By hand' }, expectedVersion: copy.version, userId: 'person' })
      assert.ok(saved.ok)
      if (approved) assert.equal((await setCopyState({ productId: id, locale: 'en', to: 'APPROVED', expectedVersion: copy.version + 1, userId: 'person' })).ok, true)
      await set('product_master_groups', {})
      // The shop has the person's text, or another.
      w.shop.raw(ids.en!).name = renamed ? 'From the shop' : 'By hand'
      const result = await w.run()
      assert.equal(await publications(id), approved && !renamed ? 1 : 0, `approved ${approved}, renamed ${renamed}`)
      if (approved && renamed) assert.ok(listedUnder(result.run.notPublished, w.sku('A')).some((line) => /held by a person's edit/.test(line.detail)), JSON.stringify(result.run.notPublished))
      if (!approved) assert.ok(listedUnder(result.run.notPublished, w.sku('A')).some((line) => /person/.test(line.detail) && /draft/.test(line.detail)), JSON.stringify(result.run.notPublished))
    }
  })

  await t.test('N11: the remembered other addresses of a picture are limited', async () => {
    const w = await world()
    const id = await w.make('A')
    const url = await w.picture('p', 13)
    const ids = w.shop.family({ sku: w.sku('A') }, ['en'])
    for (let run = 0; run < 14; run += 1) {
      pictures.set(`${new URL(url).pathname}?v=${run}`, pictures.get(new URL(url).pathname)!)
      // Another id each time as well: with the same id the address is not fetched again.
      w.shop.raw(ids.en!).images = [{ id: String(run + 1), url: `${url}?v=${run}`, alt: null }]
      await w.run()
    }
    const rows = await db.productMedia.findMany({ where: { productId: id } })
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.sourceAliases.length, 10)
    assert.ok(rows[0]!.sourceAliases.includes(`${url}?v=13`))
  })

  const cliBase = (w: Awaited<ReturnType<typeof world>>, say: string[]) => ({ stdout: { log: (line: string) => { say.push(line) } }, stderr: { error: (line: string) => { say.push(line) } }, port: () => w.shop.port(), shopHosts: async () => ['shop.example.test'], enabled: async () => true, maintenance: async () => ({ enabled: false }), ingest, disconnect: async () => {} })

  await t.test('N12, M14, N14: the report stays JSON and is replaced whole; a bad host in the setting is left out and named', async () => {
    const w = await world()
    w.shop.family({ sku: w.sku('NOPE'), name: 'See https://a.example.test/p?q="x' }, ['en'], () => ({ name: 'See https://a.example.test/p?q="x' }))
    const report = path.join(root, `${w.RUN}.json`)
    const kept = `${report}.kept`
    await writeFile(report, 'old', { mode: 0o644 })
    await link(report, kept)
    await db.setting.upsert({ where: { key: 'product_import_picture_hosts' }, create: { key: 'product_import_picture_hosts', value: 'media.example.test,https://bad.example.test/,localhost' }, update: { value: 'media.example.test,https://bad.example.test/,localhost' } })
    const say: string[] = []
    try {
      await runImportCli({ ...cliBase(w, say), argv: ['--report', report] })
    } finally {
      await db.setting.deleteMany({ where: { key: 'product_import_picture_hosts' } })
    }
    const written = JSON.parse(await readFile(report, 'utf8')) as { orphans: { name: string }[] }
    assert.equal(written.orphans[0]!.name, 'See https://a.example.test/p"x')
    // Written beside and renamed: the file that was there was never cut short.
    assert.equal(await readFile(kept, 'utf8'), 'old')
    assert.equal((await stat(report)).mode & 0o777, 0o600)
    assert.ok(say.some((line) => line.includes('https://bad.example.test/') && line.includes('localhost')), say.join('\n'))
    const { getProductImportPictureHosts } = await import('@/lib/domain/product-master/settings')
    assert.ok(Array.isArray(await getProductImportPictureHosts()))
  })

  await t.test('N13: the setters take the product lock before the settings lock', async () => {
    const { setImportedVisibility, setImportedBarcode } = await import('@/lib/domain/product-master/import/apply')
    const w = await world()
    const id = await w.make('A')
    await set('product_master_groups', {})
    for (const call of [() => setImportedVisibility(id, false), () => setImportedBarcode(id, '4006381333931')]) {
      let running: Promise<unknown> | null = null
      await db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "products" WHERE id = ${id} FOR UPDATE`
        running = call()
        await new Promise((resolve) => setTimeout(resolve, 300))
        await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '2s'`)
        // Waiting for the product, the setter holds nothing on the map.
        await tx.$executeRaw`UPDATE "settings" SET "value" = "value" WHERE "key" = 'product_master_groups'`
      })
      assert.equal(((await running!) as { ok: boolean }).ok, true)
    }
    await db.product.update({ where: { id }, data: { barcode: null } })
  })

  await t.test('M5, M21: own attributes of a parent that the shop no longer has, and reordered pictures, are listed', async () => {
    const w = await world()
    await w.make('A')
    const ids = w.shop.family({ sku: w.sku('A') }, ['en'])
    const [front, back] = [await w.picture('f', 14), await w.picture('b', 15)]
    w.shop.raw(ids.en!).attributes = [w.shop.uses(`${w.RUN} Nozzle`, ['0.4'])]
    w.shop.raw(ids.en!).images = [{ id: '1', url: front, alt: null }, { id: '2', url: back, alt: null }]
    await w.run()
    w.shop.raw(ids.en!).attributes = []
    w.shop.raw(ids.en!).images = [{ id: '2', url: back, alt: null }, { id: '1', url: front, alt: null }]
    const result = await w.run()
    const details = listedUnder(result.findings.keptNotInShop, w.sku('A')).map((line) => line.detail).join(' | ')
    assert.match(details, /Nozzle/)
    assert.match(details, /order/)
  })

  await t.test('M7: no pairing with the only one left, and an attribute without a partner is listed', async () => {
    const w = await world()
    await w.make('A')
    const ids = w.shop.family({ sku: w.sku('A') }, ['en', 'de'])
    w.shop.raw(ids.en!).attributes = [w.shop.uses(`${w.RUN} Feel`, ['Soft'], true)]
    w.shop.raw(ids.de!).attributes = [w.shop.uses(`${w.RUN} Haptik`, ['Weich'], true)]
    const result = await w.run()
    const attribute = await db.productAttribute.findFirstOrThrow({ where: { code: `${w.RUN}-feel` }, include: { values: true } })
    assert.equal((attribute.label as { de?: string }).de, undefined)
    assert.equal((attribute.values[0]!.label as { de?: string }).de, undefined)
    assert.ok(listedUnder(result.findings.translationsNotPaired, w.sku('A')).some((line) => /Feel/.test(line.detail)))
    // The same key, one value each, another text: not the same value for being alone.
    const x = await world()
    await x.make('A')
    const one = x.shop.family({ sku: x.sku('A') }, ['en', 'de'])
    x.shop.raw(one.en!).attributes = [x.shop.uses(`${x.RUN} Grip`, ['Rough'], true)]
    x.shop.raw(one.de!).attributes = [{ ...x.shop.uses(`${x.RUN} Grip`, ['Rau'], true), name: 'Griff' }]
    await x.run()
    const grip = await db.productAttribute.findFirstOrThrow({ where: { code: `${x.RUN}-grip` }, include: { values: true } })
    assert.deepEqual([(grip.label as { de?: string }).de, (grip.values[0]!.label as { de?: string }).de], ['Griff', undefined])
  })

  await t.test('M17: values of a text attribute of a product need no code and are not listed', async () => {
    const w = await world()
    await w.make('A')
    const ids = w.shop.family({ sku: w.sku('A') }, ['en'])
    w.shop.raw(ids.en!).attributes = [w.shop.uses(`${w.RUN} Note`, ['***'])]
    const result = await w.run()
    assert.deepEqual(result.findings.noCode, [])
  })

  await t.test('M18: the category the sync chose meanwhile stays; the map is read in the transaction that writes a copy', async () => {
    const w = await world()
    const id = await w.make('A')
    const category = w.shop.term('product_cat', { en: `${w.RUN} Shelf` })
    w.shop.family({ sku: w.sku('A'), category_ids: [category.en], primary_category_id: category.en, images: images(await w.picture('p', 16)) }, ['en'])
    const { buildProductCategoryPathNormalized } = await import('@/lib/products/categories')
    const nameNormalized = buildProductCategoryPathNormalized([`${w.RUN} Shelf`])
    let synced = ''
    await w.run({ ingest: async (args, options) => {
      // Between the plan and the write, the sync files the product under a category of the same path made anew.
      await db.productCategory.updateMany({ where: { nameNormalized }, data: { nameNormalized: `${nameNormalized} old` } })
      synced = (await db.productCategory.create({ data: { name: `${w.RUN} Shelf`, nameNormalized }, select: { id: true } })).id
      await db.product.update({ where: { id }, data: { categoryId: synced } })
      return ingest(args, options)
    } })
    assert.equal((await db.product.findUniqueOrThrow({ where: { id } })).categoryId, synced)

    const { saveImportedCopy, fieldsOf } = await import('@/lib/domain/product-master/copy/service')
    const x = await world()
    const product = await x.make('A')
    await set('product_master_groups', {})
    const fields = { name: 'n', slug: `${x.RUN}-n`, shortDescription: null, description: null, specs: [], seo: { titleOverride: null, description: null, shareImageMediaId: null, noindex: false, canonicalOverride: null, focusKeyphrase: null } }
    assert.ok(fieldsOf)
    let running: Promise<Awaited<ReturnType<typeof saveImportedCopy>>> | null = null
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`UPDATE "settings" SET "value" = ${JSON.stringify({ content: 'ims' })} WHERE "key" = 'product_master_groups'`
      running = saveImportedCopy({ productId: product, locale: 'en', fields, approve: true })
      await new Promise((resolve) => setTimeout(resolve, 300))
    })
    const late = await running!
    assert.equal(late.ok ? 'ok' : late.code, 'not_master')
  })

  await t.test('M17 (kill): a run ended by SIGKILL in the middle of apply is completed by the next, and then nothing is left to write', async () => {
    const clean = await catalogue()
    await clean.run()
    const c = await catalogue()
    const file = path.join(root, `${c.RUN}-shop.json`)
    await writeFile(file, JSON.stringify(c.shop.shop))
    const child = spawn(process.execPath, ['--import', 'tsx', 'tests/support/product-master-import-killed.ts', file], { env: process.env, stdio: 'ignore' })
    const signal = await new Promise<string | null>((resolve) => child.on('exit', (_, by) => resolve(by)))
    assert.equal(signal, 'SIGKILL')
    const all = (w: typeof c) => Object.values(w.ids)
    assert.notDeepEqual(await shape(all(c)), await shape(all(clean)))
    const next = await c.run()
    assert.deepEqual([next.run.failed, next.run.busy], [[], []])
    assert.deepEqual(await shape(all(c)), await shape(all(clean)))
    assert.equal((await c.run()).written, 0)
  })

  await t.test('M20: the picture cache has a limit, and drops the oldest first', async () => {
    const { PictureCache } = await import('@/lib/domain/product-master/import/apply')
    const cache = new PictureCache(10)
    cache.set('a', Buffer.alloc(4)).set('b', Buffer.alloc(4)).set('c', Buffer.alloc(4))
    assert.deepEqual([...cache.keys()], ['b', 'c'])
    cache.set('d', Buffer.alloc(11))
    assert.deepEqual([...cache.keys()], [])
  })
  /* ---- what the third review found ---- */

  const both = (ids: Partial<Record<Lang, string>>, shop: ReturnType<typeof fixtureShop>) => ({
    set: (en: string, de: string) => { shop.raw(ids.en!).slug = en; shop.raw(ids.de!).slug = de },
  })
  /** The person takes a copy in hand after the plan, before anything is moved. */
  const lockAfterPlan = async (w: Awaited<ReturnType<typeof world>>, where: string, run: () => Promise<Awaited<ReturnType<Awaited<ReturnType<typeof world>>['run']>>>) => {
    const name = `a5b_late_${w.RUN.replaceAll('-', '_')}`
    w.shop.term('pwb-brand', { en: `${w.RUN} Late` })
    await db.$executeRawUnsafe(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE product_copies SET "lockedByPerson" = true, "edited_here" = true WHERE ${where}; RETURN NULL; END $$`)
    await db.$executeRawUnsafe(`CREATE TRIGGER ${name} AFTER INSERT ON "brands" FOR EACH STATEMENT EXECUTE FUNCTION ${name}()`)
    try {
      return await run()
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER ${name} ON "brands"`)
      await db.$executeRawUnsafe(`DROP FUNCTION ${name}()`)
    }
  }
  const texts = async (productId: string) => Object.fromEntries((await db.productCopy.findMany({ where: { productId } })).map((copy) => [copy.locale, `${copy.slug} | ${copy.name}`]))

  await t.test('F5: the slugs of a product move in all languages or in none, each with its text', async () => {
    // The English copy of one side of a swap is taken in hand while the run goes on: the German slugs stay as well.
    const w = await world()
    const ids = [await w.make('A'), await w.make('B')]
    const [a, b] = [w.shop.family({ sku: w.sku('A') }, ['en', 'de']), w.shop.family({ sku: w.sku('B') }, ['en', 'de'])]
    await w.run()
    const before = [await texts(ids[0]!), await texts(ids[1]!)]
    for (const locale of ['en', 'de'] as const) {
      const [x, y] = [w.shop.raw(a[locale]!).slug, w.shop.raw(b[locale]!).slug]
      Object.assign(w.shop.raw(a[locale]!), { slug: y, name: `New A ${locale}` })
      Object.assign(w.shop.raw(b[locale]!), { slug: x, name: `New B ${locale}` })
    }
    await lockAfterPlan(w, `"productId" = '${ids[1]}' AND locale = 'en'`, () => w.run())
    assert.deepEqual([await texts(ids[0]!), await texts(ids[1]!)], before)

    // A plain rename, and the German copy is taken in hand: the English slug stays too.
    const x = await world()
    const one = await x.make('A')
    const shopOne = x.shop.family({ sku: x.sku('A') }, ['en', 'de'])
    await x.run()
    const held = await texts(one)
    both(shopOne, x.shop).set(`${x.RUN}-new`, `${x.RUN}-neu`)
    const late = await lockAfterPlan(x, `"productId" = '${one}' AND locale = 'de'`, () => x.run())
    assert.deepEqual(await texts(one), held)
    assert.ok(listedUnder(late.run.keptByPerson, x.sku('A')).some((line) => /slug/.test(line.detail)), JSON.stringify(late.run))

    // The English slug is another product's: the German one does not move alone, and the plan says so.
    const y = await world()
    const [two, other] = [await y.make('A'), await y.make('X')]
    const shopTwo = y.shop.family({ sku: y.sku('A') }, ['en', 'de'])
    await y.run()
    const kept = await texts(two)
    await db.productCopy.create({ data: { productId: other, locale: 'en', name: 'x', slug: `${y.RUN}-x`, seo: {}, specs: [] } })
    both(shopTwo, y.shop).set(`${y.RUN}-x`, `${y.RUN}-neu`)
    y.shop.raw(shopTwo.de!).name = 'Neu'
    const taken = await y.run()
    assert.deepEqual(await texts(two), kept)
    assert.ok(listedUnder(taken.findings.slugTaken, y.sku('A')).some((line) => / de/.test(line.subject)), JSON.stringify(taken.findings.slugTaken))
  })

  /** A is published, then archived in the IMS and renamed in the shop; B comes with A's old address. */
  async function heldAddress() {
    const w = await world()
    const [a, b] = [await w.make('A'), await w.make('B')]
    const shopA = w.shop.family({ sku: w.sku('A') }, ['en'])
    await w.run()
    const taken = w.shop.raw(shopA.en!).slug as string
    await db.product.update({ where: { id: a }, data: { lifecycleStatus: 'ARCHIVED' } })
    Object.assign(w.shop.raw(shopA.en!), { slug: `${taken}-old`, status: 'draft' })
    w.shop.family({ sku: w.sku('B') }, ['en'], () => ({ slug: taken }))
    return { ...w, a, b, taken, shopA }
  }

  await t.test('F2 (R268): a product that waits for an address is listed with the holder and why it is not shown, and the run needs a person', async () => {
    const w = await heldAddress()
    const result = await w.run()
    const line = listedUnder(result.run.addressTaken, w.sku('B'))[0]
    assert.ok(line, JSON.stringify(result.run))
    assert.ok(line.detail.includes(w.sku('A')) && /is not shown \(it is archived/.test(line.detail), line.detail)
    assert.equal(result.needsPerson, result.run.addressTaken.length)
    assert.equal(await runImportCli({ ...cliBase(w, []), argv: ['--apply', '--product', w.sku('B')] }), 6)

    // A holder whose copy still has the slug: the plan says the same of it.
    const x = await world()
    await x.make('A')
    await x.make('B')
    const gone = x.shop.family({ sku: x.sku('A') }, ['en'])
    await x.run()
    const slug = x.shop.raw(gone.en!).slug as string
    x.shop.raw(gone.en!).status = 'draft'
    x.shop.family({ sku: x.sku('B') }, ['en'], () => ({ slug }))
    const plan = await planProductMasterImport(x.shop.port())
    assert.ok(listedUnder(plan.findings.slugTaken, x.sku('B')).some((found) => found.detail.includes(x.sku('A')) && /not shown \(the shop does not show it/.test(found.detail)), JSON.stringify(plan.findings.slugTaken))
  })

  await t.test('F8 (R269): many withdrawals at once are refused until their number is given', async () => {
    const { withdrawalBrake } = await import('@/lib/domain/product-master/import/plan')
    assert.deepEqual([[10, 12], [11, 12], [11, 220], [11, 219], [500, 10_000], [501, 10_000]].map(([losing, of]) => withdrawalBrake(losing!, of!)), [false, true, false, true, false, true])

    const w = await world()
    const made: { id: string; raw: string }[] = []
    for (let n = 0; n < 13; n += 1) {
      const id = await w.make(`P${n}`)
      made.push({ id, raw: w.shop.family({ sku: w.sku(`P${n}`) }, ['en']).en! })
    }
    await w.run()
    for (const each of made.slice(0, 11)) w.shop.raw(each.raw).status = 'draft'
    const plan = await planProductMasterImport(w.shop.port())
    assert.deepEqual(plan.withdrawals, { losing: 11, shown: 13, brake: true })
    const before = await contents()
    for (const confirmWithdrawals of [undefined, 10, 12]) {
      await assert.rejects(w.run({ confirmWithdrawals }), (error: Error) => error instanceof ImportRefused && /--confirm-withdrawals 11/.test(error.message))
    }
    await unchanged(before)
    const say: string[] = []
    assert.equal(await runImportCli({ ...cliBase(w, say), argv: [] }), 0)
    assert.ok(say.some((line) => /11 of 13/.test(line) && /--confirm-withdrawals 11/.test(line)), say.join('\n'))
    assert.equal(await runImportCli({ ...cliBase(w, say), argv: ['--apply'] }), 3)
    assert.equal(await runImportCli({ ...cliBase(w, say), argv: ['--confirm-withdrawals', '11'] }), 3)
    assert.equal(await runImportCli({ ...cliBase(w, say), argv: ['--apply', '--confirm-withdrawals', '11'] }), 0)
    assert.equal(await shown(made[0]!.id), false)
    assert.equal((await planProductMasterImport(w.shop.port())).withdrawals.brake, false)
  })

  await t.test('F3: a marked product that cannot be matched keeps the mark and is listed with it', async () => {
    const w = await world()
    const id = await w.make('A')
    const ids = w.shop.family({ sku: w.sku('A') }, ['en'])
    await w.run()
    w.shop.raw(ids.en!).status = 'draft'
    await w.run()
    w.shop.raw(ids.en!).status = 'publish'
    w.shop.family({ sku: w.sku('A') }, ['en'], () => ({ slug: `${w.RUN}-twin` }))
    const result = await w.run()
    assert.ok(await hiddenSince(id))
    assert.equal(listedUnder(result.findings.stillMarked, w.sku('A')).length, 1)
    const { NEEDS_PERSON } = await import('@/lib/domain/product-master/import/plan')
    assert.ok(NEEDS_PERSON.includes('stillMarked') && result.needsPerson > 0)
  })

  await t.test('F4: a public variation of a parent that is not public is marked like the parent, also one the IMS holds by itself', async () => {
    const w = await world()
    const [id] = [await w.make('A'), await w.make('P', { type: 'VARIABLE' })]
    const alone = w.shop.family({ sku: w.sku('A') }, ['en'])
    await w.run()
    assert.equal(await shown(id), true)
    const zed = alone.en!
    w.shop.shop.groups = (w.shop.shop.groups as { members: { id: string }[] }[]).filter((group) => !group.members.some((member) => member.id === zed))
    delete w.shop.shop.products[zed]
    const parent = w.shop.family({ sku: w.sku('P'), status: 'draft' }, ['en'])
    w.shop.variations(parent.en!, [{ sku: w.sku('A') }])
    const result = await w.run()
    assert.equal(await shown(id), false)
    assert.ok(listedUnder(result.findings.withdrawn, w.sku('A')).some((line) => /parent is draft/.test(line.detail)), JSON.stringify(result.findings.withdrawn))
  })

  await t.test('F9: a product that was never published is listed apart from one that is withdrawn', async () => {
    const w = await world()
    await w.make('A')
    await w.make('D')
    const ids = w.shop.family({ sku: w.sku('A') }, ['en'])
    w.shop.family({ sku: w.sku('D'), status: 'draft' }, ['en'])
    const first = await w.run()
    assert.deepEqual([listedUnder(first.findings.neverPublic, w.sku('D')).length, listedUnder(first.findings.withdrawn, w.sku('D')).length], [1, 0])
    w.shop.raw(ids.en!).status = 'draft'
    const second = await w.run()
    assert.deepEqual([listedUnder(second.findings.neverPublic, w.sku('A')).length, listedUnder(second.findings.withdrawn, w.sku('A')).length], [0, 1])
  })

  await t.test('F10: a SKU changed in the shop of a product that is still public is named so, and nothing is withdrawn', async () => {
    const w = await world()
    const id = await w.make('A')
    const ids = w.shop.family({ sku: w.sku('A') }, ['en'])
    await w.run()
    await db.product.update({ where: { id }, data: { externalProductId: BigInt(ids.en!) } })
    w.shop.raw(ids.en!).sku = w.sku('A-new')
    const result = await w.run()
    assert.equal(listedUnder(result.findings.skuChanged, w.sku('A')).length, 1)
    assert.ok(listedUnder(result.findings.skuChanged, w.sku('A'))[0]!.detail.includes(w.sku('A-new')))
    assert.deepEqual([await hiddenSince(id), listedUnder(result.findings.withdrawn, w.sku('A')).length], [null, 0])
    const { NEEDS_PERSON } = await import('@/lib/domain/product-master/import/plan')
    assert.ok(NEEDS_PERSON.includes('skuChanged') && result.needsPerson > 0)
  })

  /** The IMS holds the shop's id of the product, as the product sync leaves it. */
  const linkShop = (productId: string, externalId: string) => db.product.update({ where: { id: productId }, data: { externalProductId: BigInt(externalId) } })

  await t.test('G1 (R271): a new SKU with draft, private or trash is withdrawn and listed; still public it stays shown', async () => {
    const w = await world()
    const cases = [['D', 'draft'], ['P', 'private'], ['T', 'trash'], ['S', 'publish']] as const
    const made: { sku: string; status: string; id: string; externalId: string }[] = []
    for (const [suffix, status] of cases) {
      const id = await w.make(suffix)
      made.push({ sku: w.sku(suffix), status, id, externalId: w.shop.family({ sku: w.sku(suffix) }, ['en']).en! })
    }
    await w.run()
    for (const each of made) {
      await linkShop(each.id, each.externalId)
      Object.assign(w.shop.raw(each.externalId), { sku: `${each.sku}-OLD`, status: each.status })
    }
    const plan = await planProductMasterImport(w.shop.port())
    assert.equal(plan.withdrawals.losing, 3)
    const result = await w.run()
    for (const each of made) {
      const hidden = each.status !== 'publish'
      assert.equal(await shown(each.id), !hidden, each.status)
      assert.equal(listedUnder(result.findings.skuChanged, each.sku).length, 1, each.status)
      assert.equal(listedUnder(result.findings.withdrawn, each.sku).length, hidden ? 1 : 0, each.status)
      if (hidden) assert.ok(listedUnder(result.findings.skuChanged, each.sku)[0]!.detail.includes(`is ${each.status}`), JSON.stringify(result.findings.skuChanged))
    }
    assert.ok(result.needsPerson >= 4)
  })

  await t.test('G1 (R271): a variation with a new SKU under a private parent is withdrawn and listed', async () => {
    const w = await variableShop()
    await w.run()
    const variant = w.ids.v1
    assert.equal(await shown(variant), true)
    const variations = raws(w.shop, w.sku('V1'))
    await linkShop(variant, (variations[0] as unknown as { id: string }).id)
    for (const raw of variations) raw.sku = `${w.sku('V1')}-OLD`
    for (const raw of raws(w.shop, w.sku('V'))) raw.status = 'private'
    const result = await w.run()
    assert.equal(await shown(variant), false)
    assert.ok(await hiddenSince(variant))
    assert.ok(listedUnder(result.findings.skuChanged, w.sku('V1')).some((line) => /parent is private/.test(line.detail)), JSON.stringify(result.findings.skuChanged))
    assert.equal(listedUnder(result.findings.withdrawn, w.sku('V1')).length, 1)
  })

  await t.test('G2 (R272): a copy a person locked, with another slug than the shop, is listed by the plan with what waits for it', async () => {
    const w = await world()
    const id = await w.make('A')
    const ids = w.shop.family({ sku: w.sku('A') }, ['en', 'de'])
    await w.run()
    await db.productCopy.updateMany({ where: { productId: id, locale: 'de' }, data: { lockedByPerson: true, editedHere: true } })
    const held = await texts(id)
    const [en, de] = [`${w.RUN}-new`, `${w.RUN}-neu`]
    both(ids, w.shop).set(en, de)
    w.shop.raw(ids.en!).name = 'Renamed'

    const plan = await planProductMasterImport(w.shop.port())
    assert.equal(plan.findings.heldByLock.length, 1, JSON.stringify(plan.findings.heldByLock))
    const [line] = plan.findings.heldByLock
    assert.ok(line!.subject.startsWith(`${w.sku('A')} `) && line!.subject.endsWith(' de'), line!.subject)
    assert.ok(line!.detail.includes(`${w.sku('A').toLowerCase()}-de`) && line!.detail.includes(de), line!.detail)
    assert.ok(line!.detail.includes(` en ${w.sku('A').toLowerCase()}-en to ${en}`), line!.detail)
    assert.deepEqual(plan.findings.slugTaken, [])

    const result = await w.run()
    assert.deepEqual(result.findings.heldByLock, plan.findings.heldByLock)
    assert.deepEqual(await texts(id), held)
    assert.deepEqual([result.run.failed, result.needsPerson], [[], 1])
    const { NEEDS_PERSON } = await import('@/lib/domain/product-master/import/plan')
    assert.ok(NEEDS_PERSON.includes('heldByLock'))
  })

  await t.test('G2 (R272): an exchange partner of a locked copy is listed as waiting, not as a taken slug', async () => {
    const w = await world()
    const ids = [await w.make('A'), await w.make('B')]
    const [a, b] = [w.shop.family({ sku: w.sku('A') }, ['en', 'de']), w.shop.family({ sku: w.sku('B') }, ['en', 'de'])]
    await w.run()
    await db.productCopy.updateMany({ where: { productId: ids[1], locale: 'en' }, data: { lockedByPerson: true, editedHere: true } })
    const before = [await texts(ids[0]!), await texts(ids[1]!)]
    for (const locale of ['en', 'de'] as const) {
      const [x, y] = [w.shop.raw(a[locale]!).slug, w.shop.raw(b[locale]!).slug]
      w.shop.raw(a[locale]!).slug = y
      w.shop.raw(b[locale]!).slug = x
    }
    const plan = await planProductMasterImport(w.shop.port())
    assert.equal(plan.findings.heldByLock.length, 1, JSON.stringify(plan.findings.heldByLock))
    const [line] = plan.findings.heldByLock
    assert.ok(line!.subject.startsWith(`${w.sku('B')} `) && line!.subject.endsWith(' en'), line!.subject)
    for (const waiting of [`${w.sku('A')} (${w.sku('A')} en) en `, `${w.sku('A')} (${w.sku('A')} en) de `, `${w.sku('B')} (${w.sku('B')} en) de `]) assert.ok(line!.detail.includes(waiting), `${waiting} in ${line!.detail}`)
    assert.deepEqual(plan.findings.slugTaken, [])
    const result = await w.run()
    assert.deepEqual(result.findings.heldByLock, plan.findings.heldByLock)
    assert.deepEqual([await texts(ids[0]!), await texts(ids[1]!)], before)
    assert.deepEqual(result.run.failed, [])
  })

  await t.test('G2 (R272): a locked copy with the slug of the shop holds nothing and is not listed', async () => {
    const w = await world()
    const id = await w.make('A')
    const ids = w.shop.family({ sku: w.sku('A') }, ['en', 'de'])
    await w.run()
    await db.productCopy.updateMany({ where: { productId: id, locale: 'de' }, data: { lockedByPerson: true, editedHere: true } })
    w.shop.raw(ids.en!).slug = `${w.RUN}-new`
    const result = await w.run()
    assert.deepEqual(result.findings.heldByLock, [])
    assert.deepEqual(await slugsOf([id]), [`${w.RUN}-new`])
    assert.equal(result.needsPerson, 0)
  })

  /** A published by the import or not, with a picture at a host only `named` allows: without it the copies are saved and nothing is published. */
  const unpublished = async (suffixes: readonly string[]) => {
    const w = await world()
    const ids: string[] = []
    const posts: Partial<Record<Lang, string>>[] = []
    for (const [index, suffix] of suffixes.entries()) {
      const at = `/wp-content/uploads/${w.RUN}-${suffix}.png`
      pictures.set(at, await plain(40, 30, { r: 60 + index * 50, g: 9, b: 9 }).png().toBuffer())
      ids.push(await w.make(suffix))
      posts.push(w.shop.family({ sku: w.sku(suffix), images: images(`https://cdn.other.test${at}`) }, ['en', 'de']))
    }
    await w.run()
    for (const id of ids) assert.equal(await publications(id), 0)
    return { ...w, ids, posts, named: { pictureHosts: ['cdn.other.test'] } }
  }
  const publishedSlugs = async (productId: string) => Object.fromEntries(Object.entries((await latest(productId))!.locales).map(([locale, copy]) => [locale, (copy as { slug: string }).slug]))
  const unlock = (productId: string) => db.productCopy.updateMany({ where: { productId }, data: { lockedByPerson: false, editedHere: false } })

  await t.test('H1 (R274): a rename held by a locked translation makes no first publication; after the lock is gone the new address and text are published', async () => {
    const w = await unpublished(['A'])
    const [id, post] = [w.ids[0]!, w.posts[0]!]
    await db.productCopy.updateMany({ where: { productId: id, locale: 'de' }, data: { lockedByPerson: true, editedHere: true } })
    both(post, w.shop).set(`${w.RUN}-new`, `${w.RUN}-neu`)
    w.shop.raw(post.en!).name = 'Renamed'
    const second = await w.run(w.named)
    assert.equal(await publications(id), 0)
    assert.ok(listedUnder(second.run.notPublished, w.sku('A')).some((line) => /held by a person's edit/.test(line.detail)), JSON.stringify(second.run.notPublished))
    await unlock(id)
    await w.run(w.named)
    assert.deepEqual(await publishedSlugs(id), { en: `${w.RUN}-new`, de: `${w.RUN}-neu` })
    assert.equal(((await latest(id))!.locales.en as { name: string }).name, 'Renamed')
  })

  await t.test('H1 (R274): a swap held by a locked copy publishes neither product; after the lock is gone both get their new address', async () => {
    const w = await unpublished(['A', 'B'])
    const [a, b] = w.posts as [Partial<Record<Lang, string>>, Partial<Record<Lang, string>>]
    await db.productCopy.updateMany({ where: { productId: w.ids[1], locale: 'en' }, data: { lockedByPerson: true, editedHere: true } })
    const before = await slugsOf(w.ids)
    for (const locale of ['en', 'de'] as const) {
      const [x, y] = [w.shop.raw(a[locale]!).slug, w.shop.raw(b[locale]!).slug]
      w.shop.raw(a[locale]!).slug = y
      w.shop.raw(b[locale]!).slug = x
    }
    await w.run(w.named)
    for (const id of w.ids) assert.equal(await publications(id), 0)
    await unlock(w.ids[1]!)
    await w.run(w.named)
    assert.deepEqual([(await publishedSlugs(w.ids[0]!)).en, (await publishedSlugs(w.ids[1]!)).en], [before[1], before[0]])
  })

  await t.test('H1, H5: a lock taken after the plan holds the first publication back too, and the run needs a person', async () => {
    const w = await unpublished(['A'])
    const [id, post] = [w.ids[0]!, w.posts[0]!]
    both(post, w.shop).set(`${w.RUN}-new`, `${w.RUN}-neu`)
    const result = await lockAfterPlan(w, `"productId" = '${id}' AND locale = 'de'`, () => w.run(w.named))
    assert.equal(await publications(id), 0)
    assert.equal(result.needsPerson, 1)
  })

  await t.test('H1: a published product whose publication keeps an older address is listed until it is published again', async () => {
    const w = await world()
    const id = await w.make('A')
    const post = w.shop.family({ sku: w.sku('A') }, ['en', 'de'])
    const first = await w.run()
    assert.deepEqual(first.findings.publishedBehind, [])
    await db.productCopy.updateMany({ where: { productId: id, locale: 'de' }, data: { lockedByPerson: true, editedHere: true } })
    both(post, w.shop).set(`${w.RUN}-new`, `${w.RUN}-neu`)
    assert.equal(listedUnder((await w.run()).findings.publishedBehind, w.sku('A')).length, 2)
    await unlock(id)
    for (const round of [1, 2]) {
      const later = await w.run()
      assert.deepEqual(later.findings.heldByLock, [], `round ${round}`)
      assert.ok(listedUnder(later.findings.publishedBehind, w.sku('A')).some((line) => line.detail.includes(`${w.RUN}-neu`)), JSON.stringify(later.findings.publishedBehind))
    }
  })

  /** A published product linked to its shop post, which then gets the SKU `-OLD` with the status given. */
  const renamedSku = async (status: Partial<Record<Lang, string>> = {}, linked: Lang = 'en', languages: readonly Lang[] = ['en']) => {
    const w = await world()
    const id = await w.make('A')
    const post = w.shop.family({ sku: w.sku('A') }, languages)
    await w.run()
    await linkShop(id, post[linked]!)
    const change = (next: Partial<Record<Lang, string>>, sku = `${w.sku('A')}-OLD`) => {
      for (const locale of languages) Object.assign(w.shop.raw(post[locale]!), { sku, status: next[locale] ?? 'publish' })
    }
    change(status)
    return { ...w, id, post, change }
  }

  await t.test('H2 (R275): public again under the new SKU, the mark is taken off; a run of part of the shop says that it does not', async () => {
    const w = await renamedSku({ en: 'draft' })
    await w.make('Z')
    w.shop.family({ sku: w.sku('Z') }, ['en'])
    const part = await w.run({ onlySkus: [w.sku('Z')] })
    assert.equal(await shown(w.id), true)
    assert.ok(listedUnder(part.findings.skuChanged, w.sku('A')).some((line) => /is draft/.test(line.detail) && /does not change the mark/.test(line.detail)), JSON.stringify(part.findings.skuChanged))
    await w.run()
    assert.equal(await shown(w.id), false)
    w.change({})
    const back = await w.run()
    assert.deepEqual([await shown(w.id), await hiddenSince(w.id)], [true, null])
    assert.equal(listedUnder(back.findings.returned, w.sku('A')).length, 1)
    assert.equal(listedUnder(back.findings.skuChanged, w.sku('A')).length, 1)
    assert.deepEqual(back.findings.stillMarked, [])
  })

  await t.test('H4 (R275): where another IMS product has the new SKU nothing is changed, and it is named', async () => {
    for (const status of ['publish', 'draft']) {
      const w = await renamedSku({ en: status })
      await w.run()
      await w.make('OTHER')
      w.change({}, w.sku('OTHER'))
      const result = await w.run()
      assert.equal(await shown(w.id), status === 'publish', status)
      const [line] = listedUnder(result.findings.skuChanged, w.sku('A'))
      assert.ok(line!.detail.includes(`${w.sku('OTHER')} (`), line!.detail)
      assert.ok(status === 'publish' ? /not marked/.test(line!.detail) : /stays marked/.test(line!.detail), line!.detail)
    }
  })

  await t.test('H3 (R276): a link to a translation is judged by the English post of its group, and counted', async () => {
    const kept = await renamedSku({ de: 'draft' }, 'de', ['en', 'de'])
    const plan = await planProductMasterImport(kept.shop.port())
    assert.equal(plan.linksToTranslations, 1)
    await kept.run()
    assert.equal(await shown(kept.id), true)

    const gone = await renamedSku({ en: 'draft' }, 'de', ['en', 'de'])
    await gone.run()
    assert.equal(await shown(gone.id), false)

    const english = await renamedSku({}, 'en', ['en', 'de'])
    assert.equal((await planProductMasterImport(english.shop.port())).linksToTranslations, 0)

    // No English post in the group: the linked one is judged, and the line says so.
    const alone = await renamedSku({ de: 'draft' }, 'de', ['en', 'de'])
    alone.shop.shop.groups = (alone.shop.shop.groups as { members: { id: string }[] }[]).map((group) => ({ members: group.members.filter((member) => member.id !== alone.post.en) }))
    delete alone.shop.shop.products[alone.post.en!]
    const result = await alone.run()
    assert.equal(await shown(alone.id), false)
    assert.ok(listedUnder(result.findings.skuChanged, alone.sku('A')).some((line) => /no English/.test(line.detail)), JSON.stringify(result.findings.skuChanged))
  })

  await t.test('H3 (R276): a link to a variation of a translated product is judged by the English variation', async () => {
    const w = await variableShop()
    await w.run()
    const variations = raws(w.shop, w.sku('V1')) as unknown as { id: string; sku: string }[]
    const german = raws(w.shop, w.sku('V'), 'de')[0] as unknown as { variation_ids: string[]; status: string }
    await linkShop(w.ids.v1, variations.find((raw) => german.variation_ids.includes(raw.id))!.id)
    for (const raw of variations) raw.sku = `${w.sku('V1')}-OLD`
    german.status = 'private'
    const result = await w.run()
    assert.equal(await shown(w.ids.v1), true)
    assert.equal(result.linksToTranslations, 1)
  })

  await t.test('F12: a copy the import left as a draft, with the IMS the master since, is not said to be a person\'s', async () => {
    const w = await world()
    await w.make('A')
    const ids = w.shop.family({ sku: w.sku('A'), status: 'draft' }, ['en'])
    await w.run()
    await masters(['content'])
    w.shop.raw(ids.en!).status = 'publish'
    const result = await w.run()
    assert.deepEqual(listedUnder(result.run.keptByPerson, w.sku('A')), [])
    assert.ok(listedUnder(result.run.keptByIms, w.sku('A')).some((line) => /draft/.test(line.detail) && /IMS is the master/.test(line.detail)), JSON.stringify(result.run))
  })

  await t.test('F13: the trial write of the report touches no file that is there', async () => {
    const w = await world()
    w.shop.family({ sku: w.sku('NOPE') }, ['en'])
    const report = path.join(root, `${w.RUN}.json`)
    const other = `${report}.other`
    await writeFile(other, 'somebody else')
    await link(other, `${report}.writing`)
    assert.equal(await runImportCli({ ...cliBase(w, []), argv: ['--report', report] }), 0)
    assert.equal(await readFile(other, 'utf8'), 'somebody else')
  })

  /** Takes a language of a family out of the shop altogether. */
  const deletePost = (w: { shop: ReturnType<typeof fixtureShop> }, id: string) => {
    w.shop.shop.groups = (w.shop.shop.groups as { members: { id: string }[] }[]).map((group) => ({ members: group.members.filter((member) => member.id !== id) }))
    delete w.shop.shop.products[id]
  }

  await t.test('J1 (R278): no first publication while an approved copy is in a language the shop has set to draft or deleted', async () => {
    for (const how of ['draft', 'deleted'] as const) {
      const w = await unpublished(['A'])
      const [id, post] = [w.ids[0]!, w.posts[0]!]
      // A translation somebody edited in the shop is locked: the import cannot write it, so it stays approved.
      await db.productCopy.updateMany({ where: { productId: id, locale: 'de' }, data: { lockedByPerson: true, editedHere: true } })
      if (how === 'draft') Object.assign(w.shop.raw(post.de!), { status: 'draft', name: 'Changed while a draft' })
      else deletePost(w, post.de!)
      const result = await w.run(w.named)
      assert.equal(await publications(id), 0, how)
      assert.ok(listedUnder(result.run.notPublished, w.sku('A')).some((line) => /German copy is approved .* does not show/.test(line.detail)), `${how}: ${JSON.stringify(result.run.notPublished)}`)
    }
  })

  await t.test('J2 (R278): a locked copy whose text is not the shop\'s holds the first publication back and is listed', async () => {
    for (const locale of ['de', 'en'] as const) {
      const w = await unpublished(['A'])
      const [id, post] = [w.ids[0]!, w.posts[0]!]
      await db.productCopy.updateMany({ where: { productId: id, locale }, data: { lockedByPerson: true, editedHere: true } })
      w.shop.raw(post[locale]!).name = 'Changed in the shop'
      const result = await w.run(w.named)
      assert.equal(await publications(id), 0, locale)
      assert.ok(listedUnder(result.run.notPublished, w.sku('A')).some((line) => line.detail.includes(`the ${locale} copy is held by a person's edit`)), `${locale}: ${JSON.stringify(result.run.notPublished)}`)
      assert.ok(listedUnder(result.run.keptByPerson, w.sku('A')).length > 0, locale)
      await unlock(id)
      await w.run(w.named)
      assert.equal(((await latest(id))!.locales[locale] as { name: string }).name, 'Changed in the shop', locale)
    }
  })
  await t.test('J6: a publication that is not what would be published now is listed, by the run that wrote the change: texts, pictures, taxonomy, a language the shop no longer shows', async () => {
    const w = await world()
    await w.make('A')
    const post = w.shop.family({ sku: w.sku('A') }, ['en', 'de'])
    assert.deepEqual((await w.run()).findings.publishedBehind, [])
    const details = async () => listedUnder((await w.run()).findings.publishedBehind, w.sku('A')).map((line) => line.detail)
    w.shop.raw(post.de!).name = 'Umbenannt'
    assert.ok((await details()).some((line) => /texts in German/.test(line)))
    // A second run writes nothing and still says it: until it is published again.
    assert.ok((await details()).some((line) => /texts in German/.test(line)))
    w.shop.raw(post.en!).images = images(await w.picture('late', 31))
    assert.ok((await details()).some((line) => /pictures or downloads/.test(line)))
    w.shop.raw(post.de!).status = 'draft'
    assert.ok((await details()).some((line) => /no longer shows German/.test(line)))
    const plan = await planProductMasterImport(w.shop.port())
    assert.ok(listedUnder(plan.findings.publishedBehind, w.sku('A')).some((line) => /no longer shows German/.test(line.detail)), JSON.stringify(plan.findings.publishedBehind))
  })

  await t.test('R282: the import never touches that a person hid a product, whatever the shop does', async () => {
    const w = await world()
    const id = await w.make('A')
    const post = w.shop.family({ sku: w.sku('A') }, ['en'])
    await w.run()
    const at = new Date('2027-01-02T00:00:00Z')
    await db.product.update({ where: { id }, data: { hiddenByPersonAt: at, hiddenByPersonId: 'someone' } })
    for (const status of ['publish', 'draft', 'publish']) {
      w.shop.raw(post.en!).status = status
      await w.run()
      const row = await db.product.findUniqueOrThrow({ where: { id }, select: { hiddenByPersonAt: true, hiddenByPersonId: true } })
      assert.deepEqual([row.hiddenByPersonAt?.getTime(), row.hiddenByPersonId, await shown(id)], [at.getTime(), 'someone', false], status)
    }
    assert.equal(await hiddenSince(id), null)
  })

  const post = (w: { shop: ReturnType<typeof fixtureShop> }, id: string) => w.shop.raw(id)
  const fieldsSaved = async (productId: string, locale: 'en' | 'de', over: Record<string, unknown>) => {
    const { saveCopyDraft, fieldsOf } = await import('@/lib/domain/product-master/copy/service')
    const held = (await copies(productId))[locale]!
    return saveCopyDraft({ productId, locale, fields: { ...fieldsOf(held), ...over }, expectedVersion: held.version, userId: 'u', ...(locale === 'en' ? {} : { sourceHash: held.sourceHash }) })
  }
  /** A person types a text in the IMS: possible only while the IMS masters the group; it is then given back to the shop. */
  const typedHere = async (productId: string, locale: 'en' | 'de', over: Record<string, unknown>) => {
    await masters(['content', 'seo', 'translations'])
    assert.equal((await fieldsSaved(productId, locale, over)).ok, true)
    await masters([])
  }
  const restate = async (productId: string, locale: 'en' | 'de', to: 'DRAFT' | 'APPROVED') => {
    const { setCopyState } = await import('@/lib/domain/product-master/copy/service')
    assert.equal((await setCopyState({ productId, locale, to, expectedVersion: (await copies(productId))[locale]!.version, userId: 'u' })).ok, true)
  }
  /** A product with a German translation somebody edited in WooCommerce, not published yet. */
  const shopEdited = async () => {
    const w = await world()
    const at = `/wp-content/uploads/${w.RUN}-s.png`
    pictures.set(at, await plain(40, 30, { r: 12, g: 90, b: 9 }).png().toBuffer())
    const id = await w.make('A')
    const posts = w.shop.family({ sku: w.sku('A'), images: images(`https://cdn.other.test${at}`) }, ['en', 'de'], (locale: Lang) => (locale === 'de' ? { machine: { untouched: false, source_current: true } } : {}))
    await w.run()
    assert.equal(await publications(id), 0)
    assert.equal((await copies(id)).de!.lockedByPerson, true)
    return { ...w, id, posts, named: { pictureHosts: ['cdn.other.test'] } }
  }
  const german = async (id: string) => (await copies(id)).de!.name

  await t.test('R285: a translation edited in the shop follows the shop, also after it was approved here, and is published with the shop\'s newest text', async () => {
    const w = await shopEdited()
    await restate(w.id, 'de', 'DRAFT')
    await restate(w.id, 'de', 'APPROVED')
    post(w, w.posts.de!).name = 'Neuer aus dem Shop'
    const result = await w.run(w.named)
    assert.equal(await german(w.id), 'Neuer aus dem Shop')
    assert.deepEqual(result.run.keptByPerson, [])
    assert.equal(((await latest(w.id))!.locales.de as { name: string }).name, 'Neuer aus dem Shop')
  })

  await t.test('R285, T2: a text a person typed in the IMS is kept, holds the first publication (J2), and an unlock lasts', async () => {
    const w = await shopEdited()
    await typedHere(w.id, 'de', { name: 'Hier getippt' })
    const result = await w.run(w.named)
    assert.equal(await german(w.id), 'Hier getippt')
    assert.equal(await publications(w.id), 0)
    assert.ok(listedUnder(result.run.keptByPerson, w.sku('A')).length > 0)
    assert.ok(listedUnder(result.run.notPublished, w.sku('A')).some((line) => /German copy|de copy/.test(line.detail)), JSON.stringify(result.run.notPublished))
    const { unlockCopy } = await import('@/lib/domain/product-master/copy/service')
    assert.equal((await unlockCopy({ productId: w.id, locale: 'de', expectedVersion: (await copies(w.id)).de!.version, userId: 'u' })).ok, true)
    await w.run()
    for (const name of ['Danach eins', 'Danach zwei']) {
      post(w, w.posts.de!).name = name
      const later = await w.run()
      assert.deepEqual([await german(w.id), later.run.keptByPerson], [name, []])
    }
  })

  await t.test('R285: a save that changes nothing holds nothing', async () => {
    const w = await shopEdited()
    assert.equal((await fieldsSaved(w.id, 'de', {})).ok, true)
    post(w, w.posts.de!).name = 'Trotzdem neu'
    await w.run()
    assert.equal(await german(w.id), 'Trotzdem neu')
  })

  await t.test('I3 (R287): an approval alone holds nothing, also after the import set the copy back to draft', async () => {
    const { setCopyState } = await import('@/lib/domain/product-master/copy/service')
    for (const changed of [true, false]) {
      const w = await world()
      const id = await w.make('A')
      w.shop.family({ sku: w.sku('A'), status: 'draft' }, ['en', 'de'])
      await w.run()
      for (const locale of ['en', 'de'] as const) {
        assert.equal((await setCopyState({ productId: id, locale, to: 'APPROVED', expectedVersion: (await copies(id))[locale]!.version, userId: 'person' })).ok, true)
      }
      if (changed) for (const raw of raws(w.shop, w.sku('A'))) raw.name = `${String(raw.name)} again`
      // The shop still keeps the page a draft: the copies follow it.
      const takenBack = await w.run()
      // R289: the approval does not vanish without a word. By SKU and language.
      const lines = listedUnder(takenBack.run.approvalSetBack, w.sku('A')).map((line) => line.detail).sort()
      assert.deepEqual(lines.map((line) => line.split(':')[0]), ['de copy', 'en copy'], `changed ${changed}: ${JSON.stringify(takenBack.run.approvalSetBack)}`)
      assert.ok(lines.every((line) => /approval given here was set back/.test(line) && /does not show this language/.test(line)), lines.join())
      const drafted = await copies(id)
      for (const locale of ['en', 'de'] as const) assert.deepEqual([drafted[locale]!.state, drafted[locale]!.updatedById], ['DRAFT', null], `${locale}, changed ${changed}`)
      for (const raw of raws(w.shop, w.sku('A'))) raw.status = 'publish'
      const result = await w.run()
      const after = await copies(id)
      assert.deepEqual([after.en!.state, after.de!.state], ['APPROVED', 'APPROVED'], `changed ${changed}`)
      assert.deepEqual(Object.keys((await latest(id))!.locales).sort(), ['de', 'en'], `changed ${changed}`)
      assert.deepEqual(result.run.keptByPerson, [])
      assert.deepEqual(result.run.approvalSetBack, [])
    }
  })

  await t.test('R289: an approval taken back where a slug moves in the same run is listed too', async () => {
    const { setCopyState } = await import('@/lib/domain/product-master/copy/service')
    const w = await world()
    const id = await w.make('A')
    w.shop.family({ sku: w.sku('A'), status: 'draft' }, ['en'])
    await w.run()
    assert.equal((await setCopyState({ productId: id, locale: 'en', to: 'APPROVED', expectedVersion: (await copies(id)).en!.version, userId: 'person' })).ok, true)
    for (const raw of raws(w.shop, w.sku('A'))) raw.slug = `${String(raw.slug)}-moved`
    const result = await w.run()
    assert.deepEqual([(await copies(id)).en!.state, (await copies(id)).en!.slug.endsWith('-moved')], ['DRAFT', true])
    assert.equal(listedUnder(result.run.approvalSetBack, w.sku('A')).length, 1, JSON.stringify(result.run))
  })

  await t.test('N2: a language taken off a page whose copy was a draft already stays off when the shop shows it again', async () => {
    const { takeLanguageOff } = await import('@/lib/domain/product-master/copy/publish')
    const w = await world()
    const id = await w.make('A')
    const ids = w.shop.family({ sku: w.sku('A') }, ['en', 'de'])
    await w.run()
    w.shop.raw(ids.de!).status = 'draft'
    await w.run()
    const drafted = (await copies(id)).de!
    assert.equal(drafted.state, 'DRAFT')
    await masters(['taxonomy'])
    assert.equal((await takeLanguageOff({ productId: id, locale: 'de', userId: 'person', now: new Date() })).ok, true)
    const off = (await copies(id)).de!
    assert.deepEqual([off.state, off.updatedById, off.version], ['DRAFT', 'person', drafted.version + 1])
    await set('product_master_groups', {})
    w.shop.raw(ids.de!).status = 'publish'
    await w.run()
    assert.equal((await copies(id)).de!.state, 'DRAFT')
  })

  await t.test('M10: the mark that the shop cannot say where a translation comes from goes once it can, also with the same text', async () => {
    const w = await world()
    const id = await w.make('A')
    const posts = w.shop.family({ sku: w.sku('A') }, ['en', 'de'], (locale: Lang) => (locale === 'de' ? { machine: null } : {}))
    await w.run()
    assert.deepEqual([(await copies(id)).de!.originUnknown, (await copies(id)).de!.lockedByPerson], [true, true])
    post(w, posts.de!).machine = { untouched: true, source_current: true }
    await w.run()
    assert.deepEqual([(await copies(id)).de!.originUnknown, (await copies(id)).de!.lockedByPerson, (await copies(id)).de!.origin], [false, false, 'machine'])
  })

  /** A variation with a German text of its own, its family held back from publication by a picture until `named` is given. */
  const variantUnpublished = async () => {
    const v = await variableShop()
    const at = `/wp-content/uploads/${v.RUN}-z.png`
    pictures.set(at, await plain(40, 30, { r: 33, g: 9, b: 9 }).png().toBuffer())
    const posts = Object.values(v.shop.shop.products as Record<string, Record<string, unknown>>)
    const parent = (locale: string) => posts.find((each) => each.type === 'variable' && each.locale === locale)!
    parent('en').images = [{ id: '5', url: `https://cdn.other.test${at}`, alt: null }]
    const variation = v.shop.raw((parent('de').variation_ids as string[])[1]!)
    return { v, variation, parentDe: parent('de'), named: { pictureHosts: ['cdn.other.test'] } }
  }

  await t.test('I1, T1: a variation\'s translated text the shop no longer has holds its first publication back and is listed once published', async () => {
    for (const how of ['removed', 'the same as the parent\'s', 'removed from a copy edited in the shop'] as const) {
      for (const already of [false, true]) {
        const { v, variation, parentDe, named } = await variantUnpublished()
        const label = `${how}, already published: ${already}`
        if (how === 'removed from a copy edited in the shop') variation.machine = { untouched: false, source_current: true }
        await v.run(already ? named : {})
        assert.equal(await publications(v.ids.v2), already ? 1 : 0, label)
        variation.description = how === 'the same as the parent\'s' ? parentDe.description : ''
        const result = await v.run(named)
        if (already) {
          assert.ok(listedUnder(result.findings.publishedBehind, v.sku('V2')).some((line) => /no longer shows German/.test(line.detail)), `${label}: ${JSON.stringify(result.findings.publishedBehind)}`)
          continue
        }
        assert.equal(await publications(v.ids.v2), 0, label)
        assert.ok(listedUnder(result.run.notPublished, v.sku('V2')).some((line) => /German copy is approved .* does not show/.test(line.detail)), `${label}: ${JSON.stringify(result.run.notPublished)}`)
      }
    }
  })

  await t.test('M1: the publishing transaction itself refuses an approved copy in a language that was not found public', async () => {
    const w = await unpublished(['A'])
    const { publishImportedProduct } = await import('@/lib/domain/product-master/copy/publish')
    const refusal = await publishImportedProduct({ productId: w.ids[0]!, languages: ['en'], now: new Date() })
    assert.equal(refusal.ok, false)
    assert.match((refusal as { message: string }).message, /German copy is approved .* does not show/)
    assert.equal(await publications(w.ids[0]!), 0)
    assert.equal((await publishImportedProduct({ productId: w.ids[0]!, languages: ['en', 'de'], now: new Date() })).ok, true)
  })

  await t.test('R291, R292: left-over choices are ignored and terms with one English label become one value, in four languages, also on a product that held one of them', async () => {
    const w = await world()
    const { shop, sku, RUN } = w
    const taxonomy = `pa_${RUN}`
    const material = `pa_${RUN}m`
    shop.attribute(taxonomy, `${RUN} Colour`)
    shop.attribute(material, `${RUN} Material`)
    const pla = shop.term(material, { en: 'PLA' })
    const first = shop.term(taxonomy, { en: 'Black', de: 'Schwarz', fr: 'Noir', es: 'Negro' })
    const one = await w.make('A')
    const two = await w.make('B')
    const parent = await w.make('V', { type: 'VARIABLE' })
    const variant = await w.make('V1', { type: 'VARIANT', parentId: parent })
    const a = shop.family({ sku: sku('A'), attributes: [shop.uses(taxonomy, [first.en!])] }, ['en'])
    const v = shop.family({ sku: sku('V'), attributes: [shop.uses(taxonomy, [first.en!], true)] }, ['en'])
    shop.variations(v.en!, [{ sku: sku('V1'), variation_values: [{ key: taxonomy, taxonomy, term_id: first.en, value: 'black' }] }])
    await w.run()
    const values = () => db.productAttributeValue.findMany({ where: { attribute: { code: `${RUN}-colour` } } })
    const [stored] = await values()

    // The shop makes the same value a second time, and uses it more.
    const second = shop.term(taxonomy, { en: 'black', de: 'Tiefschwarz', fr: 'Noir', es: 'Negro' })
    ;(shop.raw(a.en!).attributes as { term_ids: string[] }[])[0]!.term_ids.push(second.en!)
    shop.family({ sku: sku('B'), attributes: [shop.uses(taxonomy, [second.en!])] }, ['en'])
    await w.make('C')
    shop.family({ sku: sku('C'), attributes: [shop.uses(taxonomy, [second.en!])] }, ['en'])
    shop.raw(v.en!).attributes = [shop.uses(taxonomy, [first.en!, second.en!], true), shop.uses(material, [pla.en!])]
    const [only] = shop.raw(v.en!).variation_ids as string[]
    ;(shop.raw(only!).variation_values as unknown[]).push({ key: material, taxonomy: material, term_id: null, value: '' })
    const merged = await w.run()
    assert.deepEqual([merged.run.failed, merged.run.busy, merged.findings.noValues, merged.findings.equalLabels, merged.findings.notAssigned], [[], [], [], [], []])
    const after = await values()
    assert.deepEqual(after.map((row) => row.id), [stored!.id])
    assert.deepEqual(after[0]!.label, { en: 'black', de: 'Schwarz', fr: 'Noir', es: 'Negro' })
    const links = await db.shoppingTermLink.findMany({ where: { kind: 'value', imsId: stored!.id } })
    assert.deepEqual(links.map((link) => link.externalTermId).sort(), [...Object.values(first), ...Object.values(second)].sort())
    for (const id of [one, two, variant]) assert.deepEqual((await db.productAttributeAssignment.findMany({ where: { productId: id } })).map((row) => row.valueId), [stored!.id])
    assert.equal(await publications(variant), 0, 'a variant without a text of its own has no publication')
    assert.equal(await publications(parent), 1)
    assert.equal(merged.findings.leftoverChoices.length, 1)
    assert.equal(merged.findings.mergedValues.length, 1)

    const before = await contents()
    const again = await w.run()
    assert.deepEqual([again.written, again.linksRemoved, again.published], [0, 0, 0])
    await unchanged(before)
  })

  await t.test('R293: a variant gives way to a product, moves off an address a product now wants, and keeps the one with its SKU', async () => {
    const w = await variableShop()
    const variantSlugs = async () => (await copies(w.ids.v1)).en!.slug
    await w.run()
    const own = await variantSlugs()

    // A product new in the shop takes the address the variant holds.
    const z = await w.make('Z')
    const posts = w.shop.family({ sku: w.sku('Z') }, ['en'], () => ({ slug: own }))
    const moved = await w.run()
    const suffixed = `${own}-${w.sku('V1').toLowerCase()}`
    assert.deepEqual([moved.run.failed, moved.findings.slugTaken], [[], []])
    assert.deepEqual([(await copies(z)).en!.slug, await variantSlugs()], [own, suffixed])
    // The variant is published at that address already, and the import does not publish again: Z has the slug and waits for the address (R302).
    assert.equal(await publications(z), 0)
    assert.equal(listedUnder(moved.run.addressTaken, w.sku('Z')).length, 1)
    let before = await contents()
    assert.equal((await w.run()).written, 0)
    await unchanged(before)

    // The clash goes: the variant stays where it is.
    w.shop.raw(posts.en!).slug = `${own}-elsewhere`
    await w.run()
    assert.equal(await variantSlugs(), suffixed)
    before = await contents()
    assert.equal((await w.run()).written, 0)
    await unchanged(before)
  })

  await t.test('values that are refused every time are not failures: exit code 6', async () => {
    const w = await world()
    const taxonomy = `pa_${w.RUN}`
    w.shop.attribute(taxonomy, `${w.RUN} Size`)
    const terms = ['0.4', '0-4'].map((name) => w.shop.term(taxonomy, { en: name }))
    await w.make('A')
    w.shop.family({ sku: w.sku('A'), attributes: [w.shop.uses(taxonomy, [terms[0]!.en!])] }, ['en'])
    const result = await w.run()
    assert.deepEqual(result.run.failed, [])
    assert.ok(result.findings.sameCode.length > 0 && result.needsPerson > 0)
    assert.equal(await runImportCli({ ...cliBase(w, []), argv: ['--apply', '--product', w.sku('A')] }), 6)
  })

  await t.test('R299: what only a person can put right is decided by the plan, and no run of it is a failure', async () => {
    const w = await world()
    const { shop, sku, RUN } = w
    const taxonomy = `pa_${RUN}`
    shop.attribute(taxonomy, `${RUN} Colour`)
    const red = shop.term(taxonomy, { en: 'Red' })
    const brand = shop.term('pwb-brand', { en: `${RUN} Acme` })
    const category = shop.term('product_cat', { en: `${RUN} Spools` })
    await w.make('A')
    const a = shop.family({ sku: sku('A'), brand_ids: [brand.en], category_ids: [category.en], attributes: [shop.uses(taxonomy, [red.en!]), shop.uses(`${RUN} Length`, ['1 m'])] }, ['en'])
    await w.run()

    // Used for variations now, while in use; an attribute stored as text used for variations; a parent category without an English term.
    const parent = await w.make('V', { type: 'VARIABLE' })
    await w.make('V1', { type: 'VARIANT', parentId: parent })
    const v = shop.family({ sku: sku('V'), attributes: [shop.uses(taxonomy, [red.en!], true)] }, ['en'])
    shop.variations(v.en!, [{ sku: sku('V1'), description: '<p>One</p>', variation_values: [{ key: taxonomy, taxonomy, term_id: red.en, value: 'red' }] }])
    const long = await w.make('L', { type: 'VARIABLE' })
    shop.family({ sku: sku('L'), attributes: [shop.uses(`${RUN} Length`, ['1 m'], true)] }, ['en'])
    const german = shop.term('product_cat', { de: `${RUN} Nur` })
    const child = shop.term('product_cat', { en: `${RUN} Child` })
    for (const term of shop.shop.terms as { id: string; parent_id: string | null }[]) if (term.id === child.en) term.parent_id = german.de!
    const filed = await w.make('F')
    shop.family({ sku: sku('F'), category_ids: [child.en] }, ['en'])
    // Deleted in the shop and made again under another name with the same slug: brand and category.
    const slugOf = (id: string) => (shop.shop.terms as { id: string; slug: string }[]).find((term) => term.id === id)!.slug
    const [brandSlug, categorySlug] = [slugOf(brand.en!), slugOf(category.en!)]
    shop.shop.terms = (shop.shop.terms as { id: string }[]).filter((term) => term.id !== brand.en && term.id !== category.en)
    const newBrand = shop.term('pwb-brand', { en: `${RUN} Other` }, { slug: brandSlug })
    const newCategory = shop.term('product_cat', { en: `${RUN} Reels` }, { slug: categorySlug })
    Object.assign(shop.raw(a.en!), { brand_ids: [newBrand.en], category_ids: [newCategory.en] })

    for (const round of [1, 2]) {
      const result = await w.run()
      assert.deepEqual([result.run.failed, result.run.busy], [[], []], `round ${round}`)
      assert.equal(result.findings.storedRefused.length, 2, JSON.stringify(result.findings.storedRefused))
      assert.equal(result.findings.slugTaken.length, 2, JSON.stringify(result.findings.slugTaken))
      assert.ok(listedUnder(result.findings.notAssigned, sku('L')).length > 0)
      assert.ok(listedUnder(result.findings.notAssigned, sku('F')).length > 0)
      if (round === 2) assert.equal(result.written, 0, JSON.stringify(result.run))
    }
    assert.deepEqual([await publications(parent), await publications(long), await publications(filed)], [1, 0, 0])
    assert.equal(await runImportCli({ ...cliBase(w, []), argv: ['--apply'] }), 6)
  })

  await t.test('R299, the parent: where one value of its attribute is refused, its variants are not tried with that attribute', async () => {
    const w = await world()
    const { shop, sku, RUN } = w
    const taxonomy = `pa_${RUN}`
    shop.attribute(taxonomy, `${RUN} Config`)
    // Two labels with one code, and a third that is fine.
    const [plus, bare, fine] = [shop.term(taxonomy, { en: 'Mis Cfg' }), shop.term(taxonomy, { en: 'Mis-Cfg' }), shop.term(taxonomy, { en: 'Plain' })]
    const parent = await w.make('V', { type: 'VARIABLE' })
    const variants = [await w.make('V1', { type: 'VARIANT', parentId: parent }), await w.make('V2', { type: 'VARIANT', parentId: parent }), await w.make('V3', { type: 'VARIANT', parentId: parent })]
    const v = shop.family({ sku: sku('V'), attributes: [shop.uses(taxonomy, [plus.en!, bare.en!, fine.en!], true)] }, ['en'])
    shop.variations(v.en!, [plus, bare, fine].map((term, index) => ({ sku: sku(`V${index + 1}`), description: `<p>${index}</p>`, variation_values: [{ key: taxonomy, taxonomy, term_id: term.en, value: `v${index}` }] })))
    for (const round of [1, 2]) {
      const result = await w.run()
      assert.deepEqual([result.run.failed, result.run.busy], [[], []], `round ${round}`)
      assert.equal(listedUnder(result.findings.notAssigned, sku('V')).length, 1, JSON.stringify(result.findings.notAssigned))
      assert.equal(result.findings.notAssigned.length, 1)
      // The variant whose own value is fine has no line of its own: the parent's says why.
      assert.equal(listedUnder(result.findings.noValues, sku('V3')).length, 0, JSON.stringify(result.findings.noValues))
      if (round === 2) assert.equal(result.written, 0, JSON.stringify(result.run))
    }
    for (const variant of variants) assert.deepEqual(await assigned(variant), [])
    assert.deepEqual(await Promise.all([parent, ...variants].map(publications)), [0, 0, 0, 0])
    assert.equal(await runImportCli({ ...cliBase(w, []), argv: ['--apply'] }), 6)
  })

  /** A variable product with Red and Blue, one variation each, already imported. */
  async function twoColours(extra: (w: Awaited<ReturnType<typeof world>>) => unknown[] = () => []) {
    const w = await world()
    const { shop, sku, RUN } = w
    const taxonomy = `pa_${RUN}`
    shop.attribute(taxonomy, `${RUN} Colour`)
    const [red, blue, green] = ['Red', 'Blue', 'Green'].map((name) => shop.term(taxonomy, { en: name }))
    const parent = await w.make('V', { type: 'VARIABLE' })
    const [v1, v2] = [await w.make('V1', { type: 'VARIANT', parentId: parent }), await w.make('V2', { type: 'VARIANT', parentId: parent })]
    const v = shop.family({ sku: sku('V'), attributes: [shop.uses(taxonomy, [red!.en!, blue!.en!], true), ...(extra(w) as ReturnType<typeof shop.uses>[])] }, ['en'])
    const variation = (id: string, term: string | null, value: string) => ({ sku: sku(id), description: `<p>${id}</p>`, variation_values: [{ key: taxonomy, taxonomy, term_id: term, value }] })
    shop.variations(v.en!, [variation('V1', red!.en!, 'red'), variation('V2', blue!.en!, 'blue')])
    await w.run()
    const offers = (...ids: string[]) => Object.assign(shop.raw(v.en!), { attributes: [shop.uses(taxonomy, ids, true), ...(extra(w) as ReturnType<typeof shop.uses>[])] })
    return { ...w, taxonomy, red: red!, blue: blue!, green: green!, parent, v1, v2, id: v.en!, variation, offers }
  }
  const coloursOf = async (productId: string) => (await assigned(productId)).map((line) => line.split('=')[1]!)
  /** Two runs that fail nothing: the parent keeps what a variant still holds, one line says so, and the second writes nothing. */
  async function keeps(w: Awaited<ReturnType<typeof twoColours>>, colours: string[]) {
    for (const round of [1, 2]) {
      const result = await w.run()
      assert.deepEqual([result.run.failed, result.run.busy], [[], []], `round ${round}`)
      assert.equal(result.findings.keptForVariants.length, 1, JSON.stringify(result.findings.keptForVariants))
      assert.equal(listedUnder(result.findings.keptForVariants, w.sku('V')).length, 1)
      if (round === 2) assert.equal(result.written, 0, JSON.stringify(result.run))
    }
    assert.deepEqual(await coloursOf(w.parent), colours)
    assert.equal(await runImportCli({ ...cliBase(w, []), argv: ['--apply'] }), 6)
  }

  await t.test('R305: a value a variation that is gone still holds stays on the parent', async () => {
    const w = await twoColours()
    w.shop.variations(w.id, [w.variation('V1', w.red.en!, 'red')])
    w.offers(w.red.en!)
    await keeps(w, ['Blue', 'Red'])
    assert.deepEqual(await coloursOf(w.v2), ['Blue'])
  })

  await t.test('R305: a value a variation changed to "any" still holds stays on the parent', async () => {
    const w = await twoColours()
    w.shop.variations(w.id, [w.variation('V1', w.red.en!, 'red'), w.variation('V2', null, '')])
    w.offers(w.red.en!)
    await keeps(w, ['Blue', 'Red'])
  })

  await t.test('R305: a variant left with its parent keeps the value it has, and the parent keeps it for it', async () => {
    let extra: unknown[] = []
    const w = await twoColours(() => extra)
    const { shop, RUN } = w
    const config = `pa_${RUN}x`
    shop.attribute(config, `${RUN} Config`)
    const [plus, bare] = [shop.term(config, { en: 'Mis Cfg' }), shop.term(config, { en: 'Mis-Cfg' })]
    extra = [shop.uses(config, [plus.en!, bare.en!], true)]
    w.offers(w.green.en!, w.blue.en!)
    const changed = w.variation('V1', w.green.en!, 'green')
    changed.variation_values.push({ key: config, taxonomy: config, term_id: plus.en!, value: 'mis' })
    shop.variations(w.id, [changed, w.variation('V2', w.blue.en!, 'blue')])
    await keeps(w, ['Blue', 'Green', 'Red'])
    assert.deepEqual(await coloursOf(w.v1), ['Red'])
  })

  await t.test('R299: a name longer than the IMS takes is for a person, not a failure', async () => {
    const w = await world()
    const { shop, sku, RUN } = w
    const long = shop.term('product_cat', { en: `${RUN} ${'long '.repeat(70)}` })
    await w.make('A')
    shop.family({ sku: sku('A'), category_ids: [long.en] }, ['en'])
    const result = await w.run()
    assert.deepEqual([result.run.failed, result.run.busy], [[], []])
    assert.equal(await runImportCli({ ...cliBase(w, []), argv: ['--apply'] }), 6)
  })

  await t.test('R300: a merged term renamed again becomes a value of its own, on the products that name it; where all are renamed nothing is written', async () => {
    const w = await world()
    const { shop, sku, RUN } = w
    const taxonomy = `pa_${RUN}`
    shop.attribute(taxonomy, `${RUN} Colour`)
    const first = shop.term(taxonomy, { en: 'Black', de: 'Schwarz' })
    const second = shop.term(taxonomy, { en: 'black', de: 'Tief' })
    const [a, b] = [await w.make('A'), await w.make('B')]
    shop.family({ sku: sku('A'), attributes: [shop.uses(taxonomy, [first.en!])] }, ['en'])
    shop.family({ sku: sku('B'), attributes: [shop.uses(taxonomy, [second.en!])] }, ['en'])
    await w.run()
    const held = async (productId: string) => (await db.productAttributeAssignment.findMany({ where: { productId }, include: { value: true } })).map((row) => (row.value!.label as { en: string }).en)
    const rename = (ids: typeof first, name: string) => {
      for (const term of shop.shop.terms as { id: string; name: string }[]) if (term.id === ids.en) term.name = name
    }
    rename(second, 'Onyx')
    const c = await w.make('C')
    shop.family({ sku: sku('C'), attributes: [shop.uses(taxonomy, [second.en!])] }, ['en'])
    const split = await w.run()
    assert.deepEqual([split.run.failed, split.findings.nameTaken, split.findings.notAssigned], [[], [], []])
    assert.deepEqual([await held(a), await held(b), await held(c)], [['Black'], ['Onyx'], ['Onyx']])
    assert.equal(await publications(c), 1)
    assert.equal(split.linksRemoved, 0)
    let before = await contents()
    assert.equal((await w.run()).written, 0)
    await unchanged(before)


    // Both terms of a merged value renamed at once: named, and nothing is written.
    const x = await world()
    const other = `pa_${x.RUN}`
    x.shop.attribute(other, `${x.RUN} Colour`)
    const terms = [x.shop.term(other, { en: 'Black' }), x.shop.term(other, { en: 'black' })]
    await x.make('A')
    x.shop.family({ sku: x.sku('A'), attributes: [x.shop.uses(other, [terms[0]!.en!, terms[1]!.en!])] }, ['en'])
    await x.run()
    const names = ['Ink', 'Coal']
    for (const term of x.shop.shop.terms as { id: string; name: string }[]) {
      const at = terms.findIndex((ids) => ids.en === term.id)
      if (at !== -1) term.name = names[at]!
    }
    before = await contents()
    const stuck = await x.run()
    assert.equal(stuck.findings.nameTaken.length, 2, JSON.stringify(stuck.findings.nameTaken))
    assert.deepEqual(stuck.run.failed, [])
    await unchanged(before)
  })

  await t.test('R302: a run of part of the shop leaves a slug to the product that wants it', async () => {
    const w = await variableShop()
    const z = await w.make('Z')
    const wanted = `${w.RUN.toLowerCase()}-shared`
    for (const raw of raws(w.shop, w.sku('V1'))) raw.slug = wanted
    w.shop.family({ sku: w.sku('Z') }, ['en'], () => ({ slug: wanted }))
    await w.run({ onlySkus: [w.sku('V')] })
    assert.equal((await copies(w.ids.v1)).en!.slug, `${wanted}-${w.sku('V1').toLowerCase()}`)
    for (const round of [1, 2]) {
      const result = await w.run()
      assert.deepEqual(result.run.addressTaken, [], `round ${round}`)
    }
    assert.equal((await copies(z)).en!.slug, wanted)
    assert.deepEqual([await publications(z), await publications(w.ids.v1)], [1, 1])
  })

  await t.test('M15: one moved address is listed once', async () => {
    const w = await world()
    await w.make('A')
    const posts = w.shop.family({ sku: w.sku('A') }, ['en', 'de'])
    await w.run()
    post(w, posts.de!).slug = `${w.RUN}-umgezogen`
    for (const round of [1, 2]) {
      const lines = listedUnder((await w.run()).findings.publishedBehind, w.sku('A'))
      assert.equal(lines.length, 1, `round ${round}: ${JSON.stringify(lines)}`)
    }
    post(w, posts.de!).name = 'Und neu benannt'
    assert.ok(listedUnder((await w.run()).findings.publishedBehind, w.sku('A')).some((line) => /texts in German/.test(line.detail)))
  })
})
