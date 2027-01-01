import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

import type { CopyFields, CopyResult } from '@/lib/domain/product-master/copy/types'
import { PRODUCT_MASTER_GROUPS, type ProductMasterGroup } from '@/lib/domain/product-master/groups'
import type { TranslateClient, TranslateRequest } from '@/lib/domain/product-master/translate/client'

/**
 * PICTURE TEXTS AND DOWNLOAD TITLES OF A MACHINE DRAFT: proposed on the copy, written only when a person approves with them in front of them. A real database, a fake service.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
// GitHub sets no key for the database tiers, and the shop's settings are stored encrypted.
process.env.SETTINGS_ENCRYPTION_KEY ||= 'a'.repeat(64)
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/product-translate-picture-texts.test.ts would have been skipped')
}

const SETTINGS: Readonly<Record<string, string>> = {
  product_editor_enabled: 'true',
  product_translation_enabled: 'true',
  product_translation_model: 'test-model',
  product_translation_input_usd_per_mtok: '1',
  product_translation_output_usd_per_mtok: '1',
  product_translation_daily_budget_usd: '100',
  product_translation_api_key: `test-key-${randomUUID()}`,
}
/** A day of its own, so that no other test's spending is in it. */
const DAY = '2031-07-08'
const NOW = new Date(`${DAY}T10:00:00Z`)

const fields = (slug: string): CopyFields => ({
  name: 'Brass fitting', slug, shortDescription: null, description: '<p>A long text about the part</p>', specs: [],
  seo: { titleOverride: null, description: null, shareImageMediaId: null, noindex: false, canonicalOverride: null, focusKeyphrase: null },
})

/** "DE " in front of every text, behind the tags it begins with; `change` may answer otherwise. */
function fake(change: (text: string) => string = (text) => text.replace(/^(?:⟦\d+⟧)*/u, (start) => `${start}DE `)) {
  const calls: TranslateRequest[] = []
  const client: TranslateClient = async (request) => {
    calls.push(request)
    return { segments: request.segments.map(({ id, text }) => ({ id, text: change(text) })), inputTokens: 100, outputTokens: 50 }
  }
  return { client, calls, sent: () => calls.flatMap((call) => call.segments.map((segment) => segment.text)) }
}

function ok<T>(result: CopyResult<T>): T {
  assert.equal(result.ok, true, result.ok ? '' : `${result.code}: ${result.message}`)
  return (result as { ok: true; value: T }).value
}

