import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

import type { CopyFields } from '@/lib/domain/product-master/copy/types'

/**
 * PUBLISH AND SAVE ARE SERIALISED ON THE PRODUCT ROW. Without the lock, publishes that start together each read "no publication yet" and all try to insert the same version, and two saves
 * that carry the same version both pass the check. Gated behind RUN_DB_CONCURRENCY_TESTS=1.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'

const fields = (slug: string, name: string): CopyFields => ({
  name, slug, shortDescription: null, description: '<p>Text</p>', specs: [],
  seo: { titleOverride: null, description: null, shareImageMediaId: null, noindex: false, canonicalOverride: null, focusKeyphrase: null },
})

test('publish and save under concurrency', { skip: !RUN }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  const { fieldsOf, saveCopyDraft, setCopyState, sourceHashOf } = await import('@/lib/domain/product-master/copy/service')
  const { publishProduct, publishProducts } = await import('@/lib/domain/product-master/copy/publish')
  const tag = `publish-${process.pid}-${randomUUID().slice(0, 8)}`.toLowerCase()
  const productIds: string[] = []
  const SETTING = 'product_master_groups'
  const previous = await db.setting.findUnique({ where: { key: SETTING } })
  const value = '{"content":"ims","seo":"ims","translations":"ims"}'
  await db.setting.upsert({ where: { key: SETTING }, create: { key: SETTING, value }, update: { value } })
  t.after(async () => {
    await db.product.deleteMany({ where: { id: { in: productIds } } })
    await db.setting.deleteMany({ where: { key: SETTING } })
    if (previous) await db.setting.create({ data: { key: previous.key, value: previous.value } })
  })
  // Five connections open before the race, so that the five transactions really start together.
  const warm = () => Promise.all(Array.from({ length: 5 }, () => db.$queryRaw`SELECT pg_sleep(0.05)::text`))

  const approved = async (round: number) => {
    const { id } = await db.product.create({ data: { sku: `${tag}-${round}`, name: 'Stock name' }, select: { id: true } })
    productIds.push(id)
    const saved = await saveCopyDraft({ productId: id, locale: 'en', fields: fields(`${tag}-${round}`, 'Published'), expectedVersion: 0, userId: 'u' })
    assert.equal(saved.ok, true)
    assert.equal((await setCopyState({ productId: id, locale: 'en', to: 'APPROVED', expectedVersion: 1, userId: 'u' })).ok, true)
    return id
  }

  await t.test('two publishes at once give one new version', async () => {
    for (let round = 0; round < 10; round++) {
      const productId = await approved(round)
      await warm()
      const results = await Promise.all(Array.from({ length: 5 }, () => publishProduct({ productId, userId: 'u', now: new Date() })))
      assert.deepEqual(results.map((result) => (result.ok ? result.value.version : result.code)), [1, 1, 1, 1, 1], `round ${round}`)
      assert.equal(results.filter((result) => result.ok && result.value.changed).length, 1, `round ${round}`)
      assert.equal(await db.productPublication.count({ where: { productId } }), 1, `round ${round}`)
    }
  })

  await t.test('two publishes and a save at once: only the approved text is ever published, and at most once', async () => {
    for (let round = 50; round < 60; round++) {
      const productId = await approved(round)
      await warm()
      const publish = () => publishProduct({ productId, userId: 'u', now: new Date() })
      const [first, saved, second] = await Promise.all([publish(), saveCopyDraft({ productId, locale: 'en', fields: fields(`${tag}-${round}`, 'Changed'), expectedVersion: 2, userId: 'u' }), publish()])
      assert.equal(saved.ok, true, `round ${round}`)
      // A publish after the save finds a draft and is refused; one before it publishes what was approved.
      const published = [first, second].filter((result) => result.ok)
      for (const result of [first, second]) if (!result.ok) assert.equal(result.code, 'invalid', `round ${round}`)
      assert.equal(published.filter((result) => result.ok && result.value.changed).length, published.length > 0 ? 1 : 0, `round ${round}`)
      const rows = await db.productPublication.findMany({ where: { productId } })
      assert.deepEqual(rows.map((row) => (row.snapshot as { locales: { en: { name: string } } }).locales.en.name), published.length > 0 ? ['Published'] : [], `round ${round}`)
    }
  })

  await t.test('a joint publish against single ones: exchanged addresses change over together, and no order of locks deadlocks', async () => {
    for (let round = 60; round < 70; round++) {
      const [a, b] = [await approved(round), await approved(round + 100)]
      const [slugA, slugB] = [`${tag}-${round}`, `${tag}-${round + 100}`]
      assert.equal((await publishProducts({ productIds: [a, b], userId: 'u', now: new Date() })).ok, true)
      const move = async (productId: string, slug: string, expectedVersion: number) => assert.equal((await saveCopyDraft({ productId, locale: 'en', fields: fields(slug, 'Exchanged'), expectedVersion, userId: 'u' })).ok, true)
      await move(a, `${slugA}-between`, 2)
      await move(b, slugA, 2)
      await move(a, slugB, 3)
      assert.equal((await setCopyState({ productId: a, locale: 'en', to: 'APPROVED', expectedVersion: 4, userId: 'u' })).ok, true)
      assert.equal((await setCopyState({ productId: b, locale: 'en', to: 'APPROVED', expectedVersion: 3, userId: 'u' })).ok, true)
      await warm()
      const [joint, reversed, singleA, singleB] = await Promise.all([
        publishProducts({ productIds: [a, b], userId: 'u', now: new Date() }),
        publishProducts({ productIds: [b, a], userId: 'u', now: new Date() }),
        publishProduct({ productId: a, userId: 'u', now: new Date() }),
        publishProduct({ productId: b, userId: 'u', now: new Date() }),
      ])
      assert.deepEqual([joint.ok, reversed.ok], [true, true], `round ${round}`)
      // Alone, before the joint one: the address is still the other's. After it: nothing is new.
      for (const single of [singleA, singleB]) assert.ok(single.ok ? !single.value.changed : single.code === 'address_taken', `round ${round}`)
      for (const [productId, slug] of [[a, slugB], [b, slugA]] as const) {
        const rows = await db.productPublication.findMany({ where: { productId }, orderBy: { version: 'asc' } })
        assert.equal(rows.length, 2, `round ${round}`)
        assert.equal((rows[1]!.snapshot as { locales: { en: { slug: string } } }).locales.en.slug, slug, `round ${round}`)
      }
    }
  })

  await t.test('two saves that carry the same version: one wins, the other is conflict', async () => {
    for (let round = 10; round < 20; round++) {
      const productId = await approved(round)
      await warm()
      const results = await Promise.all(['first', 'second', 'third'].map((name) => saveCopyDraft({ productId, locale: 'en', fields: fields(`${tag}-${round}`, name), expectedVersion: 2, userId: 'u' })))
      assert.deepEqual(results.map((result) => (result.ok ? 'ok' : result.code)).sort(), ['conflict', 'conflict', 'ok'], `round ${round}`)
      assert.equal((await db.productCopy.findFirstOrThrow({ where: { productId } })).version, 3, `round ${round}`)
    }
  })

  await t.test('English and a translation saved at once: the translation, made from the old text, ends marked stale', async () => {
    for (let round = 20; round < 30; round++) {
      const productId = await approved(round)
      const old = sourceHashOf(fieldsOf(await db.productCopy.findFirstOrThrow({ where: { productId } })))
      await warm()
      const [english, german] = await Promise.all([
        saveCopyDraft({ productId, locale: 'en', fields: fields(`${tag}-${round}`, 'Changed'), expectedVersion: 2, userId: 'u' }),
        saveCopyDraft({ productId, locale: 'de', fields: fields(`${tag}-${round}-de`, 'Deutsch'), expectedVersion: 0, userId: 'u', sourceHash: old }),
      ])
      assert.deepEqual([english.ok, german.ok], [true, true], `round ${round}`)
      assert.equal((await db.productCopy.findUniqueOrThrow({ where: { productId_locale: { productId, locale: 'de' } } })).stale, true, `round ${round}`)
    }
  })

  await t.test('a slug another product takes between the check and the write is slug_taken', async () => {
    const holder = await approved(40)
    const { id: productId } = await db.product.create({ data: { sku: `${tag}-taken`, name: 'Stock name' }, select: { id: true } })
    productIds.push(productId)
    const slug = `${tag}-wanted`
    let save: ReturnType<typeof saveCopyDraft> | undefined
    await db.$transaction(async (tx) => {
      // Not committed yet, so the save below finds the slug free and then waits on the unique index.
      await tx.productCopy.update({ where: { productId_locale: { productId: holder, locale: 'en' } }, data: { slug } })
      save = saveCopyDraft({ productId, locale: 'en', fields: fields(slug, 'Second'), expectedVersion: 0, userId: 'u' })
      for (let tries = 0; ; tries++) {
        const [{ waiting }] = await db.$queryRaw<{ waiting: number }[]>`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
        if (waiting > 0) break
        assert.ok(tries < 200, 'the save never waited')
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    }, { timeout: 20_000 })
    const result = await save!
    assert.equal(result.ok ? 'ok' : result.code, 'slug_taken')
    assert.equal(await db.productCopy.count({ where: { productId } }), 0)
  })

  await t.test('the import\'s slug exchange, deleting, reordering and alt texts against publishes: no deadlock, nothing lost', async () => {
    const { moveSlugs } = await import('@/lib/domain/product-master/import/apply')
    const { deleteProductMedia, reorderMedia, setMediaTexts } = await import('@/lib/domain/product-master/media/store')
    // The shop masters the texts and addresses, the IMS the pictures.
    await db.setting.update({ where: { key: SETTING }, data: { value: '{"media":"ims","taxonomy":"ims"}' } })
    const user = await db.user.create({ data: { email: `${tag}@example.test`, name: 'Racer', passwordHash: 'x' }, select: { id: true } })
    try {
      for (let round = 200; round < 210; round++) {
        await db.setting.update({ where: { key: SETTING }, data: { value } })
        const [a, b] = [await approved(round), await approved(round + 100)]
        await db.setting.update({ where: { key: SETTING }, data: { value: '{"media":"ims","taxonomy":"ims"}' } })
        const [slugA, slugB] = [`${tag}-${round}`, `${tag}-${round + 100}`]
        // As the import left them: not typed here, so their slugs may move.
        await db.productCopy.updateMany({ where: { productId: { in: [a, b] } }, data: { editedHere: false, lockedByPerson: false, updatedById: null, origin: 'imported' } })
        const picture = async (productId: string, position: number) => (await db.productMedia.create({ data: { productId, kind: 'image', position, storageKey: `p/${productId}/${randomUUID()}/x_01.png`, bytesSha256: randomUUID(), mime: 'image/png', bytes: 1 }, select: { id: true } })).id
        const [a1, a2, b1, b2] = [await picture(a, 1), await picture(a, 2), await picture(b, 1), await picture(b, 2)]
        assert.equal((await publishProducts({ productIds: [a, b], userId: 'u', now: new Date() })).ok, true)
        const move = (productId: string, from: string, to: string) => ({ productId, locale: 'en' as const, from, to, subject: productId })
        const item = (productId: string, slug: string) => ({ productId, englishSkipped: false, copies: [{ locale: 'en' as const, fields: fields(slug, 'Moved'), origin: 'imported' as const, sourceCurrent: false, approve: true, unknownOrigin: false }] })
        const items = new Map([[a, item(a, slugB)], [b, item(b, slugA)]]) as unknown as Parameters<typeof moveSlugs>[1]
        const seen = (await db.product.findUniqueOrThrow({ where: { id: b }, select: { mediaVersion: true } })).mediaVersion
        await warm()
        const [moved, joint, single, gone, order, texts] = await Promise.all([
          moveSlugs([move(a, slugA, slugB), move(b, slugB, slugA)], items),
          publishProducts({ productIds: [b, a], userId: 'u', now: new Date() }),
          publishProduct({ productId: a, userId: 'u', now: new Date() }),
          deleteProductMedia(a, a1, user.id),
          reorderMedia(b, [b2, b1], seen, user.id),
          setMediaTexts({ productId: a, mediaId: a2, alt: { en: `Alt ${round}` }, userId: user.id, expectedVersion: (await db.product.findUniqueOrThrow({ where: { id: a }, select: { mediaVersion: true } })).mediaVersion }),
        ])
        assert.deepEqual([moved.ok, joint.ok, gone.ok, order.ok], [true, true, true, true], `round ${round}`)
        assert.ok(single.ok || single.code === 'address_taken', `round ${round}`)
        // The delete may have come first and raised the version the alt text was to be saved against.
        assert.ok(texts.ok || texts.code === 'conflict', `round ${round}`)
        assert.equal((await publishProducts({ productIds: [a, b], userId: 'u', now: new Date() })).ok, true, `round ${round}`)
        for (const [productId, slug, pictures] of [[a, slugB, [a2]], [b, slugA, [b2, b1]]] as const) {
          const rows = await db.productPublication.findMany({ where: { productId }, orderBy: { version: 'asc' } })
          assert.deepEqual(rows.map((row) => row.version), rows.map((_, i) => i + 1), `round ${round}`)
          const last = rows.at(-1)!.snapshot as { locales: { en: { slug: string } }; media: { id: string; alt: { en?: string } }[] }
          assert.equal(last.locales.en.slug, slug, `round ${round}`)
          assert.deepEqual(last.media.map((each) => each.id), pictures, `round ${round}`)
          if (productId === a && texts.ok) assert.equal(last.media[0]!.alt.en, `Alt ${round}`, `round ${round}`)
        }
      }
    } finally {
      await db.setting.update({ where: { key: SETTING }, data: { value } })
      await db.activityLog.deleteMany({ where: { userId: user.id } })
      await db.user.delete({ where: { id: user.id } })
    }
  })
})
