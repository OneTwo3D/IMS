import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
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
    await db.productCopy.updateMany({ where: { productId: c.ids.simple, locale: 'de' }, data: { lockedByPerson: true } })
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

  await t.test('M20: the picture cache has a limit, and drops the oldest first', async () => {
    const { PictureCache } = await import('@/lib/domain/product-master/import/apply')
    const cache = new PictureCache(10)
    cache.set('a', Buffer.alloc(4)).set('b', Buffer.alloc(4)).set('c', Buffer.alloc(4))
    assert.deepEqual([...cache.keys()], ['b', 'c'])
    cache.set('d', Buffer.alloc(11))
    assert.deepEqual([...cache.keys()], [])
  })
})