test('picture texts of a machine draft', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  const settings = await import('@/lib/settings-store')
  const { saveCopyDraft, setCopyState, sourceHashOf, fieldsOf } = await import('@/lib/domain/product-master/copy/service')
  const { draftTranslation } = await import('@/lib/domain/product-master/translate/draft')

  const RUN = `pt-${process.pid}-${randomUUID().slice(0, 8)}`.toLowerCase()
  const productIds: string[] = []
  const keys = [...Object.keys(SETTINGS), 'product_master_groups']
  const previous = await db.setting.findMany({ where: { key: { in: keys } } })
  const set = async (key: string, value: string) => {
    const stored = settings.serializeSettingValue(key, value)
    await db.setting.upsert({ where: { key }, create: { key, value: stored }, update: { value: stored } })
  }
  const masters = (groups: readonly ProductMasterGroup[]) => set('product_master_groups', JSON.stringify(Object.fromEntries(groups.map((group) => [group, 'ims']))))
  const forget = () => db.$executeRaw`DELETE FROM "translation_memory_entries"`
  t.after(async () => {
    await db.product.deleteMany({ where: { id: { in: productIds } } })
    await db.setting.deleteMany({ where: { key: { in: keys } } })
    for (const row of previous) await db.setting.create({ data: { key: row.key, value: row.value } })
    await forget()
    await db.productTranslationSpend.deleteMany({ where: { day: DAY } })
  })
  t.beforeEach(async () => {
    for (const [key, value] of Object.entries(SETTINGS)) await set(key, value)
    await masters(PRODUCT_MASTER_GROUPS)
    await forget()
    await db.productTranslationSpend.deleteMany({ where: { day: DAY } })
  })

  let count = 0
  const media = (productId: string, kind: 'image' | 'download', texts: Record<string, string>) =>
    db.productMedia.create({
      data: { productId, kind, storageKey: `test/${randomUUID()}`, bytesSha256: randomUUID(), mime: kind === 'image' ? 'image/png' : 'application/pdf', bytes: 1, ...(kind === 'image' ? { alt: texts } : { title: texts }) },
      select: { id: true },
    }).then((row) => row.id)
  /** A product with an approved English copy, a picture and a download that lack German, and a picture that has it. */
  const product = async () => {
    count += 1
    const id = (await db.product.create({ data: { sku: `${RUN}-${count}`, name: `Stock name ${count}` }, select: { id: true } })).id
    productIds.push(id)
    const saved = ok(await saveCopyDraft({ productId: id, locale: 'en', fields: fields(`${RUN}-${count}`), expectedVersion: 0, userId: 'u1' }))
    ok(await setCopyState({ productId: id, locale: 'en', to: 'APPROVED', expectedVersion: saved.version, userId: 'u1' }))
    const picture = await media(id, 'image', { en: 'The fitting from above' })
    const download = await media(id, 'download', { en: 'Assembly guide' })
    const done = await media(id, 'image', { en: 'A side view', de: 'Eine Seitenansicht' })
    const without = await media(id, 'image', {})
    return { id, picture, download, done, without }
  }
  const copy = (productId: string) => db.productCopy.findUniqueOrThrow({ where: { productId_locale: { productId, locale: 'de' } } })
  const english = async (productId: string) => sourceHashOf(fieldsOf(await db.productCopy.findUniqueOrThrow({ where: { productId_locale: { productId, locale: 'en' } } })))
  const texts = async (mediaId: string) => db.productMedia.findUniqueOrThrow({ where: { id: mediaId }, select: { alt: true, title: true } })
  const version = async (productId: string) => (await db.product.findUniqueOrThrow({ where: { id: productId }, select: { mediaVersion: true } })).mediaVersion
  const draft = async (productId: string, client: TranslateClient, more: { fresh?: boolean } = {}) => {
    const result = await draftTranslation({ productId, locale: 'de', client, clock: () => NOW, ...more })
    assert.equal(result.ok, true, result.ok ? '' : `${result.code}: ${result.message}`)
    return result as Extract<typeof result, { ok: true }>
  }
  const proposals = async (productId: string) => ((await copy(productId)).mediaTexts ?? []) as { mediaId: string; field: string; source: string; text: string }[]
  const approve = async (productId: string, mediaTexts?: { mediaId: string; field: 'alt' | 'title'; text: string }[]) =>
    setCopyState({ productId, locale: 'de', to: 'APPROVED', expectedVersion: (await copy(productId)).version, userId: 'u1', sourceHash: await english(productId), sourceHashMustBeCurrent: true, mediaTexts })

  await t.test('proposed on the copy for the texts the language lacks, and written nowhere', async () => {
    const p = await product()
    const service = fake()
    await draft(p.id, service.client)
    assert.deepEqual((await proposals(p.id)).map(({ mediaId, field, source, text }) => [mediaId, field, source, text]).sort(), [
      [p.download, 'title', 'Assembly guide', 'DE Assembly guide'],
      [p.picture, 'alt', 'The fitting from above', 'DE The fitting from above'],
    ].sort())
    assert.ok(!service.sent().includes('A side view'))
    assert.deepEqual((await texts(p.picture)).alt, { en: 'The fitting from above' })
    assert.deepEqual((await texts(p.download)).title, { en: 'Assembly guide' })
    assert.equal(await version(p.id), 0)
    // One call's worth of the same budget, and the same memory.
    assert.equal((await db.productTranslationSpend.findUniqueOrThrow({ where: { day: DAY } })).calls, service.calls.length)
  })

  await t.test('the same masking and checks: a finding names the picture, and a refused text is not proposed', async () => {
    const p = await product()
    await db.productMedia.update({ where: { id: p.picture }, data: { alt: { en: 'Nozzle of 5 mm on the part, seen from above by someone' } } })
    const service = fake((text) => (text.startsWith('Assembly') ? `${text} evil.com` : `DE ${text}`))
    const result = await draft(p.id, service.client)
    assert.ok(service.sent().some((sent) => sent.startsWith('Nozzle of ⟦1⟧')))
    assert.deepEqual((await proposals(p.id)).map((row) => row.mediaId), [p.picture])
    assert.ok(result.findings.some((finding) => finding.field === 'alt' && finding.mediaId === p.picture && finding.code === 'glossary_term'))
    assert.ok(result.findings.some((finding) => finding.field === 'title' && finding.mediaId === p.download && finding.code === 'html_changed'))
    // A person's edit of the text empties the findings of the text; those of the proposals stay with the proposals.
    const stored = await copy(p.id)
    ok(await saveCopyDraft({ productId: p.id, locale: 'de', fields: { ...fieldsOf(stored), name: 'Messing' }, expectedVersion: stored.version, userId: 'u1', sourceHash: await english(p.id) }))
    const after = (await copy(p.id)).findings as { mediaId?: string }[]
    assert.ok(after.length > 0 && after.every((finding) => finding.mediaId))
    assert.equal((await proposals(p.id)).length, 1)
  })

  await t.test('approval writes them in the same step: as edited, only where still missing and the English unchanged, and once', async () => {
    const p = await product()
    await draft(p.id, fake().client)
    ok(await approve(p.id, [
      { mediaId: p.picture, field: 'alt', text: '  Von oben\u202e  gesehen ' },
      { mediaId: p.download, field: 'title', text: 'Anleitung' },
      // Not proposed, so not written, whatever a request says.
      { mediaId: p.done, field: 'alt', text: 'Überschrieben' },
      { mediaId: p.without, field: 'alt', text: 'Erfunden' },
    ]))
    assert.deepEqual((await texts(p.picture)).alt, { en: 'The fitting from above', de: 'Von oben gesehen' })
    assert.deepEqual((await texts(p.download)).title, { en: 'Assembly guide', de: 'Anleitung' })
    assert.deepEqual((await texts(p.done)).alt, { en: 'A side view', de: 'Eine Seitenansicht' })
    assert.deepEqual((await texts(p.without)).alt, {})
    assert.equal(await version(p.id), 1)
    assert.equal((await copy(p.id)).mediaTexts, null)
  })

  await t.test('a text set meanwhile, a changed English one, a removed picture and an emptied box are left alone', async () => {
    const p = await product()
    await draft(p.id, fake().client)
    await db.productMedia.update({ where: { id: p.picture }, data: { alt: { en: 'The fitting from above', de: 'Von Hand' } } })
    await db.productMedia.update({ where: { id: p.download }, data: { title: { en: 'Assembly guide, second edition' } } })
    ok(await approve(p.id, [{ mediaId: p.picture, field: 'alt', text: 'Vorschlag' }, { mediaId: p.download, field: 'title', text: 'Vorschlag' }, { mediaId: 'gone', field: 'alt', text: 'x' }]))
    assert.deepEqual((await texts(p.picture)).alt, { en: 'The fitting from above', de: 'Von Hand' })
    assert.deepEqual((await texts(p.download)).title, { en: 'Assembly guide, second edition' })
    assert.equal(await version(p.id), 0)

    const q = await product()
    await draft(q.id, fake().client)
    ok(await approve(q.id, [{ mediaId: q.picture, field: 'alt', text: '   ' }]))
    assert.deepEqual((await texts(q.picture)).alt, { en: 'The fitting from above' })
    assert.deepEqual((await texts(q.download)).title, { en: 'Assembly guide' })
  })

  await t.test('an approval that does not show them writes none, and one refused writes none', async () => {
    const p = await product()
    await draft(p.id, fake().client)
    const moved = await setCopyState({ productId: p.id, locale: 'de', to: 'APPROVED', expectedVersion: 99, userId: 'u1', mediaTexts: [{ mediaId: p.picture, field: 'alt', text: 'x' }] })
    assert.equal(moved.ok, false)
    ok(await approve(p.id))
    assert.deepEqual((await texts(p.picture)).alt, { en: 'The fitting from above' })
    assert.equal((await proposals(p.id)).length, 2)
  })

  await t.test('while WooCommerce masters the translations nothing is written', async () => {
    const p = await product()
    await draft(p.id, fake().client)
    await masters(PRODUCT_MASTER_GROUPS.filter((group) => group !== 'translations'))
    ok(await approve(p.id, [{ mediaId: p.picture, field: 'alt', text: 'x' }]))
    assert.deepEqual((await texts(p.picture)).alt, { en: 'The fitting from above' })
    assert.equal((await proposals(p.id)).length, 2)
  })

  await t.test('a copy that is up to date is not drafted for picture texts alone; asked anew it is', async () => {
    const p = await product()
    await draft(p.id, fake().client)
    const added = await media(p.id, 'image', { en: 'A new view' })
    const again = fake()
    assert.equal((await draft(p.id, again.client)).unchanged, true)
    assert.equal(again.calls.length, 0)
    await draft(p.id, fake().client, { fresh: true })
    assert.ok((await proposals(p.id)).some((row) => row.mediaId === added))
  })
})
