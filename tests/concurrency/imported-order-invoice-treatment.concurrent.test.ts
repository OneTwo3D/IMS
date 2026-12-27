import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { loadEnv, uid } from './po-landed-fixtures'

/**
 * AN ORDER EDIT OR EXCHANGE ON AN IMPORTED IOSS / DDP ORDER WHOSE TREATED INVOICE HAS POSTED, against a real database. The update must keep the treatment (scheme type, one VAT line on the stamped
 * account) or be refused with nothing written; where IMS has no evidence that it treated the invoice it builds the update as before. Nothing is sent (no outbound network in this tier).
 */

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const

let depsPromise: ReturnType<typeof loadDepsOnce> | undefined
function loadDeps() { depsPromise ??= loadDepsOnce(); return depsPromise }
async function loadDepsOnce() {
  loadEnv()
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {}, unstable_cache: (fn: unknown) => fn } })
  mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })
  mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })
  mock.module('@/lib/domain/sales/post-refund-release', { namedExports: { releaseReservationsAfterRefund: async () => undefined } })
  const realAuth = await import('@/lib/auth/server')
  const session = { user: { id: 'test-user', role: 'ADMIN' } }
  mock.module('@/lib/auth/server', {
    namedExports: { ...realAuth, requirePermission: async () => session, requireInternalUser: async () => session, requireRole: async () => session, requireFreshPermission: async () => session, freshAuthFailureResult: () => null },
  })
  const [{ db }, actions, bypass, gate] = await Promise.all([
    import('@/lib/db'), import('@/app/actions/sales'), import('@/lib/internal-action-bypass'), import('@/lib/domain/sales/order-edit-wms-gate'),
  ])
  return { db, actions, gate, bypass: bypass.INTERNAL_ACTION_BYPASS }
}

type World = { tag: string; warehouseId: string; productId: string; sku: string; rate: { id: string; name: string }; orderIds: string[] }

const TENANT = 'tenant-imported-invoice-test'

