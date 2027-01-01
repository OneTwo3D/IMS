import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

import type { CopyFields } from '@/lib/domain/product-master/copy/types'
import { PRODUCT_MASTER_GROUPS, type ProductMasterGroup } from '@/lib/domain/product-master/groups'
import type { TranslateClient, TranslateRequest } from '@/lib/domain/product-master/translate/client'
import type { ReviewRow } from '@/lib/domain/product-master/translate/review'
import type { Role } from '@/lib/permissions'

/**
 * THE TRANSLATION REVIEW SCREEN'S ACTIONS against a real database with a replaced session and a fake service: rights, both switches, WooCommerce as master, the lock, a moved version, moved
 * English, findings, two people at once. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
// GitHub sets no key for the database tiers, and the shop's settings are stored encrypted.
process.env.SETTINGS_ENCRYPTION_KEY ||= 'a'.repeat(64)
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/product-translate-review-actions.test.ts would have been skipped')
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

const state: { role: Role | null; userId: string; calls: TranslateRequest[]; gate: Promise<void> | null } = { role: 'ADMIN', userId: '', calls: [], gate: null }

const fields = (over: Partial<CopyFields> = {}): CopyFields => ({
  name: 'Brass fitting', slug: 'brass-fitting', shortDescription: null, description: '<p>A long text about the part</p>', specs: [],
  seo: { titleOverride: null, description: null, shareImageMediaId: null, noindex: false, canonicalOverride: null, focusKeyphrase: null },
  ...over,
})

/** "DE " in front of every text, behind the tags it begins with. */
const client = (change: (text: string) => string = (text) => text.replace(/^(?:⟦\d+⟧)*/u, (start) => `${start}DE `)): TranslateClient => async (request) => {
  state.calls.push(request)
  await state.gate
  return { segments: request.segments.map(({ id, text }) => ({ id, text: change(text) })), inputTokens: 100, outputTokens: 50 }
}

type Result = { ok: true; value: unknown } | { ok: false; code: string; message: string }
const ok = <R extends Result>(result: R) => {
  assert.equal(result.ok, true, result.ok ? '' : `${result.code}: ${result.message}`)
  return (result as Extract<R, { ok: true }>).value as Extract<R, { ok: true }>['value']
}
const refused = (result: Result, code: string) => {
  assert.equal(result.ok, false, 'expected a refusal')
  const failure = result as Extract<Result, { ok: false }>
  assert.equal(failure.code, code, failure.message)
  assert.ok(failure.message.length > 5, 'a sentence')
  return failure
}

