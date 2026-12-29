import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { config } from 'dotenv'
import sharp from 'sharp'

import { PDF, PLACE, SVG, ZIP, assertSameBytes, giantPng, located, noise, plain } from '@/tests/support/product-media-fixtures'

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
  const { db, storeMedia, reorderMedia, listProductMedia, missingAlt, MAX_IMAGE_BYTES, MAX_DOWNLOAD_BYTES, saveCopyDraft, setCopyState, publishProduct, latestPublication, deleteProductMedia } = await setup()
  const RUN = `media-${process.pid}-${randomUUID().slice(0, 8)}`.toLowerCase()
  // A reorder is logged under the person who made it, who has to exist.
  const staff = await db.user.create({ data: { email: `staff-${RUN}@example.test`, name: 'Staff', passwordHash: 'x' } })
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
    await db.activityLog.deleteMany({ where: { userId: staff.id } })
    await db.user.delete({ where: { id: staff.id } })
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
  const store = (productId: string, bytes: Buffer, kind: 'image' | 'download' = 'image') => storeMedia({ productId, kind, bytes, userId: null })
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
      const result = await store(id, await plain()[format]().toBuffer())
      assert.equal(result.ok, true, format)
      const row = await db.productMedia.findUniqueOrThrow({ where: { id: (result as { mediaId: string }).mediaId } })
      assert.equal(row.mime, `image/${format}`)
    }
    for (const [bytes, mime] of [[PDF, 'application/pdf'], [ZIP, 'application/zip']] as const) {
      const { row } = await stored(id, bytes, 'download')
      assert.deepEqual([row.mime, row.width, row.height], [mime, null, null])
      assertSameBytes(await readFile(onDisk(row.storageKey)), bytes)
    }
    assert.deepEqual(await store(id, SVG), { ok: false, code: 'bad_type' })
    assert.deepEqual(await store(id, SVG, 'download'), { ok: false, code: 'bad_type' })
    assert.deepEqual(await store(id, PDF), { ok: false, code: 'bad_type' })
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
      const result = await reorderMedia(id, ids, version, staff.id)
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
    assert.equal((await reorderMedia('nothing-here', [], 0, staff.id)).ok, false)
  })

  await t.test('a repeat puts back what is gone or short, under the same key, and rewrites nothing that is sound', async () => {
    const id = await product('lost')
    const bytes = await noise(700, 500).png().toBuffer()
    const first = await stored(id, bytes)
    const dir = path.dirname(onDisk(first.row.storageKey))
    const names = (await readdir(dir)).sort()
    const contents = () => Promise.all(names.map((name) => readFile(path.join(dir, name))))
    const whole = await contents()
    const marks = async () => Promise.all(names.map(async (name) => { const s = await stat(path.join(dir, name)); return `${name} ${s.ino} ${s.mtimeMs}` }))
    const repeat = async () => {
      const result = await store(id, bytes)
      assert.equal(result.ok, true, JSON.stringify(result))
      const value = result as Extract<typeof result, { ok: true }>
      assert.deepEqual([value.mediaId, value.deduplicated], [first.mediaId, true])
      return value.restored === true
    }
    const before = await marks()
    assert.equal(await repeat(), false)
    assert.deepEqual(await marks(), before, 'a sound file was rewritten')

    for (const [label, damage] of [
      ['the whole folder of the product', () => rm(path.join(root, 'p', id), { recursive: true })],
      ['the original', () => rm(onDisk(first.row.storageKey))],
      ['a short original', () => truncate(onDisk(first.row.storageKey), 100)],
      ['one derivative', () => rm(path.join(dir, names.find((name) => name.endsWith('-320.webp'))!))],
      ['an empty derivative', () => truncate(path.join(dir, names.find((name) => name.endsWith('-640.jpg'))!), 0)],
    ] as const) {
      await damage()
      assert.equal(await repeat(), true, label)
      assert.deepEqual((await readdir(dir)).sort(), names, label)
      const after = await contents()
      assert.ok(after.length === whole.length && after.every((content, n) => content.equals(whole[n]!)), `${label}: the files differ`)
      assert.equal((await stat(onDisk(first.row.storageKey))).mode & 0o777, 0o644, label)
      assert.equal((await stat(dir)).mode & 0o777, 0o755, label)
      assert.deepEqual(await staging(), [], label)
    }
    const untouched = (await marks()).filter((mark) => !mark.startsWith(names[0]!))
    await rm(path.join(dir, names[0]!))
    assert.equal(await repeat(), true)
    assert.deepEqual((await marks()).filter((mark) => !mark.startsWith(names[0]!)), untouched, 'only the missing file is written')
    assert.equal(await db.productMedia.count({ where: { productId: id } }), 1)
    assert.equal((await listProductMedia(id)).version, 1)

    const download = await stored(id, PDF, 'download')
    await rm(onDisk(download.row.storageKey))
    const again = await store(id, PDF, 'download')
    assert.equal(again.ok && again.restored, true)
    assertSameBytes(await readFile(onDisk(download.row.storageKey)), PDF)
  })

  await t.test('a lost answer to the commit keeps the files of the row that may be there', async () => {
    const real = db.$transaction.bind(db) as (...args: unknown[]) => Promise<unknown>
    // `db` forwards to the client, so the method is replaced by assignment and put back. Only the writing transaction is tampered with.
    const client = db as unknown as { $transaction: unknown }
    const sleep = () => new Promise((resolve) => setTimeout(resolve, 500))
    type Work = (tx: unknown) => Promise<unknown>

    // The connection drops while the database is still committing: the row appears after the answer is lost.
    const late = await product('lost-commit')
    let committing: Promise<unknown> = Promise.resolve()
    let calls = 0
    client.$transaction = async (work: Work, options: unknown) => {
      if (++calls > 1) return real(work, options)
      await new Promise<void>((worked) => { committing = real(async (tx: unknown) => { await work(tx); worked(); await sleep() }, options) })
      throw new Error('the connection was lost')
    }
    try {
      await assert.rejects(store(late, await plain(20, 20).png().toBuffer()), /connection was lost/)
    } finally {
      client.$transaction = real
    }
    await committing
    const row = await db.productMedia.findFirstOrThrow({ where: { productId: late } })
    assert.ok((await stat(onDisk(row.storageKey))).size > 0)

    // Nothing can be read afterwards: nothing is deleted.
    const unread = await product('unread')
    calls = 0
    client.$transaction = async (work: Work, options: unknown) => {
      if (++calls > 1) throw new Error('no database')
      await real(work, options)
      throw new Error('the connection was lost')
    }
    try {
      await assert.rejects(store(unread, await plain(20, 20).png().toBuffer()), /connection was lost/)
    } finally {
      client.$transaction = real
    }
    assert.ok(calls > 1, 'PRECONDITION: the row was asked for')
    assert.ok((await files(path.join(root, 'p', unread))).length > 0)
    assert.deepEqual(await staging(), [])

    // And where the row is certainly not there, the folder goes.
    const id = await product('rolled-back')
    calls = 0
    client.$transaction = async (work: Work, options: unknown) => (++calls > 1 ? real(work, options) : real(async (tx: unknown) => { await work(tx); throw new Error('rolled back') }, options))
    try {
      await assert.rejects(store(id, await plain(21, 21).png().toBuffer()), /rolled back/)
    } finally {
      client.$transaction = real
    }
    assert.deepEqual([await files(path.join(root, 'p', id)), await db.productMedia.count({ where: { productId: id } })], [[], 0])
  })

  await t.test('a repeat that cannot put every file back says so instead of restored', async () => {
    const id = await product('half')
    const bytes = await noise(700, 500).png().toBuffer()
    const { mediaId } = await stored(id, bytes)
    // The row names copies that preparing these bytes does not make.
    await db.productMedia.update({ where: { id: mediaId }, data: { width: 1600 } })
    const logged: string[] = []
    const error = t.mock.method(console, 'error', (...args: unknown[]) => { logged.push(args.join(' ')) })
    try {
      assert.deepEqual(await store(id, bytes), { ok: false, code: 'storage_failed' })
    } finally {
      error.mock.restore()
    }
    assert.equal(logged.length, 1)
    assert.match(logged[0]!, /960/)
    assert.deepEqual(await staging(), [])
  })

  await t.test('the refusal of a share picture that is gone names each language that has it', async () => {
    const id = await product('gone-languages')
    const first = (await stored(id, await plain(10, 10).png().toBuffer())).mediaId
    const second = (await stored(id, await plain(11, 11).png().toBuffer())).mediaId
    const fields = (share: string) => ({ name: 'N', slug: `${RUN}-gone-languages`, shortDescription: null, description: null, specs: [], seo: { titleOverride: null, description: null, shareImageMediaId: share, noindex: false, canonicalOverride: null, focusKeyphrase: null } })
    await masters({ content: 'ims', media: 'ims', seo: 'ims', translations: 'ims' })
    // A translation names the English text it was made from.
    let english = ''
    const save = async (locale: 'en' | 'de' | 'fr', share: string, version: number) => {
      const saved = await saveCopyDraft({ productId: id, locale, fields: fields(share), expectedVersion: version, userId: 'staff', ...(locale === 'en' ? {} : { sourceHash: english }) })
      assert.equal(saved.ok, true, saved.ok ? '' : saved.message)
      if (saved.ok && locale === 'en') english = saved.value.currentSourceHash!
    }
    const approve = async (locale: 'en' | 'de' | 'fr', version: number) => assert.equal((await setCopyState({ productId: id, locale, to: 'APPROVED', expectedVersion: version, userId: 'staff' })).ok, true)
    const publishNow = () => publishProduct({ productId: id, userId: 'staff', now: new Date('2027-01-05T10:00:00Z') })
    await save('en', first, 0)
    await approve('en', 1)
    await save('de', first, 0)
    await approve('de', 1)
    await save('fr', second, 0)
    await approve('fr', 1)
    assert.equal((await publishNow()).ok, true)
    await db.productMedia.delete({ where: { id: first } })
    const both = await publishNow()
    assert.match(both.ok ? '' : both.message, /English.*German/)
    assert.doesNotMatch(both.ok ? '' : both.message, /French/)
    // German is no longer approved, so what was published before is carried over: the one to look at.
    await save('en', second, 2)
    await approve('en', 3)
    await save('de', second, 2)
    const carried = await publishNow()
    assert.match(carried.ok ? '' : carried.message, /German/)
    assert.doesNotMatch(carried.ok ? '' : carried.message, /English|French/)
  })

  await t.test('a folder or disk that does not let itself be written is a refusal with a code', async () => {
    const id = await product('disk')
    const bytes = await plain(20, 20).png().toBuffer()
    const logged: string[] = []
    const error = t.mock.method(console, 'error', (...args: unknown[]) => { logged.push(args.join(' ')) })
    try {
      await chmod(root, 0o555)
      assert.deepEqual(await store(id, bytes), { ok: false, code: 'storage_failed' })
      await chmod(root, 0o755)
      // A file where the product's folder belongs.
      await mkdir(path.join(root, 'p'), { recursive: true })
      await writeFile(path.join(root, 'p', id), 'x')
      assert.deepEqual(await store(id, bytes), { ok: false, code: 'storage_failed' })
      assert.deepEqual(await staging(), [])
      assert.equal(await db.productMedia.count({ where: { productId: id } }), 0)
      await rm(path.join(root, 'p', id))
    } finally {
      await chmod(root, 0o755)
      error.mock.restore()
    }
    assert.equal(logged.length, 2)
    assert.match(logged[0]!, /EACCES/)
  })

  await t.test('the master of the pictures is judged again where the row is written', async () => {
    const id = await product('master-late')
    const bytes = await plain(20, 20).png().toBuffer()
    const before = await files(root)
    assert.deepEqual(await storeMedia({ productId: id, kind: 'image', bytes, userId: null }, undefined, { expectMaster: 'woo' }), { ok: false, code: 'not_master' })
    await masters({ media: 'woo' })
    assert.deepEqual(await storeMedia({ productId: id, kind: 'image', bytes, userId: null }, undefined, { expectMaster: 'ims' }), { ok: false, code: 'not_master' })
    assert.deepEqual([await files(root), await staging(), await db.productMedia.count({ where: { productId: id } })], [before, [], 0])
    assert.equal((await storeMedia({ productId: id, kind: 'image', bytes, userId: null }, undefined, { expectMaster: 'woo' })).ok, true)
  })

  await t.test('a repeat adds its text under the product lock and keeps one written meanwhile', async () => {
    const id = await product('alt-race')
    const bytes = await plain(20, 20).png().toBuffer()
    const { mediaId } = await stored(id, bytes)
    let repeat: Promise<unknown> | undefined
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "products" WHERE id = ${id} FOR NO KEY UPDATE`
      await tx.productMedia.update({ where: { id: mediaId }, data: { alt: { de: 'Duse' } } })
      repeat = storeMedia({ productId: id, kind: 'image', bytes, userId: null }, { sourceUrl: 'https://shop.example.test/a.png', externalImageId: '7', alt: 'Nozzle' })
      await new Promise((resolve) => setTimeout(resolve, 400))
    })
    await repeat
    const row = await db.productMedia.findUniqueOrThrow({ where: { id: mediaId } })
    assert.deepEqual([row.alt, row.externalImageId], [{ de: 'Duse', en: 'Nozzle' }, '7'])
  })

  await t.test('adding and ordering pictures does not count as a change of the product, and a new order is logged', async () => {
    const id = await product('untouched')
    const stamp = async () => (await db.product.findUniqueOrThrow({ where: { id }, select: { updatedAt: true } })).updatedAt.toISOString()
    const before = await stamp()
    await new Promise((resolve) => setTimeout(resolve, 20))
    const a = (await stored(id, await plain(10, 10).png().toBuffer())).mediaId
    const b = (await stored(id, await plain(11, 11).png().toBuffer())).mediaId
    const user = await db.user.create({ data: { email: `${RUN}@example.test`, name: 'Staff', passwordHash: 'x' } })
    try {
      assert.equal((await reorderMedia(id, [b, a], 2, user.id)).ok, true)
      assert.equal(await stamp(), before)
      assert.equal((await listProductMedia(id)).version, 3)
      const logged = await db.activityLog.findMany({ where: { entityId: id, action: 'media_reordered' } })
      assert.deepEqual(logged.map((entry) => entry.userId), [user.id])
    } finally {
      await db.activityLog.deleteMany({ where: { entityId: id } })
      await db.user.delete({ where: { id: user.id } })
    }
  })

  await t.test('a share picture that is gone stops approval and publication', async () => {
    const id = await product('gone')
    const share = (await stored(id, await plain(10, 10).png().toBuffer())).mediaId
    const fields = { name: 'N', slug: `${RUN}-gone`, shortDescription: null, description: null, specs: [], seo: { titleOverride: null, description: null, shareImageMediaId: share, noindex: false, canonicalOverride: null, focusKeyphrase: null } }
    assert.equal((await saveCopyDraft({ productId: id, locale: 'en', fields, expectedVersion: 0, userId: 'staff' })).ok, true)
    const approve = (version: number) => setCopyState({ productId: id, locale: 'en', to: 'APPROVED', expectedVersion: version, userId: 'staff' })
    const publishNow = () => publishProduct({ productId: id, userId: 'staff', now: new Date('2027-01-05T10:00:00Z') })
    assert.equal((await approve(1)).ok, true)
    assert.equal((await publishNow()).ok, true)
    await db.productMedia.delete({ where: { id: share } })
    const published = await publishNow()
    assert.equal(!published.ok && published.code, 'invalid', JSON.stringify(published))
    assert.match(published.ok ? '' : published.message, /seo\.shareImageMediaId/)
    assert.equal((await setCopyState({ productId: id, locale: 'en', to: 'DRAFT', expectedVersion: 2, userId: 'staff' })).ok, true)
    const refused = await approve(3)
    assert.equal(!refused.ok && refused.code, 'invalid', JSON.stringify(refused))
    assert.match(refused.ok ? '' : refused.message, /seo\.shareImageMediaId/)
    assert.equal(await db.productPublication.count({ where: { productId: id } }), 1)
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
    assert.deepEqual((await latestPublication(id))!.media.map((each) => each.id), [a, b, file])
    assert.deepEqual(await publishNow(), { version: 3, changed: false })
    assert.equal((await reorderMedia(id, [b, a, file], 3, staff.id)).ok, true)
    assert.deepEqual(await publishNow(), { version: 4, changed: true })
    assert.deepEqual((await latestPublication(id))!.media.map((each) => each.id), [b, a, file])
  })

  await t.test('R286: deleting a picture leaves the files a publication names', async () => {
    const id = await product('keeps')
    const fields = { name: 'N', slug: `${RUN}-keeps`, shortDescription: null, description: null, specs: [], seo: { titleOverride: null, description: null, shareImageMediaId: null, noindex: false, canonicalOverride: null, focusKeyphrase: null } }
    const mine = (await stored(id, await plain(700, 500).png().toBuffer())).mediaId
    assert.equal((await saveCopyDraft({ productId: id, locale: 'en', fields, expectedVersion: 0, userId: 'staff' })).ok, true)
    assert.equal((await setCopyState({ productId: id, locale: 'en', to: 'APPROVED', expectedVersion: 1, userId: 'staff' })).ok, true)
    assert.equal((await publishProduct({ productId: id, userId: 'staff', now: new Date() })).ok, true)
    await db.setting.upsert({ where: { key: SETTING }, create: { key: SETTING, value: '{"media":"ims"}' }, update: { value: '{"media":"ims"}' } })
    assert.equal((await deleteProductMedia(id, mine, staff.id)).ok, true)
    const [named] = (await latestPublication(id))!.media
    assert.equal(named!.id, mine)
    assert.deepEqual([named!.width, named!.height, named!.mime], [700, 500, 'image/png'])
    assert.ok((await stat(path.join(root, named!.storageKey))).size > 0)
    assert.ok((await readdir(path.dirname(path.join(root, named!.storageKey)))).length > 1, 'the smaller copies stay too')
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