async function seedWorld(t: { after: (fn: () => Promise<void>) => void }): Promise<World> {
  const { db } = await loadDeps()
  const { replaceXeroTaxRateList } = await import('@/lib/connectors/xero/tax-rate-store')
  const { TAX_RATE_DRIFT_LAST_CHECKED_SETTING } = await import('@/lib/connectors/xero/tax-rate-drift-sweeper')
  const tag = uid()
  const startedAt = new Date()
  const settingsBefore = (await db.setting.findMany({ select: { key: true } })).map((r) => r.key)
  const leftover = await db.setting.findMany({ where: { OR: [{ key: { startsWith: 'xero_' } }, { key: 'plugin_xero_enabled' }, { key: 'return_exchange_enabled' }] } })
  await db.setting.deleteMany({ where: { key: { in: leftover.map((r) => r.key) } } })
  const settings: Array<[string, string]> = [
    ['plugin_xero_enabled', 'true'], ['xero_sync_enabled', 'true'], ['xero_sync_sales_invoice', 'submitted'], ['xero_sales_account', '200'], ['xero_shipping_account', '260'], ['xero_discount_account', '270'],
    ['xero_eu_vat_ioss_account', '821'], ['xero_eu_vat_ddp_account', '232'], ['xero_eu_fee_account', '232'], ['xero_rounding_difference_account', '860'], ['return_exchange_enabled', 'true'],
  ]
  for (const [key, value] of settings) await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  await db.user.upsert({ where: { id: 'test-user' }, create: { id: 'test-user', email: 'test-user@example.invalid', name: 'test user', passwordHash: 'x' }, update: {} })
  const rate = await db.taxRate.create({ data: { name: `ZQIT DE 19 ${tag}`, rate: '0.19', usedFor: 'SALES', taxCategory: 'STANDARD', accountingTaxType: `DE19_${tag}`, countryCode: 'DE', reportingCategory: 'IOSS', schemePostingTaxType: 'TAX131', active: true }, select: { id: true, name: true } })
  const warehouse = await db.warehouse.create({ data: { code: `IT${tag.slice(0, 8)}`, name: `Imported invoice ${tag}`, active: true, availableForSale: true, syncToStore: true }, select: { id: true } })
  const product = await db.product.create({ data: { sku: `IT-${tag}`, name: 'Imported invoice widget', type: 'SIMPLE', taxCategory: 'STANDARD', oversellAllowed: false }, select: { id: true, sku: true } })
  await db.stockLevel.create({ data: { productId: product.id, warehouseId: warehouse.id, quantity: 50 } })
  const now = new Date()
  await db.accountingToken.deleteMany({ where: { connector: 'xero' } })
  await db.accountingToken.create({ data: { connector: 'xero', accessToken: 'test', expiresAt: new Date(now.getTime() + 3_600_000), tenantId: TENANT } })
  await db.$transaction(async (tx) => {
    // OLD_: a live code the test rate no longer carries, so an update can re-send it as a POSTED code.
    await replaceXeroTaxRateList(tx, {
      tenantId: TENANT, fetchedAt: now,
      rows: ['TAX131', `OLD_${tag}`].map((taxType) => ({ taxType, name: taxType, status: 'ACTIVE', reportTaxType: null, effectiveRate: '0.000000', displayTaxRate: '0.000000', components: [], canApply: { assets: false, equity: false, expenses: false, liabilities: false, revenue: true } })),
    })
    await tx.setting.upsert({ where: { key: TAX_RATE_DRIFT_LAST_CHECKED_SETTING }, create: { key: TAX_RATE_DRIFT_LAST_CHECKED_SETTING, value: now.toISOString() }, update: { value: now.toISOString() } })
  })
  const world: World = { tag, warehouseId: warehouse.id, productId: product.id, sku: product.sku, rate, orderIds: [] }
  t.after(async () => {
    const ids = world.orderIds
    const refundIds = (await db.salesOrderRefund.findMany({ where: { orderId: { in: ids } }, select: { id: true } })).map((r) => r.id)
    // Queued work first, while the rows that name it still exist: this file's delivery jobs and reservation releases would otherwise be run by a later file of the same database.
    for (const id of ids) await db.integrationOutbox.deleteMany({ where: { payloadJson: { path: ['orderId'], equals: id } } })
    // Creating an order queues a delivery job whose sync row the seed then removes, so no id finds it any more: every one made since this test began is its own (the tier runs one file at a time).
    await db.integrationOutbox.deleteMany({ where: { connector: 'xero', operation: 'accounting.post', createdAt: { gte: startedAt } } })
    await db.wcStockDirtyOrder.deleteMany({ where: { orderId: { in: ids } } })
    await db.outboundShadowWrite.deleteMany({ where: { subjectId: { in: [...ids, ...refundIds] } } })
    await db.activityLog.deleteMany({ where: { action: { in: ['xero_sync_batch', 'xero_stored_tenant_refused'] }, createdAt: { gte: startedAt } } })
    await db.wmsOperatorTask.deleteMany({ where: { orderId: { in: ids } } })
    await db.shoppingOrderLink.deleteMany({ where: { orderId: { in: ids } } })
    await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: [...ids, ...refundIds] } } })
    await db.accountingEvent.deleteMany({ where: { sourceEntityId: { in: [...ids, ...refundIds] } } })
    await db.returnExpectation.deleteMany({ where: { orderId: { in: ids } } })
    await db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId: { in: ids } } } })
    await db.stockMovement.deleteMany({ where: { productId: world.productId } })
    await db.costLayer.deleteMany({ where: { productId: world.productId } })
    await db.orderAllocation.deleteMany({ where: { orderId: { in: ids } } })
    await db.shipmentLine.deleteMany({ where: { shipment: { orderId: { in: ids } } } })
    await db.shipment.deleteMany({ where: { orderId: { in: ids } } })
    await db.activityLog.deleteMany({ where: { entityId: { in: ids } } })
    await db.salesOrderLine.deleteMany({ where: { orderId: { in: ids } } })
    await db.salesOrderRefund.deleteMany({ where: { orderId: { in: ids } } })
    await db.salesOrder.deleteMany({ where: { id: { in: ids } } })
    await db.stockLevel.deleteMany({ where: { warehouseId: world.warehouseId } })
    await db.product.deleteMany({ where: { id: world.productId } })
    await db.warehouse.deleteMany({ where: { id: world.warehouseId } })
    await db.taxRate.deleteMany({ where: { id: rate.id } })
    await db.xeroTaxRateList.deleteMany({ where: { connector: 'xero' } })
    await db.xeroTaxRate.deleteMany({ where: { connector: 'xero' } })
    await db.accountingToken.deleteMany({ where: { connector: 'xero', tenantId: TENANT } })
    await db.setting.deleteMany({ where: { key: { in: [TAX_RATE_DRIFT_LAST_CHECKED_SETTING, ...settings.map(([k]) => k), ...leftover.map((r) => r.key)] } } })
    // Keys the actions under test added (coverage dates and the like). Document counters stay: a number is never handed out twice.
    await db.setting.deleteMany({ where: { key: { notIn: settingsBefore }, NOT: { key: { startsWith: 'document_counter:' } } } })
    for (const r of leftover) await db.setting.create({ data: { key: r.key, value: r.value } })
    await db.user.deleteMany({ where: { id: 'test-user' } })
  })
  return world
}

