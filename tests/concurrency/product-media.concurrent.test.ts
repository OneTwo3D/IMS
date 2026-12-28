import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { assertSameBytes, plain } from '@/tests/support/product-media-fixtures'

/** SEVERAL UPLOADS OF ONE PRODUCT AT ONCE (lib/domain/product-master/media/store.ts). GATED on RUN_DB_CONCURRENCY_TESTS. */
const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'

test('pictures stored at once', { skip }, async (t) => {
  const { db } = await import('@/lib/db')
  const { storeMedia, listProductMedia, reorderMedia } = await import('@/lib/domain/product-master/media/store')
  const root = await mkdtemp(path.join(tmpdir(), 'media-conc-'))
  process.env.PRODUCT_MEDIA_STORAGE_DIR = root
  const RUN = `media-conc-${randomUUID().slice(0, 8)}`
  const ids: string[] = []
  const staff = await db.user.create({ data: { email: `staff-${RUN}@example.test`, name: 'Staff', passwordHash: 'x' } })
  t.after(async () => {
    await db.activityLog.deleteMany({ where: { userId: staff.id } })
    await db.user.delete({ where: { id: staff.id } })
    await db.product.deleteMany({ where: { id: { in: ids } } })
    await rm(root, { recursive: true, force: true })
  })
  const product = async (suffix: string) => {
    const created = await db.product.create({ data: { sku: `${RUN}-${suffix}`, name: 'Nozzle' }, select: { id: true } })
    ids.push(created.id)
    return created.id
  }
  const store = (productId: string, bytes: Buffer) => storeMedia({ productId, kind: 'image', bytes, userId: null })

  await t.test('the same bytes five times give one row and one folder', async () => {
    const bytes = await plain(200, 200).png().toBuffer()
    for (let round = 0; round < 5; round += 1) {
      const id = await product(`same-${round}`)
      const results = await Promise.all(Array.from({ length: 5 }, () => store(id, bytes)))
      assert.ok(results.every((result) => result.ok))
      assert.equal(new Set(results.map((result) => result.ok && result.mediaId)).size, 1)
      assert.equal(results.filter((result) => result.ok && !result.deduplicated).length, 1)
      assert.equal(await db.productMedia.count({ where: { productId: id } }), 1)
      assert.equal((await readdir(path.join(root, 'p', id))).length, 1)
    }
  })

  await t.test('two repeats at once put a lost file back once', async () => {
    const bytes = await plain(700, 300).png().toBuffer()
    for (let round = 0; round < 5; round += 1) {
      const id = await product(`lost-${round}`)
      assert.equal((await store(id, bytes)).ok, true)
      const [row] = (await listProductMedia(id)).items
      const before = await readFile(path.join(root, row!.storageKey))
      await rm(path.join(root, 'p', id), { recursive: true })
      const results = await Promise.all([store(id, bytes), store(id, bytes), store(id, bytes)])
      assert.ok(results.every((result) => result.ok && result.deduplicated), JSON.stringify(results))
      assert.equal(results.filter((result) => result.ok && result.restored).length, 1)
      assertSameBytes(await readFile(path.join(root, row!.storageKey)), before)
      assert.equal((await readdir(path.dirname(path.join(root, row!.storageKey)))).length, 7)
    }
  })

  await t.test('an order made while a picture is added either names it or is refused', async () => {
    await db.setting.upsert({ where: { key: 'product_master_groups' }, create: { key: 'product_master_groups', value: '{"media":"ims"}' }, update: { value: '{"media":"ims"}' } })
    t.after(() => db.setting.deleteMany({ where: { key: 'product_master_groups' } }))
    for (let round = 0; round < 5; round += 1) {
      const id = await product(`order-${round}`)
      const first = await Promise.all([1, 2].map(async (n) => store(id, await plain(30 + n, 30).png().toBuffer())))
      assert.ok(first.every((result) => result.ok))
      const { items, version } = await listProductMedia(id)
      const third = await plain(40, 30).png().toBuffer()
      const [added, ordered] = await Promise.all([store(id, third), reorderMedia(id, items.map((item) => item.id).reverse(), version, staff.id)])
      assert.equal(added.ok, true)
      assert.ok(ordered.ok || ordered.code === 'conflict', JSON.stringify(ordered))
      const after = await listProductMedia(id)
      assert.deepEqual(after.items.map((item) => item.position), [1, 2, 3])
      assert.equal(after.version, ordered.ok ? 4 : 3)
    }
  })

  await t.test('different pictures get their own numbers and positions, and the version counts each', async () => {
    const pictures = await Promise.all([1, 2, 3, 4, 5].map((n) => plain(200 + n, 200).png().toBuffer()))
    for (let round = 0; round < 5; round += 1) {
      const id = await product(`different-${round}`)
      assert.ok((await Promise.all(pictures.map((bytes) => store(id, bytes)))).every((result) => result.ok))
      const { items, version } = await listProductMedia(id)
      assert.equal(version, 5)
      assert.deepEqual(items.map((item) => item.position), [1, 2, 3, 4, 5])
      assert.deepEqual(items.map((item) => item.storageKey.slice(-7)).sort(), ['_01.png', '_02.png', '_03.png', '_04.png', '_05.png'])
    }
    assert.deepEqual(await readdir(root), ['p'])
  })
})
