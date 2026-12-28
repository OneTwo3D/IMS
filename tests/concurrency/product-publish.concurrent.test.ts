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
  const { publishProduct } = await import('@/lib/domain/product-master/copy/publish')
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
})