function inputFor(w: World, qty: number, price: number, extra: Record<string, unknown> = {}) {
  return {
    customerName: 'Imported Invoice Customer', customerEmail: 'it@example.test',
    billingAddress: { line1: '1 Rechnung Str', country: 'DE' }, shippingAddress: { line1: '2 Liefer Str', country: 'DE' },
    currency: 'GBP', shipFromWarehouseId: w.warehouseId, taxRateName: w.rate.name, taxRateValue: 0.19, pricesIncludeVat: false, shippingForeign: 10, notes: 'n', isDraft: false,
    lines: [{ productId: w.productId, sku: w.sku, description: 'Widget', qty, unitPriceForeign: price, taxRateId: w.rate.id }],
    ...extra,
  }
}

type Shape = {
  regime?: 'IOSS' | 'DDP' | null
  /** How the invoice reached Xero: IMS's treated create (the default), IMS's ordinary create, or not by IMS at all (Xeroom, a hand link). */
  posted?: 'treated' | 'ordinary' | 'not-ims'
  link?: 'imported' | 'hand' | 'none'
}

/** A confirmed order shaped like an import: stamp, shop link, posted invoice and its create row. */
async function seedOrder(w: World, qty: number, price: number, shape: Shape = {}) {
  const { db, actions } = await loadDeps()
  const regime = shape.regime === undefined ? 'IOSS' : shape.regime
  const created = await actions.createSalesOrder(inputFor(w, qty, price) as never)
  assert.equal(created.success, true, created.error)
  const id = created.order!.id
  w.orderIds.push(id)
  await db.accountingSyncLog.deleteMany({ where: { referenceId: id } })
  const order = await db.salesOrder.findUniqueOrThrow({ where: { id }, select: { taxForeign: true, totalForeign: true } })
  const vat = Number(order.taxForeign)
  const account = regime === 'DDP' ? '232' : '821'
  const invoiceId = `XERO-IT-${w.tag}-${w.orderIds.length}`
  if ((shape.link ?? 'imported') !== 'none') {
    await db.shoppingOrderLink.create({ data: { orderId: id, connector: 'woocommerce', externalOrderId: `it-${w.tag}-${w.orderIds.length}`, ...(shape.link === 'hand' ? { handLinked: true } : {}) } })
  }
  await db.salesOrder.update({
    where: { id },
    data: {
      accountingInvoiceId: invoiceId, accountingInvoiceConnector: 'xero', invoiceNumber: `INV-IT-${w.tag}-${w.orderIds.length}`, invoicedAt: new Date('2026-09-30T00:00:00Z'),
      ...(regime === null ? {} : {
        euVatRegime: regime, euVatLineAccount: account, euVatRegimeStampedAt: new Date(),
        euVatRegimeBasis: { version: 1, outcome: 'SCHEME', scheme: { destination: 'DE', vatTotal: String(vat), schemePostingTaxType: 'TAX131' }, warnings: [] },
      }),
    },
  })
  const posted = shape.posted ?? 'treated'
  if (posted !== 'not-ims') {
    const treated = posted === 'treated' && regime !== null
    await db.accountingSyncLog.create({
      data: {
        connector: 'xero', type: 'SALES_INVOICE', status: 'SYNCED', referenceType: 'SalesOrder', referenceId: id, externalTransactionId: invoiceId, createdAt: new Date(Date.now() - 60_000),
        payload: {
          date: '2026-09-30', currency: 'GBP', lineAmountsIncludeTax: false, shippingAmount: 10, shippingAccountCode: '260', shippingTaxType: treated ? 'TAX131' : `DE19_${w.tag}`,
          lines: [
            { itemCode: w.sku, description: 'Widget', quantity: qty, unitAmount: price, accountCode: '200', taxType: treated ? 'TAX131' : `DE19_${w.tag}` },
            ...(treated ? [{ description: `${regime} VAT collected — DE 19%`, quantity: 1, unitAmount: vat, accountCode: account, taxType: 'NONE', noTaxKind: 'eu-vat-recovery' }] : []),
          ],
          ...(treated ? { _euVatTreatment: { applied: true, route: 'scheme', regime, vatAccount: account, schemePostingTaxType: 'TAX131', feesRecoded: 0, orderTotal: String(order.totalForeign) } } : {}),
        },
      },
    })
  }
  return { id, vat }
}

async function versionOf(orderId: string): Promise<string> {
  const { db } = await loadDeps()
  return (await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { updatedAt: true } })).updatedAt.toISOString()
}

async function edit(w: World, orderId: string, qty: number, price: number, extra: Record<string, unknown> = {}) {
  const { actions } = await loadDeps()
  return actions.updateSalesOrder(orderId, inputFor(w, qty, price, extra) as never, await versionOf(orderId), { acknowledgeShopDesync: true })
}

