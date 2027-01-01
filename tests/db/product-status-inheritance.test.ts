import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomInt, randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * Variations take their parent's lifecycle status while the parent is not Active (lib/products/status-inheritance.ts),
 * through every writer, against a real database. Every assertion is scoped to this run's own products.
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/product-status-inheritance.test.ts would have been skipped')
}

type Status = 'DRAFT' | 'ACTIVE' | 'EOL' | 'ARCHIVED' | 'COMPONENT'

const session = { user: { id: undefined as unknown as string, role: 'ADMIN', name: 'Test', email: 'status@example.test' } }
const stockQueued: Array<{ ids: string[]; force: boolean }> = []
let shopVariations: unknown[] = []

mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('next/navigation', { namedExports: { redirect: (url: string) => { throw new Error(`REDIRECT ${url}`) } } })
mock.module('@/lib/shopping', {
  namedExports: {
    enqueueStockSync: async (ids: string[], _reason: string, options?: { force?: boolean }) => { stockQueued.push({ ids: [...ids], force: options?.force === true }) },
    pushProductMetadata: async () => ({ success: true }),
  },
})
mock.module('@/lib/connectors/woocommerce/api', {
  namedExports: {
    wcFetch: async (path: string, params?: { page?: string }) => ({
        data: path.endsWith('/variations') && (params?.page ?? '1') === '1' ? shopVariations : [], totalPages: 1, totalItems: 0, error: null,
      }),
    wcPut: async () => ({ data: null, error: null }),
    wcPost: async () => ({ data: null, error: null }),
  },
})

