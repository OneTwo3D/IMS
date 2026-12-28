import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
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
function request(options: { hostname: string; path: string; lookup: (host: string, o: unknown, cb: (e: Error | null, address: string, family: number) => void) => void }, onResponse: (message: EventEmitter) => void) {
  const req = Object.assign(new EventEmitter(), {
    write: () => {},
    destroy: (error: Error) => { queueMicrotask(() => { req.emit('error', error); req.emit('close') }) },
    end: () => {
      options.lookup(options.hostname, {}, (error) => {
        if (error) return req.destroy(error)
        downloads.push(options.path)
        const body = pictures.get(options.path)
        const message = Object.assign(new EventEmitter(), { statusCode: body ? 200 : 404, statusMessage: '', headers: {}, destroy: () => {} })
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

  await t.test('what changed between the plan and the run is taken from the shop as it is now, and what a person edited is kept', async () => {
    const c = await catalogue()
    await c.run()
    await planProductMasterImport(c.shop.port())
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
    assert.ok(large.run.failed.every((line) => line.detail.includes('too_large')))
    assert.equal(large.run.failed.length, 2)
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
    assert.equal(await runImportCli({ ...base, ingest: async () => ({ ok: false, code: 'too_large' }), argv: ['--apply', '--product', c.sku('V')] }), 0)
    const d = await catalogue()
    assert.equal(await runImportCli({ ...base, port: () => d.shop.port(), ingest: async () => ({ ok: false, code: 'too_large' }), argv: ['--apply', '--product', d.sku('A')] }), 5)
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
})