type UpdatePayload = { lines: Array<{ accountCode: string; taxType: string; noTaxKind?: string; unitAmount: number; quantity: number }>; shippingAmount?: number; shippingTaxType?: string; _euVatTreatment?: Record<string, unknown> }

async function updatePayload(orderId: string): Promise<UpdatePayload> {
  const { db } = await loadDeps()
  const row = await db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: orderId, type: 'SALES_INVOICE_UPDATE', status: 'PENDING' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] })
  return row.payload as unknown as UpdatePayload
}

async function written(orderId: string) {
  const { db } = await loadDeps()
  const so = await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, include: { lines: { orderBy: { id: 'asc' } }, refunds: true } })
  return JSON.stringify({ order: so, rows: await db.accountingSyncLog.count({ where: { referenceId: orderId } }) })
}

const shapeOf = (p: UpdatePayload) => p.lines.map((l) => [l.quantity, l.unitAmount, l.accountCode, l.taxType, l.noTaxKind ?? null])
const documentTotal = (p: UpdatePayload) => (p.lines.reduce((s, l) => s + l.quantity * l.unitAmount, 0) + (p.shippingAmount ?? 0)).toFixed(2)

for (const [regime, qty, price, account, vat, total] of [['IOSS', 2, 50, '821', 20.9, '130.90'], ['DDP', 2, 100, '232', 39.9, '249.90']] as const) {
  test(`${regime}: an edit that keeps the VAT queues a TREATED update: scheme type, one VAT line on ${account}, same total`, SKIP, async (t) => {
    const w = await seedWorld(t)
    const o = await seedOrder(w, qty, price, { regime })
    assert.equal(o.vat, vat)
    const r = await edit(w, o.id, qty / 2, price * 2)
    assert.equal(r.success, true, r.error)
    const p = await updatePayload(o.id)
    assert.deepEqual(shapeOf(p), [[qty / 2, price * 2, '200', 'TAX131', null], [1, vat, account, 'NONE', 'eu-vat-recovery']])
    assert.equal(p.shippingTaxType, 'TAX131')
    assert.equal(documentTotal(p), total)
    assert.equal(p._euVatTreatment?.route, 'scheme')
    assert.ok(p._euVatTreatment?.regimePolicy, 'the policy in force is recorded for the poster')

    // A second edit, while that update is pending, is built from the original create and the stamp again.
    const again = await edit(w, o.id, qty, price)
    assert.equal(again.success, true, again.error)
    assert.deepEqual(shapeOf(await updatePayload(o.id)), [[qty, price, '200', 'TAX131', null], [1, vat, account, 'NONE', 'eu-vat-recovery']])
  })
}

test('an edit that would change the VAT collected at checkout is refused and writes nothing; so is another destination country', SKIP, async (t) => {
  const w = await seedWorld(t)
  const o = await seedOrder(w, 2, 50)
  const before = await written(o.id)
  const more = await edit(w, o.id, 3, 50)
  assert.equal(more.success, false)
  assert.match(String(more.error), /^The edit was refused, so nothing was changed: This order was sold under IOSS and its invoice carries 20\.90 GBP of VAT collected at checkout\. After this change the VAT would be 30\.40,/)
  assert.equal(await written(o.id), before)

  const moved = await edit(w, o.id, 2, 50, { shippingAddress: { line1: '3 Rue', country: 'FR' } })
  assert.equal(moved.success, false)
  assert.match(String(moved.error), /delivery to DE\. Its invoice cannot be changed to another country/)
  assert.equal(await written(o.id), before)

  // A country written as a name is the same country.
  const named = await edit(w, o.id, 2, 50, { shippingAddress: { line1: '9 Neue Str', country: 'Germany' }, notes: 'ring the bell' })
  assert.equal(named.success, true, named.error)
})

test('an edit that changes no money keeps the VAT already collected when the shop and IMS rounded it a minor unit apart', SKIP, async (t) => {
  const w = await seedWorld(t)
  const { db } = await loadDeps()
  const o = await seedOrder(w, 2, 50)
  // The shop charged one penny less than IMS computes from the same lines.
  const collected = 20.89
  const create = await db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: o.id, type: 'SALES_INVOICE' } })
  const payload = create.payload as { lines: Array<{ unitAmount: number }>; _euVatTreatment: Record<string, unknown> }
  payload.lines[1]!.unitAmount = collected
  payload._euVatTreatment.orderTotal = '130.89'
  await db.accountingSyncLog.update({ where: { id: create.id }, data: { payload: payload as object } })
  await db.salesOrder.update({ where: { id: o.id }, data: { euVatRegimeBasis: { version: 1, outcome: 'SCHEME', scheme: { destination: 'DE', vatTotal: String(collected), schemePostingTaxType: 'TAX131' }, warnings: [] } } })

  const noted = await edit(w, o.id, 2, 50, { notes: 'customer reference 123' })
  assert.equal(noted.success, true, noted.error)
  const p = await updatePayload(o.id)
  assert.deepEqual(shapeOf(p), [[2, 50, '200', 'TAX131', null], [1, collected, '821', 'NONE', 'eu-vat-recovery'], [1, 0.01, '860', 'NONE', 'rounding-difference']], 'the VAT collected stays; the penny of the re-priced total is rounding')
  assert.equal(documentTotal(p), '130.90')
})

