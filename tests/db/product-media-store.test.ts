import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { config } from 'dotenv'
import sharp from 'sharp'

import { PDF, PLACE, SVG, ZIP, giantPng, located, noise, plain } from '@/tests/support/product-media-fixtures'

/**
 * THE MEDIA STORE against a real database and real files (lib/domain/product-master/media/). GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/product-media-store.test.ts would have been skipped')
}

async function setup() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('@/lib/db')
  const store = await import('@/lib/domain/product-master/media/store')
  const service = await import('@/lib/domain/product-master/copy/service')
  const publish = await import('@/lib/domain/product-master/copy/publish')
  return { db, ...store, ...service, ...publish }
}

async function files(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => [])
  return entries.filter((entry) => entry.isFile()).map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name))).sort()
}

test('product media store', { skip }, async (t) => {
  const { db, storeMedia, reorderMedia, listProductMedia, missingAlt, MAX_IMAGE_BYTES, MAX_DOWNLOAD_BYTES, saveCopyDraft, setCopyState, publishProduct, latestPublication } = await setup()
  const RUN = `media-${process.pid}-${randomUUID().slice(0, 8)}`.toLowerCase()
  const productIds: string[] = []
  const SETTING = 'product_master_groups'
  const previous = await db.setting.findUnique({ where: { key: SETTING } })
  const root = await mkdtemp(path.join(tmpdir(), 'media-store-'))
  const env = { ...process.env }
  const masters = async (value: Record<string, string>) => {
    await db.setting.upsert({ where: { key: SETTING }, create: { key: SETTING, value: JSON.stringify(value) }, update: { value: JSON.stringify(value) } })
  }
  t.beforeEach(async () => {
    process.env.PRODUCT_MEDIA_STORAGE_DIR = root
    delete process.env.FILE_SCAN_MODE
    delete process.env.FILE_SCAN_COMMAND_ARGV
    await masters({ content: 'ims', media: 'ims', seo: 'ims' })
  })
  t.after(async () => {
    process.env = env
    await db.product.deleteMany({ where: { id: { in: productIds } } })
    await db.setting.deleteMany({ where: { key: SETTING } })
    if (previous) await db.setting.create({ data: { key: previous.key, value: previous.value } })
    await rm(root, { recursive: true, force: true })
  })

  const product = async (suffix: string, name = 'A nozzle'): Promise<string> => {
    const created = await db.product.create({ data: { sku: `${RUN}-${suffix}`, name }, select: { id: true } })
    productIds.push(created.id)
    return created.id
  }
  const store = (productId: string, bytes: Buffer, kind: 'image' | 'download' = 'image', mime = 'application/octet-stream', originalName = 'x') =>
    storeMedia({ productId, kind, bytes, mime, originalName, userId: null })
  const stored = async (productId: string, bytes: Buffer, kind: 'image' | 'download' = 'image') => {
    const result = await store(productId, bytes, kind)
    assert.equal(result.ok, true, JSON.stringify(result))
    return { ...(result as Extract<typeof result, { ok: true }>), row: await db.productMedia.findUniqueOrThrow({ where: { id: (result as { mediaId: string }).mediaId } }) }
  }
  const onDisk = (storageKey: string) => path.join(root, storageKey)
  const staging = async () => (await readdir(root)).filter((name) => name !== 'p')

  await t.test('the same bytes stored twice for one product give one row; for two products, two rows that share no file', async () => {
    const bytes = await plain().jpeg().toBuffer()
    const [one, two] = [await product('dedup-1'), await product('dedup-2')]
    const first = await stored(one, bytes)
    const again = await stored(one, bytes)
    const other = await stored(two, bytes)
    assert.deepEqual([first.deduplicated, again.deduplicated, other.deduplicated, again.mediaId], [false, true, false, first.mediaId])
    assert.equal(await db.productMedia.count({ where: { productId: one } }), 1)
    assert.notEqual(path.dirname(first.row.storageKey), path.dirname(other.row.storageKey))
    assert.equal(first.row.bytesSha256, createHash('sha256').update(bytes).digest('hex'))
    assert.deepEqual(await staging(), [])
  })

  await t.test('the row and the files: name, type, size, dimensions, derivatives beside the original', async () => {
    const id = await product('files', 'Düse 0,4 mm')
    const bytes = await noise(700, 500).png().toBuffer()
    const { row } = await stored(id, bytes)
    assert.match(row.storageKey, new RegExp(`^p/${id}/[0-9a-f-]{36}/duse-0-4-mm_01\\.png$`))
    assert.deepEqual([row.kind, row.mime, row.width, row.height, row.position, row.bytes], ['image', 'image/png', 700, 500, 1, (await stat(onDisk(row.storageKey))).size])
    assert.deepEqual((await readdir(path.dirname(onDisk(row.storageKey)))).sort(), [
      'duse-0-4-mm_01-160.jpg', 'duse-0-4-mm_01-160.webp', 'duse-0-4-mm_01-320.jpg', 'duse-0-4-mm_01-320.webp', 'duse-0-4-mm_01-640.jpg', 'duse-0-4-mm_01-640.webp', 'duse-0-4-mm_01.png',
    ])
    // The public copy is served by another process.
    assert.equal((await stat(onDisk(row.storageKey))).mode & 0o777, 0o644)
    assert.equal((await stat(path.dirname(onDisk(row.storageKey)))).mode & 0o777, 0o755)
    const second = await stored(id, await plain().png().toBuffer())
    assert.match(second.row.storageKey, /duse-0-4-mm_02\.png$/)
    assert.equal(second.row.position, 2)
  })

  await t.test('the name follows the English slug where there is one', async () => {
    const id = await product('slug')
    await saveCopyDraft({ productId: id, locale: 'en', expectedVersion: 0, userId: 'staff', fields: { name: 'N', slug: `${RUN}-slug`, shortDescription: null, description: null, specs: [], seo: { titleOverride: null, description: null, shareImageMediaId: null, noindex: false, canonicalOverride: null, focusKeyphrase: null } } })
    assert.ok((await stored(id, await plain().png().toBuffer())).row.storageKey.endsWith(`/${RUN}-slug_01.png`))
  })

  await t.test('pictures PNG, JPEG, WebP, AVIF and GIF are accepted, PDF and ZIP are downloads, SVG is refused, and the name and declared type are not believed', async () => {
    const id = await product('types')
    for (const format of ['png', 'jpeg', 'webp', 'avif', 'gif'] as const) {
      const result = await store(id, await plain()[format]().toBuffer(), 'image', 'text/html', 'evil.svg')
      assert.equal(result.ok, true, format)
      const row = await db.productMedia.findUniqueOrThrow({ where: { id: (result as { mediaId: string }).mediaId } })
      assert.equal(row.mime, `image/${format}`)
    }
    for (const [bytes, mime] of [[PDF, 'application/pdf'], [ZIP, 'application/zip']] as const) {
      const { row } = await stored(id, bytes, 'download')
      assert.deepEqual([row.mime, row.width, row.height, await readFile(onDisk(row.storageKey))], [mime, null, null, bytes])
    }
    assert.deepEqual(await store(id, SVG, 'image', 'image/png', 'a.png'), { ok: false, code: 'bad_type' })
    assert.deepEqual(await store(id, SVG, 'download'), { ok: false, code: 'bad_type' })
    assert.deepEqual(await store(id, PDF, 'image', 'image/jpeg', 'a.jpg'), { ok: false, code: 'bad_type' })
    assert.deepEqual(await store(id, await plain().png().toBuffer(), 'download'), { ok: false, code: 'bad_type' })
  })

  await t.test('a file over a limit is refused and nothing of it is written', async () => {
    const id = await product('limits')
    const before = await files(root)
    assert.deepEqual(await store(id, Buffer.concat([await plain().png().toBuffer(), Buffer.alloc(MAX_IMAGE_BYTES)])), { ok: false, code: 'too_large' })
    assert.deepEqual(await store(id, Buffer.concat([PDF, Buffer.alloc(MAX_DOWNLOAD_BYTES)]), 'download'), { ok: false, code: 'too_large' })
    assert.deepEqual(await store(id, await giantPng(10_000, 6_000)), { ok: false, code: 'too_large' })
    const broken = (await noise(300, 300).png().toBuffer()).subarray(0, 500)
    assert.deepEqual(await store(id, broken), { ok: false, code: 'unreadable' })
    assert.deepEqual(await files(root), before)
    assert.deepEqual(await staging(), [])
    assert.equal(await db.productMedia.count({ where: { productId: id } }), 0)
  })

  await t.test('location data is not in any stored file, and the hash is of the uploaded bytes', async () => {
    const id = await product('exif')
    for (const format of ['jpeg', 'png', 'webp', 'avif', 'gif'] as const) {
      const bytes = await located(format, { orientation: format === 'gif' ? undefined : 6 })
      assert.ok(bytes.includes(PLACE), 'PRECONDITION')
      const { row } = await stored(id, bytes)
      assert.equal(row.bytesSha256, createHash('sha256').update(bytes).digest('hex'))
      const dir = path.dirname(onDisk(row.storageKey))
      for (const name of await readdir(dir)) {
        const made = await readFile(path.join(dir, name))
        assert.equal(made.includes(PLACE), false, name)
        assert.equal((await sharp(made).metadata()).exif, undefined, name)
      }
      if (format !== 'gif') assert.deepEqual([row.width, row.height], [48, 64], format)
    }
  })

  await t.test('a scanner that refuses stops the file, and one that is broken does too', async () => {
    const id = await product('scan')
    process.env.FILE_SCAN_MODE = 'command'
    for (const code of [1, 2]) {
      process.env.FILE_SCAN_COMMAND_ARGV = JSON.stringify([process.execPath, '-e', `process.exit(${code})`, '{file}'])
      assert.deepEqual(await store(id, await plain().png().toBuffer()), { ok: false, code: 'scan_failed' })
    }
    process.env.FILE_SCAN_COMMAND_ARGV = JSON.stringify([process.execPath, '-e', 'process.exit(0)', '{file}'])
    assert.equal((await store(id, await plain().png().toBuffer())).ok, true)
    assert.equal(await db.productMedia.count({ where: { productId: id } }), 1)
  })

  await t.test('without a storage folder there is a refusal, and no folder is made', async () => {
    const id = await product('unset')
    const missing = path.join(root, 'not-mounted')
    for (const value of [undefined, '', '  ', 'relative/dir', missing]) {
      if (value === undefined) delete process.env.PRODUCT_MEDIA_STORAGE_DIR
      else process.env.PRODUCT_MEDIA_STORAGE_DIR = value
      assert.deepEqual(await store(id, await plain().png().toBuffer()), { ok: false, code: 'not_configured' }, String(value))
    }
    await assert.rejects(stat(missing))
    await assert.rejects(stat(path.resolve('relative')))
  })

  await t.test('no such product is a refusal', async () => {
    assert.deepEqual(await store('nothing-here', await plain().png().toBuffer()), { ok: false, code: 'not_found' })
  })

  await t.test('a failure after the files are written leaves none behind', async () => {
    const id = await product('cleanup')
    const before = await files(root)
    await mkdir(path.join(root, 'p'), { recursive: true })
    await db.$executeRawUnsafe(`CREATE FUNCTION media_test_fail() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''no''; END'`)
    await db.$executeRawUnsafe(`CREATE TRIGGER media_test_fail BEFORE INSERT ON product_media FOR EACH ROW WHEN (NEW."productId" = '${id}') EXECUTE FUNCTION media_test_fail()`)
    try {
      await assert.rejects(store(id, await plain().png().toBuffer()))
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER media_test_fail ON product_media')
      await db.$executeRawUnsafe('DROP FUNCTION media_test_fail()')
    }
    assert.deepEqual(await files(root), before)
    assert.deepEqual(await staging(), [])
  })

  await t.test('pictures are reordered by whoever saw the latest version', async () => {
    const id = await product('order')
    const a = (await stored(id, await plain(10, 10).png().toBuffer())).mediaId
    const b = (await stored(id, await plain(11, 11).png().toBuffer())).mediaId
    const file = (await stored(id, PDF, 'download')).mediaId
    const list = await listProductMedia(id)
    assert.deepEqual([list.items.map((item) => item.id), list.version], [[a, b, file], 3])
    const codeOf = async (ids: string[], version: number) => {
      const result = await reorderMedia(id, ids, version)
      return result.ok ? 'ok' : result.code
    }
    assert.equal(await codeOf([b, a, file], 2), 'conflict')
    assert.equal(await codeOf([b, a], 3), 'invalid')
    assert.equal(await codeOf([b, a, a], 3), 'invalid')
    assert.equal(await codeOf([b, a, 'other'], 3), 'invalid')
    assert.equal(await codeOf([b, a, file], 3), 'ok')
    assert.deepEqual((await listProductMedia(id)).items.map((item) => [item.id, item.position]), [[b, 1], [a, 2], [file, 1]])
    assert.equal((await listProductMedia(id)).version, 4)
    assert.equal(await codeOf([b, a, file], 3), 'conflict')
    // The same order again changes nothing.
    assert.equal(await codeOf([b, a, file], 4), 'ok')
    assert.equal((await listProductMedia(id)).version, 4)
    await masters({ media: 'woo' })
    assert.equal(await codeOf([a, b, file], 4), 'not_master')
    assert.equal((await reorderMedia('nothing-here', [], 0)).ok, false)
  })

  await t.test('a picture without alt text in a language is reported by missingAlt', async () => {
    const id = await product('alt')
    const a = (await stored(id, await plain(10, 10).png().toBuffer())).mediaId
    const b = (await stored(id, await plain(11, 11).png().toBuffer())).mediaId
    await stored(id, PDF, 'download')
    assert.deepEqual(await missingAlt(id), [{ mediaId: a, locales: ['en', 'de', 'fr', 'es'] }, { mediaId: b, locales: ['en', 'de', 'fr', 'es'] }])
    await db.productMedia.update({ where: { id: a }, data: { alt: { en: 'x', de: 'x', fr: 'x', es: 'x' } } })
    await db.productMedia.update({ where: { id: b }, data: { alt: { en: 'x', de: '  ', fr: 'x' } } })
    assert.deepEqual(await missingAlt(id), [{ mediaId: b, locales: ['de', 'es'] }])
  })

  await t.test('the publication names the pictures, and a change to them alone is a new version', async () => {
    const id = await product('publish')
    const fields = { name: 'N', slug: `${RUN}-publish`, shortDescription: null, description: null, specs: [], seo: { titleOverride: null, description: null, shareImageMediaId: null, noindex: false, canonicalOverride: null, focusKeyphrase: null } }
    assert.equal((await saveCopyDraft({ productId: id, locale: 'en', fields, expectedVersion: 0, userId: 'staff' })).ok, true)
    assert.equal((await setCopyState({ productId: id, locale: 'en', to: 'APPROVED', expectedVersion: 1, userId: 'staff' })).ok, true)
    const publishNow = async () => {
      const result = await publishProduct({ productId: id, userId: 'staff', now: new Date('2027-01-05T10:00:00Z') })
      assert.equal(result.ok, true)
      return (result as Extract<typeof result, { ok: true }>).value
    }
    assert.deepEqual(await publishNow(), { version: 1, changed: true })
    const file = (await stored(id, PDF, 'download')).mediaId
    assert.deepEqual(await publishNow(), { version: 2, changed: true })
    const a = (await stored(id, await plain(10, 10).png().toBuffer())).mediaId
    const b = (await stored(id, await plain(11, 11).png().toBuffer())).mediaId
    assert.deepEqual(await publishNow(), { version: 3, changed: true })
    assert.deepEqual((await latestPublication(id))!.mediaIds, [a, b, file])
    assert.deepEqual(await publishNow(), { version: 3, changed: false })
    assert.equal((await reorderMedia(id, [b, a, file], 3)).ok, true)
    assert.deepEqual(await publishNow(), { version: 4, changed: true })
    assert.deepEqual((await latestPublication(id))!.mediaIds, [b, a, file])
  })

  await t.test('the share picture of a copy is a picture of the same product', async () => {
    const id = await product('share')
    const other = await product('share-other')
    const mine = (await stored(id, await plain(10, 10).png().toBuffer())).mediaId
    const theirs = (await stored(other, await plain(10, 10).png().toBuffer())).mediaId
    const file = (await stored(id, PDF, 'download')).mediaId
    const save = (shareImageMediaId: string) => saveCopyDraft({ productId: id, locale: 'en', expectedVersion: 0, userId: 'staff', fields: { name: 'N', slug: `${RUN}-share`, shortDescription: null, description: null, specs: [], seo: { titleOverride: null, description: null, shareImageMediaId, noindex: false, canonicalOverride: null, focusKeyphrase: null } } })
    for (const wrong of [theirs, file, 'no-such-id']) {
      const result = await save(wrong)
      assert.deepEqual([result.ok, !result.ok && result.code], [false, 'invalid'], wrong)
    }
    assert.equal((await save(mine)).ok, true)
  })
})
