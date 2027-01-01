import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

import type { CopyFields, CopyResult, ShopLocale } from '@/lib/domain/product-master/copy/types'
import type { ProductMasterGroup } from '@/lib/domain/product-master/groups'
import { PRODUCT_MASTER_GROUPS } from '@/lib/domain/product-master/groups'
import type { Role } from '@/lib/permissions'

/**
 * THE PRODUCT EDITOR'S ACTIONS AND THE PREVIEW ROUTE against a real database, with a replaced session. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/product-master-actions.test.ts would have been skipped')
}

/** Who is signed in: null, or a role. */
const state: { role: Role | null; userId: string } = { role: 'ADMIN', userId: '' }
const fields = (over: Partial<CopyFields> = {}, seo: Partial<CopyFields['seo']> = {}): CopyFields => ({
  name: 'A nozzle', slug: 'a-nozzle', shortDescription: '<p>Short</p>', description: '<p>Long</p>', specs: [{ label: 'Thread', value: 'M6' }],
  ...over,
  seo: { titleOverride: null, description: null, shareImageMediaId: null, noindex: false, canonicalOverride: null, focusKeyphrase: null, ...seo },
})
function ok<T>(result: CopyResult<T>): T {
  assert.equal(result.ok, true, result.ok ? '' : `${result.code}: ${result.message}`)
  return (result as { ok: true; value: T }).value
}
function refused<T>(result: CopyResult<T>, code: string) {
  assert.equal(result.ok, false, 'expected a refusal')
  const failure = result as Extract<CopyResult<T>, { ok: false }>
  assert.equal(failure.code, code, failure.message)
  return failure
}