test('evidence that does not support a treated update: refused when the stamp has no matching create, untouched when IMS never treated the invoice', SKIP, async (t) => {
  const w = await seedWorld(t)
  // Stamped, but IMS's own create went out ordinary.
  const untreatedCreate = await seedOrder(w, 2, 50, { posted: 'ordinary' })
  const refused = await edit(w, untreatedCreate.id, 1, 100)
  assert.equal(refused.success, false)
  assert.match(String(refused.error), /no reliable record of how its invoice was posted/)

  // An invoice IMS did not post (Xeroom, or linked by hand), a hand-linked order and an ordinary shop order are built as before: the rate's own code, no VAT line, no marker.
  for (const [label, shape] of [['stamped, not posted by IMS', { posted: 'not-ims' }], ['hand-linked', { regime: null, posted: 'ordinary', link: 'hand' }], ['ordinary shop order', { regime: null, posted: 'ordinary' }]] as Array<[string, Shape]>) {
    const o = await seedOrder(w, 2, 50, shape)
    const r = await edit(w, o.id, 3, 50)
    assert.equal(r.success, true, `${label}: ${r.error}`)
    const p = await updatePayload(o.id)
    assert.deepEqual(shapeOf(p), [[3, 50, '200', `DE19_${w.tag}`, null]], label)
    assert.equal('_euVatTreatment' in p, false, label)
  }
})

test('under the producer-side hold nothing is queued, so a change of VAT blocks nothing', SKIP, async (t) => {
  const w = await seedWorld(t)
  const { db } = await loadDeps()
  const o = await seedOrder(w, 2, 50)
  process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS = 'xero'
  t.after(async () => { delete process.env.PRODUCER_HOLD_ENFORCED_DESTINATIONS })
  const r = await edit(w, o.id, 3, 50)
  assert.equal(r.success, true, r.error)
  assert.equal(await db.accountingSyncLog.count({ where: { referenceId: o.id, status: { in: ['PENDING', 'PROCESSING'] } } }), 0)
})

test('an exchange that changes the VAT of an imported IOSS order is refused: no refund, no replacement line, no queued update', SKIP, async (t) => {
  const w = await seedWorld(t)
  const { db, actions, gate } = await loadDeps()
  const realGate = gate.orderEditWmsGateDeps.current
  gate.orderEditWmsGateDeps.current = { ...realGate, probe: async () => ({ amendable: true }) }
  t.after(async () => { gate.orderEditWmsGateDeps.current = realGate })
  const o = await seedOrder(w, 2, 100, { regime: 'DDP' })
  const before = await written(o.id)
  const line = await db.salesOrderLine.findFirstOrThrow({ where: { orderId: o.id } })
  const back = [{ lineId: line.id, productId: line.productId, description: line.description, qty: 1, totalForeign: 100, totalBase: 100, lineKind: 'sale' as const }]
  const r = await actions.createRefund(o.id, back, 'swap', undefined, { exchange: { lines: [{ productId: w.productId, qty: 1, unitPriceForeign: 150 }], acknowledgeShopDesync: true } })
  assert.equal(r.success, false)
  assert.match(String(r.error), /^The exchange was refused, so nothing was recorded: This order was sold under DDP and its invoice carries 39\.90 GBP/)
  assert.equal(await written(o.id), before)
})

