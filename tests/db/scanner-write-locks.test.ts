/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted key by key */
import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'

/**
 * TWO LOCKS against a real database:
 *  - one scanner requestId books one kind of write, also when two kinds arrive at once (lib/domain/inventory/request-claim.ts);
 *  - no writer of products.barcode stores a code whose UPC-A / EAN-13 twin another product has (lib/products/barcode-lock.ts).
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

const session = { user: { id: 'lock-op', role: 'ADMIN' } }
mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })

let wcVariations: unknown[] = []
mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: {
    wcFetch: async (path: string, params: Record<string, string> = {}) => {
      const data = path.includes('/variations') && (params.page ?? '1') === '1' ? wcVariations : []
      return { data, totalPages: 1, totalItems: data.length, error: null }
    },
    wcPut: async () => ({ data: null, error: null }),
  },
})

/** Everything a run made: all of it hangs off products, warehouses, users or ids that start with the run's name. */
async function removeRun(db: typeof import('@/lib/db').db, run: string) {
  const products = (await db.product.findMany({ where: { sku: { startsWith: run } }, select: { id: true } })).map((p) => p.id)
  const byProduct = { productId: { in: products } }
  const orders = (await db.purchaseOrder.findMany({ where: { reference: { startsWith: run } }, select: { id: true } })).map((o) => o.id)
  const transfers = (await db.stockTransfer.findMany({ where: { lines: { some: byProduct } }, select: { id: true } })).map((t) => t.id)
  const users = (await db.user.findMany({ where: { email: { startsWith: run } }, select: { id: true } })).map((u) => u.id)
  const movements = (await db.stockMovement.findMany({ where: byProduct, select: { id: true } })).map((m) => m.id)
  await db.activityLog.deleteMany({
    where: { OR: [{ entityId: { in: [...products, ...orders, ...transfers, ...movements] } }, { userId: { in: users } }, { description: { contains: run } }] },
  })
  await db.shoppingSyncLog.deleteMany({ where: { entityId: { in: products } } })
  await db.cogsEntry.deleteMany({ where: { movementId: { in: movements } } })
  await db.costLayerSourceLine.deleteMany({ where: { costLayer: byProduct } })
  await db.stockMovement.deleteMany({ where: byProduct })
  await db.costLayer.deleteMany({ where: byProduct })
  await db.stockTransferLine.deleteMany({ where: { transferId: { in: transfers } } })
  await db.stockTransfer.deleteMany({ where: { id: { in: transfers } } })
  await db.purchaseReceiptLine.deleteMany({ where: { receipt: { poId: { in: orders } } } })
  await db.purchaseReceipt.deleteMany({ where: { poId: { in: orders } } })
  await db.purchaseOrderLine.deleteMany({ where: { poId: { in: orders } } })
  await db.purchaseOrder.deleteMany({ where: { id: { in: orders } } })
  await db.stockLevel.deleteMany({ where: byProduct })
  await db.productSyncMark.deleteMany({ where: byProduct })
  await db.productCustomsClear.deleteMany({ where: byProduct })
  await db.product.deleteMany({ where: { id: { in: products }, parentId: { not: null } } })
  await db.product.deleteMany({ where: { id: { in: products } } })
  await db.supplier.deleteMany({ where: { name: { startsWith: run } } })
  await db.adjustmentReason.deleteMany({ where: { name: { startsWith: run } } })
  await db.warehouse.deleteMany({ where: { code: { startsWith: run } } })
  await db.user.deleteMany({ where: { id: { in: users } } })
}

const digits = (n: number) => Array.from({ length: n }, () => randomInt(10)).join('')