test('variations follow a parent that is not Active', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const auth = await import('@/lib/auth/server')
  mock.module('@/lib/auth/server', {
    namedExports: { ...auth, ...Object.fromEntries(Object.keys(auth).filter((k) => k.startsWith('require')).map((k) => [k, async () => session])) },
  })
  const dispatch = await import('@/lib/domain/wms/product-sync-dispatch')
  mock.module('@/lib/domain/wms/product-sync-dispatch', {
    namedExports: { ...dispatch, isAnyWmsConnectorEnabled: async () => true, scheduleWmsProductSync: () => undefined, syncWmsProductNow: async () => undefined },
  })
  const { db } = await import('@/lib/db')
  const { updateProduct, bulkDeactivateProducts, deleteOrDeactivateVariant, getProduct } = await import('@/app/actions/products')
  const { importProductsCsv } = await import('@/app/actions/import')
  const { syncWcProductToIms } = await import('@/lib/connectors/woocommerce/sync/product-sync')
  const { archiveExhaustedEolProducts } = await import('@/lib/domain/inventory/product-lifecycle-archive')
  const { createProductCsvStore } = await import('@/lib/products/csv-roundtrip/store')
  const { GET: exportProducts } = await import('@/app/api/export/products/route')

  const RUN = `SI-${process.pid}-${randomUUID().slice(0, 8)}`
  const warehouse = await db.warehouse.create({ data: { code: `${RUN}-W`, name: `${RUN}-W`, type: 'STANDARD', syncToStore: true } })

  t.after(async () => {
    const ids = (await db.product.findMany({ where: { sku: { startsWith: RUN } }, select: { id: true } })).map((p) => p.id)
    const byProduct = { productId: { in: ids } }
    await db.activityLog.deleteMany({ where: { OR: [{ entityId: { in: ids } }, { description: { contains: RUN } }] } })
    await db.shoppingSyncLog.deleteMany({ where: { entityId: { in: ids } } })
    for (const id of ids) await db.integrationOutbox.deleteMany({ where: { payloadJson: { path: ['productId'], equals: id } } })
    await db.stockLevel.deleteMany({ where: byProduct })
    await db.productSyncMark.deleteMany({ where: byProduct })
    await db.productOption.deleteMany({ where: byProduct })
    await db.product.deleteMany({ where: { parentId: { in: ids } } })
    await db.product.deleteMany({ where: { id: { in: ids } } })
    await db.warehouse.deleteMany({ where: { id: warehouse.id } })
  })

  let serial = 0
  /** A parent with one variation per own status given (rows as a writer of this code leaves them: parent Active). */
  async function family(...owns: Status[]) {
    serial += 1
    const parent = await db.product.create({ data: { sku: `${RUN}-P${serial}`, name: `${RUN} parent ${serial}`, type: 'VARIABLE', ownLifecycleStatus: 'ACTIVE' } })
    const children = []
    for (const [index, own] of owns.entries()) {
      children.push(await db.product.create({
        data: {
          sku: `${RUN}-P${serial}-${index}`, name: `${RUN} child ${serial}-${index}`, type: 'VARIANT', parentId: parent.id,
          lifecycleStatus: own, ownLifecycleStatus: own, active: own !== 'ARCHIVED',
        },
      }))
    }
    return { parent, children }
  }

  type Row = { id: string; sku: string; name: string; type: string; parentId: string | null }
  async function edit(product: Row, lifecycleStatus: Status, extra: Record<string, string> = {}) {
    const form = new FormData()
    form.set('sku', product.sku)
    form.set('name', product.name)
    form.set('type', product.type)
    if (product.parentId) form.set('parentId', product.parentId)
    form.set('lifecycleStatus', lifecycleStatus)
    for (const [key, value] of Object.entries(extra)) form.set(key, value)
    try {
      const state = await updateProduct(product.id, {}, form)
      assert.fail(`not saved: ${JSON.stringify(state)}`)
    } catch (error) {
      if (!(error instanceof Error && error.message.startsWith('REDIRECT '))) throw error
    }
  }

  const read = async (id: string) => {
    const row = await db.product.findUniqueOrThrow({ where: { id }, select: { lifecycleStatus: true, ownLifecycleStatus: true, active: true } })
    return `${row.lifecycleStatus}/${row.ownLifecycleStatus ?? '-'}/${row.active ? 'on' : 'off'}`
  }
  const readAll = (rows: Array<{ id: string }>) => Promise.all(rows.map((row) => read(row.id)))
  const marks = (rows: Array<{ id: string }>) => db.productSyncMark.count({ where: { productId: { in: rows.map((r) => r.id) }, warehousePending: true } })
  const queued = (id: string) => stockQueued.filter((entry) => entry.ids.includes(id))

  await t.test('draft, end of life and archive on the parent, and back, with mixed own statuses', async () => {
    const { parent, children } = await family('ACTIVE', 'DRAFT', 'EOL', 'ARCHIVED', 'COMPONENT')
    const original = ['ACTIVE/ACTIVE/on', 'DRAFT/DRAFT/on', 'EOL/EOL/on', 'ARCHIVED/ARCHIVED/off', 'COMPONENT/COMPONENT/on']
    const under = {
      DRAFT: ['DRAFT/ACTIVE/on', 'DRAFT/DRAFT/on', 'DRAFT/EOL/on', 'ARCHIVED/ARCHIVED/off', 'DRAFT/COMPONENT/on'],
      EOL: ['EOL/ACTIVE/on', 'DRAFT/DRAFT/on', 'EOL/EOL/on', 'ARCHIVED/ARCHIVED/off', 'COMPONENT/COMPONENT/on'],
      ARCHIVED: ['ARCHIVED/ACTIVE/off', 'ARCHIVED/DRAFT/off', 'ARCHIVED/EOL/off', 'ARCHIVED/ARCHIVED/off', 'ARCHIVED/COMPONENT/off'],
    } as const
    // Straight from one parent status to the next, then back to Active.
    for (const status of ['DRAFT', 'EOL', 'ARCHIVED', 'ACTIVE', 'DRAFT', 'ACTIVE'] as const) {
      stockQueued.length = 0
      await edit(parent, status)
      assert.deepEqual(await readAll(children), status === 'ACTIVE' ? original : under[status], status)
      assert.ok(queued(children[0]!.id).length > 0, 'stock sync queued')
      if (status === 'ARCHIVED') assert.ok(queued(children[0]!.id).every((entry) => entry.force))
      // Own Archived shows Archived throughout, so nothing about it changes.
      assert.equal(queued(children[3]!.id).length, 0, status)
    }
    assert.equal(await db.activityLog.count({ where: { entityId: parent.id, action: 'variation_status_followed_parent' } }), 6)
  })

  await t.test('a variation keeps its own status editable under a parent that is not Active', async () => {
    const { parent, children: [child] } = await family('ACTIVE')
    await edit(parent, 'DRAFT')
    const detail = await getProduct(child!.id)
    assert.deepEqual([detail?.lifecycleStatus, detail?.ownLifecycleStatus, detail?.parentLifecycleStatus], ['DRAFT', 'ACTIVE', 'DRAFT'])
    await edit(child!, 'EOL')
    assert.equal(await read(child!.id), 'DRAFT/EOL/on')
    assert.equal(await db.activityLog.count({ where: { entityId: child!.id, action: 'variation_own_status_changed' } }), 1)
    await edit(parent, 'ACTIVE')
    assert.equal(await read(child!.id), 'EOL/EOL/on')
  })

  await t.test('a KIT variation follows too, and moving a variation between parents re-derives it', async () => {
    const hidden = await family()
    const open = await family()
    await edit(hidden.parent, 'DRAFT')
    const kit = await db.product.create({ data: { sku: `${RUN}-KIT`, name: `${RUN} kit`, type: 'KIT', parentId: open.parent.id, ownLifecycleStatus: 'ACTIVE' } })
    await edit({ ...kit, parentId: hidden.parent.id }, 'ACTIVE')
    assert.equal(await read(kit.id), 'DRAFT/ACTIVE/on')
    await edit({ ...kit, parentId: null }, 'ACTIVE')
    assert.equal(await read(kit.id), 'ACTIVE/ACTIVE/on')
  })

  await t.test('a parent change and a variation edit at the same moment leave the right status', async () => {
    const { parent, children: [child] } = await family('ACTIVE')
    for (let round = 0; round < 12; round++) {
      const parentStatus: Status = round % 2 === 0 ? 'DRAFT' : 'ACTIVE'
      const own: Status = round % 3 === 0 ? 'EOL' : 'ACTIVE'
      await Promise.all([edit(parent, parentStatus), edit(child!, own)])
      assert.equal(await read(child!.id), `${parentStatus === 'ACTIVE' ? own : parentStatus}/${own}/on`, `round ${round}`)
    }
  })

  await t.test('deactivate and bulk deactivate: the warehouse is queued only with the sync permission', async () => {
    for (const [role, expected] of [['WAREHOUSE', 0], ['ADMIN', 1]] as const) {
      session.user.role = role
      const bulk = await family('ACTIVE')
      stockQueued.length = 0
      await bulkDeactivateProducts([bulk.parent.id])
      assert.equal(await read(bulk.children[0]!.id), 'EOL/ACTIVE/on')
      assert.ok(queued(bulk.children[0]!.id).length > 0, 'shop stock sync queued')
      assert.equal(await marks(bulk.children), expected, `${role} bulk deactivate`)

      const single = await family('ACTIVE')
      await db.product.update({ where: { id: single.parent.id }, data: { lifecycleStatus: 'DRAFT', ownLifecycleStatus: 'DRAFT' } })
      // Saved before this rule: the variation still shows Active; deactivating it brings it in line.
      assert.equal((await deleteOrDeactivateVariant(single.children[0]!.id, true)).action, 'deactivated')
      assert.equal(await read(single.children[0]!.id), 'DRAFT/EOL/on')
    }
    session.user.role = 'ADMIN'
  })

  await t.test('CSV import of a parent: variations follow; the warehouse is queued only with the sync permission', async () => {
    for (const [role, expected] of [['WAREHOUSE', 0], ['ADMIN', 1]] as const) {
      session.user.role = role
      const { parent, children } = await family('ACTIVE')
      stockQueued.length = 0
      const form = new FormData()
      form.set('file', new File([`sku,name,type,lifecycleStatus\n${parent.sku},${parent.name},VARIABLE,DRAFT\n`], 'p.csv', { type: 'text/csv' }))
      const result = await importProductsCsv(form)
      assert.equal((result as { updated?: number }).updated, 1, JSON.stringify(result))
      assert.equal(await read(children[0]!.id), 'DRAFT/ACTIVE/on')
      assert.ok(queued(children[0]!.id).length > 0, 'shop stock sync queued')
      assert.equal(await marks(children), expected, `${role} import`)
    }
    session.user.role = 'ADMIN'
  })

  await t.test('export and import again keeps the own status of a hidden variation', async () => {
    const { parent, children } = await family('ACTIVE', 'EOL')
    await edit(parent, 'ARCHIVED')
    const csv = await (await exportProducts(new Request('http://localhost/api/export/products'))).text()
    const lines = csv.replace(/^\uFEFF/, '').split(/\r?\n/)
    const file = [lines[0]!, ...lines.filter((line) => line.includes(parent.sku))].join('\n')
    const form = new FormData()
    form.set('file', new File([file], 'p.csv', { type: 'text/csv' }))
    const result = await importProductsCsv(form)
    assert.equal((result as { updated?: number }).updated, 3, JSON.stringify(result))
    assert.deepEqual(await readAll(children), ['ARCHIVED/ACTIVE/off', 'ARCHIVED/EOL/off'])
    await edit(parent, 'ACTIVE')
    assert.deepEqual(await readAll(children), ['ACTIVE/ACTIVE/on', 'EOL/EOL/on'])
  })

  await t.test('the bulk-edit round trip writes own statuses; a parent in an earlier batch does not make a variation stale', async () => {
    const { parent, children: [child] } = await family('ACTIVE')
    const store = createProductCsvStore(db)
    const [parentRow, childRow] = await Promise.all([parent.sku, child!.sku].map(async (sku) => (await store.findProductsBySku([sku]))[0]!))
    const columns = (await import('@/lib/products/csv-roundtrip/columns')).PRODUCT_CSV_COLUMNS.filter((c) => c.key === 'lifecycleStatus')
    const change = (row: typeof parentRow, value: Status) => ({
      id: row!.id, sku: row!.sku, expectedUpdatedAt: row!.updatedAt,
      changes: [{ column: 'lifecycleStatus', label: 'Lifecycle status', field: 'lifecycleStatus' as const, from: '', to: value, value }],
    })
    assert.equal((await store.writeBatch([change(parentRow, 'DRAFT')], columns)).written, 1)
    assert.equal((await store.writeBatch([change(childRow, 'EOL')], columns)).written, 1)
    assert.equal(await read(child!.id), 'DRAFT/EOL/on')
    assert.equal((await store.findProductsBySku([child!.sku]))[0]!.lifecycleStatus, 'EOL', 'the round trip reads the own status')
  })

  await t.test('shop import: a draft parent hides a published variation; publishing the parent brings it back; EOL survives', async () => {
    const wcId = 1_000_000_000 + randomInt(100_000_000)
    const sku = `${RUN}-WC`
    const variation = (id: number, childSku: string) => ({
      id, sku: childSku, status: 'publish', description: '', regular_price: '10', sale_price: '', weight: '', dimensions: { length: '', width: '', height: '' }, attributes: [], meta_data: [],
    })
    shopVariations = [variation(wcId + 1, `${sku}-A`), variation(wcId + 2, `${sku}-B`)]
    const shop = async (status: string) => {
      const result = await syncWcProductToIms({
        id: wcId, sku, name: `${RUN} shop parent`, type: 'variable', status, description: '', short_description: '', regular_price: '', sale_price: '',
        weight: '', dimensions: { length: '', width: '', height: '' }, images: [], categories: [], attributes: [], meta_data: [], variations: [wcId + 1, wcId + 2],
      } as never)
      assert.equal(result.success, true, JSON.stringify(result))
    }
    await shop('draft')
    const rows = await db.product.findMany({ where: { sku: { startsWith: `${sku}-` } }, orderBy: { sku: 'asc' } })
    const parent = await db.product.findUniqueOrThrow({ where: { sku } })
    assert.deepEqual(await readAll(rows), ['DRAFT/ACTIVE/on', 'DRAFT/ACTIVE/on'])
    await shop('publish')
    assert.deepEqual(await readAll(rows), ['ACTIVE/ACTIVE/on', 'ACTIVE/ACTIVE/on'])
    await edit(rows[1]!, 'EOL')
    await shop('publish')
    assert.deepEqual(await readAll(rows), ['ACTIVE/ACTIVE/on', 'EOL/EOL/on'])
    // A variation the shop no longer lists still follows the parent.
    shopVariations = [variation(wcId + 1, `${sku}-A`)]
    await shop('draft')
    assert.deepEqual(await readAll(rows), ['DRAFT/ACTIVE/on', 'DRAFT/EOL/on'])
    await edit(parent, 'ARCHIVED')
    await shop('publish')
    assert.equal(await read(parent.id), 'ARCHIVED/ARCHIVED/off', 'Archived set in IMS survives the shop')
    assert.deepEqual(await readAll(rows), ['ARCHIVED/ACTIVE/off', 'ARCHIVED/EOL/off'])
  })

  await t.test('auto-archive: an inherited EOL is never archived on its own', async () => {
    const hidden = await family('EOL', 'ACTIVE')
    await edit(hidden.parent, 'EOL')
    const open = await family('EOL', 'ACTIVE')
    const all = [hidden.parent, ...hidden.children, open.parent, ...open.children]
    const run = () => archiveExhaustedEolProducts({
      client: {
        $transaction: db.$transaction.bind(db),
        product: { findMany: (args: { where: object }) => db.product.findMany({ ...args, where: { AND: [args.where, { id: { in: all.map((p) => p.id) } }] } }) },
      } as never,
    })
    // Stock on a variation keeps the whole family.
    await db.stockLevel.create({ data: { productId: hidden.children[1]!.id, warehouseId: warehouse.id, quantity: 1, reservedQty: 0 } })
    await run()
    assert.deepEqual(await readAll(hidden.children), ['EOL/EOL/on', 'EOL/ACTIVE/on'], 'own EOL under an EOL parent stays')
    assert.equal(await read(open.children[0]!.id), 'ARCHIVED/ARCHIVED/off', 'own EOL under an Active parent archives')
    assert.equal(await read(open.children[1]!.id), 'ACTIVE/ACTIVE/on')
    await db.stockLevel.deleteMany({ where: { productId: hidden.children[1]!.id } })
    await run()
    assert.equal(await read(hidden.parent.id), 'ARCHIVED/ARCHIVED/off')
    assert.deepEqual(await readAll(hidden.children), ['ARCHIVED/EOL/off', 'ARCHIVED/ACTIVE/off'])
  })

  await t.test('auto-archive leaves a family with a Component variation alone, and a Draft one does not hold it', async () => {
    const draft = await family('ACTIVE', 'DRAFT')
    await edit(draft.parent, 'EOL')
    const component = await family('ACTIVE', 'COMPONENT')
    await edit(component.parent, 'EOL')
    const sold = await family('ACTIVE', 'ARCHIVED')
    await edit(sold.parent, 'EOL')
    const all = [draft, component, sold].flatMap((f) => [f.parent, ...f.children])
    await archiveExhaustedEolProducts({
      client: {
        $transaction: db.$transaction.bind(db),
        product: { findMany: (args: { where: object }) => db.product.findMany({ ...args, where: { AND: [args.where, { id: { in: all.map((p) => p.id) } }] } }) },
      } as never,
    })
    assert.deepEqual(await readAll([draft.parent, ...draft.children]), ['ARCHIVED/ARCHIVED/off', 'ARCHIVED/ACTIVE/off', 'ARCHIVED/DRAFT/off'])
    assert.deepEqual(await readAll([component.parent, ...component.children]), ['EOL/EOL/on', 'EOL/ACTIVE/on', 'COMPONENT/COMPONENT/on'])
    assert.deepEqual(await readAll([sold.parent, ...sold.children]), ['ARCHIVED/ARCHIVED/off', 'ARCHIVED/ACTIVE/off', 'ARCHIVED/ARCHIVED/off'])
  })

  await t.test('the correction script lists exactly the rows that do not show what the rule gives (dry run)', async () => {
    const { parent, children: [stale, right] } = await family('ARCHIVED', 'DRAFT')
    await edit(parent, 'EOL')
    // As saved by the earlier rule: the parent's status on a variation that is itself Archived.
    await db.product.update({ where: { id: stale!.id }, data: { lifecycleStatus: 'EOL' } })
    const out = execFileSync(process.execPath, ['--import', 'tsx', 'scripts/rederive-variation-statuses.ts'], { encoding: 'utf8', env: process.env })
    assert.match(out, new RegExp(`${parent.sku}\\tEOL\\t${stale!.sku}\\tARCHIVED`))
    assert.ok(!out.includes(right!.sku), 'a Draft variation under an End of life parent is right as it is')
    assert.equal(await read(stale!.id), 'EOL/ARCHIVED/off', 'the dry run writes nothing')
  })

  await t.test('the correction script queues the shop switch-off of a variation whose status is already right, once', async () => {
    const { parent, children: [component, plain] } = await family('COMPONENT', 'ACTIVE')
    await edit(parent, 'COMPONENT')
    // As saved by the earlier rule: the status is right and no shop job was queued for the variation.
    await db.shoppingSyncLog.deleteMany({ where: { entityId: component!.id } })
    const jobs = () => db.integrationOutbox.count({ where: { payloadJson: { path: ['productId'], equals: component!.id } } })
    await db.integrationOutbox.deleteMany({ where: { payloadJson: { path: ['productId'], equals: component!.id } } })
    // Without a shop address nothing is queued. Never removed or replaced where another test has set one.
    const hadShop = await db.setting.findUnique({ where: { key: 'wc_url' } })
    if (!hadShop) await db.setting.create({ data: { key: 'wc_url', value: 'https://shop.invalid' } })
    try {
      const run = (...args: string[]) => execFileSync(process.execPath, ['--import', 'tsx', 'scripts/rederive-variation-statuses.ts', ...args], { encoding: 'utf8', env: process.env })
      const listed = new RegExp(`${parent.sku}\\tCOMPONENT\\t${component!.sku}\\tstatus stays COMPONENT, shop would be hidden`)
      const dry = run()
      assert.match(dry, listed)
      assert.ok(!dry.includes(plain!.sku), 'a variation that only follows its parent owes the shop nothing')
      assert.equal(await jobs(), 0, 'the dry run queues nothing')
      // --apply is not scoped to this run's rows: it corrects whatever else the shared database holds.
      assert.match(run('--apply'), listed)
      assert.equal(await jobs(), 1)
      assert.ok(!run('--apply').includes(component!.sku), 'the second run has nothing to do for it')
      assert.equal(await jobs(), 1)
    } finally {
      await db.integrationOutbox.deleteMany({ where: { payloadJson: { path: ['productId'], equals: component!.id } } })
      if (!hadShop) await db.setting.deleteMany({ where: { key: 'wc_url' } })
    }
  })

  await t.test('a shop order for a variation that now shows Archived still imports', async () => {
    const { importWcOrder } = await import('@/lib/connectors/woocommerce/sync/order-import')
    const { parent, children: [child] } = await family('ACTIVE')
    await edit(parent, 'ARCHIVED')
    const externalId = 2_000_000_000 + randomInt(100_000_000)
    const address = { first_name: 'Sam', last_name: RUN, company: '', address_1: '1 Road', address_2: '', city: 'Leeds', state: '', postcode: 'LS1 1AA', country: 'GB', email: `${RUN}@example.test`, phone: '' }
    const imported = await importWcOrder({
      id: externalId, number: String(externalId), order_key: `wc_order_${externalId}`, status: 'processing', currency: 'GBP', prices_include_tax: false, customer_note: '', customer_id: 0,
      payment_method: 'bacs', payment_method_title: 'Bank', transaction_id: '', date_paid_gmt: null, date_created: '2026-11-02T09:00:00', date_created_gmt: '2026-11-02T09:00:00',
      date_modified: '2026-11-02T09:00:00', date_modified_gmt: '2026-11-02T09:00:00', billing: address, shipping: address, meta_data: [],
      line_items: [{ id: 1, name: 'Child', product_id: 1, variation_id: 0, quantity: 1, tax_class: '', subtotal: '10.00', subtotal_tax: '0.00', total: '10.00', total_tax: '0.00', sku: child!.sku, price: 10, meta_data: [], taxes: [] }],
      fee_lines: [], tax_lines: [], shipping_lines: [], coupon_lines: [], refunds: [], total: '10.00', total_tax: '0.00', discount_total: '0.00', discount_tax: '0.00', shipping_total: '0.00', shipping_tax_total: '0.00', shipping_tax: '0.00',
    } as never)
    assert.equal(imported.success, true, JSON.stringify(imported))
    const link = await db.shoppingOrderLink.findFirstOrThrow({ where: { connector: 'woocommerce', externalOrderId: String(externalId) }, select: { orderId: true } })
    const lines = await db.salesOrderLine.findMany({ where: { orderId: link.orderId }, select: { productId: true } })
    assert.deepEqual(lines.map((line) => line.productId), [child!.id])
    const customerId = (await db.salesOrder.findUniqueOrThrow({ where: { id: link.orderId }, select: { customerId: true } })).customerId
    await db.orderAllocation.deleteMany({ where: { orderId: link.orderId } })
    await db.accountingSyncLog.deleteMany({ where: { referenceId: link.orderId } })
    await db.activityLog.deleteMany({ where: { entityId: link.orderId } })
    await db.shoppingSyncLog.deleteMany({ where: { entityId: link.orderId } })
    await db.salesOrderLine.deleteMany({ where: { orderId: link.orderId } })
    await db.shoppingOrderLink.deleteMany({ where: { orderId: link.orderId } })
    await db.salesOrder.deleteMany({ where: { id: link.orderId } })
    if (customerId) { await db.shoppingCustomerLink.deleteMany({ where: { customerId } }); await db.customer.deleteMany({ where: { id: customerId } }) }
  })
})