test('the whole-order reversal after a treated update reverses that update: the order\'s VAT on the scheme account', SKIP, async (t) => {
  const w = await seedWorld(t)
  const { db, actions, bypass } = await loadDeps()
  const o = await seedOrder(w, 2, 50)
  const r = await edit(w, o.id, 1, 100)
  assert.equal(r.success, true, r.error)
  // The update posted.
  await db.accountingSyncLog.updateMany({ where: { referenceId: o.id, type: 'SALES_INVOICE_UPDATE' }, data: { status: 'SYNCED', externalTransactionId: (await db.salesOrder.findUniqueOrThrow({ where: { id: o.id }, select: { accountingInvoiceId: true } })).accountingInvoiceId } })
  await db.setting.upsert({ where: { key: 'xero_sync_credit_note' }, create: { key: 'xero_sync_credit_note', value: 'draft' }, update: { value: 'draft' } })
  t.after(async () => { await db.setting.deleteMany({ where: { key: 'xero_sync_credit_note' } }) })
  await db.salesOrder.update({ where: { id: o.id }, data: { status: 'SHIPPED' } })
  const line = await db.salesOrderLine.findFirstOrThrow({ where: { orderId: o.id } })
  const refund = await actions.createRefund(o.id, [
    { lineId: line.id, productId: null, description: 'Widget', qty: 0, totalBase: 100, lineKind: 'sale' },
    { lineId: null, productId: null, description: 'Shipping', qty: 0, totalBase: 10, lineKind: 'shipping' },
  ], 'Payment reversed (chargeback)', undefined, { internalBypassToken: bypass, chargeback: true })
  assert.equal(refund.success, true, refund.error)
  const refundRow = await db.salesOrderRefund.findFirstOrThrow({ where: { orderId: o.id }, select: { id: true } })
  const note = await db.accountingSyncLog.findFirstOrThrow({ where: { type: 'CREDIT_NOTE', referenceId: refundRow.id } })
  const lines = (note.payload as { lines?: Array<{ accountCode: string; taxType: string; unitAmount: number }> }).lines ?? []
  assert.deepEqual(lines.map((l) => [l.accountCode, l.taxType, l.unitAmount]), [['200', 'TAX131', 100], ['260', 'TAX131', 10], ['821', 'NONE', 20.9]])
})

test('the poster refuses an invoice payload that should carry the treatment and does not, and judges no other', SKIP, async (t) => {
  const w = await seedWorld(t)
  const { db } = await loadDeps()
  const { processPendingXeroSync } = await import('@/lib/connectors/xero/sync-processor')
  await db.setting.upsert({ where: { key: 'xero_parallel_draft_sales_invoices_enabled' }, create: { key: 'xero_parallel_draft_sales_invoices_enabled', value: 'true' }, update: { value: 'true' } })
  t.after(async () => { await db.setting.deleteMany({ where: { key: 'xero_parallel_draft_sales_invoices_enabled' } }) })

  const stamped = await seedOrder(w, 2, 50)
  const later = await seedOrder(w, 2, 50)
  const uncreated = await seedOrder(w, 2, 50)
  const xeroom = await seedOrder(w, 2, 50, { posted: 'not-ims' })
  const ordinary = await seedOrder(w, 2, 50, { regime: null, posted: 'ordinary' })
  const draft = await seedOrder(w, 2, 50, { posted: 'not-ims' })

  const invoiceIdOf = async (id: string) => (await db.salesOrder.findUniqueOrThrow({ where: { id }, select: { accountingInvoiceId: true } })).accountingInvoiceId!
  const plain = (extra: Record<string, unknown>) => ({
    invoiceNumber: 'INV-POSTER', contactName: 'Poster', date: '2026-09-30', currency: 'GBP', lineAmountsIncludeTax: false,
    lines: [{ description: 'Widget', quantity: 2, unitAmount: 50, accountCode: '200', taxType: `DE19_${w.tag}` }], ...extra,
  })
  const queue = async (orderId: string, type: 'SALES_INVOICE' | 'SALES_INVOICE_UPDATE', payload: Record<string, unknown>) => (await db.accountingSyncLog.create({
    data: { connector: 'xero', type, status: 'PENDING', referenceType: 'SalesOrder', referenceId: orderId, payload: payload as never }, select: { id: true },
  })).id

  const unmarkedUpdate = await queue(stamped.id, 'SALES_INVOICE_UPDATE', plain({ accountingInvoiceId: await invoiceIdOf(stamped.id) }))
  // An untreated update that already posted does not make the next one acceptable: the ORIGINAL create decides.
  await db.accountingSyncLog.create({ data: { connector: 'xero', type: 'SALES_INVOICE_UPDATE', status: 'SYNCED', referenceType: 'SalesOrder', referenceId: later.id, externalTransactionId: await invoiceIdOf(later.id), payload: plain({ accountingInvoiceId: await invoiceIdOf(later.id) }) as never } })
  const unmarkedLater = await queue(later.id, 'SALES_INVOICE_UPDATE', plain({ accountingInvoiceId: await invoiceIdOf(later.id) }))
  await db.accountingSyncLog.deleteMany({ where: { referenceId: uncreated.id } })
  await db.salesOrder.update({ where: { id: uncreated.id }, data: { accountingInvoiceId: null, invoiceNumber: null, invoicedAt: null } })
  const unmarkedCreate = await queue(uncreated.id, 'SALES_INVOICE', plain({}))
  const xeroomUpdate = await queue(xeroom.id, 'SALES_INVOICE_UPDATE', plain({ accountingInvoiceId: await invoiceIdOf(xeroom.id) }))
  const ordinaryUpdate = await queue(ordinary.id, 'SALES_INVOICE_UPDATE', plain({ accountingInvoiceId: await invoiceIdOf(ordinary.id) }))
  const draftCreate = await queue(draft.id, 'SALES_INVOICE', plain({ _postingMode: 'draft', _parallelDraft: { version: 1, prefix: 'IMS-', sourceInvoiceNumber: 'INV-POSTER' }, invoiceNumber: 'IMS-INV-POSTER' }))

  // The processor takes a bounded, oldest-first batch of the whole table, and this database is shared with other files. Run it in direct mode (no delivery jobs, which would
  // queue behind theirs) with every other file's claimable row held off until after it, then put each back as it was.
  const others = await db.accountingSyncLog.findMany({ where: { connector: 'xero', status: { in: ['PENDING', 'PROCESSING'] }, referenceId: { notIn: w.orderIds } }, select: { id: true, processingStartedAt: true } })
  const outboxMode = process.env.XERO_ACCOUNTING_OUTBOX_ENABLED
  await db.accountingSyncLog.updateMany({ where: { id: { in: others.map((r) => r.id) } }, data: { processingStartedAt: new Date('2999-01-01T00:00:00Z') } })
  process.env.XERO_ACCOUNTING_OUTBOX_ENABLED = 'false'
  try {
    await processPendingXeroSync()
  } finally {
    if (outboxMode === undefined) delete process.env.XERO_ACCOUNTING_OUTBOX_ENABLED
    else process.env.XERO_ACCOUNTING_OUTBOX_ENABLED = outboxMode
    for (const r of others) await db.accountingSyncLog.update({ where: { id: r.id }, data: { processingStartedAt: r.processingStartedAt } })
  }
  const errorOf = async (id: string) => String((await db.accountingSyncLog.findUniqueOrThrow({ where: { id }, select: { errorMessage: true } })).errorMessage)
  const UPDATE = /NOTHING WAS SENT\. The update of sales invoice INV-POSTER was refused: the order was sold under an EU VAT treatment/
  assert.match(await errorOf(unmarkedUpdate), UPDATE)
  assert.match(await errorOf(unmarkedLater), UPDATE)
  assert.match(await errorOf(unmarkedCreate), /NOTHING WAS SENT\. Sales invoice INV-POSTER was refused: the order was sold under an EU VAT treatment/)
  // Judged by nothing here: they go on to fail (or wait) for reasons of their own, with no outbound network.
  for (const id of [xeroomUpdate, ordinaryUpdate, draftCreate]) {
    const error = await errorOf(id)
    assert.notEqual(error, 'null', 'the row was processed')
    assert.doesNotMatch(error, /sold under an EU VAT treatment/)
  }
})