test('one requestId, one kind of write: two kinds at once', { skip }, async (t) => {
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures.ts')
  const fx = await mobileFixtures()
  const { db, run, call, mkDevice, mkWarehouse, mkProduct, qtyAt, signIn } = fx
  const { REQUEST_ID_CLAIM_LOCK_NAMESPACE } = await import('@/lib/db/advisory-locks')
  const moves = await import('../../app/api/mobile/v1/moves/route.ts')
  const receive = await import('../../app/api/mobile/v1/pos/[id]/receive/route.ts')
  const goodsIn = await mkWarehouse('from')
  const shelf = await mkWarehouse('to')
  const supplier = await db.supplier.create({ data: { name: `${run} supplier`, currency: 'GBP' } })
  const reason = await db.adjustmentReason.create({ data: { name: `${run} damaged` } })
  t.after(async () => {
    await fx.restore()
    await removeRun(db, run)
  })
  const device = await mkDevice({ requirePin: false })
  await signIn(device.deviceId, device.user.id)

  type Kind = 'move' | 'scrap' | 'receipt'
  let serial = 0
  /** A ready-to-send write of `kind` on its own product, and how to tell that it booked. */
  const prepare = async (kind: Kind, requestId: string) => {
    const name = `${kind}-${(serial += 1)}`
    if (kind === 'receipt') {
      const product = await mkProduct(name)
      const po = await db.purchaseOrder.create({
        data: {
          reference: `${run}-PO${serial}`, supplierId: supplier.id, status: 'PO_SENT', currency: 'GBP', fxRateToBase: 1,
          subtotalForeign: 0, subtotalBase: 0, totalForeign: 0, totalBase: 0, destinationWarehouseId: goodsIn.id,
          lines: { create: [{ productId: product.id, qty: 5, unitCostForeign: 2, unitCostBase: 2, totalForeign: 10, totalBase: 10, sortOrder: 0 }] },
        },
        include: { lines: true },
      })
      return {
        send: () => call(receive.POST, device.token, { body: { requestId, lines: [{ poLineId: po.lines[0].id, qty: 1 }] }, params: { id: po.id } }),
        booked: async () => (await qtyAt(product.id, goodsIn.id)) === 1,
      }
    }
    const product = await mkProduct(name, { warehouseId: goodsIn.id, qty: 5 })
    const body = { requestId, productId: product.id, qty: 1, fromWarehouseId: goodsIn.id }
    return {
      send: () => call(moves.POST, device.token, { body: kind === 'move' ? { ...body, toWarehouseId: shelf.id } : { ...body, scrap: true, reasonId: reason.id } }),
      booked: async () => (await qtyAt(product.id, goodsIn.id)) === 4,
    }
  }

  /** Runs `send` while this test holds the claim lock of `requestId`, and lets go only once every call is waiting for it. */
  const together = async (requestId: string, sends: Array<() => Promise<{ status: number; body: any }>>) => {
    let calls!: Promise<Array<{ status: number; body: any }>>
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${REQUEST_ID_CLAIM_LOCK_NAMESPACE}::int4, hashtext(${requestId})::int4)`
      calls = Promise.all(sends.map((send) => send()))
      for (let tries = 0; tries < 100; tries += 1) {
        const [{ waiting }] = await db.$queryRaw<Array<{ waiting: number }>>`
          SELECT count(*)::int AS waiting FROM pg_locks WHERE locktype = 'advisory' AND classid = ${REQUEST_ID_CLAIM_LOCK_NAMESPACE} AND NOT granted`
        if (waiting >= sends.length) return
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      assert.fail('the booking transactions never reached the claim lock')
    }, { timeout: 30_000 })
    return calls
  }

  for (const pair of [['move', 'scrap'], ['move', 'receipt'], ['scrap', 'receipt']] as const) {
    await t.test(`${pair[0]} and ${pair[1]}: one books, the other is 409 conflict`, async () => {
      const requestId = randomUUID()
      const writes = [await prepare(pair[0], requestId), await prepare(pair[1], requestId)]
      const results = await together(requestId, writes.map((w) => w.send))
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 409], JSON.stringify(results.map((r) => r.body)))
      assert.equal(results.find((r) => r.status === 409)!.body.error.code, 'conflict')
      assert.deepEqual(await Promise.all(writes.map((w) => w.booked())), results.map((r) => r.status === 200))
    })
  }
})

test('every barcode writer refuses the other spelling of a code another product has', { skip }, async (t) => {
  mock.module('@/lib/auth/server', {
    namedExports: { requirePermission: async () => session, requireInternalUser: async () => session },
  })
  const { mobileFixtures } = await import('../helpers/mobile-api-fixtures.ts')
  const { db, run, mkProduct, restore } = await mobileFixtures()
  t.after(async () => {
    await restore()
    await removeRun(db, run)
  })
  const barcodeOf = async (sku: string) => (await db.product.findUnique({ where: { sku }, select: { barcode: true } }))?.barcode
  /** A product holding the EAN-13 spelling, and the UPC-A spelling somebody else now asks for. */
  const taken = async (label: string) => {
    const upc = digits(12)
    const owner = await mkProduct(`owner-${label}`, undefined, { barcode: `0${upc}` })
    return { upc, owner }
  }
  const form = (fields: Record<string, string>) => {
    const data = new FormData()
    for (const [key, value] of Object.entries(fields)) data.set(key, value)
    return data
  }

  await t.test('create and update in the product editor', async () => {
    const { createProduct, updateProduct } = await import('@/app/actions/products')
    const { upc, owner } = await taken('editor')
    const fields = { sku: `${run}-new`, name: 'New', type: 'SIMPLE', barcode: upc, lifecycleStatus: 'ACTIVE' }
    const created = await createProduct({}, form(fields))
    assert.match(created.errors?.barcode?.[0] ?? '', new RegExp(owner.sku), JSON.stringify(created))
    assert.equal(await db.product.count({ where: { sku: fields.sku } }), 0)

    const kept = digits(14)
    const other = await mkProduct('editor-other', undefined, { barcode: kept })
    /** A successful save ends in a redirect. */
    const save = (id: string, data: FormData) => updateProduct(id, {}, data).catch((error) => {
      if (String((error as { digest?: unknown }).digest).startsWith('NEXT_REDIRECT')) return { errors: undefined }
      throw error
    })
    const updated = await save(other.id, form({ ...fields, sku: other.sku }))
    assert.match(updated.errors?.barcode?.[0] ?? '', new RegExp(owner.sku), JSON.stringify(updated))
    assert.equal(await barcodeOf(other.sku), kept)

    // A product already sharing a code with its other spelling can still be edited.
    const twin = await mkProduct('editor-twin', undefined, { barcode: upc })
    const edited = await save(twin.id, form({ ...fields, sku: twin.sku, name: 'Edited' }))
    assert.equal(edited.errors, undefined, JSON.stringify(edited))
    assert.equal((await db.product.findUniqueOrThrow({ where: { id: twin.id } })).name, 'Edited')
  })

  await t.test('CSV import: the row is reported and skipped, the others are written', async () => {
    const { importProductsCsv } = await import('@/app/actions/import')
    const { upc, owner } = await taken('import')
    const kept = digits(14)
    const existing = await mkProduct('import-existing', undefined, { barcode: kept })
    const fresh = digits(12)
    const csv = [
      'sku,name,barcode',
      `${existing.sku},Changed,${upc}`,
      `${run}-import-new,New,${upc}`,
      `${run}-import-ok,Ok,${fresh}`,
      `${run}-import-second,Second,0${fresh}`,
    ].join('\n')
    const data = new FormData()
    data.set('file', new File([csv], 'products.csv', { type: 'text/csv' }))
    const startedAt = new Date()
    const result = await importProductsCsv(data) as any
    // The import's summary entry names no product and no user.
    await db.activityLog.deleteMany({ where: { entityType: 'IMPORT', createdAt: { gte: startedAt } } })
    assert.equal(result.skipped, 3, JSON.stringify(result))
    assert.equal(result.created, 1)
    assert.equal(await barcodeOf(existing.sku), kept)
    assert.equal(await barcodeOf(`${run}-import-new`), undefined)
    assert.equal(await barcodeOf(`${run}-import-ok`), fresh)
    assert.ok(result.errors.some((e: string) => /already in use/.test(e)), JSON.stringify(result.errors))
    assert.equal(await barcodeOf(owner.sku), `0${upc}`)
  })

  await t.test('CSV round trip: the batch skips the refused rows only, also when the other spelling arrived after the plan', async () => {
    const { runProductCsvEdit } = await import('@/lib/products/csv-roundtrip/run')
    const { createProductCsvStore } = await import('@/lib/products/csv-roundtrip/store')
    const { upc, owner } = await taken('roundtrip')
    const a = await mkProduct('rt-a', undefined, { barcode: digits(14) })
    const b = await mkProduct('rt-b')
    const code = digits(12)
    const csv = `sku,barcode\n${a.sku},${upc}\n${b.sku},${code}\n`
    const store = createProductCsvStore(db as never)
    const planned = await runProductCsvEdit({ mode: 'apply', text: csv, canUse: () => true, store })
    assert.equal(planned.written, 1, JSON.stringify(planned))
    assert.equal(planned.errorRows, 1)
    assert.equal(await barcodeOf(a.sku), a.barcode)
    assert.equal(await barcodeOf(b.sku), code)

    // The plan saw no owner; the write batch finds it under the lock.
    const late = await mkProduct('rt-late')
    const fine = await mkProduct('rt-fine')
    const fineCode = digits(12)
    const raced = await runProductCsvEdit({
      mode: 'apply', text: `sku,barcode\n${late.sku},${upc}\n${fine.sku},${fineCode}\n`, canUse: () => true,
      store: { ...store, findBarcodeOwners: async () => new Map() },
    })
    assert.equal(raced.written, 1, JSON.stringify(raced))
    assert.equal(raced.errorRows, 1)
    assert.match(raced.errors[0], new RegExp(owner.sku))
    assert.equal(await barcodeOf(late.sku), null)
    assert.equal(await barcodeOf(fine.sku), fineCode)
  })

  await t.test('WooCommerce import: the GTIN is left out and reported, the rest of the product is imported', async () => {
    const { syncWcProductToIms } = await import('@/lib/connectors/woocommerce/sync/product-sync')
    const parent = await taken('wc-parent')
    const child = await taken('wc-child')
    const childOk = digits(12)
    const wcId = 1_000_000 + randomInt(1_000_000)
    wcVariations = [
      { id: wcId + 1, sku: `${run}-wc-v1`, global_unique_id: child.upc, attributes: [], status: 'publish', regular_price: '2' },
      { id: wcId + 2, sku: `${run}-wc-v2`, global_unique_id: childOk, attributes: [], status: 'publish', regular_price: '2' },
    ]
    const result = await syncWcProductToIms({
      id: wcId, sku: `${run}-wc`, name: 'From Woo', type: 'variable', status: 'publish', global_unique_id: parent.upc,
      variations: [wcId + 1, wcId + 2], attributes: [], categories: [], images: [], meta_data: [], dimensions: {},
    } as never)
    assert.equal(result.success, true, JSON.stringify(result))
    assert.equal(await barcodeOf(`${run}-wc`), null)
    assert.equal(await barcodeOf(`${run}-wc-v1`), null)
    assert.equal(await barcodeOf(`${run}-wc-v2`), childOk)
    const imported = await db.product.findUniqueOrThrow({ where: { sku: `${run}-wc` } })
    const warning = await db.activityLog.findFirst({ where: { entityId: imported.id, action: 'wc_gtin_conflict' } })
    assert.match(warning?.description ?? '', new RegExp(`${parent.owner.sku}.*${child.owner.sku}`))
  })
})
