import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

import type { CopyFields, CopyResult, ShopLocale } from '@/lib/domain/product-master/copy/types'
import { COPY_FIELD_KEYS, SEO_FIELD_KEYS, SHOP_LOCALES } from '@/lib/domain/product-master/copy/types'
import { PRODUCT_MASTER_GROUPS, groupOfField, type ProductMasterGroup } from '@/lib/domain/product-master/groups'

/**
 * THE PRODUCT'S WORKING COPY AND ITS PUBLICATIONS against a real database (lib/domain/product-master/copy/). GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/product-copy-service.test.ts would have been skipped')
}

async function setup() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  const service = await import('@/lib/domain/product-master/copy/service')
  const publish = await import('@/lib/domain/product-master/copy/publish')
  return { db, ...service, ...publish }
}

const fields = (over: Partial<CopyFields> = {}, seo: Partial<CopyFields['seo']> = {}): CopyFields => ({
  name: 'A nozzle',
  slug: 'a-nozzle',
  shortDescription: '<p>Short</p>',
  description: '<p>Long</p>',
  specs: [{ label: 'Thread', value: 'M6' }],
  ...over,
  seo: { titleOverride: null, description: null, shareImageMediaId: null, noindex: false, canonicalOverride: null, focusKeyphrase: null, ...seo },
})

function ok<T>(result: CopyResult<T>): T {
  assert.equal(result.ok, true, result.ok ? '' : `${result.code}: ${result.message}`)
  return (result as { ok: true; value: T }).value
}
function refused<T>(result: CopyResult<T>, code: string): string {
  assert.equal(result.ok, false, 'expected a refusal')
  const failure = result as { ok: false; code: string; message: string }
  assert.equal(failure.code, code, failure.message)
  return failure.message
}

test('product copy service', { skip }, async (t) => {
  const { db, fieldsOf, saveCopyDraft, saveMachineDraft, saveImportedCopy, setCopyState, sourceHashOf, publishProduct, latestPublication } = await setup()
  const RUN = `copy-${process.pid}-${randomUUID().slice(0, 8)}`.toLowerCase()
  const productIds: string[] = []
  const SETTING = 'product_master_groups'
  // A machine draft is saved only with translation switched on.
  const SWITCHES = ['product_editor_enabled', 'product_translation_enabled']
  const switchesBefore = await db.setting.findMany({ where: { key: { in: SWITCHES } } })
  for (const key of SWITCHES) await db.setting.upsert({ where: { key }, create: { key, value: 'true' }, update: { value: 'true' } })
  const previous = await db.setting.findUnique({ where: { key: SETTING } })
  const masters = async (groups: readonly ProductMasterGroup[]) => {
    const value = JSON.stringify(Object.fromEntries(groups.map((group) => [group, 'ims'])))
    await db.setting.upsert({ where: { key: SETTING }, create: { key: SETTING, value }, update: { value } })
  }
  t.after(async () => {
    await db.product.deleteMany({ where: { id: { in: productIds } } })
    await db.setting.deleteMany({ where: { key: { in: [SETTING, ...SWITCHES] } } })
    for (const row of switchesBefore) await db.setting.create({ data: { key: row.key, value: row.value } })
    if (previous) await db.setting.create({ data: { key: previous.key, value: previous.value } })
  })
  t.beforeEach(() => masters(PRODUCT_MASTER_GROUPS))

  const product = async (suffix: string): Promise<string> => {
    const created = await db.product.create({ data: { sku: `${RUN}-${suffix}`, name: `Stock name ${suffix}` }, select: { id: true } })
    productIds.push(created.id)
    return created.id
  }
  const slug = (suffix: string) => `${RUN}-${suffix}`
  /** A picture row of the product, for a copy to share: no file is needed here. */
  const picture = async (productId: string): Promise<string> =>
    (await db.productMedia.create({ data: { productId, kind: 'image', storageKey: `test/${randomUUID()}`, bytesSha256: randomUUID(), mime: 'image/png', bytes: 1 }, select: { id: true } })).id
  /** The hash of the English copy as it is now, or null: what a translator has in front of them. */
  const english = async (productId: string): Promise<string | null> => {
    const copy = await db.productCopy.findUnique({ where: { productId_locale: { productId, locale: 'en' } } })
    return copy ? sourceHashOf(fieldsOf(copy)) : null
  }
  const save = async (productId: string, locale: ShopLocale, over: Partial<CopyFields>, expectedVersion: number, seo: Partial<CopyFields['seo']> = {}) =>
    saveCopyDraft({ productId, locale, fields: fields({ slug: slug(`${productId}-${locale}`), ...over }, seo), expectedVersion, userId: 'staff-1', ...(locale === 'en' ? {} : { sourceHash: await english(productId) }) })
  const machine = (productId: string, locale: 'de' | 'fr' | 'es', name: string, expectedVersion: number, sent: CopyFields = fields()) =>
    saveMachineDraft({ productId, locale, sent, expectedVersion, findings: [], text: { name, shortDescription: null, description: null, specs: [], titleOverride: null, seoDescription: null } })
  const imported = async (productId: string, locale: ShopLocale, value: CopyFields) => saveImportedCopy({ productId, locale, fields: value, ...(locale === 'en' ? {} : { sourceHash: await english(productId) }) })
  const row = (productId: string, locale: ShopLocale) => db.productCopy.findUniqueOrThrow({ where: { productId_locale: { productId, locale } } })
  const approve = async (productId: string, locale: ShopLocale) => ok(await setCopyState({ productId, locale, to: 'APPROVED', expectedVersion: (await row(productId, locale)).version, userId: 'staff-2' }))
  const now = new Date('2027-01-05T10:00:00Z')
  const publishNow = (productId: string) => publishProduct({ productId, userId: 'staff-3', now })

  await t.test('a first save creates version 1 in DRAFT, sanitised, locked by the person', async () => {
    const id = await product('first')
    const view = ok(await save(id, 'en', { name: '  A nozzle  ', description: '<p onclick="x()">Long</p><script>x</script>', shortDescription: '<script>only</script>' }, 0))
    assert.deepEqual([view.version, view.state, view.origin, view.lockedByPerson, view.stale, view.name, view.description, view.shortDescription], [1, 'DRAFT', 'person', true, false, 'A nozzle', '<p>Long</p>', null])
    assert.equal((await row(id, 'en')).updatedById, 'staff-1')
  })

  await t.test('a draft save with a stale version is conflict and changes nothing', async () => {
    const id = await product('stale')
    ok(await save(id, 'en', {}, 0))
    assert.equal(ok(await save(id, 'en', { name: 'Second' }, 1)).version, 2)
    const before = await row(id, 'en')
    for (const version of [0, 1, 3]) refused(await save(id, 'en', { name: 'Third' }, version), 'conflict')
    assert.deepEqual(await row(id, 'en'), before)
    refused(await save(id, 'de', {}, 1), 'conflict')
    assert.equal(await db.productCopy.count({ where: { productId: id } }), 1, 'a copy that does not exist has version 0')
  })

  await t.test('a slug already used in the same language is slug_taken; in another language it is allowed', async () => {
    const [one, two] = [await product('slug-1'), await product('slug-2')]
    ok(await save(one, 'en', { slug: slug('shared') }, 0))
    refused(await save(two, 'en', { slug: slug('shared') }, 0), 'slug_taken')
    assert.equal(await db.productCopy.count({ where: { productId: two } }), 0)
    ok(await save(two, 'de', { slug: slug('shared') }, 0))
    ok(await save(one, 'en', { slug: slug('shared'), name: 'Its own slug again' }, 1))
  })

  await t.test('a slug is lower case a-z, 0-9 and hyphens, 1 to 200 characters; other input is invalid', async () => {
    const id = await product('slugs')
    for (const bad of ['', 'A', 'a b', 'a_b', 'a/b', 'ä', 'a%20', 'a\n', 'a'.repeat(201)]) refused(await save(id, 'en', { slug: bad }, 0), 'invalid')
    refused(await save(id, 'en', { name: '   ' }, 0), 'invalid')
    refused(await save(id, 'en', { name: 'a\u0000b' }, 0), 'invalid')
    refused(await save(id, 'en', { specs: [{ label: '', value: 'x' }] }, 0), 'invalid')
    refused(await saveCopyDraft({ productId: id, locale: 'it' as ShopLocale, fields: fields(), expectedVersion: 0, userId: 'u' }), 'invalid')
    refused(await saveCopyDraft({ productId: id, locale: 'en', fields: { ...fields(), extra: 1 } as CopyFields, expectedVersion: 0, userId: 'u' }), 'invalid')
    refused(await save('no-such-product', 'en', {}, 0), 'not_found')
    assert.equal(await db.productCopy.count({ where: { productId: id } }), 0)
    ok(await save(id, 'en', { slug: `${'a'.repeat(199)}9` }, 0))
  })

  await t.test("a person's save sets lockedByPerson; a machine draft over such a copy is refused", async () => {
    const id = await product('locked')
    const first = await machine(id, 'de', 'Machine', 0)
    assert.equal(first.ok && first.value.lockedByPerson, false)
    const again = await machine(id, 'de', 'Machine again', 1)
    assert.equal(again.ok && again.value.origin, 'machine')
    const person = ok(await save(id, 'de', { name: 'Person' }, 2))
    assert.deepEqual([person.origin, person.lockedByPerson], ['person', true])
    const before = await row(id, 'de')
    const over = await machine(id, 'de', 'Machine over it', 3)
    assert.equal(!over.ok && over.code, 'locked')
    assert.deepEqual(await row(id, 'de'), before)
  })

  await t.test('setCopyState: approval is recorded and withdrawn, and an edit of an approved copy goes to DRAFT', async () => {
    const id = await product('state')
    refused(await setCopyState({ productId: id, locale: 'en', to: 'APPROVED', expectedVersion: 0, userId: 'u' }), 'not_found')
    ok(await save(id, 'en', {}, 0))
    refused(await setCopyState({ productId: id, locale: 'en', to: 'APPROVED', expectedVersion: 7, userId: 'u' }), 'conflict')
    assert.equal(ok(await setCopyState({ productId: id, locale: 'en', to: 'IN_REVIEW', expectedVersion: 1, userId: 'u' })).version, 2)
    const approved = await approve(id, 'en')
    assert.deepEqual([approved.state, approved.version], ['APPROVED', 3])
    const stored = await row(id, 'en')
    assert.deepEqual([stored.approvedById, stored.approvedAt instanceof Date], ['staff-2', true])
    assert.equal((await approve(id, 'en')).version, 3, 'approving what is approved changes nothing')
    const edited = ok(await save(id, 'en', { name: 'Edited' }, 3))
    assert.equal(edited.state, 'DRAFT')
    assert.deepEqual([(await row(id, 'en')).approvedById, (await row(id, 'en')).approvedAt], [null, null])
  })

  await t.test('a translation is stale exactly when the English text it was made from is not the current one', async () => {
    const id = await product('source')
    ok(await save(id, 'en', {}, 0))
    const first = (await english(id))!
    for (const locale of ['de', 'fr', 'es'] as const) {
      const view = ok(await save(id, locale, { name: `Name ${locale}` }, 0))
      assert.deepEqual([view.stale, view.sourceHash, view.currentSourceHash], [false, first, first])
      await approve(id, locale)
    }
    const translations = () => db.productCopy.findMany({ where: { productId: id, locale: { not: 'en' } }, orderBy: { locale: 'asc' }, omit: { updatedAt: true } })
    const before = await translations()

    ok(await save(id, 'en', {}, 1, { noindex: true, canonicalOverride: '/x/', shareImageMediaId: await picture(id), focusKeyphrase: 'k' }))
    ok(await save(id, 'en', { slug: slug(`${id}-moved`) }, 2))
    assert.deepEqual(await translations(), before, 'nothing translatable changed')

    const changed = ok(await save(id, 'en', { description: '<p>New</p>' }, 3))
    const second = (await english(id))!
    assert.deepEqual([changed.sourceHash, changed.currentSourceHash, changed.stale], [null, second, false])
    const marked = await translations()
    assert.deepEqual(marked.map((copy) => ({ ...copy, sourceParts: null })), before.map((copy) => ({ ...copy, stale: true })), 'marked, with text, state, hash and version as they were')
    assert.ok(marked.every((copy) => copy.sourceParts !== null), 'and with what the English text they were made from held')

    // Taken back: the translations were made from this text after all.
    ok(await save(id, 'en', {}, 4))
    assert.deepEqual((await translations()).map((copy) => ({ ...copy, sourceParts: null })), before)
    ok(await save(id, 'en', { description: '<p>New</p>' }, 5))

    // A save that changes no translatable field keeps the hash, so the mark stays.
    const slugOnly = ok(await save(id, 'de', { name: 'Name de', slug: slug(`${id}-neu`) }, (await row(id, 'de')).version, { noindex: true }))
    assert.deepEqual([slugOnly.stale, slugOnly.sourceHash, slugOnly.currentSourceHash], [true, first, second])
    const worked = ok(await save(id, 'de', { name: 'Name de 2' }, slugOnly.version))
    assert.deepEqual([worked.stale, worked.sourceHash], [false, second])

    // Made from a text that has changed since: saved, and marked.
    const late = ok(await saveCopyDraft({ productId: id, locale: 'es', fields: fields({ slug: slug(`${id}-es`), name: 'Tarde' }), expectedVersion: (await row(id, 'es')).version, userId: 'u', sourceHash: first }))
    assert.deepEqual([late.name, late.stale, late.sourceHash], ['Tarde', true, first])

    // Approving without saying which text was seen leaves the mark.
    const unseen = await approve(id, 'fr')
    assert.deepEqual([unseen.stale, unseen.sourceHash], [true, first])
    const version = unseen.version
    assert.equal(ok(await setCopyState({ productId: id, locale: 'fr', to: 'APPROVED', expectedVersion: version, userId: 'u' })).version, version, 'nothing to change')
    const old = ok(await setCopyState({ productId: id, locale: 'fr', to: 'APPROVED', expectedVersion: version, userId: 'u', sourceHash: first }))
    assert.deepEqual([old.stale, old.version], [true, version])
    const seen = ok(await setCopyState({ productId: id, locale: 'fr', to: 'APPROVED', expectedVersion: version, userId: 'u', sourceHash: second }))
    assert.deepEqual([seen.stale, seen.sourceHash, seen.version], [false, second, version + 1])
  })

  await t.test('a translation says which English text it was made from, also the first one, also without an English copy', async () => {
    const id = await product('no-english')
    const input = { productId: id, locale: 'de' as const, fields: fields({ slug: slug('no-english') }), expectedVersion: 0, userId: 'u' }
    assert.match(refused(await saveCopyDraft(input), 'invalid'), /sourceHash/)
    refused(await saveImportedCopy({ productId: id, locale: 'de', fields: input.fields }), 'invalid')
    refused(await saveCopyDraft({ ...input, sourceHash: 'not a hash' }), 'invalid')
    const view = ok(await saveCopyDraft({ ...input, sourceHash: null }))
    assert.deepEqual([view.stale, view.sourceHash, view.currentSourceHash], [false, null, null])

    // The first English copy: the translation never saw it.
    ok(await save(id, 'en', {}, 0))
    assert.equal((await row(id, 'de')).stale, true)

    // A first draft made from a text that changed while it was being made.
    const worked = (await english(id))!
    const sent = fieldsOf(await row(id, 'en'))
    ok(await save(id, 'en', { name: 'Changed meanwhile' }, 1))
    const answer = await machine(id, 'fr', 'Sans anglais', 0, sent)
    assert.equal(answer.ok, true)
    const first = (answer as Extract<typeof answer, { ok: true }>).value
    assert.deepEqual([first.stale, first.sourceHash], [true, worked])
  })

  await t.test('a change of a field whose group WooCommerce masters is refused with not_master and names the field', async () => {
    const id = await product('masters')
    const share = await picture(id)
    const changes: Record<string, unknown> = {
      name: 'Other', slug: slug('masters-other'), shortDescription: '<p>Other</p>', description: '<p>Other</p>', specs: [{ label: 'L', value: 'V' }],
      'seo.titleOverride': 'T', 'seo.description': 'D', 'seo.shareImageMediaId': share, 'seo.noindex': true, 'seo.canonicalOverride': '/c/', 'seo.focusKeyphrase': 'k',
    }
    const all = [...COPY_FIELD_KEYS.filter((key) => key !== 'seo'), ...SEO_FIELD_KEYS.map((key) => `seo.${key}`)]
    assert.deepEqual(Object.keys(changes).sort(), [...all].sort())
    const changed = (locale: ShopLocale, names: readonly string[]): CopyFields => {
      const value = fields({ slug: slug(`${id}-${locale}`) })
      for (const name of names) {
        if (name.startsWith('seo.')) Object.assign(value.seo, { [name.slice(4)]: changes[name] })
        else Object.assign(value, { [name]: changes[name] })
      }
      return value
    }
    const attempt = (locale: ShopLocale, value: CopyFields) => saveCopyDraft({ productId: id, locale, fields: value, expectedVersion: 1, userId: 'u', ...(locale === 'en' ? {} : { sourceHash: null }) })
    for (const locale of SHOP_LOCALES) {
      await masters([])
      for (const name of all) assert.ok((await saveCopyDraft({ productId: id, locale, fields: changed(locale, []), expectedVersion: 0, userId: 'u', sourceHash: null })).ok === false, name)
      await masters(PRODUCT_MASTER_GROUPS)
      ok(await save(id, locale, {}, 0))

      for (const name of all) {
        const group = groupOfField(name, locale)!
        await masters(PRODUCT_MASTER_GROUPS.filter((other) => other !== group))
        // In English with the content mastered here and seo not, the message also says what that leaves read only.
        const half = locale === 'en' && group === 'seo' ? ' The IMS is the master of content but not of seo, so the address (slug) and the search fields are read only.' : ''
        assert.equal(refused(await attempt(locale, changed(locale, [name])), 'not_master'), `Not saved: WooCommerce is still the master of ${name} (group ${group}).${half}`, `${locale} ${name}`)
      }
      await masters([])
      assert.equal(refused(await attempt(locale, changed(locale, all)), 'not_master'), `Not saved: WooCommerce is still the master of ${all.join(', ')} (group ${[...new Set(all.map((name) => groupOfField(name, locale)!))].join(', ')}).`, `${locale}: every held field is named`)
      assert.equal((await row(id, locale)).version, 1)
    }
    await masters(['translations'])
    ok(await attempt('de', changed('de', all)))
    await masters(['content'])
    ok(await attempt('en', changed('en', ['name', 'specs'])))
  })

  await t.test('an imported copy: whole where there is none, repeatable, never over a person', async () => {
    const id = await product('import')
    await masters([])
    const value = fields({ slug: slug('import'), description: '<p style="x">Importiert</p>' })
    const first = ok(await imported(id, 'de', value))
    assert.deepEqual([first.origin, first.version, first.state, first.lockedByPerson, first.description, first.keptFields], ['imported', 1, 'DRAFT', false, '<p>Importiert</p>', []])
    ok(await setCopyState({ productId: id, locale: 'de', to: 'APPROVED', expectedVersion: 1, userId: 'u' }))
    const before = await row(id, 'de')
    assert.equal(ok(await imported(id, 'de', value)).version, 2)
    assert.deepEqual(await row(id, 'de'), before, 'nothing changed, so nothing is written')
    const changed = ok(await imported(id, 'de', fields({ slug: slug('import'), name: 'Neu' })))
    assert.deepEqual([changed.version, changed.state], [3, 'DRAFT'])
    await masters(PRODUCT_MASTER_GROUPS)
    ok(await save(id, 'de', { slug: slug('import'), name: 'Von Hand' }, 3))
    await masters([])
    const locked = await row(id, 'de')
    refused(await imported(id, 'de', value), 'conflict')
    assert.deepEqual(await row(id, 'de'), locked)
    ok(await imported(id, 'de', fields({ slug: slug('import'), name: 'Von Hand' })))
    refused(await imported(id, 'fr', fields({ slug: 'Not A Slug' })), 'invalid')
  })

  await t.test('the import writes only what WooCommerce masters, and creates no copy where the IMS masters the text', async () => {
    const id = await product('import-masters')
    await masters(PRODUCT_MASTER_GROUPS)
    const value = fields({ slug: slug('kept') })
    refused(await imported(id, 'en', value), 'not_master')
    refused(await imported(id, 'de', value), 'not_master')
    assert.equal(await db.productCopy.count({ where: { productId: id } }), 0)
    // Search fields the IMS masters are left out of a new copy; the slug, which a copy cannot be without, is taken.
    await masters(['seo'])
    const created = ok(await imported(await product('import-seo'), 'en', fields({ slug: slug('seo-new') }, { description: 'From the shop' })))
    assert.deepEqual([created.keptFields, created.slug, created.seo.description], [['seo.description'], slug('seo-new'), null])
    await masters([])
    ok(await imported(id, 'en', value))
    await approve(id, 'en')
    await masters(PRODUCT_MASTER_GROUPS)
    const before = await row(id, 'en')
    const shop = fields({ slug: slug('kept-shop'), name: 'Shop name', description: '<p>Shop</p>' }, { description: 'Shop meta' })

    const none = ok(await imported(id, 'en', shop))
    assert.deepEqual([none.keptFields, none.version, none.state], [['name', 'slug', 'description', 'seo.description'], 2, 'APPROVED'])
    assert.deepEqual(await row(id, 'en'), before, 'only held fields differ, so nothing is written')

    await masters(['content'])
    const some = ok(await imported(id, 'en', shop))
    assert.deepEqual([some.keptFields, some.name, some.description, some.slug, some.seo.description], [['name', 'description'], value.name, value.description, slug('kept-shop'), 'Shop meta'])
    assert.equal(some.version, 3)

    // Every field of a translation is in one group, so an IMS-mastered translation is kept whole, the hash and the stale mark with it.
    await masters([])
    ok(await imported(id, 'de', fields({ slug: slug('kept-de'), name: 'Deutsch' })))
    await masters(PRODUCT_MASTER_GROUPS)
    ok(await save(id, 'en', { slug: slug('kept-shop'), name: 'Changed English' }, some.version, { description: 'Shop meta' }))
    // Not typed here, as far as the import below is concerned.
    await db.productCopy.update({ where: { productId_locale: { productId: id, locale: 'en' } }, data: { editedHere: false, lockedByPerson: false, origin: 'machine' } })
    const german = await row(id, 'de')
    await masters(['translations'])
    const kept = ok(await imported(id, 'de', fields({ slug: slug('kept-de-shop'), name: 'Aus dem Shop' }, { noindex: true })))
    assert.deepEqual([kept.keptFields, kept.name, kept.stale], [['name', 'slug', 'seo.noindex'], 'Deutsch', true])
    assert.deepEqual(await row(id, 'de'), german)

    // The same German text, said to be made from the present English: the mark goes only while WooCommerce masters translations.
    const same = fields({ slug: slug('kept-de'), name: 'Deutsch' })
    assert.equal(ok(await imported(id, 'de', same)).stale, true)
    await masters([])
    assert.equal(ok(await imported(id, 'de', same)).stale, false)

    await masters(['seo'])
    const other = ok(await imported(id, 'en', fields({ slug: slug('kept-again'), name: 'Shop name 2' }, { description: 'Shop meta 2' })))
    assert.deepEqual([other.keptFields, other.name, other.slug, other.seo.description], [['slug', 'seo.description'], 'Shop name 2', slug('kept-shop'), 'Shop meta'])
  })

  await t.test('names, labels and search fields are one line; a canonical address is https or a site path; empty markup is no description', async () => {
    const id = await product('plain')
    const view = ok(await save(id, 'en', { name: ' A\n\tnozzle \u00a0x ', specs: [{ label: 'a\r\nb', value: 'c\u2028d' }], description: '<p></p><p>&nbsp; </p><br>', shortDescription: '<p><img src="/a.png"></p>' }, 0, { titleOverride: 'two\nlines', canonicalOverride: '//example.com/a b' }))
    assert.deepEqual([view.name, view.specs, view.description, view.shortDescription, view.seo.titleOverride, view.seo.canonicalOverride], ['A nozzle \u00a0x', [{ label: 'a b', value: 'c d' }], null, '<p><img src="/a.png"></p>', 'two lines', 'https://example.com/a%20b'])
    for (const bad of ['a\u202eb', 'a\u2066b', 'a\u0007b', 'a\u0085b']) {
      refused(await save(id, 'en', { name: bad }, 1), 'invalid')
      refused(await save(id, 'en', { specs: [{ label: 'l', value: bad }] }, 1), 'invalid')
      refused(await save(id, 'en', {}, 1, { description: bad }), 'invalid')
    }
    for (const bad of ['javascript:alert(1)', 'http://example.com/', 'relative', 'mailto:a@b', '/\\evil.com']) refused(await save(id, 'en', {}, 1, { canonicalOverride: bad }), 'invalid')
    assert.equal(ok(await save(id, 'en', {}, 1, { canonicalOverride: '/de/product/x/' })).seo.canonicalOverride, '/de/product/x/')
  })

  await t.test('publish needs an APPROVED English copy, and takes another language only when APPROVED', async () => {
    const id = await product('publish')
    refused(await publishNow('no-such-product'), 'not_found')
    assert.match(refused(await publishNow(id), 'invalid'), /English/)
    ok(await save(id, 'en', {}, 0))
    ok(await save(id, 'de', { name: 'Eine Düse' }, 0))
    assert.match(refused(await publishNow(id), 'invalid'), /English.*approved/i)
    await approve(id, 'en')
    assert.equal(await latestPublication(id), null)

    assert.deepEqual(ok(await publishNow(id)), { version: 1, changed: true })
    const first = (await latestPublication(id))!
    assert.deepEqual(Object.keys(first.locales), ['en'], 'the German copy is DRAFT')
    assert.deepEqual(first.locales.en, fields({ slug: slug(`${id}-en`) }))
    assert.deepEqual(
      { ...first, locales: undefined },
      { productId: id, version: 1, catalogueVisible: true, locales: undefined, media: [], brandId: null, categoryIds: [], primaryCategoryId: null, tagIds: [], attributes: [], discontinued: null },
    )
    const stored = await db.productPublication.findUniqueOrThrow({ where: { productId_version: { productId: id, version: 1 } } })
    assert.deepEqual([stored.publishedById, stored.publishedAt.toISOString()], ['staff-3', now.toISOString()])

    await approve(id, 'de')
    assert.deepEqual(ok(await publishNow(id)), { version: 2, changed: true })
    ok(await save(id, 'de', { name: 'Unfertig' }, (await row(id, 'de')).version))
    assert.deepEqual(ok(await publishNow(id)), { version: 2, changed: false }, 'DRAFT keeps what was published')
    ok(await setCopyState({ productId: id, locale: 'de', to: 'IN_REVIEW', expectedVersion: (await row(id, 'de')).version, userId: 'u' }))
    ok(await save(id, 'en', { name: 'Renamed' }, (await row(id, 'en')).version))
    await approve(id, 'en')
    assert.deepEqual(ok(await publishNow(id)), { version: 3, changed: true })
    const third = (await latestPublication(id))!
    assert.deepEqual([third.version, third.locales.en?.name, third.locales.de?.name], [3, 'Renamed', 'Eine Düse'])
  })

  await t.test('publish with nothing changed writes no row; catalogueVisible and discontinued alone give a new version', async () => {
    const id = await product('unchanged')
    const successor = await product('successor')
    ok(await save(id, 'en', {}, 0))
    await approve(id, 'en')
    ok(await publishNow(id))
    assert.deepEqual(ok(await publishNow(id)), { version: 1, changed: false })
    assert.equal(await db.productPublication.count({ where: { productId: id } }), 1)

    await db.product.update({ where: { id }, data: { catalogueVisible: false } })
    assert.deepEqual(ok(await publishNow(id)), { version: 2, changed: true })
    assert.equal((await latestPublication(id))!.catalogueVisible, false)

    await db.product.update({ where: { id }, data: { discontinuedRule: 'redirect', successorProductId: successor } })
    assert.deepEqual(ok(await publishNow(id)), { version: 3, changed: true })
    assert.deepEqual((await latestPublication(id))!.discontinued, { rule: 'redirect', targetProductId: successor })

    // Deleting the successor clears the link; the rule stays, and what was published stays as it was.
    await db.product.delete({ where: { id: successor } })
    const left = await db.product.findUniqueOrThrow({ where: { id }, select: { discontinuedRule: true, successorProductId: true } })
    assert.deepEqual(left, { discontinuedRule: 'redirect', successorProductId: null })
    assert.deepEqual(ok(await publishNow(id)), { version: 4, changed: true })
    assert.deepEqual((await latestPublication(id))!.discontinued, { rule: 'redirect', targetProductId: null })
  })

  await t.test('publish is refused while every group is woo and allowed from the first moved group on', async () => {
    const id = await product('nothing-moved')
    ok(await save(id, 'en', {}, 0))
    await approve(id, 'en')
    await masters([])
    refused(await publishNow(id), 'not_master')
    assert.equal(await db.productPublication.count({ where: { productId: id } }), 0)
    await masters(['media'])
    assert.deepEqual(ok(await publishNow(id)), { version: 1, changed: true })
  })

  await t.test('nothing here writes product_contents, the product or any WooCommerce row', async () => {
    const id = await product('untouched')
    const before = await db.product.findUniqueOrThrow({ where: { id } })
    const counts = async () => [await db.productContent.count(), await db.shoppingSyncLog.count(), await db.shoppingProductLink.count(), await db.stockSyncJob.count(), await db.productSyncMark.count()]
    const countsBefore = await counts()
    ok(await save(id, 'en', {}, 0))
    await masters([])
    ok(await imported(id, 'de', fields({ slug: slug('untouched') })))
    await masters(PRODUCT_MASTER_GROUPS)
    await approve(id, 'en')
    ok(await publishNow(id))
    assert.deepEqual(await db.product.findUniqueOrThrow({ where: { id } }), before)
    assert.deepEqual(await counts(), countsBefore)
  })

  await t.test('deleting a product takes its copies and publications with it, and the database refuses a bad rule or itself as successor', async () => {
    const id = await product('deleted')
    ok(await save(id, 'en', {}, 0))
    await approve(id, 'en')
    ok(await publishNow(id))
    await assert.rejects(db.product.update({ where: { id }, data: { discontinuedRule: 'vanish' } }))
    await assert.rejects(db.product.update({ where: { id }, data: { successorProductId: id } }))
    await db.product.delete({ where: { id } })
    assert.deepEqual([await db.productCopy.count({ where: { productId: id } }), await db.productPublication.count({ where: { productId: id } })], [0, 0])
    refused(await publishNow(id), 'not_found')
  })
})