test('product editor actions', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { hasPermission } = await import('@/lib/permissions')
  mock.module('@/lib/auth/server', {
    namedExports: {
      requirePermission: async (permission: Parameters<typeof hasPermission>[1]) => {
        if (!state.role || !hasPermission(state.role, permission)) throw new Error(`Forbidden: missing permission ${permission}`)
        return { user: { id: state.userId, role: state.role } }
      },
      requireApiAuth: async () => (state.role ? { user: { id: state.userId, role: state.role } } : Response.json({ error: 'Unauthorized' }, { status: 401 })),
    },
  })
  mock.module('next/cache', { namedExports: { revalidatePath: () => {}, unstable_cache: (f: unknown) => f, revalidateTag: () => {} } })
  const { db } = await import('@/lib/db')
  const actions = await import('@/app/actions/product-master')
  const editor = await import('@/lib/domain/product-master/editor')
  const publish = await import('@/lib/domain/product-master/copy/publish')
  const service = await import('@/lib/domain/product-master/copy/service')
  const preview = await import('@/app/api/preview/product/[id]/route')

  const RUN = `ed-${randomUUID().slice(0, 8)}`
  state.userId = (await db.user.create({ data: { email: `${RUN}@example.test`, name: 'Editor', passwordHash: 'x' }, select: { id: true } })).id
  const root = await mkdtemp(path.join(tmpdir(), 'product-editor-'))
  await mkdir(root, { recursive: true })
  const SETTINGS = ['product_master_groups', 'product_editor_enabled']
  const previous = await db.setting.findMany({ where: { key: { in: SETTINGS } } })
  const set = (key: string, value: string) => db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  const masters = (ims: readonly ProductMasterGroup[]) => set('product_master_groups', JSON.stringify(Object.fromEntries(ims.map((group) => [group, 'ims']))))
  const productIds: string[] = []
  t.after(async () => {
    await db.product.deleteMany({ where: { id: { in: productIds }, parentId: { not: null } } })
    await db.product.deleteMany({ where: { id: { in: productIds } } })
    await db.user.deleteMany({ where: { id: state.userId } })
    await db.setting.deleteMany({ where: { key: { in: SETTINGS } } })
    for (const row of previous) await db.setting.create({ data: { key: row.key, value: row.value } })
    await rm(root, { recursive: true, force: true })
  })
  t.beforeEach(async () => {
    state.role = 'ADMIN'
    await set('product_editor_enabled', 'true')
    await masters(PRODUCT_MASTER_GROUPS)
  })

  const product = async (suffix: string, data: Record<string, unknown> = {}) => {
    const created = await db.product.create({ data: { sku: `${RUN}-${suffix}`, name: `Stock name ${suffix}`, ...data }, select: { id: true } })
    productIds.push(created.id)
    return created.id
  }
  const slug = (suffix: string) => `${RUN}-${suffix}`
  const english = async (productId: string) => {
    const copy = await db.productCopy.findUnique({ where: { productId_locale: { productId, locale: 'en' } } })
    return copy ? service.sourceHashOf(service.fieldsOf(copy)) : null
  }
  const version = async (productId: string, locale: ShopLocale = 'en') => (await db.productCopy.findUnique({ where: { productId_locale: { productId, locale } } }))?.version ?? 0
  const save = async (productId: string, locale: ShopLocale, over: Partial<CopyFields>, seo: Partial<CopyFields['seo']> = {}) =>
    actions.saveProductCopy({ productId, locale, fields: fields({ slug: slug(`${productId}-${locale}`), ...over }, seo), expectedVersion: await version(productId, locale), ...(locale === 'en' ? {} : { sourceHash: await english(productId) }) })
  const approve = async (productId: string, locale: ShopLocale = 'en') =>
    actions.approveCopy({ productId, locale, expectedVersion: await version(productId, locale), sourceHash: await english(productId) })
  const approved = async (suffix: string, over: Partial<CopyFields> = {}) => {
    const id = await product(suffix)
    ok(await save(id, 'en', { slug: slug(suffix), ...over }))
    ok(await approve(id))
    return id
  }
  const picture = async (productId: string, kind: 'image' | 'download' = 'image', position = 1) =>
    (await db.productMedia.create({ data: { productId, kind, position, storageKey: `p/${productId}/${randomUUID()}/x_01.${kind === 'image' ? 'png' : 'pdf'}`, bytesSha256: randomUUID(), mime: 'image/png', bytes: 1, width: kind === 'image' ? 800 : null }, select: { id: true } })).id
  /** As the screen publishes: what would go out is read first, and only that is published. */
  async function publishNow(productIds: string | string[]) {
    const ids = Array.isArray(productIds) ? productIds : [productIds]
    const plan = await actions.getPublicationPlan(ids)
    if (!plan.ok) return plan
    return actions.publishProductAction(ids, Object.fromEntries(plan.value.map((each) => [each.productId, each.token])))
  }
  /** As the screen takes a language off: its plan first, and only what that showed. */
  async function takeOffNow(productId: string, locale: 'en' | 'de' | 'fr' | 'es') {
    const plan = await actions.getTakeOffPlan({ productId, locale })
    if (!plan.ok) return plan
    return actions.takeLanguageOffPublication({ productId, locale, expected: plan.value.token })
  }
  const read = async (id: string) => ok(await actions.getProductEditor(id))
  const texts = async (productId: string, mediaId: string, given: { alt?: Record<string, string>; title?: Record<string, string> }) => actions.setMediaTexts({ productId, mediaId, ...given, expectedVersion: (await read(productId)).media.version })
  const entries = (productId: string, action: string) => db.activityLog.findMany({ where: { entityType: 'PRODUCT', entityId: productId, action } })

  const everyAction = (id: string): [string, () => Promise<CopyResult<unknown>>][] => [
    ['getProductEditor', () => actions.getProductEditor(id)],
    ['saveProductCopy', () => actions.saveProductCopy({ productId: id, locale: 'en', fields: fields(), expectedVersion: 0 })],
    ['submitCopyForReview', () => actions.submitCopyForReview({ productId: id, locale: 'en', expectedVersion: 1 })],
    ['approveCopy', () => actions.approveCopy({ productId: id, locale: 'en', expectedVersion: 1 })],
    ['unlockProductCopyForImport', () => actions.unlockProductCopyForImport({ productId: id, locale: 'en', expectedVersion: 1 })],
    ['publishProductAction', () => actions.publishProductAction(id, {})],
    ['getPublicationPlan', () => actions.getPublicationPlan([id])],
    ['returnCopyToDraft', () => actions.returnCopyToDraft({ productId: id, locale: 'en', expectedVersion: 1 })],
    ['confirmTranslationChecked', () => actions.confirmTranslationChecked({ productId: id, locale: 'de', expectedVersion: 1, sourceHash: null })],
    ['setProductHidden', () => actions.setProductHidden(id, true)],
    ['setDiscontinuedRule', () => actions.setDiscontinuedRule({ productId: id, rule: 'keep' })],
    ['takeLanguageOffPublication', () => actions.takeLanguageOffPublication({ productId: id, locale: 'de', expected: '' })],
    ['getTakeOffPlan', () => actions.getTakeOffPlan({ productId: id, locale: 'de' })],
    ['deleteProductMedia', () => actions.deleteProductMedia(id, 'x')],
    ['setMediaTexts', () => actions.setMediaTexts({ productId: id, mediaId: 'x', alt: { en: 'x' }, expectedVersion: 0 })],
  ]

  await t.test('every action is not found while product_editor_enabled is off', async () => {
    const id = await product('off')
    await set('product_editor_enabled', 'false')
    for (const [name, call] of everyAction(id)) assert.equal(refused(await call(), 'not_found').message, 'Not found.', name)
    assert.equal(await db.productCopy.count({ where: { productId: id } }), 0)
    assert.equal((await db.product.findUniqueOrThrow({ where: { id } })).hiddenByPersonAt, null)
  })

  await t.test('every action needs inventory.edit', async () => {
    const id = await product('perm')
    for (const role of [null, 'FINANCE', 'READONLY', 'SUPPLIER'] as (Role | null)[]) {
      state.role = role
      for (const [name, call] of everyAction(id)) await assert.rejects(call, /Forbidden/, `${role} ${name}`)
    }
  })

  await t.test('getProductEditor returns four copies, creating none, with what a screen needs', async () => {
    const id = await product('empty')
    await masters(['content'])
    const view = await read(id)
    assert.deepEqual(view.copies, { en: null, de: null, fr: null, es: null })
    assert.equal(await db.productCopy.count({ where: { productId: id } }), 0)
    assert.equal(view.publication, null)
    assert.equal(view.changesWaiting, null)
    assert.deepEqual(view.notShown.map((each) => each.code), ['never_published'])
    assert.deepEqual(view.notMastered, PRODUCT_MASTER_GROUPS.filter((group) => group !== 'content'))
    assert.ok(view.readOnly.en.fields.includes('slug') && !view.readOnly.en.fields.includes('name'))
    assert.match(view.readOnly.en.note ?? '', /content but not of seo/)
    assert.ok(view.readOnly.de.fields.includes('name'))
    assert.deepEqual(view.readOnly.de.groups.includes('translations'), true)
    refused(await actions.getProductEditor('nothing'), 'not_found')
  })

  await t.test('saveProductCopy passes the version, returns conflict on a stale one, and records field names only', async () => {
    const id = await product('save')
    const first = ok(await save(id, 'en', { name: 'Secretive name' }))
    assert.equal(first.version, 1)
    refused(await actions.saveProductCopy({ productId: id, locale: 'en', fields: fields({ slug: slug(`${id}-en`) }), expectedVersion: 0 }), 'conflict')
    const [entry] = await entries(id, 'copy_saved')
    assert.ok((entry!.metadata as { fields: string[] }).fields.includes('name'))
    assert.deepEqual([(entry!.metadata as { version: number }).version, (entry!.metadata as { locale: string }).locale, entry!.userId], [1, 'en', state.userId])
    assert.ok(!JSON.stringify(entry).includes('Secretive'))
  })

  await t.test('a field whose group the IMS does not master is refused naming the group; content without seo is said', async () => {
    const id = await product('groups')
    await masters(['content'])
    const start = refused(await save(id, 'en', {}), 'not_master')
    assert.match(start.message, /group seo/)
    assert.match(start.message, /content but not of seo/)
    assert.match(start.message, /no new one/)
    await masters(PRODUCT_MASTER_GROUPS)
    ok(await save(id, 'en', {}))
    await masters(['content'])
    const moved = refused(await save(id, 'en', { slug: slug('other') }), 'not_master')
    assert.ok(/slug/.test(moved.message) && /group seo/.test(moved.message) && !/no new one/.test(moved.message), moved.message)
    ok(await save(id, 'en', { name: 'Renamed' }))
    assert.match(refused(await save(id, 'de', {}), 'not_master').message, /group translations/)
  })

  await t.test('approveCopy stores the English text the approver saw and refuses when it changed meanwhile', async () => {
    const id = await product('approve')
    ok(await save(id, 'en', {}))
    ok(await save(id, 'de', { name: 'Eine Düse' }))
    const seen = await english(id)
    ok(await save(id, 'en', { name: 'Another nozzle' }))
    const at = await version(id, 'de')
    assert.match(refused(await actions.approveCopy({ productId: id, locale: 'de', expectedVersion: at, sourceHash: seen }), 'conflict').message, /English text has changed/)
    refused(await actions.approveCopy({ productId: id, locale: 'de', expectedVersion: at }), 'conflict')
    const done = ok(await approve(id, 'de'))
    assert.deepEqual([done.state, done.stale, done.sourceHash], ['APPROVED', false, await english(id)])
    assert.deepEqual(done.warnings, [])
    assert.equal((await entries(id, 'copy_approved')).length, 1)
  })

  await t.test('approveCopy is refused with invalid, listing them, while a blocking check fails; warnings do not stop it', async () => {
    const id = await product('checks')
    ok(await save(id, 'en', {}))
    const args = { productId: id, locale: 'en' as const, expectedVersion: 1, userId: state.userId }
    const block = { code: 'title_missing' as const, severity: 'block' as const, detail: 'no title' }
    const warn = { code: 'alt_missing' as const, severity: 'warn' as const, detail: 'no alt' }
    const no = refused(await editor.approveProductCopy(args, { checkSeo: async () => [block, warn] }), 'invalid')
    assert.match(no.message, /title_missing: no title/)
    assert.deepEqual(no.findings, [block, warn])
    assert.equal(await version(id), 1)
    assert.deepEqual(ok(await editor.approveProductCopy(args, { checkSeo: async () => [warn] })).warnings, [warn])
  })

  await t.test('a stale translation shows which fields of the English text changed since it was made', async () => {
    const id = await product('stale')
    ok(await save(id, 'en', {}))
    ok(await save(id, 'de', { name: 'Eine Düse' }))
    assert.deepEqual((await read(id)).copies.de!.changedSourceFields, [])
    ok(await save(id, 'en', { name: 'Another nozzle' }))
    ok(await save(id, 'en', { name: 'Another nozzle', description: '<p>Longer</p>' }, { description: 'For search' }))
    const view = await read(id)
    assert.equal(view.copies.de!.stale, true)
    assert.deepEqual(view.copies.de!.changedSourceFields!.sort(), ['description', 'name', 'seo.description'])
    // Made from an English text the IMS never held beside the translation: not known.
    ok(await actions.saveProductCopy({ productId: id, locale: 'de', fields: fields({ slug: slug(`${id}-de`), name: 'Neu' }), expectedVersion: await version(id, 'de'), sourceHash: 'a'.repeat(64) }))
    const unknown = (await read(id)).copies.de!
    assert.deepEqual([unknown.stale, unknown.changedSourceFields], [true, null])
  })

  await t.test('publishProductAction writes an activity entry with the version and no product text', async () => {
    const id = await approved('act', { name: 'Secretive name' })
    assert.deepEqual(ok(await publishNow(id)), [{ productId: id, version: 1, changed: true }])
    assert.deepEqual(ok(await publishNow(id)), [{ productId: id, version: 1, changed: false }])
    const logged = await entries(id, 'published')
    assert.equal(logged.length, 1)
    assert.deepEqual(logged[0]!.metadata, { version: 1 })
    assert.ok(!JSON.stringify(logged).includes('Secretive'))
  })

  await t.test('R281: a publication freezes the texts and order of pictures and downloads; a later change waits until published', async () => {
    const id = await approved('media')
    const [a, b, file] = [await picture(id, 'image', 1), await picture(id, 'image', 2), await picture(id, 'download', 1)]
    ok(await texts(id, a, { alt: { en: 'Front', de: 'Vorne' } }))
    ok(await texts(id, file, { title: { en: 'Manual' } }))
    ok(await publishNow(id))
    const expected = [{ id: a, kind: 'image', alt: { en: 'Front', de: 'Vorne' } }, { id: b, kind: 'image', alt: {} }, { id: file, kind: 'download', title: { en: 'Manual' } }]
    const frozen = async () => (await publish.latestPublication(id))!.media.map((each) => (each.kind === 'image' ? { id: each.id, kind: each.kind, alt: each.alt } : { id: each.id, kind: each.kind, title: each.title }))
    assert.deepEqual(await frozen(), expected)
    assert.equal((await read(id)).changesWaiting, null)
    assert.deepEqual(ok(await texts(id, a, { alt: { en: 'Side' } })).changed, ['alt.en'])
    assert.deepEqual(await frozen(), expected)
    const waiting = (await read(id)).changesWaiting!
    assert.deepEqual([waiting.media, waiting.texts, waiting.taxonomy, waiting.version], [true, [], false, 1])
    assert.equal(ok(await publishNow(id))[0]!.version, 2)
    assert.equal((await read(id)).changesWaiting, null)
  })

  await t.test('J6: texts, taxonomy and visibility changes wait; a draft alone does not', async () => {
    const id = await approved('waits')
    ok(await publishNow(id))
    ok(await save(id, 'en', { slug: slug('waits'), name: 'Renamed' }))
    assert.deepEqual([(await read(id)).changesWaiting!.texts, (await read(id)).changesWaiting!.notApproved], [[], ['en']], 'a draft is not what would be published')
    ok(await approve(id))
    assert.deepEqual((await read(id)).changesWaiting!.texts, ['en'])
    ok(await publishNow(id))
    const tag = await db.productTag.create({ data: { name: `${RUN} tag`, nameNormalized: `${RUN} tag` } })
    await db.productTagLink.create({ data: { productId: id, tagId: tag.id } })
    assert.equal((await read(id)).changesWaiting!.taxonomy, true)
    await db.productTagLink.deleteMany({ where: { tagId: tag.id } })
    await db.productTag.delete({ where: { id: tag.id } })
    await db.product.update({ where: { id }, data: { catalogueVisible: false } })
    assert.equal((await read(id)).changesWaiting!.product, true)
    // A language the shop no longer shows is something waiting too, where the caller says so.
    assert.deepEqual((await publish.publicationDifferences([id], new Map([[id, ['en']]]))).get(id)!.removed, ['en'])
  })

  await t.test('setMediaTexts: a language of a group WooCommerce masters is refused naming it; the same texts change nothing', async () => {
    const id = await product('texts')
    const a = await picture(id)
    await masters(['media'])
    assert.match(refused(await texts(id, a, { alt: { en: 'x', de: 'y' } }), 'not_master').message, /group translations/)
    assert.deepEqual(ok(await texts(id, a, { alt: { en: ' one\nline ' } })).changed, ['alt.en'])
    assert.deepEqual(ok(await texts(id, a, { alt: { en: 'one line' } })).changed, [])
    const [entry] = await entries(id, 'media_texts_changed')
    assert.ok(!JSON.stringify(entry).includes('one line'))
    refused(await actions.setMediaTexts({ productId: id, mediaId: 'nothing', alt: { en: 'x' }, expectedVersion: 0 }), 'not_found')
  })

  await t.test('deleteProductMedia is refused, with the languages named, while it is a share picture; in a copy or on the published page', async () => {
    const id = await approved('del')
    const [a, b] = [await picture(id, 'image', 1), await picture(id, 'image', 2)]
    ok(await save(id, 'en', { slug: slug('del') }, { shareImageMediaId: a }))
    ok(await save(id, 'de', {}, { shareImageMediaId: a }))
    assert.match(refused(await actions.deleteProductMedia(id, a), 'invalid').message, /English, German/)
    ok(await approve(id))
    ok(await publishNow(id))
    ok(await save(id, 'en', { slug: slug('del') }))
    ok(await save(id, 'de', {}))
    assert.match(refused(await actions.deleteProductMedia(id, a), 'invalid').message, /published page in English/)
    await masters([])
    assert.match(refused(await actions.deleteProductMedia(id, b), 'not_master').message, /group media/)
    await masters(PRODUCT_MASTER_GROUPS)
    const before = (await db.product.findUniqueOrThrow({ where: { id } })).mediaVersion
    ok(await actions.deleteProductMedia(id, b))
    assert.equal(await db.productMedia.count({ where: { id: b } }), 0)
    assert.equal((await db.product.findUniqueOrThrow({ where: { id } })).mediaVersion, before + 1)
    refused(await actions.deleteProductMedia(id, b), 'not_found')
  })

  await t.test('R282: hidden by a person is its own field, recorded, and told apart from the other reasons', async () => {
    const id = await approved('hide')
    ok(await publishNow(id))
    assert.equal(await publish.isShownToPublic(id), true)
    const updated = (await db.product.findUniqueOrThrow({ where: { id } })).updatedAt
    assert.deepEqual(ok(await actions.setProductHidden(id, true)), { changed: true })
    assert.deepEqual(ok(await actions.setProductHidden(id, true)), { changed: false })
    const row = await db.product.findUniqueOrThrow({ where: { id } })
    assert.ok(row.hiddenByPersonAt && row.hiddenByPersonId === state.userId)
    assert.equal(row.updatedAt.getTime(), updated.getTime())
    assert.equal(await publish.isShownToPublic(id), false)
    assert.equal(await db.product.count({ where: { id, ...publish.SHOWN_TO_PUBLIC } }), 0)
    const view = await read(id)
    assert.deepEqual(view.notShown.map((each) => each.code), ['hidden_by_person'])
    assert.equal(view.hidden!.byUserId, state.userId)
    assert.equal((await entries(id, 'webshop_hidden')).length, 1)
    await db.product.update({ where: { id }, data: { shopHiddenSince: new Date(), lifecycleStatus: 'ARCHIVED' } })
    assert.deepEqual((await read(id)).notShown.map((each) => each.code), ['archived', 'hidden_by_person', 'withdrawn_by_shop'])
    ok(await actions.setProductHidden(id, false))
    assert.deepEqual((await read(id)).notShown.map((each) => each.code), ['archived', 'withdrawn_by_shop'])
    assert.equal((await entries(id, 'webshop_shown')).length, 1)

    const parent = await approved('parent')
    const child = await approved('child')
    await db.product.update({ where: { id: child }, data: { parentId: parent, type: 'VARIANT' } })
    ok(await publishNow(child))
    ok(await actions.setProductHidden(parent, true))
    assert.equal(await publish.isShownToPublic(child), false)
    assert.deepEqual((await read(child)).notShown.map((each) => each.code), ['parent_not_shown'])
  })

  await t.test('setDiscontinuedRule is a content field, takes a successor, and repeats safely', async () => {
    const [id, other] = [await product('gone'), await product('next')]
    await masters([])
    assert.match(refused(await actions.setDiscontinuedRule({ productId: id, rule: 'redirect', successorProductId: other }), 'not_master').message, /group content/)
    await masters(['content'])
    refused(await actions.setDiscontinuedRule({ productId: id, rule: 'redirect', successorProductId: id }), 'invalid')
    refused(await actions.setDiscontinuedRule({ productId: id, rule: 'redirect', successorProductId: 'nothing' }), 'invalid')
    refused(await actions.setDiscontinuedRule({ productId: id, rule: 'sideways' as 'keep' }), 'invalid')
    assert.deepEqual(ok(await actions.setDiscontinuedRule({ productId: id, rule: 'redirect', successorProductId: other })), { changed: true })
    assert.deepEqual(ok(await actions.setDiscontinuedRule({ productId: id, rule: 'redirect', successorProductId: other })), { changed: false })
    assert.deepEqual((await read(id)).discontinued, { rule: 'redirect', successorProductId: other })
    ok(await actions.setDiscontinuedRule({ productId: id, rule: null, successorProductId: other }))
    assert.deepEqual((await read(id)).discontinued, { rule: null, successorProductId: null })
  })

  await t.test('unlock gives a copy back to the import, only while WooCommerce masters its text', async () => {
    const id = await product('unlock')
    ok(await save(id, 'en', {}))
    const at = { productId: id, locale: 'en' as const, expectedVersion: 1 }
    assert.match(refused(await actions.unlockProductCopyForImport(at), 'not_master').message, /content/)
    await masters([])
    refused(await actions.unlockProductCopyForImport({ ...at, expectedVersion: 7 }), 'conflict')
    const done = ok(await actions.unlockProductCopyForImport(at))
    assert.deepEqual([done.lockedByPerson, done.version], [false, 2])
    assert.equal(ok(await actions.unlockProductCopyForImport(at)).version, 2)
    assert.equal((await entries(id, 'copy_unlocked')).length, 1)
    assert.equal((await read(id)).copies.en!.lock, null)
  })

  await t.test('origin and locks, unknown origin included, and temporary slugs', async () => {
    const id = await product('locks')
    await masters([])
    ok(await service.saveImportedCopy({ productId: id, locale: 'en', fields: fields({ slug: slug('locks') }) }))
    ok(await service.saveImportedCopy({ productId: id, locale: 'de', fields: fields({ slug: slug('locks-de') }), origin: 'person', sourceHash: null }))
    ok(await service.saveImportedCopy({ productId: id, locale: 'fr', fields: fields({ slug: slug('locks-fr') }), origin: 'person', sourceHash: null, originUnknown: true }))
    await db.productCopy.update({ where: { productId_locale: { productId: id, locale: 'de' } }, data: { slug: `moving-c${'a'.repeat(24)}` } })
    const view = await read(id)
    assert.deepEqual([view.copies.en!.lock, view.copies.de!.lock, view.copies.fr!.lock], [null, 'edited_in_shop', 'origin_unknown'])
    assert.equal(view.copies.de!.temporarySlug, true)
    await db.productCopy.delete({ where: { productId_locale: { productId: id, locale: 'de' } } })
  })

  await t.test('R283: two products whose addresses were exchanged are published together, not one at a time', async () => {
    const [a, b] = [await approved('swap-a'), await approved('swap-b')]
    ok(await publishNow([a, b]))
    ok(await save(a, 'en', { slug: slug('third') }))
    ok(await save(b, 'en', { slug: slug('swap-a') }))
    ok(await save(a, 'en', { slug: slug('swap-b') }))
    ok(await approve(a))
    ok(await approve(b))
    const alone = refused(await publishNow(a), 'address_taken')
    assert.deepEqual(alone.address, { holderId: b, sku: `${RUN}-swap-b`, name: `Stock name swap-b`, slug: slug('swap-b'), locale: 'en', shown: true, notShown: [] })
    assert.equal(alone.productId, a)
    assert.deepEqual(ok(await publishNow([b, a, a])).map((each) => [each.version, each.changed]), [[2, true], [2, true]])
    assert.deepEqual([(await publish.latestPublication(a))!.locales.en!.slug, (await publish.latestPublication(b))!.locales.en!.slug], [slug('swap-b'), slug('swap-a')])
  })

  await t.test('R283: all or none; a holder outside the set, hidden, is named with why; two of the set on one address are refused', async () => {
    const holder = await approved('held')
    ok(await publishNow(holder))
    ok(await actions.setProductHidden(holder, true))
    ok(await save(holder, 'en', { slug: slug('held-new') }))
    const [a, b] = [await approved('set-a'), await approved('set-b', { slug: slug('held') })]
    const no = refused(await publishNow([a, b]), 'address_taken')
    assert.deepEqual([no.productId, no.address!.holderId, no.address!.shown, no.address!.notShown.map((each) => each.code)], [b, holder, false, ['hidden_by_person']])
    assert.match(no.message, /a person has hidden it/)
    assert.equal(await db.productPublication.count({ where: { productId: { in: [a, b] } } }), 0)
    // The second takes the address the first still carries in its publication, which is kept because its working copy is not approved.
    const [x, y] = [await approved('pair-x'), await approved('pair-y')]
    ok(await save(x, 'de', { slug: slug('pair-de') }))
    ok(await approve(x, 'de'))
    ok(await publishNow(x))
    ok(await save(x, 'de', { slug: slug('pair-de-new') }))
    ok(await save(y, 'de', { slug: slug('pair-de') }))
    ok(await approve(y, 'de'))
    const both = refused(await publishNow([x, y]), 'address_taken')
    assert.equal(await db.productPublication.count({ where: { productId: y } }), 0, both.message)
    refused(await publishNow([a, 'nothing']), 'not_found')
    refused(await publishNow([]), 'invalid')
    const unapproved = await product('raw')
    assert.equal(refused(await publishNow([a, unapproved]), 'invalid').productId, unapproved)
    assert.equal(await db.productPublication.count({ where: { productId: a } }), 0)
  })

  await t.test('the preview needs a staff session, sends noindex and a policy that allows no script, and is built from sanitised parts', async () => {
    const id = await product('preview')
    ok(await save(id, 'en', { name: 'A <b>"nozzle"</b>', specs: [{ label: '<x>', value: '"y"' }] }))
    const a = await picture(id)
    ok(await texts(id, a, { alt: { en: 'Front "view"' } }))
    await db.productCopy.update({ where: { productId_locale: { productId: id, locale: 'en' } }, data: { description: '<p>fine</p><script>alert(1)</script><img src="javascript:x" onerror="y">' } })
    const get = (locale = 'en', productId = id) => preview.GET(new Request(`http://ims.test/api/preview/product/${productId}?locale=${locale}`), { params: Promise.resolve({ id: productId }) })

    for (const [base, expected] of [['https://media.example.test/shop', /src="https:\/\/media\.example\.test\/shop\/p\//], ['', new RegExp(`src="/api/product-media/${a}\\?width=640"`)]] as const) {
      process.env.PRODUCT_MEDIA_PUBLIC_BASE_URL = base
      const response = await get()
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow')
      const policy = response.headers.get('content-security-policy')!
      assert.match(policy, /default-src 'none'/)
      assert.match(policy, /script-src 'none'/)
      assert.match(response.headers.get('content-type')!, /text\/html/)
      const page = await response.text()
      assert.match(page, expected)
      assert.ok(!/<script|javascript:|onerror|<b>"nozzle|<x>/i.test(page), page)
      assert.ok(page.includes('<p>fine</p>') && page.includes('Front &#34;view&#34;'), page)
    }
    assert.equal((await get('de')).status, 404)
    assert.equal((await get('it')).status, 404)
    assert.equal((await get('en', 'nothing')).status, 404)
    state.role = 'READONLY'
    assert.equal((await get()).status, 403)
    state.role = null
    assert.equal((await get()).status, 401)
    state.role = 'ADMIN'
    await set('product_editor_enabled', 'false')
    assert.equal((await get()).status, 404)
  })

  const shopEditedGerman = async (id: string, name = 'Aus dem Shop') => {
    await masters([])
    ok(await service.saveImportedCopy({ productId: id, locale: 'de', fields: fields({ slug: slug(`${id}-de`), name }), origin: 'person', approve: false, sourceHash: await english(id) }) as CopyResult<unknown>)
    await masters(PRODUCT_MASTER_GROUPS)
  }

  await t.test('I2 (R286): a publication holds each file\'s key, type and size, so a deleted picture leaves the published page as it was', async () => {
    const id = await approved('i2')
    const [a, b, file] = [await picture(id, 'image', 1), await picture(id, 'image', 2), await picture(id, 'download', 1)]
    ok(await publishNow(id))
    const rows = Object.fromEntries((await db.productMedia.findMany({ where: { productId: id } })).map((row) => [row.id, row]))
    const published = (await publish.latestPublication(id))!.media
    assert.deepEqual(published.map((each) => [each.id, each.storageKey, each.mime, each.bytes, each.width, each.height]), [a, b, file].map((each) => [each, rows[each]!.storageKey, rows[each]!.mime, rows[each]!.bytes, rows[each]!.width, rows[each]!.height]))
    ok(await actions.deleteProductMedia(id, a))
    assert.deepEqual((await publish.latestPublication(id))!.media, published)
    assert.equal((await read(id)).changesWaiting!.media, true)
  })

  await t.test('M2 (R284): a language is taken off the publication: its copy becomes a draft and the rest is published; English is refused', async () => {
    const id = await approved('m2')
    ok(await save(id, 'de', {}))
    ok(await approve(id, 'de'))
    ok(await publishNow(id))
    assert.match(refused(await takeOffNow(id, 'en'), 'invalid').message, /hide/i)
    assert.deepEqual(ok(await takeOffNow(id, 'de')), { version: 2, changed: true, also: [] })
    assert.deepEqual(Object.keys((await publish.latestPublication(id))!.locales), ['en'])
    assert.equal((await read(id)).copies.de!.state, 'DRAFT')
    assert.deepEqual(ok(await takeOffNow(id, 'de')), { version: 2, changed: false, also: [] })
    ok(await publishNow(id))
    assert.deepEqual(Object.keys((await publish.latestPublication(id))!.locales), ['en'])
    assert.equal((await entries(id, 'language_unpublished')).length, 1)
    await masters([])
    refused(await takeOffNow(id, 'fr'), 'not_master')
    // Where the publication cannot be made, the copy is left as it was.
    await masters(PRODUCT_MASTER_GROUPS)
    ok(await approve(id, 'de'))
    ok(await publishNow(id))
    ok(await save(id, 'en', { slug: slug('m2'), name: 'Draft again' }))
    refused(await takeOffNow(id, 'de'), 'invalid')
    assert.equal((await read(id)).copies.de!.state, 'APPROVED')
  })

  await t.test('M3: a published language whose copy is a draft again is said to be waiting', async () => {
    const id = await approved('m3')
    ok(await save(id, 'de', {}))
    ok(await approve(id, 'de'))
    ok(await publishNow(id))
    assert.equal((await read(id)).changesWaiting, null)
    ok(await save(id, 'de', { name: 'Anders' }))
    assert.deepEqual((await read(id)).changesWaiting?.notApproved, ['de'])
  })

  await t.test('M4, T5: what the lock says stays true after an approval', async () => {
    const id = await approved('m4')
    await shopEditedGerman(id)
    assert.equal((await read(id)).copies.de!.lock, 'edited_in_shop')
    ok(await approve(id, 'de'))
    assert.deepEqual([(await read(id)).copies.de!.lock, (await read(id)).copies.de!.touchedHere], ['edited_in_shop', true])
    ok(await save(id, 'de', { name: 'Hier geändert' }))
    assert.equal((await read(id)).copies.de!.lock, 'edited_here')
    ok(await approve(id, 'de'))
    assert.equal((await read(id)).copies.de!.lock, 'edited_here')
  })

  await t.test('M5: media texts are saved against the version of the pictures that was read', async () => {
    const id = await product('m5')
    const a = await picture(id)
    const seen = (await read(id)).media.version
    ok(await actions.setMediaTexts({ productId: id, mediaId: a, alt: { en: 'First' }, expectedVersion: seen }))
    refused(await actions.setMediaTexts({ productId: id, mediaId: a, alt: { en: 'Second' }, expectedVersion: seen }), 'conflict')
    // The same again changes nothing and is no conflict.
    assert.deepEqual(ok(await actions.setMediaTexts({ productId: id, mediaId: a, alt: { en: 'First' }, expectedVersion: seen })).changed, [])
    assert.equal((await read(id)).media.items[0]!.alt.en, 'First')
  })

  await t.test('M6: a text that is no text, a title on a picture and an alt text on a download are refused', async () => {
    const id = await product('m6')
    const [a, file] = [await picture(id), await picture(id, 'download')]
    const expectedVersion = (await read(id)).media.version
    for (const [mediaId, texts] of [[a, { alt: { en: null } }], [a, { alt: null }], [a, { alt: { it: 'x' } }], [a, { title: { en: 'x' } }], [file, { alt: { en: 'x' } }], [a, { alt: { en: 5 } }]] as const) {
      refused(await actions.setMediaTexts({ productId: id, mediaId, expectedVersion, ...texts } as never), 'invalid')
    }
    assert.deepEqual((await read(id)).media.items.map((each) => [each.alt, each.title]), [[{}, {}], [{}, {}]])
  })

  await t.test('M8: the preview loads pictures from our own addresses only, and its links go nowhere', async () => {
    const id = await product('m8')
    ok(await save(id, 'en', { description: '<p><a href="https://away.example.test/x">Away</a> <a href="/y">Here</a></p><p><img src="https://track.example.test/x.gif"><img src="/wp-content/uploads/a.jpg" alt="a"></p>' }))
    await picture(id, 'download')
    await set('wc_url', 'https://shop.example.test/')
    process.env.PRODUCT_MEDIA_PUBLIC_BASE_URL = 'https://media.example.test/shop'
    const response = await preview.GET(new Request(`http://ims.test/api/preview/product/${id}`), { params: Promise.resolve({ id }) })
    const policy = response.headers.get('content-security-policy')!
    const images = policy.split(';').map((each) => each.trim()).find((each) => each.startsWith('img-src'))!
    // The shop only under its own content folder (R289): a description cannot make the reader's browser ask the shop for any other address.
    assert.deepEqual(images.split(' ').slice(1).sort(), ["'self'", 'https://media.example.test', 'https://shop.example.test/wp-content/', 'https://www.shop.example.test/wp-content/'])
    assert.match(policy, /sandbox allow-same-origin(;|$)/)
    const page = await response.text()
    assert.ok(!/href=/i.test(page) && page.includes('Away') && page.includes('Here'), page)
    // A picture given as a path is the shop's, not the IMS's.
    assert.ok(page.includes('src="https://shop.example.test/wp-content/uploads/a.jpg"'), page)
    assert.ok(!page.includes('src="/wp-content'), page)
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer')
    // A media address on the shop's host adds its own folder, never the whole host.
    process.env.PRODUCT_MEDIA_PUBLIC_BASE_URL = 'https://shop.example.test/media/public'
    const onShop = await preview.GET(new Request(`http://ims.test/api/preview/product/${id}`), { params: Promise.resolve({ id }) })
    assert.deepEqual(onShop.headers.get('content-security-policy')!.split(';').map((each) => each.trim()).find((each) => each.startsWith('img-src'))!.split(' ').slice(1).sort(),
      ["'self'", 'https://shop.example.test/media/public/', 'https://shop.example.test/wp-content/', 'https://www.shop.example.test/wp-content/'])
    process.env.PRODUCT_MEDIA_PUBLIC_BASE_URL = 'https://media.example.test/shop'
    // An address of the shop that is not a plain host name adds nothing to the policy, and no path is left to load from the IMS.
    await set('wc_url', 'https://x;sandbox/')
    const odd = await preview.GET(new Request(`http://ims.test/api/preview/product/${id}`), { params: Promise.resolve({ id }) })
    assert.deepEqual(odd.headers.get('content-security-policy')!.split(';').map((each) => each.trim()).find((each) => each.startsWith('img-src'))!.split(' ').slice(1), ["'self'", 'https://media.example.test'])
    assert.ok(!(await odd.text()).includes('/wp-content/'))
    await db.setting.deleteMany({ where: { key: 'wc_url' } })
  })

  await t.test('T4, M9: the preview is a route the policy marks as authenticated, the proxy adds nothing to it, and only its header rule allows a frame', async () => {
    const { handleProxy } = await import('../../proxy')
    const { getApiRoutePolicy } = await import('@/lib/security/route-auth-policy')
    const { NextRequest } = await import('next/server')
    assert.equal(getApiRoutePolicy('/api/preview/product/[id]')?.access, 'authenticated')
    // The proxy passes every API path on without a session check: the handler's own refusal is what stops a stranger.
    const passed = await handleProxy(new NextRequest('http://localhost/api/preview/product/abc'), async () => null)
    assert.deepEqual([passed.status, passed.headers.get('content-security-policy')], [200, null])
    state.role = null
    assert.equal((await preview.GET(new Request('http://localhost/api/preview/product/abc'), { params: Promise.resolve({ id: 'abc' }) })).status, 401)
    const config = (await import('../../next.config')).default
    const rules = await config.headers!()
    const frame = (pathname: string) => rules.filter((rule) => pathname.startsWith(rule.source.replace(':path*', ''))).flatMap((rule) => rule.headers).filter((header) => header.key === 'X-Frame-Options').at(-1)?.value
    assert.deepEqual(['/api/preview/product/abc', '/api/preview/email', '/api/preview/document', '/inventory'].map(frame), ['SAMEORIGIN', 'DENY', 'DENY', 'DENY'])
  })

  await t.test('M11: a redirect needs a successor, and two products do not redirect to each other', async () => {
    const [a, b] = [await product('m11a'), await product('m11b')]
    refused(await actions.setDiscontinuedRule({ productId: a, rule: 'redirect' }), 'invalid')
    refused(await actions.setDiscontinuedRule({ productId: a, rule: 'redirect', successorProductId: a }), 'invalid')
    ok(await actions.setDiscontinuedRule({ productId: a, rule: 'redirect', successorProductId: b }))
    assert.match(refused(await actions.setDiscontinuedRule({ productId: b, rule: 'redirect', successorProductId: a }), 'invalid').message, /each other/)
    ok(await actions.setDiscontinuedRule({ productId: b, rule: 'gone', successorProductId: a }))
  })

  await t.test('M12: at most 50 products are published at once', async () => {
    assert.match(refused(await publishNow(Array.from({ length: 51 }, (_, i) => `x${i}`)), 'invalid').message, /50/)
    assert.equal(refused(await publishNow(Array.from({ length: 50 }, (_, i) => `x${i}`)), 'not_found').code, 'not_found')
  })

  await t.test('M14: approving or submitting again writes no second entry', async () => {
    const id = await product('m14')
    ok(await save(id, 'en', {}))
    for (let turn = 0; turn < 2; turn++) ok(await actions.submitCopyForReview({ productId: id, locale: 'en', expectedVersion: await version(id) }))
    for (let turn = 0; turn < 2; turn++) ok(await approve(id))
    assert.deepEqual([(await entries(id, 'copy_submitted')).length, (await entries(id, 'copy_approved')).length], [1, 1])
  })

  await t.test('N1: the migration marks the copies a person had locked as typed here', async () => {
    const id = await approved('n1')
    await db.productCopy.updateMany({ where: { productId: id }, data: { editedHere: false } })
    const sql = await readFile(path.join(process.cwd(), 'prisma/migrations/20270103100000_product_copy_edited_here/migration.sql'), 'utf8')
    const backfill = /UPDATE "product_copies"[^;]*;/.exec(sql)?.[0]
    assert.ok(backfill, 'the migration fills nothing')
    const undo = new Error('undo')
    await assert.rejects(db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(backfill)
      assert.equal((await tx.productCopy.findFirstOrThrow({ where: { productId: id } })).editedHere, true)
      throw undo
    }), (error) => error === undo)
  })

  await t.test('N3: a save that changes nothing changes nothing: state, version and person stay, and no entry is written', async () => {
    const id = await approved('n3')
    ok(await save(id, 'de', {}))
    ok(await approve(id, 'de'))
    const rows = () => db.productCopy.findMany({ where: { productId: id }, orderBy: { locale: 'asc' } })
    const before = await rows()
    const entriesBefore = (await entries(id, 'copy_saved')).length
    ok(await save(id, 'en', { slug: slug('n3') }))
    ok(await save(id, 'de', {}))
    assert.deepEqual(await rows(), before)
    assert.equal((await entries(id, 'copy_saved')).length, entriesBefore)
  })

  await t.test('N4: taking a language off says what else was published with it', async () => {
    const id = await approved('n4')
    for (const locale of ['de', 'fr'] as const) {
      ok(await save(id, locale, {}))
      ok(await approve(id, locale))
    }
    ok(await publishNow(id))
    ok(await save(id, 'fr', { name: 'Une buse' }))
    ok(await approve(id, 'fr'))
    await picture(id)
    assert.deepEqual(ok(await takeOffNow(id, 'de')), { version: 2, changed: true, also: ['texts', 'media'] })
    assert.deepEqual((await entries(id, 'language_unpublished'))[0]!.metadata, { locale: 'de', version: 2, also: ['texts', 'media'] })
  })

  await t.test('the editor names the successor, and says of each file its name, size and width', async () => {
    const successor = await product('named-next')
    const id = await product('named-from')
    ok(await actions.setDiscontinuedRule({ productId: id, rule: 'redirect', successorProductId: successor }))
    await picture(id)
    const screen = await read(id)
    assert.deepEqual(screen.successor, { id: successor, sku: `${RUN}-named-next`, name: 'Stock name named-next' })
    assert.deepEqual(screen.media.items.map(({ name, bytes, width }) => ({ name, bytes, width })), [{ name: 'x_01.png', bytes: 1, width: 800 }])
    // The successor is deleted: the redirect is left without one, which the screen shows as something to put right.
    await db.product.delete({ where: { id: successor } })
    const after = await read(id)
    assert.deepEqual([after.discontinued, after.successor], [{ rule: 'redirect', successorProductId: null }, null])
  })

  await t.test('the product list: not published, published or changes waiting, and the visibility filter', async () => {
    const { shopStatuses } = await import('@/lib/domain/product-master/list-status')
    const { buildProductListWhere } = await import('@/lib/products/list-filter')
    const none = await approved('shop-none')
    const published = await approved('shop-published')
    const waiting = await approved('shop-waiting')
    ok(await publishNow([published, waiting]))
    ok(await save(waiting, 'en', { slug: slug('shop-waiting'), name: 'A better nozzle' }))
    ok(await approve(waiting))
    assert.deepEqual(await shopStatuses([none, published, waiting]), { [none]: 'not_published', [published]: 'published', [waiting]: 'changes_waiting' })
    assert.deepEqual(await shopStatuses([]), {})

    await db.product.update({ where: { id: none }, data: { catalogueVisible: false } })
    ok(await actions.setProductHidden(published, true))
    await db.product.update({ where: { id: waiting }, data: { shopHiddenSince: new Date() } })
    const listed = await approved('shop-listed')
    ok(await publishNow(listed))
    const found = async (shopVisibility: 'listed' | 'unlisted' | 'hidden' | 'withdrawn') =>
      (await db.product.findMany({ where: { AND: [buildProductListWhere({ shopVisibility }), { id: { in: [none, published, waiting, listed] } }] }, select: { id: true } })).map((row) => row.id)
    assert.deepEqual([await found('listed'), await found('unlisted'), await found('hidden'), await found('withdrawn')], [[listed], [none], [published], [waiting]])
  })

  await t.test('the categories of a product with their paths, the primary among them; not found while switched off', async () => {
    const taxonomy = await import('@/app/actions/product-taxonomy')
    const parent = await db.productCategory.create({ data: { name: `Parts ${RUN}`, nameNormalized: `parts ${RUN}` } })
    const child = await db.productCategory.create({ data: { name: 'Nozzles', nameNormalized: `parts ${RUN}>nozzles`, parentId: parent.id } })
    t.after(() => db.productCategory.deleteMany({ where: { id: { in: [child.id, parent.id] } } }))
    const id = await product('cats')
    ok(await taxonomy.setProductCategories(id, [child.id, parent.id], child.id, { categoryIds: [], primaryCategoryId: null }) as CopyResult<unknown>)
    const given = ok(await taxonomy.getProductCategories(id) as CopyResult<{ categories: { id: string; path: string }[]; selected: string[]; primaryId: string | null }>)
    assert.equal(given.categories.find((category) => category.id === child.id)?.path, `Parts ${RUN} > Nozzles`)
    assert.deepEqual([given.selected, given.primaryId], [[child.id, parent.id].sort(), child.id])
    await set('product_editor_enabled', 'false')
    assert.equal((await taxonomy.getProductCategories(id)).ok, false)
  })

  await t.test('I5: an approved or submitted copy can be set back to draft, and then stays out of the next publication', async () => {
    const id = await approved('back')
    ok(await save(id, 'de', {}))
    ok(await approve(id, 'de'))
    const back = ok(await actions.returnCopyToDraft({ productId: id, locale: 'de', expectedVersion: await version(id, 'de') }))
    assert.equal(back.state, 'DRAFT')
    assert.equal((await entries(id, 'copy_returned_to_draft')).length, 1)
    // Again: nothing changes, and no entry.
    ok(await actions.returnCopyToDraft({ productId: id, locale: 'de', expectedVersion: back.version }))
    assert.equal((await entries(id, 'copy_returned_to_draft')).length, 1)
    refused(await actions.returnCopyToDraft({ productId: id, locale: 'de', expectedVersion: back.version - 1 }), 'conflict')
    ok(await publishNow(id))
    assert.deepEqual((await read(id)).publication!.languages, ['en'])
    ok(await actions.submitCopyForReview({ productId: id, locale: 'de', expectedVersion: back.version }))
    assert.equal(ok(await actions.returnCopyToDraft({ productId: id, locale: 'de', expectedVersion: await version(id, 'de') })).state, 'DRAFT')
  })

  await t.test('I6: what would go out is read per language, and only that is published', async () => {
    const id = await approved('plan')
    ok(await save(id, 'de', {}))
    ok(await approve(id, 'de'))
    ok(await save(id, 'fr', {}))
    const first = ok(await actions.getPublicationPlan([id]))[0]!
    assert.deepEqual([first.sku, first.first, first.changed], [`${RUN}-plan`, true, true])
    assert.deepEqual(first.languages, [{ locale: 'en', what: 'new' }, { locale: 'de', what: 'new' }])
    assert.deepEqual(first.stayOut, [{ locale: 'fr', why: 'not_approved' }, { locale: 'es', why: 'no_text' }])
    // A change between the reading and the publishing is refused, and nothing is written.
    ok(await save(id, 'de', { name: 'Eine andere' }))
    ok(await approve(id, 'de'))
    const refusal = refused(await actions.publishProductAction([id], { [id]: first.token }), 'conflict')
    assert.match(refusal.message, /changed since/)
    assert.equal(await db.productPublication.count({ where: { productId: id } }), 0)
    refused(await actions.publishProductAction([id], {}), 'conflict')
    ok(await publishNow(id))
    ok(await save(id, 'en', { slug: slug('plan-moved') }))
    ok(await approve(id))
    ok(await save(id, 'de', { name: 'Noch eine' }))
    await picture(id)
    const second = ok(await actions.getPublicationPlan([id]))[0]!
    assert.deepEqual(second.languages, [{ locale: 'en', what: 'address' }, { locale: 'de', what: 'kept' }])
    assert.deepEqual([second.first, second.media, second.taxonomy, second.product], [false, true, false, false])
  })

  await t.test('N2 (R298): a language is taken off only as its dialog showed it', async () => {
    const id = await approved('takeoff')
    ok(await save(id, 'de', {}))
    ok(await approve(id, 'de'))
    ok(await publishNow(id))
    const plan = ok(await actions.getTakeOffPlan({ productId: id, locale: 'de' }))
    assert.equal(plan.waiting, null)
    ok(await save(id, 'en', { slug: slug('takeoff'), name: 'Changed behind the dialog' }))
    ok(await approve(id))
    const refusal = refused(await actions.takeLanguageOffPublication({ productId: id, locale: 'de', expected: plan.token }), 'conflict')
    assert.match(refusal.message, /changed since/)
    assert.equal(await db.productPublication.count({ where: { productId: id } }), 1)
    assert.equal((await read(id)).copies.de!.state, 'APPROVED')
    refused(await actions.takeLanguageOffPublication({ productId: id, locale: 'de', expected: '' }), 'conflict')
    const again = ok(await actions.getTakeOffPlan({ productId: id, locale: 'de' }))
    assert.deepEqual(again.waiting!.texts, ['en'])
    assert.deepEqual(ok(await actions.takeLanguageOffPublication({ productId: id, locale: 'de', expected: again.token })), { version: 2, changed: true, also: ['texts'] })
  })

  await t.test('I7: only the person who says so takes the out-of-date mark off without a new English basis', async () => {
    const id = await approved('checked')
    ok(await save(id, 'de', {}))
    const before = (await read(id)).copies.de!
    ok(await save(id, 'en', { slug: slug('checked'), name: 'A changed nozzle' }))
    // A save of the translation that keeps the recorded basis keeps the mark.
    ok(await actions.saveProductCopy({ productId: id, locale: 'de', fields: fields({ slug: before.slug, name: 'Mit Komma,' }), expectedVersion: await version(id, 'de'), sourceHash: before.sourceHash }))
    assert.equal((await read(id)).copies.de!.stale, true)
    refused(await actions.confirmTranslationChecked({ productId: id, locale: 'de', expectedVersion: await version(id, 'de'), sourceHash: before.sourceHash }), 'conflict')
    const stateBefore = (await read(id)).copies.de!
    const checked = ok(await actions.confirmTranslationChecked({ productId: id, locale: 'de', expectedVersion: stateBefore.version, sourceHash: stateBefore.currentSourceHash }))
    assert.deepEqual([checked.stale, checked.state, checked.name], [false, stateBefore.state, 'Mit Komma,'])
    assert.equal((await entries(id, 'copy_checked')).length, 1)
    refused(await actions.confirmTranslationChecked({ productId: id, locale: 'en', expectedVersion: await version(id), sourceHash: await english(id) }), 'invalid')
  })

  await t.test('M8: categories changed by somebody else since they were read are not overwritten', async () => {
    const taxonomy = await import('@/app/actions/product-taxonomy')
    const make = (name: string) => db.productCategory.create({ data: { name: `${name} ${RUN}`, nameNormalized: `${name} ${RUN}`.toLowerCase() } })
    const [one, two, three] = [await make('One'), await make('Two'), await make('Three')]
    t.after(() => db.productCategory.deleteMany({ where: { id: { in: [one.id, two.id, three.id] } } }))
    const id = await product('m8cats')
    const loaded = { categoryIds: [] as string[], primaryCategoryId: null }
    ok(await taxonomy.setProductCategories(id, [one.id], one.id, loaded) as CopyResult<unknown>)
    const late = await taxonomy.setProductCategories(id, [two.id], two.id, loaded)
    assert.equal(late.ok ? 'ok' : late.code, 'conflict')
    assert.equal((await db.product.findUniqueOrThrow({ where: { id } })).categoryId, one.id)
    ok(await taxonomy.setProductCategories(id, [one.id, three.id], one.id, { categoryIds: [one.id], primaryCategoryId: one.id }) as CopyResult<unknown>)
  })

  await t.test('M15: each label of the visibility filter is true of what it lists', async () => {
    const { buildProductListWhere } = await import('@/lib/products/list-filter')
    const parent = await approved('m15parent')
    const child = await product('m15child', { parentId: parent, type: 'VARIANT' })
    const never = await product('m15never')
    const archived = await approved('m15archived')
    const listed = await approved('m15listed')
    ok(await save(child, 'en', { slug: slug('m15child') }))
    ok(await approve(child))
    ok(await publishNow(parent))
    ok(await publishNow(child))
    ok(await publishNow(archived))
    ok(await publishNow(listed))
    await db.product.update({ where: { id: archived }, data: { lifecycleStatus: 'ARCHIVED' } })
    const found = async (shopVisibility: 'listed' | 'hidden' | 'withdrawn') =>
      (await db.product.findMany({ where: { AND: [buildProductListWhere({ shopVisibility, type: 'ALL' }), { id: { in: [parent, child, never, archived, listed] } }] }, select: { id: true } })).map((row) => row.id).sort()
    ok(await actions.setProductHidden(parent, true))
    assert.deepEqual(await found('listed'), [listed])
    assert.deepEqual(await found('hidden'), [parent, child].sort())
    ok(await actions.setProductHidden(parent, false))
    await db.product.update({ where: { id: parent }, data: { shopHiddenSince: new Date() } })
    assert.deepEqual(await found('withdrawn'), [parent, child].sort())
    // A search keeps narrowing the result beside the filter.
    assert.equal(await db.product.count({ where: buildProductListWhere({ shopVisibility: 'listed', search: 'no-such-thing-at-all' }) }), 0)
  })
})
