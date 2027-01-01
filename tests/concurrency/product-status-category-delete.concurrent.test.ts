import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * A STATUS CHANGE AGAINST THE DELETION OF THE PRODUCT'S CATEGORY. The status writer updates a row twice, and the second update takes a foreign-key lock on the category: taken only then, with the
 * product locked, it deadlocks with the deletion, which locks the category first and then its products. Gated behind RUN_DB_CONCURRENCY_TESTS=1.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'

test('a status change and the deletion of its category', { skip: !RUN }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  const { setOwnStatus } = await import('@/lib/products/status-inheritance')
  const { lockCategoryForDeletion, readPrimaryCategories } = await import('@/lib/products/primary-category-link')
  const tag = `statcat-${process.pid}-${randomUUID().slice(0, 8)}`.toLowerCase()
  t.after(async () => {
    await db.product.deleteMany({ where: { sku: { startsWith: tag }, parentId: { not: null } } })
    await db.product.deleteMany({ where: { sku: { startsWith: tag } } })
    await db.productCategory.deleteMany({ where: { nameNormalized: { startsWith: tag } } })
  })

  /** Resolves once some other connection of this database waits for a lock. */
  const someoneWaits = async () => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const [{ waiting }] = await db.$queryRaw<{ waiting: number }[]>`SELECT COUNT(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
      if (waiting > 0) return
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error('the status change never waited for a lock')
  }

  /** The deletion holds the category; the status change starts and waits; the deletion then goes on to the products. Both must succeed. */
  const race = async (categoryId: string, statusIds: string[]) => {
    let change: Promise<unknown> = Promise.resolve()
    const deletion = db.$transaction(async (tx) => {
      await lockCategoryForDeletion(tx, categoryId)
      change = db.$transaction((other) => setOwnStatus(other, statusIds, 'EOL'), { timeout: 20_000 })
      change.catch(() => undefined) // awaited below
      await someoneWaits()
      const holders = await tx.product.findMany({ where: { categoryId }, select: { id: true } })
      await readPrimaryCategories(tx, holders.map((row) => row.id), [null])
      await tx.product.updateMany({ where: { categoryId }, data: { categoryId: null } })
      await tx.productCategory.delete({ where: { id: categoryId } })
    }, { timeout: 20_000 })
    const outcomes = await Promise.allSettled([deletion, deletion.catch(() => undefined).then(() => change)])
    assert.deepEqual(outcomes.map((outcome) => (outcome.status === 'rejected' ? String(outcome.reason) : 'ok')), ['ok', 'ok'])
    const rows = await db.product.findMany({ where: { id: { in: statusIds } }, select: { ownLifecycleStatus: true, categoryId: true } })
    assert.deepEqual(rows, statusIds.map(() => ({ ownLifecycleStatus: 'EOL', categoryId: null })))
  }

  const category = async (name: string) => (await db.productCategory.create({ data: { name, nameNormalized: `${tag}-${name}` }, select: { id: true } })).id

  await t.test('one product', async () => {
    const categoryId = await category('one')
    const { id } = await db.product.create({ data: { sku: `${tag}-one`, name: tag, categoryId }, select: { id: true } })
    await race(categoryId, [id])
  })

  await t.test('a parent whose id sorts after its variation: the deletion locks the variation first', async () => {
    const categoryId = await category('family')
    const parent = await db.product.create({ data: { id: `${tag}-z`, sku: `${tag}-parent`, name: tag, type: 'VARIABLE', categoryId }, select: { id: true } })
    await db.product.create({ data: { id: `${tag}-a`, sku: `${tag}-child`, name: tag, type: 'VARIANT', parentId: parent.id, categoryId } })
    await race(categoryId, [parent.id])
  })
})