test('the translation review actions', { skip }, async (t) => {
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
    },
  })
  mock.module('next/cache', { namedExports: { revalidatePath: () => {}, unstable_cache: (f: unknown) => f, revalidateTag: () => {} } })
  const real = await import('@/lib/domain/product-master/translate/client')
  let answer = client()
  const clientArgs: { timeoutMs?: number }[] = []
  mock.module('@/lib/domain/product-master/translate/client', { namedExports: { ...real, createTranslateClient: (given: { timeoutMs?: number }) => (clientArgs.push(given), (request: TranslateRequest) => answer(request)) } })
  const { db } = await import('@/lib/db')
  const settings = await import('@/lib/settings-store')
  const { saveCopyDraft, setCopyState, saveImportedCopy } = await import('@/lib/domain/product-master/copy/service')
  const { draftTranslation } = await import('@/lib/domain/product-master/translate/draft')
  const actions = await import('@/app/actions/product-translations')
  const editorActions = await import('@/app/actions/product-master')
  const { getProductEditor, saveProductCopyForReview } = await import('@/lib/domain/product-master/editor')
  const { PRODUCT_TRANSLATE_COPY_LOCK_NAMESPACE } = await import('@/lib/db/advisory-locks')

  const RUN = `rv-${process.pid}-${randomUUID().slice(0, 8)}`.toLowerCase()
  state.userId = (await db.user.create({ data: { email: `${RUN}@example.test`, name: 'Reviewer', passwordHash: 'x' }, select: { id: true } })).id
  const productIds: string[] = []
  const keys = [...Object.keys(SETTINGS), 'product_master_groups']
  const previous = await db.setting.findMany({ where: { key: { in: keys } } })
  const set = async (key: string, value: string) => {
    const stored = settings.serializeSettingValue(key, value)
    await db.setting.upsert({ where: { key }, create: { key, value: stored }, update: { value: stored } })
  }
  const masters = (groups: readonly ProductMasterGroup[]) => set('product_master_groups', JSON.stringify(Object.fromEntries(groups.map((group) => [group, 'ims']))))
  const forget = () => db.$executeRaw`DELETE FROM "translation_memory_entries"`
  const days = () => [new Date().toISOString().slice(0, 10)]
  const spent = days()
  t.after(async () => {
    await db.product.deleteMany({ where: { id: { in: productIds } } })
    await db.user.deleteMany({ where: { id: state.userId } })
    await db.setting.deleteMany({ where: { key: { in: keys } } })
    for (const row of previous) await db.setting.create({ data: { key: row.key, value: row.value } })
    await forget()
    await db.productTranslationSpend.deleteMany({ where: { day: { in: [...spent, ...days()] } } })
  })
  t.beforeEach(async () => {
    state.role = 'ADMIN'
    state.calls = []
    state.gate = null
    answer = client()
    for (const [key, value] of Object.entries(SETTINGS)) await set(key, value)
    await masters(PRODUCT_MASTER_GROUPS)
    await forget()
    await db.productTranslationSpend.deleteMany({ where: { day: { in: days() } } })
  })

  let count = 0
  /** A product with an approved English copy and a German machine draft in review. */
  const product = async (english: Partial<CopyFields> = {}, change?: (text: string) => string): Promise<string> => {
    count += 1
    const id = (await db.product.create({ data: { sku: `${RUN}-${count}`, name: `Stock name ${count}` }, select: { id: true } })).id
    productIds.push(id)
    const saved = await saveCopyDraft({ productId: id, locale: 'en', fields: fields({ slug: `${RUN}-${count}`, ...english }), expectedVersion: 0, userId: 'u1' })
    assert.ok(saved.ok)
    assert.ok((await setCopyState({ productId: id, locale: 'en', to: 'APPROVED', expectedVersion: 1, userId: 'u1' })).ok)
    const drafted = await draftTranslation({ productId: id, locale: 'de', client: client(change) })
    assert.ok(drafted.ok, JSON.stringify(drafted))
    state.calls = []
    return id
  }
  const copy = (productId: string, locale = 'de') => db.productCopy.findUniqueOrThrow({ where: { productId_locale: { productId, locale } } })
  const read = async (productId: string) => ok(await actions.getTranslationReview({ productId, locale: 'de' }))
  /** What the screen holds of the copy: its version and the English it shows beside it. */
  const ref = async (productId: string) => {
    const view = (await read(productId)).editor.copies.de!
    return { productId, locale: 'de' as const, expectedVersion: view.version, sourceHash: view.currentSourceHash, fields: { name: view.name, slug: view.slug, shortDescription: view.shortDescription, description: view.description, specs: view.specs, seo: view.seo } }
  }
  const moveEnglish = async (productId: string) => {
    const english = await copy(productId, 'en')
    assert.ok((await saveCopyDraft({ productId, locale: 'en', fields: fields({ slug: english.slug, name: 'Bronze fitting' }), expectedVersion: english.version, userId: 'u1' })).ok)
  }
  const entries = (productId: string) => db.activityLog.findMany({ where: { entityId: productId, userId: state.userId }, orderBy: { createdAt: 'asc' } })
  const all = async (productId: string) => {
    const on = await ref(productId).catch(() => ({ productId, locale: 'de' as const, expectedVersion: 1, sourceHash: null, fields: fields() }))
    return [
      () => actions.listTranslationReviews({}),
      () => actions.getTranslationReview({ productId, locale: 'de' }),
      () => actions.approveTranslation(on),
      () => actions.saveTranslation(on),
      () => actions.sendTranslationBack(on),
      () => actions.draftTranslationAgain(on),
    ]
  }

  await t.test('without inventory.edit every action is refused, and with either switch off every one answers not found', async () => {
    const id = await product()
    const calls = await all(id)
    const before = await copy(id)
    state.role = 'VIEWER' as Role
    for (const call of calls) await assert.rejects(call, /Forbidden/)
    state.role = 'ADMIN'
    for (const key of ['product_editor_enabled', 'product_translation_enabled']) {
      await set(key, 'false')
      for (const call of calls) refused(await call(), 'not_found')
      await set(key, 'true')
    }
    assert.deepEqual(await copy(id), before)
    assert.equal(state.calls.length, 0)
    assert.equal((await entries(id)).length, 0)
  })

  await t.test('English is no language of this screen', async () => {
    const id = await product()
    const on = { ...(await ref(id)), locale: 'en' as never }
    for (const result of [await actions.approveTranslation(on), await actions.saveTranslation(on), await actions.sendTranslationBack(on), await actions.draftTranslationAgain(on)]) refused(result, 'invalid')
  })

  /** This test's rows of every page of the list. */
  const ofMine = async (input: { locale?: string; view?: string }) => {
    const found: ReviewRow[] = []
    for (let page = 1; ; page++) {
      const list = ok(await actions.listTranslationReviews({ ...input, page }))
      found.push(...list.rows.filter((row) => productIds.includes(row.productId)))
      if (page >= list.pages) return found
    }
  }
  const media = (productId: string, alt: string) => db.productMedia.create({
    data: { productId, kind: 'image', storageKey: `p/${productId}/t/${randomUUID()}_01.png`, bytesSha256: randomUUID(), mime: 'image/png', bytes: 1, alt: { en: alt } }, select: { id: true },
  }).then((row) => row.id)
  const altOf = async (id: string) => (await db.productMedia.findUniqueOrThrow({ where: { id }, select: { alt: true } })).alt as Record<string, string>
  /** A drafted product with one picture whose text is proposed and one whose draft is refused (an added address). */
  const withPictures = async () => {
    count += 1
    const id = (await db.product.create({ data: { sku: `${RUN}-${count}`, name: `Stock name ${count}` }, select: { id: true } })).id
    productIds.push(id)
    assert.ok((await saveCopyDraft({ productId: id, locale: 'en', fields: fields({ slug: `${RUN}-${count}` }), expectedVersion: 0, userId: 'u1' })).ok)
    assert.ok((await setCopyState({ productId: id, locale: 'en', to: 'APPROVED', expectedVersion: 1, userId: 'u1' })).ok)
    const proposed = await media(id, 'The fitting from above')
    const bad = await media(id, 'The fitting from below')
    const drafted = await draftTranslation({ productId: id, locale: 'de', client: client((text) => (text.includes('below') ? `${text} evil.com` : `DE ${text}`)) })
    assert.ok(drafted.ok, JSON.stringify(drafted))
    state.calls = []
    return { id, proposed, bad }
  }
  const mediaFindings = async (id: string) => ((await copy(id)).findings as { mediaId?: string }[] | null ?? []).filter((finding) => finding.mediaId).length

  await t.test('the findings of picture texts live as long as their proposal, and never refuse a person’s own text', async () => {
    const { id, proposed, bad } = await withPictures()
    const review = await read(id)
    assert.deepEqual(review.proposals.map((each) => each.mediaId), [proposed])
    assert.deepEqual(review.refused.map((each) => each.mediaId), [bad])
    assert.equal(await mediaFindings(id), 1)
    const on = await ref(id)
    ok(await actions.approveTranslation({ ...on, acceptFindings: true, mediaTexts: review.proposals.map(({ mediaId, field, text }) => ({ mediaId, field, text: `${text}!` })) }))
    assert.equal((await altOf(proposed)).de, 'DE The fitting from above!')
    assert.equal((await altOf(bad)).de, undefined)
    assert.equal((await copy(id)).mediaTexts, null)
    assert.equal(await mediaFindings(id), 0, 'the proposals are gone, and so are their findings')
    // Later somebody edits the text and approves it in the editor: no tick is asked for.
    const stored = await ref(id)
    ok(await actions.saveTranslation({ ...stored, fields: { ...stored.fields, name: 'Von Hand' } }))
    ok(await editorActions.approveCopy(await ref(id)))
  })

  await t.test('a person’s write keeps only the findings whose proposal is still on the copy, and an approval in the editor leaves the proposals', async () => {
    const { id, proposed } = await withPictures()
    // A proposal with a finding of its own, beside the one that was refused.
    const findings = (await copy(id)).findings as object[]
    await db.productCopy.update({ where: { productId_locale: { productId: id, locale: 'de' } }, data: { findings: [...findings, { field: 'alt', mediaId: proposed, code: 'length_ratio', detail: 'kept' }] } })
    assert.equal(await mediaFindings(id), 2)
    const on = await ref(id)
    ok(await actions.saveTranslation({ ...on, fields: { ...on.fields, name: 'Von Hand' } }))
    assert.deepEqual(((await copy(id)).findings as { mediaId?: string }[]).map((finding) => finding.mediaId), [proposed])
    // The person's text is approved in the editor although a finding of a proposal stands; the proposals stay.
    ok(await editorActions.approveCopy(await ref(id)))
    assert.equal(((await copy(id)).mediaTexts as unknown[]).length, 1)
    assert.equal((await altOf(proposed)).de, undefined)
    const read = await getProductEditor(id)
    assert.ok(read.ok)
    assert.equal(read.value.copies.de!.proposedTexts, 1)
    assert.equal(read.value.copies.en!.proposedTexts, 0)
  })

  await t.test('with translation switched off the editor approves a draft with findings', async () => {
    const id = await product({}, (text) => `${text} evil.com`)
    const on = await ref(id)
    await set('product_translation_enabled', 'false')
    ok(await editorActions.approveCopy(on))
  })

  await t.test('save and sending to review are one step: where the second fails nothing is saved', async () => {
    const id = await product()
    const on = await ref(id)
    const before = await copy(id)
    const args = { ...on, fields: { ...on.fields, name: 'Verloren' }, userId: state.userId }
    const refusedSubmit = await saveProductCopyForReview(args, { submit: async () => ({ ok: false, code: 'conflict', message: 'Moved on.' }) })
    refused(refusedSubmit, 'conflict')
    await assert.rejects(saveProductCopyForReview(args, { submit: async () => { throw new Error('gone') } }), /gone/)
    assert.deepEqual(await copy(id), before)
    assert.equal((await entries(id)).length, 0)
  })

  await t.test('a save that changes nothing: a sent-back draft goes to review, an approved text stays approved', async () => {
    const id = await product()
    ok(await actions.sendTranslationBack(await ref(id)))
    assert.equal(ok(await actions.saveTranslation(await ref(id))).state, 'IN_REVIEW')
    ok(await actions.approveTranslation(await ref(id)))
    assert.equal(ok(await actions.saveTranslation(await ref(id))).state, 'APPROVED')
    assert.equal((await copy(id)).state, 'APPROVED')
  })

  await t.test('the list: products of one name by SKU, no product the webshop does not show, and when the copy last changed', async () => {
    const name = `${RUN} Twin`
    const first = await product({ name })
    const second = await product({ name })
    const archived = await product({ name })
    await db.product.update({ where: { id: archived }, data: { lifecycleStatus: 'ARCHIVED' } })
    const rows = (await ofMine({})).filter((row) => row.name === name)
    assert.deepEqual(rows.map((row) => row.productId), [first, second].sort((a, b) => rows.find((row) => row.productId === a)!.sku.localeCompare(rows.find((row) => row.productId === b)!.sku)))
    assert.deepEqual(rows.map((row) => row.sku), rows.map((row) => row.sku).sort((a, b) => a.localeCompare(b)))
    assert.equal(rows.find((row) => row.productId === first)!.changedAt, (await copy(first)).updatedAt.toISOString())
  })

  await t.test('draft again is refused for a product the webshop does not show, before any call', async () => {
    const id = await product()
    const on = await ref(id)
    await db.product.update({ where: { id }, data: { lifecycleStatus: 'ARCHIVED' } })
    assert.match(refused(await actions.draftTranslationAgain(on), 'not_found').message, /Archived or Component/)
    assert.equal(state.calls.length, 0)
  })

  await t.test('draft again: one call may take 120 s, and no call starts with less than 90 s of the 240 s left', async () => {
    const id = await product()
    const on = await ref(id)
    const real = Date.now
    let passed = 0
    const clock = mock.method(Date, 'now', () => real() + passed)
    try {
      // The first answer adds an address, so the part is asked again: 160 s later, when less than 90 s are left.
      answer = async (request) => {
        passed = 160_000
        return client((text) => `${text} evil.com`)(request)
      }
      refused(await actions.draftTranslationAgain(on), 'stopped')
    } finally {
      clock.mock.restore()
    }
    assert.equal(state.calls.length, 1)
    assert.equal(clientArgs.at(-1)!.timeoutMs, 120_000)
    assert.ok(state.calls[0]!.timeoutMs! <= 240_000)
  })

  await t.test('at most two drafts at once are made by hand', async () => {
    const refs = []
    for (let n = 0; n < 3; n++) refs.push(await ref(await product()))
    let release = () => {}
    state.gate = new Promise((resolve) => { release = resolve })
    const running = [actions.draftTranslationAgain(refs[0]!), actions.draftTranslationAgain(refs[1]!)]
    while (state.calls.length < 2) await new Promise((resolve) => setTimeout(resolve, 10))
    // Let go on a timer as well: where the third is let through it waits for the same answer.
    const timer = setTimeout(release, 5000)
    const third = await actions.draftTranslationAgain(refs[2]!)
    clearTimeout(timer)
    release()
    assert.match(refused(third, 'busy').message, /Two drafts/)
    for (const result of await Promise.all(running)) ok(result)
    assert.equal(state.calls.length, 2)
    ok(await actions.draftTranslationAgain(refs[2]!))
  })

  await t.test('a draft whose hold on the copy is lost makes no further call', async () => {
    const id = await product()
    const on = await ref(id)
    const before = await copy(id)
    answer = async (request) => {
      await db.$executeRaw`SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND classid = ${PRODUCT_TRANSLATE_COPY_LOCK_NAMESPACE}::bigint::oid AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`
      await new Promise((resolve) => setTimeout(resolve, 500))
      return client((text) => `${text} evil.com`)(request)
    }
    refused(await actions.draftTranslationAgain(on), 'stopped')
    assert.equal(state.calls.length, 1)
    assert.deepEqual(await copy(id), before)
  })

  const approveWith = async (id: string) => {
    const review = await read(id)
    return ok(await actions.approveTranslation({ ...(await ref(id)), acceptFindings: true, mediaTexts: review.proposals.map(({ mediaId, field, text }) => ({ mediaId, field, text })) }))
  }
  const germanAlt = (mediaId: string) => db.productMedia.update({ where: { id: mediaId }, data: { alt: { en: 'The fitting from above', de: 'Von oben' } } })

  await t.test('an approval names the proposed texts it did not write', async () => {
    const clean = await withPictures()
    assert.deepEqual((await approveWith(clean.id)).skippedMediaTexts, [])
    const { id, proposed } = await withPictures()
    const review = await read(id)
    const on = await ref(id)
    // Between the reading and the approval the picture got a German text elsewhere.
    await germanAlt(proposed)
    const done = ok(await actions.approveTranslation({ ...on, acceptFindings: true, mediaTexts: review.proposals.map(({ mediaId, field, text }) => ({ mediaId, field, text })) }))
    assert.deepEqual(done.skippedMediaTexts, [{ mediaId: proposed, field: 'alt' }])
    assert.equal((await altOf(proposed)).de, 'Von oben')
  })

  await t.test('only proposals an approval would write are counted, and one that no longer applies is said to be so', async () => {
    const { id, proposed, bad } = await withPictures()
    const counted = async () => {
      const editor = await getProductEditor(id)
      assert.ok(editor.ok)
      return editor.value.copies.de!.proposedTexts
    }
    const findings = (await copy(id)).findings as object[]
    await db.productCopy.update({ where: { productId_locale: { productId: id, locale: 'de' } }, data: { findings: [...findings, { field: 'alt', mediaId: proposed, code: 'length_ratio', detail: 'kept' }] } })
    assert.equal(await counted(), 1)
    await masters(PRODUCT_MASTER_GROUPS.filter((group) => group !== 'translations'))
    assert.equal(await counted(), 0)
    await masters(PRODUCT_MASTER_GROUPS)
    await germanAlt(proposed)
    assert.equal(await counted(), 0)
    assert.deepEqual((await read(id)).refused.map((each) => [each.mediaId, each.stale]).sort(), [[bad, false], [proposed, true]].sort())
  })

  await t.test('a save says whether anything was saved', async () => {
    const id = await product()
    const on = await ref(id)
    assert.equal(ok(await actions.saveTranslation(on)).unchanged, true)
    assert.equal((await copy(id)).origin, 'machine')
    assert.equal(ok(await actions.saveTranslation({ ...(await ref(id)), fields: { ...on.fields, name: 'Von Hand' } })).unchanged, false)
  })

  await t.test('a save inside a transaction reads who masters translations through that transaction', async () => {
    const id = await product()
    const on = await ref(id)
    let saved: Awaited<ReturnType<typeof saveCopyDraft>> | undefined
    await assert.rejects(db.$transaction(async (tx) => {
      const value = settings.serializeSettingValue('product_master_groups', JSON.stringify(Object.fromEntries(PRODUCT_MASTER_GROUPS.map((group) => [group, group === 'translations' ? 'woo' : 'ims']))))
      await tx.setting.update({ where: { key: 'product_master_groups' }, data: { value } })
      saved = await saveCopyDraft({ productId: id, locale: 'de', fields: { ...on.fields, name: 'Von Hand' }, expectedVersion: on.expectedVersion, sourceHash: on.sourceHash, userId: 'u1', tx })
      throw new Error('roll back')
    }), /roll back/)
    assert.equal(saved?.ok === false && saved.code, 'not_master', JSON.stringify(saved))
  })

  await t.test('the list: in review, by English name then SKU, by language, no translated text, with the number of findings', async () => {
    const b = await product({ name: `${RUN} Bravo` })
    const a = await product({ name: `${RUN} Alpha` }, (text) => `${text} evil.com`)
    const rows = (await ofMine({})).filter((row) => row.name.startsWith(RUN))
    assert.deepEqual(rows.map((row) => row.productId).filter((id) => id === a || id === b), [a, b])
    assert.equal(rows.find((row) => row.productId === b)!.findings, 0)
    assert.ok(rows.find((row) => row.productId === a)!.findings > 0)
    assert.ok(!JSON.stringify(rows).includes('DE '))
    assert.equal((await ofMine({ locale: 'fr' })).length, 0)
    assert.ok((await ofMine({ locale: 'de' })).some((row) => row.productId === a))
    assert.ok(!(await ofMine({ view: 'sent_back' })).some((row) => row.productId === a))
  })

  await t.test('approve: the version and the English that were shown, once; nothing is published', async () => {
    const id = await product()
    const on = await ref(id)
    ok(await actions.approveTranslation(on))
    const stored = await copy(id)
    assert.equal(stored.state, 'APPROVED')
    assert.equal(stored.approvedById, state.userId)
    assert.equal(stored.lockedByPerson, false)
    assert.equal(await db.productPublication.count({ where: { productId: id } }), 0)
    refused(await actions.approveTranslation(on), 'conflict')
    assert.deepEqual((await entries(id)).map((entry) => entry.action), ['copy_approved'])
    assert.ok(!JSON.stringify(await entries(id)).includes('DE '))
  })

  await t.test('approve is refused where the copy or the English has moved', async () => {
    const id = await product()
    const on = await ref(id)
    refused(await actions.approveTranslation({ ...on, expectedVersion: on.expectedVersion + 1 }), 'conflict')
    await moveEnglish(id)
    refused(await actions.approveTranslation(on), 'conflict')
    assert.equal((await copy(id)).state, 'IN_REVIEW')
    // With the English that is on the screen now it goes through.
    ok(await actions.approveTranslation(await ref(id)))
  })

  await t.test('open findings need the reviewer to accept them, here and in the editor', async () => {
    const id = await product({}, (text) => `${text} evil.com`)
    const on = await ref(id)
    assert.ok(((await copy(id)).findings as unknown[]).length > 0)
    refused(await actions.approveTranslation(on), 'findings_open')
    refused(await editorActions.approveCopy(on), 'findings_open')
    assert.equal((await copy(id)).state, 'IN_REVIEW')
    ok(await actions.approveTranslation({ ...on, acceptFindings: true }))
    assert.equal((await copy(id)).state, 'APPROVED')
  })

  await t.test('an edit is saved as a person’s own, stays in review, and an approval keeps the lock', async () => {
    const id = await product({}, (text) => `${text} evil.com`)
    const on = await ref(id)
    const saved = ok(await actions.saveTranslation({ ...on, fields: { ...on.fields, name: 'Messingteil' } }))
    assert.equal(saved.state, 'IN_REVIEW')
    assert.equal(saved.lockedByPerson, true)
    assert.equal(saved.origin, 'person')
    assert.deepEqual(saved.findings, [])
    refused(await actions.saveTranslation({ ...on, fields: { ...on.fields, name: 'Zweiter' } }), 'conflict')
    ok(await actions.approveTranslation(await ref(id)))
    const stored = await copy(id)
    assert.deepEqual([stored.name, stored.lockedByPerson, stored.state], ['Messingteil', true, 'APPROVED'])
    const names = (await entries(id)).map((entry) => entry.action)
    assert.deepEqual(names, ['copy_saved', 'copy_submitted', 'copy_approved'])
    assert.ok(!JSON.stringify(await entries(id)).includes('Messingteil'))
    assert.match((await read(id)).held!, /person/i)
    refused(await actions.draftTranslationAgain(await ref(id)), 'locked')
    assert.equal(state.calls.length, 0)
  })

  await t.test('send back: a draft again, listed as sent back, and "draft again" replaces its text', async () => {
    const id = await product()
    const on = await ref(id)
    ok(await actions.sendTranslationBack(on))
    assert.equal((await copy(id)).state, 'DRAFT')
    // A repeat does nothing more.
    refused(await actions.sendTranslationBack(on), 'conflict')
    assert.equal((await entries(id)).length, 1)
    const list = ok(await actions.listTranslationReviews({ view: 'sent_back' }))
    assert.ok((await ofMine({ view: 'sent_back' })).some((row) => row.productId === id), 'this product is in the list of the sent back')
    answer = client((text) => text.replace(/^(?:⟦\d+⟧)*/u, (start) => `${start}NEU `))
    ok(await actions.draftTranslationAgain(await ref(id)))
    const stored = await copy(id)
    assert.deepEqual([stored.state, stored.origin, stored.updatedById, stored.sentBackSourceHash], ['IN_REVIEW', 'machine', null, null])
    assert.match(stored.name, /^NEU /)
    assert.equal((await entries(id)).at(-1)!.action, 'copy_drafted_again')
  })

  await t.test('draft again: past the memory, within a deadline, from the same budget', async () => {
    const id = await product()
    ok(await actions.draftTranslationAgain(await ref(id)))
    assert.ok(state.calls.length > 0)
    for (const call of state.calls) assert.ok(call.timeoutMs! > 90_000 && call.timeoutMs! <= 240_000, String(call.timeoutMs))
    assert.ok((await db.productTranslationSpend.findFirstOrThrow({ where: { day: { in: days() } } })).calls > 0)
    await set('product_translation_daily_budget_usd', '0')
    const before = await copy(id)
    refused(await actions.draftTranslationAgain(await ref(id)), 'budget_spent')
    await set('product_translation_daily_budget_usd', '100')
    await set('product_translation_model', '')
    refused(await actions.draftTranslationAgain(await ref(id)), 'not_configured')
    await set('product_translation_model', 'test-model')
    answer = async () => { throw new real.TranslateFailure('unknown') }
    refused(await actions.draftTranslationAgain(await ref(id)), 'model_error')
    assert.deepEqual(await copy(id), before)
  })

  await t.test('draft again over a version that has moved makes no call', async () => {
    const id = await product()
    const on = await ref(id)
    refused(await actions.draftTranslationAgain({ ...on, expectedVersion: on.expectedVersion - 1 }), 'conflict')
    assert.equal(state.calls.length, 0)
  })

  await t.test('two people at once: one draft, one call', async () => {
    const id = await product()
    const on = await ref(id)
    let release = () => {}
    state.gate = new Promise((resolve) => { release = resolve })
    const first = actions.draftTranslationAgain(on)
    while (state.calls.length === 0) await new Promise((resolve) => setTimeout(resolve, 10))
    const second = await actions.draftTranslationAgain(on)
    release()
    refused(second, 'busy')
    ok(await first)
    assert.equal(state.calls.length, 1)
    // The second click after the first has finished is over a version that is gone.
    refused(await actions.draftTranslationAgain(on), 'conflict')
    assert.equal(state.calls.length, 1)
  })

  await t.test('two people at once: one approves, one sends back, one of the two stands', async () => {
    const id = await product()
    const on = await ref(id)
    const results = await Promise.all([actions.approveTranslation(on), actions.sendTranslationBack(on)])
    assert.equal(results.filter((result) => result.ok).length, 1)
    refused(results.find((result) => !result.ok)!, 'conflict')
    assert.equal((await entries(id)).length, 1)
  })

  await t.test('while WooCommerce masters translations: no edit and no draft; the imported copy is held', async () => {
    const id = await product()
    const on = await ref(id)
    await masters(PRODUCT_MASTER_GROUPS.filter((group) => group !== 'translations'))
    refused(await actions.saveTranslation({ ...on, fields: { ...on.fields, name: 'Anders' } }), 'not_master')
    refused(await actions.draftTranslationAgain(on), 'not_master')
    assert.equal(state.calls.length, 0)
    const imported = await saveImportedCopy({ productId: id, locale: 'de', fields: { ...on.fields, name: 'Aus dem Shop' }, sourceHash: on.sourceHash, origin: 'imported' })
    assert.ok(imported.ok, JSON.stringify(imported))
    assert.match((await read(id)).held!, /not drafted by the machine/)
  })

  await t.test('one copy reads with what is published of the language and why no draft replaces it', async () => {
    const id = await product()
    const review = await read(id)
    assert.equal(review.published, null)
    assert.equal(review.held, null)
    assert.equal(review.editor.copies.en!.name, 'Brass fitting')
    refused(await actions.getTranslationReview({ productId: id, locale: 'fr' }), 'not_found')
    refused(await actions.getTranslationReview({ productId: 'nothing', locale: 'de' }), 'not_found')
  })
})
