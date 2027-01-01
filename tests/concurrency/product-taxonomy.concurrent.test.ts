import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * TAXONOMY UNDER CONCURRENCY: two saves of one name or slug give one a code, a thing that comes into use while it is deleted is not lost, and two saves of one product happen one after the
 * other. Gated behind RUN_DB_CONCURRENCY_TESTS=1.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'

const session = { user: { id: `taxc-action-${randomUUID()}`, role: 'ADMIN' } }
mock.module('@/lib/auth/server', { namedExports: { requirePermission: async () => session, requireInternalUser: async () => session, requireFreshPermission: async () => session, freshAuthFailureResult: () => null } })
mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('next/navigation', { namedExports: { redirect: (url: string) => { throw new Error(`REDIRECT ${url}`) } } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => undefined, pushProductMetadata: async () => ({ success: true }) } })

test('product taxonomy under concurrency', { skip: !RUN }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  const brands = await import('@/lib/domain/product-master/taxonomy/brands')
  const tags = await import('@/lib/domain/product-master/taxonomy/tags')
  const categories = await import('@/lib/domain/product-master/taxonomy/categories')
  const attributes = await import('@/lib/domain/product-master/taxonomy/attributes')
  const tag = `taxc-${process.pid}-${randomUUID().slice(0, 8)}`.toLowerCase()
  const SETTING = 'product_master_groups'
  const previous = await db.setting.findUnique({ where: { key: SETTING } })
  const value = '{"taxonomy":"ims","translations":"ims"}'
  await db.setting.upsert({ where: { key: SETTING }, create: { key: SETTING, value }, update: { value } })
  // The actions record the session's user.
  await db.user.create({ data: { id: session.user.id, email: `${tag}-action@example.test`, name: 'Taxonomy', passwordHash: 'x' } })
  const { id: user } = await db.user.create({ data: { email: `${tag}@example.test`, name: 'Taxonomy', passwordHash: 'x' }, select: { id: true } })
  t.after(async () => {
    await db.activityLog.deleteMany({ where: { userId: user } })
    await db.activityLog.deleteMany({ where: { userId: session.user.id } })
    await db.user.deleteMany({ where: { id: { in: [user, session.user.id] } } })
    const mine = { startsWith: tag }
    await db.product.deleteMany({ where: { sku: mine, parentId: { not: null } } })
    await db.product.deleteMany({ where: { sku: mine } })
    await db.productAttribute.deleteMany({ where: { code: mine } })
    await db.productTag.deleteMany({ where: { nameNormalized: mine } })
    await db.brand.deleteMany({ where: { nameNormalized: mine } })
    await db.productCategory.deleteMany({ where: { nameNormalized: mine } })
    await db.setting.deleteMany({ where: { key: SETTING } })
    if (previous) await db.setting.create({ data: { key: previous.key, value: previous.value } })
  })
  const warm = () => Promise.all(Array.from({ length: 6 }, () => db.$queryRaw`SELECT pg_sleep(0.05)::text`))
  let serial = 0
  const product = async (data: { type?: 'VARIABLE' | 'VARIANT'; parentId?: string } = {}) => {
    serial += 1
    return (await db.product.create({ data: { sku: `${tag}-${serial}`, name: tag, ...data }, select: { id: true } })).id
  }
  const codes = (results: { ok: boolean; code?: string }[]) => results.map((result) => (result.ok ? 'ok' : result.code)).sort()

  await t.test('two saves of one name, and of one slug: one is refused', async () => {
    for (let round = 0; round < 5; round++) {
      await warm()
      const names = await Promise.all([brands.saveBrand({ name: `${tag} N${round}` }, user), brands.saveBrand({ name: `${tag} n${round}`, copy: { en: { slug: `${tag}-n${round}`, description: null } } as never }, user)])
      assert.deepEqual(codes(names), ['name_taken', 'ok'], `round ${round}`)
      await warm()
      const slugs = await Promise.all(['x', 'y'].map((x) => brands.saveBrand({ name: `${tag} S${round}${x}`, copy: { en: { slug: `${tag}-s${round}`, description: null } } as never }, user)))
      assert.deepEqual(codes(slugs), ['ok', 'slug_taken'], `round ${round}`)
      await warm()
      const tagged = await Promise.all(['x', 'y'].map((x) => tags.saveTag({ name: `${tag} T${round}${x}`, copy: { fr: { slug: `${tag}-t${round}` } } as never }, user)))
      assert.deepEqual(codes(tagged), ['ok', 'slug_taken'], `round ${round}`)
      const two = await Promise.all(['x', 'y'].map((x) => db.productCategory.create({ data: { name: x, nameNormalized: `${tag}-c${round}${x}` } })))
      await warm()
      const copies = await Promise.all(two.map((category) => categories.saveCategoryCopy({ categoryId: category.id, locale: 'en', name: 'C', slug: `${tag}-c${round}`, description: null, seo: { titleOverride: null, description: null, noindex: false, canonicalOverride: null, focusKeyphrase: null } }, user)))
      assert.deepEqual(codes(copies), ['ok', 'slug_taken'], `round ${round}`)
    }
  })

  await t.test('a delete against a save that brings the thing into use: never a dangling reference', async () => {
    for (let round = 0; round < 10; round++) {
      const productId = await product()
      const brand = await brands.saveBrand({ name: `${tag} D${round}` }, user)
      const label = await tags.saveTag({ name: `${tag} D${round}` }, user)
      const attribute = await attributes.saveAttribute({ code: `${tag}-d${round}`, label: { en: 'a' }, type: 'list', usedForVariations: false, filterable: false, swatchKind: 'none', position: 0 }, user)
      assert.ok(brand.ok && label.ok && attribute.ok)
      const made = await attributes.saveAttributeValue({ attributeId: attribute.value.id, code: 'v', label: { en: 'v' } }, user)
      assert.ok(made.ok)
      await warm()
      const [deletedBrand, setBrand, deletedTag, setTag, deletedValue, setValue] = await Promise.all([
        brands.deleteBrand(brand.value.id, user), brands.setProductBrand(productId, brand.value.id, user),
        tags.deleteTag(label.value.id, user), tags.setProductTags({ productId, tagIds: [label.value.id], userId: user }),
        attributes.deleteAttributeValue(made.value.id, user), attributes.setProductAttributes(productId, [{ attributeId: attribute.value.id, valueId: made.value.id }], user),
      ])
      for (const [deleted, set, name] of [[deletedBrand, setBrand, 'brand'], [deletedTag, setTag, 'tag'], [deletedValue, setValue, 'value']] as const) {
        assert.equal([deleted, set].filter((result) => result.ok).length, 1, `${name} round ${round}: ${JSON.stringify([deleted, set])}`)
        if (!deleted.ok) assert.equal(deleted.code, 'in_use', name)
        if (!set.ok) assert.equal(set.code, 'invalid', name)
      }
      const row = await db.product.findUniqueOrThrow({ where: { id: productId }, select: { brandId: true } })
      if (row.brandId) assert.equal(await db.brand.count({ where: { id: row.brandId } }), 1, `round ${round}`)
    }
  })

  await t.test('two saves of one product, and of a variation family, happen one after the other', async () => {
    const two = await Promise.all(['a', 'b'].map((x) => db.productCategory.create({ data: { name: x, nameNormalized: `${tag}-two-${x}` } })))
    const colour = await attributes.saveAttribute({ code: `${tag}-colour`, label: { en: 'c' }, type: 'list', usedForVariations: true, filterable: false, swatchKind: 'none', position: 0 }, user)
    assert.ok(colour.ok)
    const red = await attributes.saveAttributeValue({ attributeId: colour.value.id, code: 'red', label: { en: 'Red' } }, user)
    assert.ok(red.ok)
    const colourId: string = colour.value.id
    const assignment = { attributeId: colourId, valueId: red.value.id as string }
    for (let round = 0; round < 10; round++) {
      const productId = await product()
      await warm()
      const results = await Promise.all(two.map((category) => categories.setProductCategories({ productId, categoryIds: [category.id], primaryCategoryId: category.id, userId: user })))
      assert.deepEqual(codes(results), ['ok', 'ok'], `round ${round}`)
      const row = await db.product.findUniqueOrThrow({ where: { id: productId }, select: { categoryId: true, categoryLinks: true } })
      assert.deepEqual(row.categoryLinks.map((link) => link.categoryId), [row.categoryId], `round ${round}`)

      const parent = await product({ type: 'VARIABLE' })
      const variant = await product({ type: 'VARIANT', parentId: parent })
      assert.ok((await attributes.setProductAttributes(parent, [assignment], user)).ok)
      await warm()
      const [removed, carried] = await Promise.all([
        attributes.setProductAttributes(parent, [{ attributeId: colourId }], user),
        attributes.setProductAttributes(variant, [assignment], user),
      ])
      // Exactly one goes through: the parent emptied first and the variant may not take the value, or the variant carried first and the parent keeps it.
      assert.deepEqual(codes([removed, carried]), ['ok', 'variation_guard'], `round ${round}`)
      assert.equal(await db.productAttributeAssignment.count({ where: { productId: parent } }), removed.ok ? 0 : 1, `round ${round}`)
      assert.equal(await db.productAttributeAssignment.count({ where: { productId: variant } }), carried.ok ? 1 : 0, `round ${round}`)
    }
  })

  /** Waits until some backend of this database waits for a lock: the other side has reached the held row. */
  const blocked = async (count = 1) => {
    for (let i = 0; i < 200; i++) {
      const [row] = await db.$queryRaw<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
      if (row!.n >= count) return
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    assert.fail('nothing waited for a lock')
  }
  /** Runs `during` while a transaction that has done `first` is still open. `during` starts what it starts, waits until that is held, and hands it back unawaited; then the holder commits. */
  const holding = async <T>(first: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<unknown>, during: () => Promise<T>): Promise<T> => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let ready!: () => void
    const started = new Promise<void>((resolve) => { ready = resolve })
    const holder = db.$transaction(async (tx) => { await first(tx); ready(); await gate }, { timeout: 30_000 })
    await started
    try {
      return await during()
    } finally {
      release()
      await holder
    }
  }
  const held = async <T>(save: Promise<T>) => {
    await blocked()
    return { save }
  }

  await t.test('a save that loses the race for a name or a slug is answered with a code, not a crash', async () => {
    const byName = await (await holding(
      (tx) => tx.brand.create({ data: { name: `${tag} held`, nameNormalized: `${tag} held` } }),
      () => held(brands.saveBrand({ name: `${tag} HELD`, copy: { en: { slug: `${tag}-other` } } }, user)),
    )).save
    assert.equal((byName as { code?: string }).code, 'name_taken')
    const bySlug = await (await holding(
      (tx) => tx.brand.create({ data: { name: `${tag} holds`, nameNormalized: `${tag} holds`, copy: { en: { slug: `${tag}-held-slug` } } } }),
      () => held(brands.saveBrand({ name: `${tag} wants`, copy: { en: { slug: `${tag}-held-slug` } } }, user)),
    )).save
    assert.equal((bySlug as { code?: string }).code, 'slug_taken')
  })

  await t.test('deleting a category and choosing it, or one promoted by it, neither deadlock nor lose the primary', async () => {
    const { deleteCategory } = await import('@/app/actions/categories')
    const make = async (name: string, parentId: string | null = null) => (await db.productCategory.create({ data: { name: `${tag}-${name}`, nameNormalized: `${tag}-${name}`, parentId } })).id
    for (let round = 0; round < 10; round++) {
      const top = await make(`del-top${round}`)
      const gone = await make(`del-gone${round}`, top)
      const child = await make(`del-child${round}`, gone)
      const productId = await product()
      await db.product.update({ where: { id: productId }, data: { categoryId: gone } })
      await db.productCategoryLink.create({ data: { productId, categoryId: gone } })
      const other = await product()
      await warm()
      const [deleted, same, promoted] = await Promise.all([
        deleteCategory({ id: gone }),
        categories.setProductCategories({ productId, categoryIds: [gone], primaryCategoryId: gone, userId: user }),
        categories.setProductCategories({ productId: other, categoryIds: [gone, child], primaryCategoryId: child, userId: user }),
      ])
      assert.ok(deleted.ok, `round ${round}: ${JSON.stringify(deleted)}`)
      for (const result of [same, promoted]) if (!result.ok) assert.equal(result.code, 'invalid', `round ${round}`)
      for (const id of [productId, other]) {
        const row = await db.product.findUniqueOrThrow({ where: { id }, select: { categoryId: true, categoryLinks: true } })
        if (row.categoryLinks.length > 0) assert.ok(row.categoryLinks.some((link) => link.categoryId === row.categoryId), `round ${round}: ${JSON.stringify(row)}`)
      }
    }
    // Held so that the two really cross, in each order of arrival: the deletion and a save of a product whose primary is the category.
    const { deleteCategory: remove } = await import('@/app/actions/categories')
    for (const first of ['deletion', 'save'] as const) {
      const gone = await make(`cross-gone-${first}`)
      const elsewhere = await make(`cross-else-${first}`)
      const productId = await product()
      await db.product.update({ where: { id: productId }, data: { categoryId: gone } })
      await db.productCategoryLink.createMany({ data: [gone, elsewhere].map((categoryId) => ({ productId, categoryId })) })
      const both = await holding(
        (tx) => tx.$queryRaw`SELECT id FROM "products" WHERE id = ${productId} FOR NO KEY UPDATE`,
        async () => {
          const choose = () => categories.setProductCategories({ productId, categoryIds: [gone], primaryCategoryId: gone, userId: user })
          const one = first === 'deletion' ? remove({ id: gone }) : choose()
          await blocked(1)
          const two = first === 'deletion' ? choose() : remove({ id: gone })
          await blocked(2)
          return { one, two }
        },
      )
      const results = await Promise.all([both.one, both.two])
      const [deleted, chosen] = first === 'deletion' ? results : [results[1], results[0]]
      assert.ok(deleted!.ok, `${first}: ${JSON.stringify(deleted)}`)
      assert.equal(chosen!.ok, first === 'save', `${first}: ${JSON.stringify(chosen)}`)
      const row = await db.product.findUniqueOrThrow({ where: { id: productId }, select: { categoryId: true, categoryLinks: true } })
      // The deletion first: the product takes its other category. The save first: the deleted category was all it had.
      assert.deepEqual([row.categoryId, row.categoryLinks.map((link) => link.categoryId)], first === 'deletion' ? [elsewhere, [elsewhere]] : [null, []], first)
    }

    // A save that arrives while the deletion is under way, for a product the deletion does not hold: the primary is not lost.
    const top = await make('late-top')
    const gone = await make('late-gone', top)
    const elsewhere = await make('late-else')
    const [shown, late] = [await product(), await product()]
    await db.productCategoryLink.create({ data: { productId: shown, categoryId: gone } })
    const both = await holding(
      (tx) => tx.productCategoryLink.create({ data: { productId: shown, categoryId: top } }),
      async () => {
        const deletion = remove({ id: gone })
        await blocked(1)
        const chosen = categories.setProductCategories({ productId: late, categoryIds: [gone, elsewhere], primaryCategoryId: gone, userId: user })
        await Promise.race([chosen, blocked(2)])
        return { deletion, chosen }
      },
    )
    assert.ok((await both.deletion).ok)
    await both.chosen
    const row = await db.product.findUniqueOrThrow({ where: { id: late }, select: { categoryId: true, categoryLinks: true } })
    assert.ok(row.categoryLinks.length === 0 || row.categoryLinks.some((link) => link.categoryId === row.categoryId), JSON.stringify(row))
  })

  await t.test('deleting an attribute against a save that uses it', async () => {
    for (let round = 0; round < 10; round++) {
      const productId = await product()
      const made = await attributes.saveAttribute({ code: `${tag}-gone${round}`, label: { en: 'g' }, type: 'text', usedForVariations: false, filterable: false, swatchKind: 'none', position: 0 }, user)
      assert.ok(made.ok)
      await warm()
      const [deleted, set] = await Promise.all([attributes.deleteAttribute(made.value.id, user), attributes.setProductAttributes(productId, [{ attributeId: made.value.id, text: { en: 'x' } }], user)])
      assert.equal([deleted, set].filter((result) => result.ok).length, 1, `round ${round}: ${JSON.stringify([deleted, set])}`)
      if (!deleted.ok) assert.equal(deleted.code, 'in_use')
      if (!set.ok) assert.equal(set.code, 'invalid')
    }
  })

  await t.test('a writer that moves a product into a category below the one being deleted', async () => {
    const { deleteCategory } = await import('@/app/actions/categories')
    const { updateProduct } = await import('@/app/actions/products')
    const { importProductsCsv } = await import('@/app/actions/import')
    const { setPrimaryCategory } = await import('@/lib/products/primary-category-link')
    const { createProductCsvStore } = await import('@/lib/products/csv-roundtrip/store')
    const { PRODUCT_CSV_COLUMNS } = await import('@/lib/products/csv-roundtrip/columns')
    const writers = {
      form: async (id: string, child: { id: string; name: string }) => {
        const { sku } = await db.product.findUniqueOrThrow({ where: { id }, select: { sku: true } })
        const data = new FormData()
        for (const [key, value] of Object.entries({ sku, name: tag, type: 'SIMPLE', lifecycleStatus: 'ACTIVE', categoryName: child.name })) data.set(key, value)
        await assert.rejects(updateProduct(id, {}, data), /REDIRECT/)
      },
      csvImport: async (id: string, child: { id: string; name: string }) => {
        const { sku } = await db.product.findUniqueOrThrow({ where: { id }, select: { sku: true } })
        const data = new FormData()
        data.set('file', new File([`sku,category\n${sku},${child.name}`], 'p.csv', { type: 'text/csv' }))
        data.set('mode', 'execute')
        await importProductsCsv(data)
      },
      csvEdit: async (id: string, child: { id: string }) => {
        const row = await db.product.findUniqueOrThrow({ where: { id } })
        const column = PRODUCT_CSV_COLUMNS.find((candidate) => candidate.key === 'category')!
        const written = await createProductCsvStore(db).writeBatch([{ id, sku: row.sku, expectedUpdatedAt: row.updatedAt, changes: [{ column: 'category', field: 'categoryId', value: child.id }] } as never], [column])
        assert.equal(written.written, 1, JSON.stringify(written))
      },
      script: (id: string, child: { id: string }) => setPrimaryCategory(db, id, child.id),
    }
    for (const [name, write] of Object.entries(writers)) {
      const make = async (label: string, parentId: string | null = null) => db.productCategory.create({ data: { name: `${tag}-${name}-${label}`, nameNormalized: `${tag}-${name}-${label}`.toLowerCase(), parentId }, select: { id: true, name: true } })
      const gone = await make('gone')
      const child = await make('child', gone.id)
      const productId = await product()
      await db.product.update({ where: { id: productId }, data: { categoryId: gone.id } })
      const both = await holding(
        (tx) => tx.$queryRaw`SELECT id FROM "products" WHERE id = ${productId} FOR NO KEY UPDATE`,
        async () => {
          const writing = write(productId, child)
          await blocked(1)
          const deleting = deleteCategory({ id: gone.id })
          await blocked(2)
          return { writing, deleting }
        },
      )
      await both.writing
      assert.deepEqual((await both.deleting).ok, true, name)
      assert.equal((await db.product.findUniqueOrThrow({ where: { id: productId } })).categoryId, child.id, name)
    }
  })

  await t.test('a deadlock of parent and variant against the deletion is tried once more', async () => {
    const { deleteCategory } = await import('@/app/actions/categories')
    const gone = (await db.productCategory.create({ data: { name: `${tag}-family`, nameNormalized: `${tag}-family` } })).id
    const attribute = await attributes.saveAttribute({ code: `${tag}-fam`, label: { en: 'f' }, type: 'text', usedForVariations: false, filterable: false, swatchKind: 'none', position: 0 }, user)
    assert.ok(attribute.ok)
    // The variant first, so that its id sorts before its parent's: the deletion locks in that order, the save the parent first.
    const variant = await product({ type: 'VARIANT' })
    const parent = await product({ type: 'VARIABLE' })
    assert.ok(variant < parent)
    await db.product.update({ where: { id: variant }, data: { parentId: parent, categoryId: gone } })
    await db.product.update({ where: { id: parent }, data: { categoryId: gone } })
    const both = await holding(
      (tx) => tx.$queryRaw`SELECT id FROM "products" WHERE id = ${variant} FOR NO KEY UPDATE`,
      async () => {
        const deleting = deleteCategory({ id: gone })
        await blocked(1)
        const saving = attributes.setProductAttributes(variant, [{ attributeId: attribute.value.id, text: { en: 'x' } }], user)
        await blocked(2)
        return { deleting, saving }
      },
    )
    const [deleted, saved] = await Promise.all([both.deleting, both.saving])
    assert.deepEqual([deleted.ok, saved.ok], [true, true], JSON.stringify([deleted, saved]))
  })

  await t.test('a CSV import row that loses a deadlock is tried once more, and the rows after it are imported', async () => {
    const { importProductsCsv } = await import('@/app/actions/import')
    const category = await db.productCategory.create({ data: { name: `${tag}-dl`, nameNormalized: `${tag}-dl` } })
    const [first, second] = [await product(), await product()]
    const skus = await Promise.all([first, second].map(async (id) => (await db.product.findUniqueOrThrow({ where: { id } })).sku))
    const data = new FormData()
    data.set('file', new File([`sku,category\n${skus.map((sku) => `${sku},${category.name}`).join('\n')}`], 'p.csv', { type: 'text/csv' }))
    data.set('mode', 'execute')
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let ready!: () => void
    const started = new Promise<void>((resolve) => { ready = resolve })
    // Holds the product, then wants the category the import row has locked: the row, which waited first, is the victim.
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "products" WHERE id = ${first} FOR NO KEY UPDATE`
      ready()
      await gate
      await tx.$queryRaw`SELECT id FROM "product_categories" WHERE id = ${category.id} FOR UPDATE`
    }, { timeout: 30_000 })
    await started
    const importing = importProductsCsv(data)
    await blocked(1)
    release()
    await holder
    await importing
    for (const id of [first, second]) assert.equal((await db.product.findUniqueOrThrow({ where: { id } })).categoryId, category.id)
  })

  await t.test('the clearing without a person is decided on the links as they are under the lock', async () => {
    const { setPrimaryCategory } = await import('@/lib/products/primary-category-link')
    const category = (await db.productCategory.create({ data: { name: `${tag}-late-link`, nameNormalized: `${tag}-late-link` } })).id
    const productId = await product()
    await db.product.update({ where: { id: productId }, data: { categoryId: category } })
    const running = await holding(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "products" WHERE id = ${productId} FOR NO KEY UPDATE`
        await tx.productCategoryLink.create({ data: { productId, categoryId: category } })
      },
      () => held(setPrimaryCategory(db, productId, null)),
    )
    await running.save
    assert.equal((await db.product.findUniqueOrThrow({ where: { id: productId } })).categoryId, category)
  })

  await t.test('a writer that waited for the deletion of its target category is refused in words', async () => {
    const { updateProduct } = await import('@/app/actions/products')
    const { importProductsCsv } = await import('@/app/actions/import')
    const { setPrimaryCategory } = await import('@/lib/products/primary-category-link')
    const { createProductCsvStore } = await import('@/lib/products/csv-roundtrip/store')
    const { PRODUCT_CSV_COLUMNS } = await import('@/lib/products/csv-roundtrip/columns')
    const GONE = 'The category was deleted in the meantime'
    const make = async (label: string) => db.productCategory.create({ data: { name: `${tag}-${label}`, nameNormalized: `${tag}-${label}`.toLowerCase() }, select: { id: true, name: true } })
    const skuOf = async (id: string) => (await db.product.findUniqueOrThrow({ where: { id } })).sku
    /** Deletes the category in a transaction that commits only once the writer waits for it. */
    const overtaken = async <T>(categoryId: string, write: () => Promise<T>): Promise<T> => {
      const writing = await holding(
        (tx) => tx.productCategory.delete({ where: { id: categoryId } }),
        async () => {
          const started = write()
          started.catch(() => undefined)
          await blocked()
          return { started }
        },
      )
      return writing.started
    }
    const untouched = async (id: string) => assert.equal((await db.product.findUniqueOrThrow({ where: { id } })).categoryId, null)

    const byForm = await make('gone-form')
    const formProduct = await product()
    const data = new FormData()
    for (const [key, value] of Object.entries({ sku: await skuOf(formProduct), name: tag, type: 'SIMPLE', lifecycleStatus: 'ACTIVE', categoryName: byForm.name })) data.set(key, value)
    assert.deepEqual(await overtaken(byForm.id, () => updateProduct(formProduct, {}, data)), { errors: { categoryName: [`${GONE}.`] } })
    await untouched(formProduct)

    const byImport = await make('gone-import')
    const [importedRow, laterRow] = [await product(), await product()]
    const file = new FormData()
    file.set('file', new File([`sku,category,name\n${await skuOf(importedRow)},${byImport.name},moved\n${await skuOf(laterRow)},,renamed later`], 'p.csv', { type: 'text/csv' }))
    file.set('mode', 'execute')
    const imported = await overtaken(byImport.id, () => importProductsCsv(file))
    assert.ok(imported.errors.some((line) => line.endsWith(`${GONE}.`)), JSON.stringify(imported.errors))
    await untouched(importedRow)
    assert.equal((await db.product.findUniqueOrThrow({ where: { id: laterRow } })).name, 'renamed later')

    const byEdit = await make('gone-edit')
    const [moved, renamed] = [await product(), await product()]
    const columns = ['category', 'name'].map((key) => PRODUCT_CSV_COLUMNS.find((candidate) => candidate.key === key)!)
    const row = async (id: string, changes: { column: string; field: string; value: string }[]) => {
      const current = await db.product.findUniqueOrThrow({ where: { id } })
      return { id, sku: current.sku, expectedUpdatedAt: current.updatedAt, changes } as never
    }
    const batch = [await row(moved, [{ column: 'category', field: 'categoryId', value: byEdit.id }]), await row(renamed, [{ column: 'name', field: 'name', value: 'only a name' }])]
    const written = await overtaken(byEdit.id, () => createProductCsvStore(db).writeBatch(batch, columns))
    assert.deepEqual(written, { written: 1, staleIds: [], refusals: [{ id: moved, message: GONE }] })
    await untouched(moved)
    assert.equal((await db.product.findUniqueOrThrow({ where: { id: renamed } })).name, 'only a name')

    const byScript = await make('gone-script')
    const scripted = await product()
    await assert.rejects(overtaken(byScript.id, () => setPrimaryCategory(db, scripted, byScript.id)), { message: `${GONE}.` })
    await untouched(scripted)
  })

  await t.test('a delete that is tried again and then refused logs no deletion', async () => {
    const productId = await product()
    const brand = await brands.saveBrand({ name: `${tag} retry` }, user)
    const label = await tags.saveTag({ name: `${tag} retry` }, user)
    const attribute = await attributes.saveAttribute({ code: `${tag}-retry`, label: { en: 'a' }, type: 'list', usedForVariations: false, filterable: false, swatchKind: 'none', position: 0 }, user)
    assert.ok(brand.ok && label.ok && attribute.ok)
    const made = await attributes.saveAttributeValue({ attributeId: attribute.value.id, code: 'v', label: { en: 'v' } }, user)
    assert.ok(made.ok)
    const assign = () => db.productAttributeAssignment.create({ data: { productId, attributeId: attribute.value.id, attributeType: 'list', valueId: made.value.id } })
    const cases = [
      { id: brand.value.id, remove: () => brands.deleteBrand(brand.value.id, user), use: () => db.product.update({ where: { id: productId }, data: { brandId: brand.value.id } }) },
      { id: label.value.id, remove: () => tags.deleteTag(label.value.id, user), use: () => db.productTagLink.create({ data: { productId, tagId: label.value.id } }) },
      { id: made.value.id, remove: () => attributes.deleteAttributeValue(made.value.id, user), use: assign, unuse: () => db.productAttributeAssignment.deleteMany({ where: { productId } }) },
      { id: attribute.value.id, remove: () => attributes.deleteAttribute(attribute.value.id, user), use: assign },
    ]
    for (const [index, entry] of cases.entries()) {
      // The first try does its work and then loses a deadlock; before the second one the thing comes into use.
      // Set by hand: the client offers `$transaction` through a proxy, which `mock.method` cannot take hold of.
      const client = db as unknown as { $transaction: unknown }
      const original = client.$transaction
      const real = db.$transaction.bind(db) as (...args: unknown[]) => Promise<unknown>
      let tries = 0
      client.$transaction = async (work: (tx: unknown) => Promise<unknown>) => {
        tries += 1
        if (tries > 1) return real(work)
        await assert.rejects(real(async (tx: unknown) => {
          await work(tx)
          throw new Error('rolled back')
        }), /rolled back/)
        await entry.use()
        throw Object.assign(new Error('deadlock'), { code: 'P2034' })
      }
      const result = await entry.remove().finally(() => { client.$transaction = original })
      assert.equal(tries, 2, `case ${index}`)
      assert.equal(!result.ok && result.code, 'in_use', `case ${index}`)
      assert.equal(await db.activityLog.count({ where: { entityId: entry.id, action: 'deleted' } }), 0, `case ${index}`)
      await entry.unuse?.()
    }
  })

  await t.test('a term link against the deletion of its row, and twice at once: no link to nothing and one link per term', async () => {
    const links = await import('@/lib/domain/product-master/import/term-links')
    const connector = `${tag}-shop`
    const link = (imsId: string, externalTermId: string) => links.linkTerm({ connector, kind: 'brand', locale: 'en', externalTermId, imsId })
    const made = async (name: string) => {
      const brand = await brands.saveBrand({ name: `${tag} ${name}` }, user)
      assert.ok(brand.ok)
      return brand.value.id
    }

    // The link waits for a deletion that is under way, and is then refused.
    const gone = await made('L-gone')
    let linking: ReturnType<typeof link> | undefined
    await db.$transaction(async (tx) => {
      await tx.brand.delete({ where: { id: gone } })
      linking = link(gone, 'gone')
      await blocked()
    })
    const refusedLink = await linking!
    assert.equal(!refusedLink.ok && refusedLink.code, 'not_found')

    for (let round = 0; round < 10; round++) {
      const id = await made(`L${round}`)
      await warm()
      const [linked, deleted] = await Promise.all([link(id, `r${round}`), brands.deleteBrand(id, user)])
      assert.ok(deleted.ok, `round ${round}`)
      assert.ok(linked.ok || linked.code === 'not_found', `round ${round}: ${JSON.stringify(linked)}`)
      assert.equal(await db.shoppingTermLink.count({ where: { connector, imsId: id } }), 0, `round ${round}`)

      const twice = await made(`T${round}`)
      await warm()
      const both = await Promise.all([link(twice, `t${round}`), link(twice, `t${round}`)])
      assert.deepEqual(both.map((result) => result.ok && result.value.written).sort(), [false, true], `round ${round}`)
      assert.equal(await db.shoppingTermLink.count({ where: { connector, imsId: twice } }), 1, `round ${round}`)
    }
    await db.shoppingTermLink.deleteMany({ where: { connector } })
  })

  await t.test('an import that takes a row by name or code waits for a save of it under way, and writes nothing over it', async () => {
    const imports = await import('@/lib/domain/product-master/import/taxonomy')
    const connector = `${tag}-adopt`
    // WooCommerce masters the taxonomy, the IMS the other languages: a person may save German while an import runs.
    await db.setting.update({ where: { key: SETTING }, data: { value: '{"translations":"ims"}' } })
    const german = { de: { slug: `${tag}-adopt-de`, description: null, seo: { titleOverride: null, description: null, noindex: false, canonicalOverride: null, focusKeyphrase: null } } }
    const made = await db.brand.create({ data: { name: `${tag} Adopt`, nameNormalized: `${tag} adopt` } })
    const attribute = await db.productAttribute.create({ data: { code: `${tag}-adopt`, label: { en: `${tag} Adopt` }, type: 'list', position: 0 } })
    const held = await db.productAttributeValue.create({ data: { attributeId: attribute.id, code: 'v', label: { en: 'V' } } })

    /** The person's save holds the row; the import is started, waits, and goes on when the save has committed. */
    const against = async <T>(save: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<unknown>, run: () => Promise<T>): Promise<T> => {
      let pending: Promise<T> | undefined
      await db.$transaction(async (tx) => {
        await save(tx)
        pending = run()
        await blocked()
      })
      return pending!
    }

    const brand = await against(
      (tx) => tx.brand.update({ where: { id: made.id }, data: { copy: german } }),
      () => imports.importBrand({ connector, terms: [{ locale: 'en', externalTermId: 'b' }], name: `${tag} ADOPT` }),
    )
    assert.ok(brand.ok, JSON.stringify(brand))
    const stored = await db.brand.findUniqueOrThrow({ where: { id: made.id } })
    assert.deepEqual([stored.name, stored.copy], [`${tag} ADOPT`, german])

    const imported = await against(
      (tx) => tx.productAttribute.update({ where: { id: attribute.id }, data: { label: { en: `${tag} Adopt`, de: 'Von Hand' } } }),
      () => imports.importAttribute({ connector, taxonomy: `${tag}-pa_adopt`, attribute: { label: { en: `${tag} Adopt` }, type: 'list', usedForVariations: true, filterable: false, swatchKind: 'none', unit: null, position: 0 } }),
    )
    assert.ok(imported.ok, JSON.stringify(imported))
    assert.deepEqual((await db.productAttribute.findUniqueOrThrow({ where: { id: attribute.id } })).label, { en: `${tag} Adopt`, de: 'Von Hand' })

    const valued = await against(
      (tx) => tx.productAttributeValue.update({ where: { id: held.id }, data: { label: { en: 'V', de: 'Von Hand' } } }),
      () => imports.importAttributeValue({ connector, terms: [{ locale: 'en', externalTermId: 'v' }], value: { attributeId: attribute.id, label: { en: 'V' }, swatchHex: '#000000' } }),
    )
    assert.ok(valued.ok, JSON.stringify(valued))
    const last = await db.productAttributeValue.findUniqueOrThrow({ where: { id: held.id } })
    assert.deepEqual([last.label, last.swatchHex], [{ en: 'V', de: 'Von Hand' }, '#000000'])
    await db.shoppingTermLink.deleteMany({ where: { connector } })
    await db.setting.update({ where: { key: SETTING }, data: { value } })
  })
})