/** An EU business order as the importer leaves it: zero-rated lines, no stamp, a posted create marked b2b_zero_rate. */
async function seedB2bOrder(w: World, t: { after: (fn: () => Promise<void>) => void }) {
  const { db, actions } = await loadDeps()
  const rate = await db.taxRate.create({ data: { name: `ZQIT ZERO ${w.tag}`, rate: '0', usedFor: 'SALES', taxCategory: 'ZERO', accountingTaxType: `ZERO_${w.tag}`, active: true }, select: { id: true, name: true } })
  t.after(async () => { await db.taxRate.deleteMany({ where: { id: rate.id } }) })
  const extra = { taxRateName: rate.name, taxRateValue: 0, lines: [{ productId: w.productId, sku: w.sku, description: 'Widget', qty: 2, unitPriceForeign: 50, taxRateId: rate.id }] }
  const created = await actions.createSalesOrder(inputFor(w, 2, 50, extra) as never)
  assert.equal(created.success, true, created.error)
  const id = created.order!.id
  w.orderIds.push(id)
  await db.accountingSyncLog.deleteMany({ where: { referenceId: id } })
  const order = await db.salesOrder.findUniqueOrThrow({ where: { id }, select: { taxForeign: true, totalForeign: true } })
  assert.equal(Number(order.taxForeign), 0)
  const invoiceId = `XERO-IT-${w.tag}-${w.orderIds.length}`
  await db.shoppingOrderLink.create({ data: { orderId: id, connector: 'woocommerce', externalOrderId: `it-${w.tag}-${w.orderIds.length}` } })
  await db.salesOrder.update({ where: { id }, data: { accountingInvoiceId: invoiceId, accountingInvoiceConnector: 'xero', invoiceNumber: `INV-IT-${w.tag}-${w.orderIds.length}`, invoicedAt: new Date('2026-09-30T00:00:00Z') } })
  await db.accountingSyncLog.create({
    data: {
      connector: 'xero', type: 'SALES_INVOICE', status: 'SYNCED', referenceType: 'SalesOrder', referenceId: id, externalTransactionId: invoiceId, createdAt: new Date(Date.now() - 60_000),
      payload: {
        date: '2026-09-30', currency: 'GBP', lineAmountsIncludeTax: false, shippingAmount: 10, shippingAccountCode: '260', shippingTaxType: 'ZERORATEDOUTPUT',
        lines: [{ itemCode: w.sku, description: 'Widget', quantity: 2, unitAmount: 50, accountCode: '200', taxType: 'ZERORATEDOUTPUT' }],
        _euVatTreatment: { applied: true, route: 'b2b_zero_rate', regime: null, vatAccount: null, schemePostingTaxType: null, feesRecoded: 0, orderTotal: String(order.totalForeign) },
      },
    },
  })
  return { id, extra }
}

