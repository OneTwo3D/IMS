import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * SIMPLE <-> NON_INVENTORY in the product editor (app/actions/products.ts, updateProduct), against a real database.
 * Each allowed and refused case, both directions; the CSV import and the WooCommerce sync keep their own rules.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/product-stock-tracking-type-change.test.ts would have been skipped')
}

const session = { user: { id: 'stock-tracking-op', role: 'ADMIN' } }
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => session,
    requireInternalUser: async () => session,
    requireFreshPermission: async () => session,
    freshAuthFailureResult: () => null,
  },
})
mock.module('@/lib/auth', { namedExports: { auth: async () => null } })
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('next/navigation', { namedExports: { redirect: (url: string) => { throw new Error(`REDIRECT ${url}`) } } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => undefined, pushProductMetadata: async () => ({ success: true }) } })
mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: {
    wcFetch: async () => ({ data: [], totalPages: 1, totalItems: 0, error: null }),
    wcPut: async () => ({ data: null, error: null }),
  },
})

type Type = 'SIMPLE' | 'NON_INVENTORY' | 'KIT'

test('product stock tracking type change', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  const { updateProduct } = await import('@/app/actions/products')
  const { importProductsCsv } = await import('@/app/actions/import')
  const { syncWcProductToIms } = await import('@/lib/connectors/woocommerce/sync/product-sync')
  const { COMPONENT_GRAPH_WRITE_LOCK_KEY } = await import('@/lib/db/advisory-locks')

  const RUN = `ST-${process.pid}-${randomUUID().slice(0, 8)}`
  const warehouse = await db.warehouse.create({ data: { code: `${RUN}-W`, name: `${RUN}-W`, type: 'STANDARD' } })
  const warehouse2 = await db.warehouse.create({ data: { code: `${RUN}-X`, name: `${RUN}-X`, type: 'STANDARD' } })
  const supplier = await db.supplier.create({ data: { name: `${RUN} supplier`, currency: 'GBP' } })

  t.after(async () => {
    const products = (await db.product.findMany({ where: { sku: { startsWith: RUN } }, select: { id: true } })).map((p) => p.id)
    const byProduct = { productId: { in: products } }
    await db.activityLog.deleteMany({ where: { OR: [{ entityId: { in: products } }, { description: { contains: RUN } }] } })
    await db.shoppingSyncLog.deleteMany({ where: { entityId: { in: products } } })
    await db.shipmentLine.deleteMany({ where: { shipment: { order: { orderNumber: { startsWith: RUN } } } } })
    await db.shipment.deleteMany({ where: { order: { orderNumber: { startsWith: RUN } } } })
    await db.salesOrderRefundLine.deleteMany({ where: { refund: { order: { orderNumber: { startsWith: RUN } } } } })
    await db.salesOrderRefund.deleteMany({ where: { order: { orderNumber: { startsWith: RUN } } } })
    await db.salesOrderLine.deleteMany({ where: { order: { orderNumber: { startsWith: RUN } } } })
    await db.salesOrder.deleteMany({ where: { orderNumber: { startsWith: RUN } } })
    await db.stockMovement.deleteMany({ where: byProduct })
    await db.costLayer.deleteMany({ where: byProduct })
    await db.purchaseReceiptLine.deleteMany({ where: { receipt: { po: { reference: { startsWith: RUN } } } } })
    await db.purchaseReceipt.deleteMany({ where: { po: { reference: { startsWith: RUN } } } })
    await db.purchaseOrderLine.deleteMany({ where: { po: { reference: { startsWith: RUN } } } })
    await db.purchaseOrder.deleteMany({ where: { reference: { startsWith: RUN } } })
    await db.productionOrder.deleteMany({ where: { reference: { startsWith: RUN } } })
    await db.bom.deleteMany({ where: { productId: { in: products } } })
    await db.stockTransferLine.deleteMany({ where: byProduct })
    await db.stockTransfer.deleteMany({ where: { reference: { startsWith: RUN } } })
    await db.productComponent.deleteMany({ where: { OR: [byProduct, { componentId: { in: products } }] } })
    await db.stockLevel.deleteMany({ where: byProduct })
    await db.shoppingProductLink.deleteMany({ where: byProduct })
    await db.productSyncMark.deleteMany({ where: byProduct })
    await db.product.deleteMany({ where: { id: { in: products } } })
    await db.supplier.deleteMany({ where: { id: supplier.id } })
    await db.warehouse.deleteMany({ where: { id: { in: [warehouse.id, warehouse2.id] } } })
  })

  let serial = 0
  const mk = (type: Type, extra: Record<string, unknown> = {}) => {
    serial += 1
    return db.product.create({ data: { sku: `${RUN}-${serial}`, name: `${RUN} item ${serial}`, type, ...extra } })
  }
  type P = Awaited<ReturnType<typeof mk>>

  async function edit(product: P, type: string) {
    const form = new FormData()
    form.set('sku', product.sku)
    form.set('name', product.name)
    form.set('type', type)
    form.set('lifecycleStatus', 'ACTIVE')
    try {
      const state = await updateProduct(product.id, {}, form)
      return { saved: false, error: state.errors?.type?.[0] ?? state.message ?? JSON.stringify(state) }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('REDIRECT ')) return { saved: true, error: '' }
      throw error
    }
  }
  const typeOf = async (p: P) => (await db.product.findUniqueOrThrow({ where: { id: p.id } })).type
  const logsOf = (p: P) => db.activityLog.findMany({ where: { entityId: p.id, action: 'updated' } })

  async function allowed(product: P, to: Type) {
    const result = await edit(product, to)
    assert.deepEqual(result, { saved: true, error: '' })
    assert.equal(await typeOf(product), to)
  }
  async function refused(product: P, to: Type, ...expected: RegExp[]) {
    const before = await typeOf(product)
    const result = await edit(product, to)
    assert.equal(result.saved, false, 'must be refused')
    assert.match(result.error, /^Cannot change product type while this product /)
    for (const re of expected) assert.match(result.error, re)
    assert.equal(await typeOf(product), before)
    assert.deepEqual(await logsOf(product), [], 'a refused change is not logged')
  }

  const so = async (product: P, status: 'PROCESSING' | 'COMPLETED' = 'PROCESSING') => {
    serial += 1
    const orderNumber = `${RUN}-SO${serial}`
    await db.salesOrder.create({
      data: {
        orderNumber, status, currency: 'GBP', fxRateToBase: 1, subtotalForeign: 1, subtotalBase: 1, totalForeign: 1, totalBase: 1,
        lines: { create: { productId: product.id, description: 'x', qty: 1, unitPriceForeign: 1, unitPriceBase: 1, totalForeign: 1, totalBase: 1 } },
      },
    })
    return orderNumber
  }
  const po = async (product: P, status: 'PO_SENT' | 'PARTIALLY_RECEIVED' | 'CLOSED' = 'PO_SENT', qtyReceived = 0) => {
    serial += 1
    const reference = `${RUN}-PO${serial}`
    const created = await db.purchaseOrder.create({
      data: {
        reference, supplierId: supplier.id, status, currency: 'GBP', fxRateToBase: 1, subtotalForeign: 1, subtotalBase: 1, totalForeign: 1, totalBase: 1,
        lines: { create: { productId: product.id, qty: 5, qtyReceived, unitCostForeign: 1, unitCostBase: 1, totalForeign: 5, totalBase: 5 } },
      },
      include: { lines: true },
    })
    return { reference, id: created.id, lineId: created.lines[0].id }
  }
  const stock = (product: P, quantity: number, reservedQty = 0) =>
    db.stockLevel.create({ data: { productId: product.id, warehouseId: warehouse.id, quantity, reservedQty } })
  const layer = (product: P, remainingQty: number) =>
    db.costLayer.create({ data: { productId: product.id, warehouseId: warehouse.id, receivedQty: 5, remainingQty, unitCostBase: 1 } })
  const movement = (product: P) =>
    db.stockMovement.create({ data: { type: 'TRANSFER_OUT', productId: product.id, fromWarehouseId: warehouse.id, qty: 1 } })
  const transfer = async (product: P, status: 'DRAFT' | 'CANCELLED' = 'DRAFT') => {
    serial += 1
    const reference = `${RUN}-TR${serial}`
    await db.stockTransfer.create({
      data: { reference, status, fromWarehouseId: warehouse.id, toWarehouseId: warehouse2.id, lines: { create: { productId: product.id, sku: product.sku, qty: 1 } } },
    })
    return reference
  }
  const production = async (component: P) => {
    const output = await mk('SIMPLE', { type: 'BOM' })
    await db.productComponent.create({ data: { productId: output.id, componentId: component.id, qty: 1 } })
    const bom = await db.bom.create({ data: { productId: output.id, name: `${RUN} bom` } })
    serial += 1
    const reference = `${RUN}-MO${serial}`
    await db.productionOrder.create({ data: { reference, bomId: bom.id, outputProductId: output.id, warehouseId: warehouse.id, qtyPlanned: 1 } })
    return reference
  }
  const kitWith = async (...components: P[]) => {
    const kit = await mk('KIT')
    for (const c of components) await db.productComponent.create({ data: { productId: kit.id, componentId: c.id, qty: 1 } })
    return kit
  }

  await t.test('NON_INVENTORY -> SIMPLE: allowed with nothing attached; the shop mapping is kept and the change is logged once', async () => {
    const externalProductId = BigInt(2_000_000 + randomInt(1_000_000))
    const p = await mk('NON_INVENTORY', { externalProductId })
    await db.shoppingProductLink.create({ data: { productId: p.id, connector: 'woocommerce', externalProductId: String(externalProductId) } })
    await allowed(p, 'SIMPLE')
    const after = await db.product.findUniqueOrThrow({ where: { id: p.id }, include: { shoppingLinks: true } })
    assert.equal(after.externalProductId, externalProductId)
    assert.equal(after.shoppingLinks.length, 1)
    const logs = await logsOf(p)
    assert.equal(logs.length, 1)
    assert.match(logs[0].description, /type changed from Non-Inventory to Simple/)
    assert.match(JSON.stringify(logs[0].metadata), /"previousType":"NON_INVENTORY"/)
    // The next WooCommerce pull of the same single product does not turn the type back.
    const synced = await syncWcProductToIms({ id: Number(externalProductId), sku: p.sku, name: p.name, type: 'simple', status: 'publish', variations: [], attributes: [], categories: [], images: [], meta_data: [], dimensions: {} } as never)
    assert.equal(synced.success, true, JSON.stringify(synced))
    assert.equal(await typeOf(p), 'SIMPLE')
  })

  await t.test('SIMPLE -> NON_INVENTORY: allowed with nothing attached; the mapping is kept and the WooCommerce pull leaves it', async () => {
    const externalProductId = BigInt(3_000_000 + randomInt(1_000_000))
    const p = await mk('SIMPLE', { externalProductId })
    await allowed(p, 'NON_INVENTORY')
    assert.equal((await db.product.findUniqueOrThrow({ where: { id: p.id } })).externalProductId, externalProductId)
    assert.match((await logsOf(p))[0].description, /type changed from Simple to Non-Inventory/)
    const synced = await syncWcProductToIms({ id: Number(externalProductId), sku: p.sku, name: p.name, type: 'simple', status: 'publish', variations: [], attributes: [], categories: [], images: [], meta_data: [], dimensions: {} } as never)
    assert.equal(synced.success, true, JSON.stringify(synced))
    assert.equal(await typeOf(p), 'NON_INVENTORY')
  })

  await t.test('NON_INVENTORY -> SIMPLE: open purchase order with nothing received, closed sales order, cancelled transfer are allowed', async () => {
    const p = await mk('NON_INVENTORY')
    await po(p)
    await so(p, 'COMPLETED')
    await transfer(p, 'CANCELLED')
    await stock(p, 0)
    await allowed(p, 'SIMPLE')
  })

  await t.test('NON_INVENTORY -> SIMPLE: stock history is refused', async () => {
    const moved = await mk('NON_INVENTORY')
    await movement(moved)
    await refused(moved, 'SIMPLE', /has stock history/)
    const layered = await mk('NON_INVENTORY')
    await layer(layered, 0)
    await refused(layered, 'SIMPLE', /has stock history/)
    const stocked = await mk('NON_INVENTORY')
    await stock(stocked, 3)
    await refused(stocked, 'SIMPLE', /has stock on hand \(3\)/)
    const reserved = await mk('NON_INVENTORY')
    await stock(reserved, 2, 2)
    await refused(reserved, 'SIMPLE', /has reserved stock \(2\)/)
  })

  await t.test('NON_INVENTORY -> SIMPLE: open documents are refused and named', async () => {
    const sold = await mk('NON_INVENTORY')
    const orders = [await so(sold), await so(sold), await so(sold), await so(sold), await so(sold)]
    const result = await edit(sold, 'SIMPLE')
    assert.match(result.error, /is on open orders \S+, \S+, \S+ and 2 more$/)
    assert.equal(orders.filter((o) => result.error.includes(o)).length, 3)
    const one = await mk('NON_INVENTORY')
    const number = await so(one)
    await refused(one, 'SIMPLE', new RegExp(`is on open order ${number}$`))
    const made = await mk('NON_INVENTORY')
    await refused(made, 'SIMPLE', new RegExp(`is on open manufacturing order ${await production(made)}`))
    const moving = await mk('NON_INVENTORY')
    await refused(moving, 'SIMPLE', new RegExp(`is on open stock transfer ${await transfer(moving)}`))
  })

  await t.test('NON_INVENTORY -> SIMPLE: any booked receipt is refused, on an open or closed purchase order', async () => {
    const partly = await mk('NON_INVENTORY')
    const a = await po(partly, 'PARTIALLY_RECEIVED', 2)
    await refused(partly, 'SIMPLE', new RegExp(`has goods received on purchase order ${a.reference}`))
    const receipted = await mk('NON_INVENTORY')
    const b = await po(receipted, 'CLOSED', 0)
    await db.purchaseReceipt.create({ data: { poId: b.id, lines: { create: { poLineId: b.lineId, qtyReceived: 1 } } } })
    await refused(receipted, 'SIMPLE', new RegExp(`has goods received on purchase order ${b.reference}`))
  })

  await t.test('NON_INVENTORY -> SIMPLE: a kit with an open order, also through a nested kit, is refused; without one it is allowed', async () => {
    const wrap = await mk('NON_INVENTORY')
    const kit = await kitWith(wrap, await mk('SIMPLE'))
    const outer = await kitWith(kit)
    const number = await so(outer)
    await refused(wrap, 'SIMPLE', new RegExp(`is part of kit ${outer.sku} on open order ${number}`))
    const free = await mk('NON_INVENTORY')
    const freeKit = await kitWith(free, await mk('SIMPLE'))
    await so(freeKit, 'COMPLETED')
    await allowed(free, 'SIMPLE')
  })

  await t.test('SIMPLE -> NON_INVENTORY: stock, reservations, cost layers and open documents are refused', async () => {
    const stocked = await mk('SIMPLE')
    await stock(stocked, 1.5)
    await refused(stocked, 'NON_INVENTORY', /has stock on hand \(1\.5\)/)
    const reserved = await mk('SIMPLE')
    await stock(reserved, 1, 1)
    await refused(reserved, 'NON_INVENTORY', /has reserved stock \(1\)/)
    const layered = await mk('SIMPLE')
    await layer(layered, 2)
    await refused(layered, 'NON_INVENTORY', /has stock left in its cost records/)
    const sold = await mk('SIMPLE')
    await refused(sold, 'NON_INVENTORY', new RegExp(`is on open order ${await so(sold)}`))
    const bought = await mk('SIMPLE')
    const open = await po(bought)
    await refused(bought, 'NON_INVENTORY', new RegExp(`is on open purchase order ${open.reference}`))
    const made = await mk('SIMPLE')
    await refused(made, 'NON_INVENTORY', new RegExp(`is on open manufacturing order ${await production(made)}`))
    const moving = await mk('SIMPLE')
    await refused(moving, 'NON_INVENTORY', new RegExp(`is on open stock transfer ${await transfer(moving)}`))
  })

  await t.test('SIMPLE -> NON_INVENTORY: closed history does not block', async () => {
    const p = await mk('SIMPLE')
    await stock(p, 0)
    await layer(p, 0)
    await movement(p)
    await so(p, 'COMPLETED')
    await po(p, 'CLOSED', 5)
    await transfer(p, 'CANCELLED')
    await allowed(p, 'NON_INVENTORY')
  })

  await t.test('SIMPLE -> NON_INVENTORY: a kit with an open order, or a kit left without a stock item, is refused', async () => {
    const part = await mk('SIMPLE')
    const kit = await kitWith(part, await mk('SIMPLE'))
    const number = await so(kit)
    await refused(part, 'NON_INVENTORY', new RegExp(`is part of kit ${kit.sku} on open order ${number}`))
    const only = await mk('SIMPLE')
    const lonely = await kitWith(only, await mk('NON_INVENTORY'))
    await refused(only, 'NON_INVENTORY', new RegExp(`is the only stock item in kit ${lonely.sku}`))
    const spare = await mk('SIMPLE')
    await kitWith(spare, await mk('SIMPLE'))
    await allowed(spare, 'NON_INVENTORY')
  })

  await t.test('other types stay refused in both directions', async () => {
    const service = await mk('NON_INVENTORY')
    for (const to of ['KIT', 'BOM', 'VARIABLE']) {
      const result = await edit(service, to)
      assert.equal(result.saved, false, to)
      assert.equal(await typeOf(service), 'NON_INVENTORY')
    }
    const kit = await mk('KIT')
    assert.equal((await edit(kit, 'NON_INVENTORY')).saved, false)
    assert.equal(await typeOf(kit), 'KIT')
  })

  await t.test('the CSV import still refuses the change, both directions', async () => {
    for (const [from, to] of [['NON_INVENTORY', 'SIMPLE'], ['SIMPLE', 'NON_INVENTORY']] as const) {
      const p = await mk(from)
      for (const mode of ['preview', 'execute']) {
        const data = new FormData()
        data.set('file', new File([`sku,name,type\n${p.sku},${p.name},${to}`], 'products.csv', { type: 'text/csv' }))
        data.set('mode', mode)
        const result = await importProductsCsv(data)
        assert.match((result.errors ?? []).join('\n'), /cannot be transformed through the standard editor/, `${from} -> ${to} ${mode}`)
      }
      assert.equal(await typeOf(p), from)
    }
  })

  await t.test('a blocker that arrives between the first check and the write is refused, and nothing is logged', async () => {
    const p = await mk('NON_INVENTORY')
    let release!: () => void
    const released = new Promise<void>((resolve) => { release = resolve })
    let locked!: () => void
    const isLocked = new Promise<void>((resolve) => { locked = resolve })
    const holder = db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${COMPONENT_GRAPH_WRITE_LOCK_KEY})`
      locked()
      await released
    }, { timeout: 60_000 })
    await isLocked
    const pending = edit(p, 'SIMPLE')
    try {
      // The editor has passed its first check once it is queued on the graph lock.
      for (let attempt = 0; ; attempt += 1) {
        const [{ waiting }] = await db.$queryRaw<Array<{ waiting: bigint }>>`SELECT count(*) AS waiting FROM pg_locks l JOIN pg_database d ON d.oid = l.database WHERE l.locktype = 'advisory' AND NOT l.granted AND d.datname = current_database()`
        if (waiting > BigInt(0)) break
        assert.ok(attempt < 500, 'the editor never reached the graph lock')
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      await movement(p)
    } finally {
      release()
      await holder
    }
    const result = await pending
    assert.equal(result.saved, false)
    assert.match(result.error, /has stock history/)
    assert.equal(await typeOf(p), 'NON_INVENTORY')
    assert.deepEqual(await logsOf(p), [])
  })

  // A closed order with one line per product, and the accounting state the daily batch works from.
  type Books = { deferred?: boolean; allocated?: boolean; invoiced?: boolean; refundStatus?: 'FULL' | 'PARTIAL'; shipped?: 'unjournaled' | 'journaled' | 'release'; recipeStored?: boolean }
  async function closed(products: P[], books: Books) {
    serial += 1
    const orderNumber = `${RUN}-CL${serial}`
    const order = await db.salesOrder.create({
      data: {
        orderNumber, status: 'COMPLETED', currency: 'GBP', fxRateToBase: 1, subtotalForeign: 10, subtotalBase: 10, totalForeign: 10, totalBase: 10,
        paidAt: new Date(), shippedAt: new Date(),
        refundStatus: books.refundStatus ?? 'NONE',
        accountingInvoiceId: books.invoiced || books.deferred ? `${orderNumber}-INV` : null,
        revenueDeferredDate: books.deferred ? new Date() : null,
        unearnedRevenueAmount: books.deferred ? 10 : null,
        inventoryAllocatedDate: books.allocated ? new Date() : null,
        lines: {
          create: products.map((product) => ({
            productId: product.id, description: 'x', qty: 1, unitPriceForeign: 1, unitPriceBase: 1, totalForeign: 1, totalBase: 1,
            ...(books.recipeStored ? { fulfillmentRequirements: { productId: product.id, requirements: [] } } : {}),
          })),
        },
      },
    })
    if (books.shipped) {
      await db.shipment.create({
        data: {
          orderId: order.id, warehouseId: warehouse.id, status: 'SHIPPED', shippedAt: new Date(),
          releaseOnly: books.shipped === 'release',
          shipmentJournalDate: books.shipped === 'journaled' ? new Date() : null,
        },
      })
    }
    return orderNumber
  }
  const unbooked = (order: string) => new RegExp(`is on order ${order}, which is not fully booked in the accounts yet$`)

  await t.test('NON_INVENTORY -> SIMPLE: an order the accounts still have to release without a shipment is refused', async () => {
    for (const books of [{ deferred: true, allocated: true }, { deferred: true }, { invoiced: true }] satisfies Books[]) {
      const p = await mk('NON_INVENTORY')
      const number = await closed([p, await mk('NON_INVENTORY')], books)
      await refused(p, 'SIMPLE', unbooked(number))
    }
  })

  await t.test('NON_INVENTORY -> SIMPLE: orders that are booked, or will never be posted, do not block', async () => {
    const p = await mk('NON_INVENTORY')
    await closed([p], {}) // nothing was ever posted for it (posting off, or before posting started)
    await closed([p], { deferred: true, allocated: true, shipped: 'release' })
    await closed([p], { deferred: true, allocated: true, shipped: 'journaled' })
    await closed([p], { deferred: true, allocated: true, refundStatus: 'FULL' })
    await closed([p, await mk('SIMPLE')], { deferred: true, allocated: true }) // never owed a no-shipment release
    await allowed(p, 'SIMPLE')
  })

  await t.test('SIMPLE -> NON_INVENTORY: an unshipped closed order that would then be released without its cost is refused', async () => {
    for (const books of [{ deferred: true, allocated: true }, { deferred: true }, { invoiced: true }] satisfies Books[]) {
      const p = await mk('SIMPLE')
      const number = await closed([p, await mk('NON_INVENTORY')], books)
      await refused(p, 'NON_INVENTORY', unbooked(number))
    }
    const many = await mk('SIMPLE')
    for (let i = 0; i < 4; i += 1) await closed([many], { deferred: true, allocated: true })
    const result = await edit(many, 'NON_INVENTORY')
    assert.match(result.error, /is on orders \S+, \S+, \S+ and 1 more, which are not fully booked in the accounts yet$/)
  })

  await t.test('SIMPLE -> NON_INVENTORY: shipped orders waiting for the shipment batch, and orders never posted, do not block', async () => {
    const p = await mk('SIMPLE')
    await closed([p], {})
    await closed([p], { deferred: true, allocated: true, shipped: 'unjournaled' })
    await closed([p], { invoiced: true, shipped: 'unjournaled' })
    await closed([p, await mk('SIMPLE')], { deferred: true, allocated: true })
    await allowed(p, 'NON_INVENTORY')
    // The shipped one still has a shipment, so the no-shipment release cannot take it as well.
    const { NO_SHIPMENT_RELEASE_ORDER_WHERE } = await import('@/lib/domain/accounting/no-shipment-release')
    const released = await db.salesOrder.count({ where: { AND: [NO_SHIPMENT_RELEASE_ORDER_WHERE, { lines: { some: { productId: p.id } } }, { shipments: { some: {} } }] } })
    assert.equal(released, 0)
  })

  /** A refund of `qty` of the order's line for `product`. */
  async function refundOf(orderNumber: string, product: P, qty: number) {
    const line = await db.salesOrderLine.findFirstOrThrow({ where: { order: { orderNumber }, productId: product.id }, select: { id: true, orderId: true } })
    await db.salesOrder.update({ where: { id: line.orderId }, data: { refundStatus: 'PARTIAL' } })
    await db.salesOrderRefund.create({
      data: {
        orderId: line.orderId, totalForeign: qty, totalBase: qty, totalsBasis: 'NET',
        lines: { create: { salesOrderLineId: line.id, productId: product.id, description: 'x', qty, unitPriceForeign: 1, unitPriceBase: 1, totalForeign: qty, totalBase: qty } },
      },
    })
  }
  const owedRelease = { deferred: true, allocated: true } satisfies Books
  const ofTwo = (orderNumber: string) => db.salesOrderLine.updateMany({ where: { order: { orderNumber } }, data: { qty: 2 } })

  await t.test('either direction: an order with another goods line only partly refunded owes no release and does not block', async () => {
    for (const [from, to] of [['NON_INVENTORY', 'SIMPLE'], ['SIMPLE', 'NON_INVENTORY']] as const) {
      const p = await mk(from)
      const goods = await mk('SIMPLE')
      const number = await closed([p, goods], owedRelease)
      await ofTwo(number)
      await refundOf(number, goods, 1)
      await allowed(p, to)
    }
  })

  await t.test('either direction: an order with every other goods unit refunded still blocks', async () => {
    for (const [from, to] of [['NON_INVENTORY', 'SIMPLE'], ['SIMPLE', 'NON_INVENTORY']] as const) {
      const p = await mk(from)
      const goods = await mk('SIMPLE')
      const number = await closed([p, goods], owedRelease)
      await ofTwo(number)
      await refundOf(number, goods, 1)
      await refundOf(number, goods, 1)
      await refused(p, to, unbooked(number))
    }
  })

  await t.test('NON_INVENTORY -> SIMPLE: a partly refunded order whose shipment is not journaled yet is refused while the line is not all refunded', async () => {
    const service = await mk('NON_INVENTORY')
    const goods = await mk('SIMPLE')
    const number = await closed([service, goods], { ...owedRelease, shipped: 'unjournaled' })
    await ofTwo(number)
    await refundOf(number, goods, 1)
    await refused(service, 'SIMPLE', unbooked(number))
  })

  await t.test('NON_INVENTORY -> SIMPLE: such an order does not block once journaled, never posted, not refunded, or with the line refunded', async () => {
    const service = await mk('NON_INVENTORY')
    const goods = await mk('SIMPLE')
    for (const books of [{ ...owedRelease, shipped: 'journaled' }, { shipped: 'unjournaled' }] satisfies Books[]) {
      const number = await closed([service, goods], books)
      await ofTwo(number)
      await refundOf(number, goods, 1)
    }
    await closed([service, goods], { ...owedRelease, shipped: 'unjournaled' })
    await refundOf(await closed([service, goods], { ...owedRelease, shipped: 'unjournaled' }), service, 1)
    await allowed(service, 'SIMPLE')
  })

  await t.test('SIMPLE -> NON_INVENTORY: refused only where the product is the order\'s only goods and its shipment is not journaled', async () => {
    const only = await mk('SIMPLE')
    const number = await closed([only, await mk('NON_INVENTORY')], { ...owedRelease, shipped: 'unjournaled' })
    await ofTwo(number)
    await refundOf(number, only, 1)
    await refused(only, 'NON_INVENTORY', unbooked(number))

    const beside = await mk('SIMPLE')
    const other = await closed([beside, await mk('SIMPLE')], { ...owedRelease, shipped: 'unjournaled' })
    await ofTwo(other)
    await refundOf(other, beside, 1)
    await allowed(beside, 'NON_INVENTORY')
  })

  await t.test('a kit order shipped but not journaled, with no stored recipe, is refused both directions', async () => {
    for (const [from, to] of [['NON_INVENTORY', 'SIMPLE'], ['SIMPLE', 'NON_INVENTORY']] as const) {
      const part = await mk(from)
      const kit = await kitWith(part, await mk('SIMPLE'))
      const number = await closed([kit], { deferred: true, allocated: true, shipped: 'unjournaled' })
      await refused(part, to, unbooked(number))
      const stored = await mk(from)
      const storedKit = await kitWith(stored, await mk('SIMPLE'))
      await closed([storedKit], { deferred: true, allocated: true, shipped: 'unjournaled', recipeStored: true })
      await closed([storedKit], { deferred: true, allocated: true, shipped: 'journaled' })
      await allowed(stored, to)
    }
  })

  await t.test('stock rows that cancel out across warehouses still block', async () => {
    const { validateProductStructureChange } = await import('@/lib/products/type-transforms')
    const rollback = new Error('rollback')
    for (const [from, to] of [['NON_INVENTORY', 'SIMPLE'], ['SIMPLE', 'NON_INVENTORY']] as const) {
      const p = await mk(from)
      let message = ''
      // Negative rows are refused by database checks, so they are lifted inside a transaction that is rolled back.
      await assert.rejects(db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('ALTER TABLE stock_levels DROP CONSTRAINT stock_levels_quantity_nonnegative, DROP CONSTRAINT stock_levels_reserved_nonnegative, DROP CONSTRAINT stock_levels_reserved_qty_lte_quantity')
        await tx.stockLevel.create({ data: { productId: p.id, warehouseId: warehouse.id, quantity: 5, reservedQty: 2 } })
        await tx.stockLevel.create({ data: { productId: p.id, warehouseId: warehouse2.id, quantity: -5, reservedQty: -2 } })
        const result = await validateProductStructureChange({ productId: p.id, type: to, client: tx, allowStockTrackingChange: true })
        message = result.ok ? '' : result.message ?? ''
        throw rollback
      }), rollback)
      assert.match(message, /has stock on hand \(5 and -5\)/)
      assert.match(message, /has reserved stock \(2 and -2\)/)
    }
  })
})