test('an EU business sale cannot be moved outside the EU or to no country; another EU country stays zero-rated', SKIP, async (t) => {
  const w = await seedWorld(t)
  const o = await seedB2bOrder(w, t)
  const before = await written(o.id)
  for (const country of ['US', 'GB', '']) {
    const address = { line1: '5 Elsewhere', country }
    const r = await edit(w, o.id, 2, 50, { ...o.extra, shippingAddress: address, billingAddress: address })
    assert.equal(r.success, false, `country "${country}"`)
    assert.match(String(r.error), /^The edit was refused, so nothing was changed: This order's invoice is a VAT-exempt EU business sale and cannot be changed to a country outside the EU/, `country "${country}"`)
    assert.equal(await written(o.id), before, `country "${country}"`)
  }
  const moved = await edit(w, o.id, 2, 50, { ...o.extra, shippingAddress: { line1: '3 Rue', country: 'FR' } })
  assert.equal(moved.success, true, moved.error)
  const p = await updatePayload(o.id)
  assert.deepEqual(shapeOf(p), [[2, 50, '200', 'ZERORATEDOUTPUT', null]])
  assert.equal(p._euVatTreatment?.route, 'b2b_zero_rate')
})

test('a treated update carries no posted-origin rate binding left by an earlier untreated update', SKIP, async (t) => {
  const w = await seedWorld(t)
  const { db } = await loadDeps()
  const treated = await seedOrder(w, 2, 50)
  const ordinary = await seedOrder(w, 2, 50, { regime: null, posted: 'ordinary' })
  // An earlier update went out untreated on a code the rate no longer carries, bound to the rate.
  for (const o of [treated, ordinary]) {
    const { accountingInvoiceId } = await db.salesOrder.findUniqueOrThrow({ where: { id: o.id }, select: { accountingInvoiceId: true } })
    const binding = { taxRateId: w.rate.id, taxRateBasis: 'sales_line' }
    await db.accountingSyncLog.create({
      data: {
        connector: 'xero', type: 'SALES_INVOICE_UPDATE', status: 'SYNCED', referenceType: 'SalesOrder', referenceId: o.id, externalTransactionId: accountingInvoiceId,
        payload: {
          accountingInvoiceId, date: '2026-09-30', currency: 'GBP', lineAmountsIncludeTax: false,
          shippingAmount: 10, shippingAccountCode: '260', shippingTaxType: `OLD_${w.tag}`, shippingTaxRateId: w.rate.id, shippingTaxRateBasis: 'plain',
          lines: [{ itemCode: w.sku, description: 'Widget', quantity: 2, unitAmount: 50, accountCode: '200', taxType: `OLD_${w.tag}`, ...binding }],
        },
      },
    })
  }
  const postedKeys = (p: UpdatePayload) => [...Object.keys(p), ...p.lines.flatMap((l) => Object.keys(l))].filter((key) => /postedFromRate|PostedFromRate/.test(key)).sort()

  // Control: the built update really does carry them.
  assert.equal((await edit(w, ordinary.id, 2, 50, { notes: 'a' })).success, true)
  assert.deepEqual(postedKeys(await updatePayload(ordinary.id)), ['postedFromRateBasis', 'postedFromRateId', 'shippingPostedFromRateBasis', 'shippingPostedFromRateId'])

  const r = await edit(w, treated.id, 2, 50, { notes: 'a' })
  assert.equal(r.success, true, r.error)
  const p = await updatePayload(treated.id)
  assert.equal(p.shippingTaxType, 'TAX131')
  assert.deepEqual(postedKeys(p), [])
})
