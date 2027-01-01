import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import './no-warehouse-connected'
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { loadEnv, uid } from './po-landed-fixtures'

/**
 * A SOLD GIFT CARD IS MONEY OWED, NOT A SALE, against a real database through the real importer, edit, finalise, refund and daily
 * batch paths. The card's line posts to the gift card liability account (816) with No VAT; the order later paid with the card is the sale
 * and debits the same account. No Xero call is made: the queue writes a row and nothing posts, and the network throws.
 */

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const

const NO_NETWORK = 'gift card liability test: an outbound network call was attempted.'
globalThis.fetch = (async () => { throw new Error(NO_NETWORK) }) as typeof fetch
mock.module('@/lib/security/connector-fetch', {
  namedExports: {
    connectorFetch: async () => { throw new Error(NO_NETWORK) },
    DEFAULT_CONNECTOR_FETCH_TIMEOUT_MS: 30_000,
    DEFAULT_CONNECTOR_FETCH_MAX_RESPONSE_BYTES: 10 * 1024 * 1024,
    isAllAddressesLookup: () => false,
  },
})
const actor = { user: { id: 'test-user', role: 'ADMIN' } }
mock.module('@/lib/auth/server', { namedExports: { requirePermission: async () => actor, requireInternalUser: async () => actor, requireRole: async () => actor, requireFreshPermission: async () => actor, freshAuthFailureResult: () => null } })
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {}, unstable_cache: (fn: unknown) => fn } })
mock.module('next/headers', { namedExports: { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined, getAll: () => [], has: () => false }) } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })
mock.module('@/lib/domain/sales/post-refund-release', { namedExports: { releaseReservationsAfterRefund: async () => undefined } })
// The daily batch reads the lock date from Xero at the start of each run: answered here, offline.
let apiMocked = false
async function mockXeroRead() {
  if (apiMocked) return
  const actual = await import('@/lib/connectors/xero/api')
  mock.module('@/lib/connectors/xero/api', { namedExports: { ...actual, xeroGet: async () => ({ ok: true, status: 200, data: { Organisations: [{}] } }) } })
  apiMocked = true
}

const SETTINGS: Record<string, string> = {
  plugin_xero_enabled: 'true', xero_sync_enabled: 'true', xero_sync_sales_invoice: 'submitted', xero_sync_credit_note: 'draft',
  xero_sales_account: '200', xero_shipping_account: '260', xero_discount_account: '270', xero_unearned_revenue_account: '830',
  xero_allocated_inventory_account: '631', xero_inventory_account: '630', xero_cogs_account: '500', xero_store_credit_sold_account: '816',
}
const SOLD = 'xero_store_credit_sold_account'

type Db = Awaited<typeof import('@/lib/db')>['db']
type T = { after: (fn: () => Promise<void>) => void }

async function setSetting(db: Db, key: string, value: string | null) {
  if (value === null) await db.setting.deleteMany({ where: { key } })
  else await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
}

async function rig(t: T) {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  loadEnv()
  const { db } = await import('@/lib/db')
  const tag = uid()
  const isOurs = { OR: [{ key: { startsWith: 'xero_' } }, { key: 'plugin_xero_enabled' }] }
  const leftover = await db.setting.findMany({ where: isOurs })
  await db.setting.deleteMany({ where: { key: { in: leftover.map((r) => r.key) } } })
  for (const [key, value] of Object.entries(SETTINGS)) await setSetting(db, key, value)
  await db.user.upsert({ where: { id: 'test-user' }, create: { id: 'test-user', email: 'test-user@example.invalid', name: 'test user', passwordHash: 'x' }, update: {} })
  const wcRateId = 900_000 + Math.floor(Math.random() * 90_000)
  const rate = await db.taxRate.create({ data: { name: `GB Standard ${tag}`, rate: '0.2', usedFor: 'SALES', taxCategory: 'STANDARD', accountingTaxType: 'OUTPUT2', countryCode: 'GB', active: true } })
  await db.shoppingTaxRateMapping.create({ data: { connector: 'woocommerce', externalTaxRateId: String(wcRateId), externalName: 'GB VAT', externalCountry: 'GB', externalRatePct: 20, taxRateId: rate.id } })
  const warehouse = await db.warehouse.create({ data: { code: `GL${tag.slice(0, 8)}`, name: `Gift liability ${tag}`, active: true, availableForSale: true, syncToStore: true } })
  const goods = await db.product.create({ data: { sku: `GLA-G-${tag}`, name: 'Widget', type: 'SIMPLE', taxCategory: 'STANDARD' } })
  const card = await db.product.create({ data: { sku: `GLA-C-${tag}`, name: 'Gift card', type: 'NON_INVENTORY', taxCategory: 'STANDARD' } })
  const orderIds: string[] = []
  const externalIds: string[] = []
  t.after(async () => {
    for (const externalId of externalIds) {
      orderIds.push(...(await db.shoppingOrderLink.findMany({ where: { connector: 'woocommerce', externalOrderId: externalId }, select: { orderId: true } })).map((l) => l.orderId))
      await db.shoppingSyncLog.deleteMany({ where: { externalId } })
    }
    for (const id of new Set(orderIds)) {
      const refundIds = (await db.salesOrderRefund.findMany({ where: { orderId: id }, select: { id: true } })).map((r) => r.id)
      await db.integrationOutbox.deleteMany({ where: { payloadJson: { path: ['orderId'], equals: id } } })
      await db.wcStockDirtyOrder.deleteMany({ where: { orderId: id } })
      await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: [id, ...refundIds] } } })
      await db.accountingEvent.deleteMany({ where: { sourceEntityId: { in: [id, ...refundIds] } } })
      await db.returnExpectation.deleteMany({ where: { orderId: id } })
      await db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId: id } } })
      await db.salesOrderRefund.deleteMany({ where: { orderId: id } })
      await db.orderAllocation.deleteMany({ where: { orderId: id } })
      await db.shipmentLine.deleteMany({ where: { shipment: { orderId: id } } })
      await db.shipment.deleteMany({ where: { orderId: id } })
      await db.payment.deleteMany({ where: { orderId: id } })
      await db.activityLog.deleteMany({ where: { entityId: id } })
      await db.shoppingOrderLink.deleteMany({ where: { orderId: id } })
      await db.salesOrderLine.deleteMany({ where: { orderId: id } })
      await db.salesOrder.deleteMany({ where: { id } })
    }
    await db.stockMovement.deleteMany({ where: { productId: { in: [goods.id, card.id] } } })
    await db.stockLevel.deleteMany({ where: { warehouseId: warehouse.id } })
    await db.costLayer.deleteMany({ where: { productId: { in: [goods.id, card.id] } } })
    await db.product.deleteMany({ where: { id: { in: [goods.id, card.id] } } })
    await db.shoppingTaxRateMapping.deleteMany({ where: { taxRateId: rate.id } })
    await db.warehouse.deleteMany({ where: { id: warehouse.id } })
    await db.taxRate.deleteMany({ where: { id: rate.id } })
    await db.setting.deleteMany({ where: isOurs })
    for (const r of leftover) await db.setting.create({ data: { key: r.key, value: r.value } })
    await db.user.deleteMany({ where: { id: 'test-user' } })
  })
  return { db, tag, rate, wcRateId, warehouse, goods, card, orderIds, externalIds }
}
type World = Awaited<ReturnType<typeof rig>>

// ── the import ──────────────────────────────────────────────────────────────

const ADDRESS = { first_name: 'A', last_name: 'B', company: '', address_1: '1 St', address_2: '', city: 'Leeds', state: '', postcode: 'LS1 1AA', country: 'GB', email: 'a@b.c', phone: '' }
type ImportShape = { goodsNet?: number; cardGross?: number; cardDiscount?: number; storeCredit?: boolean; unnumbered?: boolean; onDeliver?: (deliver: (numbered: boolean) => Promise<void>) => void }

/** A paid WooCommerce order: goods at 20% and/or a gift card (no tax), optionally a coupon on the card or wholly paid with store credit. */
async function importOrder(w: World, shape: ImportShape) {
  const externalId = Math.floor(Math.random() * 2_000_000_000)
  w.externalIds.push(String(externalId))
  const money = (n: number) => n.toFixed(2)
  const goodsNet = shape.goodsNet ?? 0
  const vat = goodsNet * 0.2
  const cardSubtotal = shape.cardGross ?? 0
  const off = shape.cardDiscount ?? 0
  const credit = shape.storeCredit ? goodsNet + vat : 0
  const lines: Array<Record<string, unknown>> = []
  if (goodsNet) lines.push({ id: 1, name: 'Widget', product_id: 1, variation_id: 0, quantity: 1, tax_class: '', subtotal: money(goodsNet), subtotal_tax: money(vat), total: money(goodsNet), total_tax: money(vat), sku: w.goods.sku, price: goodsNet, taxes: [{ id: w.wcRateId, total: money(vat), subtotal: money(vat) }], meta_data: [] })
  if (cardSubtotal) lines.push({ id: 2, name: 'Gift card', product_id: 2, variation_id: 0, quantity: 1, tax_class: '', subtotal: money(cardSubtotal), subtotal_tax: '0.00', total: money(cardSubtotal - off), total_tax: '0.00', sku: w.card.sku, price: cardSubtotal - off, taxes: [], meta_data: [{ id: 9, key: '_o3d_is_voucher', value: 'yes' }] })
  const coupon = off
    ? [{ id: 41, code: 'ten', discount: money(off), discount_tax: '0.00', meta_data: [{ id: 9, key: 'coupon_info', value: JSON.stringify([1, 'ten', 'fixed_cart', String(off)]) }] }]
    : credit
      ? [{ id: 41, code: 'sc', discount: money(goodsNet), discount_tax: money(vat), meta_data: [{ id: 9, key: 'coupon_info', value: JSON.stringify([1, 'sc', 'smart_coupon', String(credit)]) }] }]
      : []
  const { importWcOrder } = await import('@/lib/connectors/woocommerce/sync/order-import')
  const payload = (numbered: boolean) => ({
    id: externalId, number: String(externalId), order_key: `wc_order_${externalId}`, status: 'processing', currency: 'GBP',
    prices_include_tax: false, customer_note: '', customer_id: 0, payment_method: 'bacs', payment_method_title: 'Bank', transaction_id: '',
    date_paid_gmt: null, date_created: '2026-11-02T09:00:00', date_created_gmt: '2026-11-02T09:00:00',
    date_modified: '2026-11-02T09:00:00', date_modified_gmt: '2026-11-02T09:00:00',
    billing: ADDRESS, shipping: ADDRESS,
    meta_data: [...(numbered ? [{ id: 4, key: '_wcpdf_invoice_number', value: `INV-${externalId}` }] : []), ...(credit ? [{ id: 5, key: 'smart_coupons_contribution', value: JSON.stringify({ sc: money(credit) }) }] : [])],
    line_items: lines, coupon_lines: coupon, fee_lines: [], shipping_lines: [], refunds: [],
    tax_lines: vat ? [{ id: 21, rate_code: 'GB-VAT-1', rate_id: w.wcRateId, label: 'VAT', compound: false, tax_total: money(vat), shipping_tax_total: '0.00', meta_data: [] }] : [],
    total: money(goodsNet + vat + cardSubtotal - off - credit), total_tax: money(vat),
    discount_total: money(off || (credit ? goodsNet : 0)), discount_tax: money(credit ? vat : 0), shipping_total: '0.00', shipping_tax: '0.00',
  } as never)
  const deliver = async (numbered: boolean) => {
    const result = await importWcOrder(payload(numbered))
    assert.equal(result.success, true, JSON.stringify(result))
  }
  await deliver(!shape.unnumbered)
  shape.onDeliver?.(deliver)
  const orderId = (await w.db.shoppingOrderLink.findFirstOrThrow({ where: { connector: 'woocommerce', externalOrderId: String(externalId) }, select: { orderId: true } })).orderId
  w.orderIds.push(orderId)
  return orderId
}

type Sent = { description: string; accountCode?: string; taxType?: string; noTaxKind?: string; quantity: number; unitAmount: number; discountAmount?: number }
async function sent(w: World, referenceId: string, type: 'SALES_INVOICE' | 'SALES_INVOICE_UPDATE' | 'CREDIT_NOTE') {
  const row = await w.db.accountingSyncLog.findFirstOrThrow({ where: { referenceId, type }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] })
  return { status: row.status, lines: (row.payload as unknown as { lines: Sent[] }).lines }
}
const accounts = (lines: Sent[]) => lines.map((l) => [l.description, l.accountCode, l.taxType, l.noTaxKind ?? null]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))
const CARD_816 = ['Gift card', '816', 'NONE', 'gift-card-no-tax']
const GOODS_200 = ['Widget', '200', 'OUTPUT2', null]
const net = (l: Sent) => l.quantity * l.unitAmount - (l.discountAmount ?? 0)

/** The storefront completed the order; `shipGoods` also despatches the goods line. Then the real daily batch runs. */
async function completeAndBatch(w: World, orderId: string, shipGoods: boolean) {
  await mockXeroRead()
  await w.db.salesOrder.update({ where: { id: orderId }, data: { status: 'SHIPPED', paidAt: new Date('2026-04-02T10:00:00Z'), shippedAt: new Date('2026-04-05T10:00:00Z'), accountingInvoiceId: `XERO-${orderId}` } })
  if (shipGoods) {
    const line = await w.db.salesOrderLine.findFirstOrThrow({ where: { orderId, productId: w.goods.id } })
    const layer = await w.db.costLayer.create({ data: { productId: w.goods.id, warehouseId: w.warehouse.id, receivedQty: 1, remainingQty: 0, unitCostBase: 4, receivedAt: new Date('2026-04-01T00:00:00Z'), isOpeningStock: true } })
    const snapshot = [{ costLayerId: layer.id, qty: '1.000000', unitCostBase: '4.000000' }]
    await w.db.orderAllocation.create({ data: { orderId, lineId: line.id, productId: w.goods.id, warehouseId: w.warehouse.id, qty: 1, costLayerSnapshot: snapshot } })
    await w.db.shipment.create({ data: { orderId, warehouseId: w.warehouse.id, status: 'SHIPPED', shippedAt: new Date('2026-04-05T10:00:00Z'), cogsBatchAmount: 4, lines: { create: [{ lineId: line.id, productId: w.goods.id, qty: 1, costLayerSnapshot: snapshot }] } } })
  }
  const { runDailyBatchSync } = await import('@/lib/connectors/xero/daily-sync')
  const result = await runDailyBatchSync()
  assert.deepEqual(result.errors.filter((e) => e.includes(orderId)), [])
  return w.db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { unearnedRevenueAmount: true, shipments: { select: { releaseOnly: true, revenueRecognizedAmount: true } } } })
}

test('[gift card liability] an imported order of a gift card alone: the invoice books it to the liability account, and nothing is deferred, released or left open', SKIP, async (t) => {
  const w = await rig(t)
  const orderId = await importOrder(w, { cardGross: 50 })
  assert.deepEqual(accounts((await sent(w, orderId, 'SALES_INVOICE')).lines), [CARD_816])
  assert.equal((await w.db.salesOrderLine.findFirstOrThrow({ where: { orderId } })).giftCard, true)

  const after = await completeAndBatch(w, orderId, false)
  assert.equal(Number(after.unearnedRevenueAmount ?? 0), 0, 'a card was never in Sales, so nothing goes to Unearned Revenue')
  assert.deepEqual(after.shipments, [], 'and there is nothing to release')
  const { collectAccountingInvariantRows, evaluateAccountingInvariantRows } = await import('@/lib/domain/accounting/invariants')
  const findings = evaluateAccountingInvariantRows(await collectAccountingInvariantRows(w.db as never))
  assert.deepEqual(findings.filter((finding) => finding.orderId === orderId), [])
})

test('[gift card liability] an imported order of goods and a gift card: only the goods are deferred and released', SKIP, async (t) => {
  const w = await rig(t)
  const orderId = await importOrder(w, { goodsNet: 100, cardGross: 50 })
  assert.deepEqual(accounts((await sent(w, orderId, 'SALES_INVOICE')).lines), [CARD_816, GOODS_200])
  const after = await completeAndBatch(w, orderId, true)
  assert.equal(Number(after.unearnedRevenueAmount), 100)
  assert.deepEqual(after.shipments.map((s) => Number(s.revenueRecognizedAmount)), [100])
})

test('[gift card liability] a gift card with a coupon: the card line carries the coupon on the liability account', SKIP, async (t) => {
  const w = await rig(t)
  const orderId = await importOrder(w, { cardGross: 50, cardDiscount: 5 })
  const { lines } = await sent(w, orderId, 'SALES_INVOICE')
  assert.deepEqual(accounts(lines), [CARD_816])
  assert.equal(net(lines[0]), 45)
})

test('[gift card liability] a card sold and then spent: one sale in Sales, and the liability account back to nothing', SKIP, async (t) => {
  const w = await rig(t)
  const sale = (await sent(w, await importOrder(w, { cardGross: 60 }), 'SALES_INVOICE')).lines
  const spentId = await importOrder(w, { goodsNet: 50, storeCredit: true })
  const spent = (await sent(w, spentId, 'SALES_INVOICE')).lines
  const credit = Number((await w.db.salesOrder.findUniqueOrThrow({ where: { id: spentId } })).storeCreditForeign)
  assert.equal(credit, 60)
  const { buildStoreCreditLines } = await import('@/lib/domain/accounting/store-credit-settlement')
  const { getAccountingSettings } = await import('@/lib/accounting')
  const { toDecimal } = await import('@/lib/domain/math/decimal')
  const settlement = buildStoreCreditLines({ issued: toDecimal(0), sold: toDecimal(credit), currency: 'GBP', issuedAccount: null, soldAccount: (await getAccountingSettings()).storeCreditSoldAccount })
  assert.ok(settlement.ok)
  const totals = new Map<string, number>()
  for (const l of [...sale, ...spent, ...settlement.lines as Sent[]]) totals.set(l.accountCode!, (totals.get(l.accountCode!) ?? 0) + net(l))
  assert.deepEqual([...totals].sort(), [['200', 50], ['816', 0]])
})

for (const [label, value] of [['not set', null], ['the Sales account', '200']] as const) {
  test(`[gift card liability] the liability account ${label}: the imported invoice is held and nothing posts to Sales`, SKIP, async (t) => {
    const w = await rig(t)
    await setSetting(w.db, SOLD, value)
    const orderId = await importOrder(w, { goodsNet: 100, cardGross: 50 })
    assert.equal(await w.db.accountingSyncLog.count({ where: { referenceId: orderId, type: 'SALES_INVOICE', status: 'PENDING' } }), 0)
    const entry = await w.db.activityLog.findFirstOrThrow({ where: { entityId: orderId, action: 'wc_invoice_gift_card_not_postable' } })
    assert.equal(entry.level, 'ERROR')
    assert.match(entry.description, new RegExp(SOLD))
  })
}

for (const [label, first] of [['waiting for its invoice number', '816'], ['held because no liability account was set', null]] as const) {
  test(`[gift card liability] an invoice ${label} is released with the card on the account set now`, SKIP, async (t) => {
    const w = await rig(t)
    await setSetting(w.db, SOLD, first)
    let redeliver: (numbered: boolean) => Promise<void> = async () => {}
    const orderId = await importOrder(w, { goodsNet: 100, cardGross: 50, unnumbered: first !== null, onDeliver: (deliver) => { redeliver = deliver } })
    assert.equal(await w.db.accountingSyncLog.count({ where: { referenceId: orderId, type: 'SALES_INVOICE' } }), 0)
    await setSetting(w.db, SOLD, '817')
    await redeliver(true)
    const invoice = await sent(w, orderId, 'SALES_INVOICE')
    assert.equal(invoice.status, 'PENDING')
    assert.deepEqual(accounts(invoice.lines), [['Gift card', '817', 'NONE', 'gift-card-no-tax'], GOODS_200])
  })
}

// ── an order IMS holds: edit, finalise, refund ──────────────────────────────

/** Goods 100.00 at 20% and a gift card 50.00. `postedCardAccount` null = a draft with no invoice; otherwise the posted invoice booked the card there. */
async function seed(w: World, postedCardAccount: string | null, data: Record<string, unknown> = {}) {
  const invoiceId = `XERO-GLA-${uid()}`
  const line = (productId: string, sku: string, description: string, netAmount: number, tax: number, taxRateId: string | null, giftCard: boolean) => ({ productId, sku, description, giftCard, qty: 1, unitPriceForeign: netAmount, unitPriceBase: netAmount, discountAmount: 0, taxForeign: tax, taxBase: tax, totalForeign: netAmount, totalBase: netAmount, taxRateId })
  const order = await w.db.salesOrder.create({
    data: {
      orderNumber: `GLA-${uid()}`, status: postedCardAccount ? 'SHIPPED' : 'DRAFT', currency: 'GBP', fxRateToBase: 1, pricesIncludeVat: false, taxRateName: w.rate.name, taxRatePercent: 0.2, customerName: 'Gift Card Customer',
      shippingAddress: { line1: '2 Ship St', country: 'GB' }, billingAddress: { line1: '1 Bill St', country: 'GB' }, shipFromWarehouseId: w.warehouse.id,
      subtotalForeign: 150, subtotalBase: 150, taxForeign: 20, taxBase: 20, totalForeign: 170, totalBase: 170, shippingForeign: 0, shippingBase: 0,
      ...(postedCardAccount ? { accountingInvoiceId: invoiceId, accountingInvoiceConnector: 'xero', invoiceNumber: `INV-${invoiceId}`, invoicedAt: new Date('2026-09-30T00:00:00Z') } : {}),
      ...data,
      lines: { create: [line(w.goods.id, w.goods.sku, 'Widget', 100, 20, w.rate.id, false), line(w.card.id, w.card.sku, 'Gift card', 50, 0, null, true)] },
    },
    include: { lines: true },
  })
  w.orderIds.push(order.id)
  if (postedCardAccount) {
    await w.db.accountingSyncLog.create({
      data: {
        connector: 'xero', type: 'SALES_INVOICE', status: 'SYNCED', externalTransactionId: invoiceId, referenceType: 'SalesOrder', referenceId: order.id, createdAt: new Date(Date.now() - 120_000),
        payload: {
          date: '2026-09-30', currency: 'GBP', lineAmountsIncludeTax: false,
          lines: [
            { itemCode: w.goods.sku, description: 'Widget', quantity: 1, unitAmount: 100, accountCode: '200', taxType: 'OUTPUT2', taxRateId: w.rate.id },
            { itemCode: w.card.sku, description: 'Gift card', quantity: 1, unitAmount: 50, accountCode: postedCardAccount, taxType: 'NONE', noTaxKind: 'gift-card-no-tax' },
          ],
        },
      },
    })
  }
  return { id: order.id, goodsLine: order.lines.find((l) => l.productId === w.goods.id)!.id, cardLine: order.lines.find((l) => l.productId === w.card.id)!.id }
}

async function refund(w: World, order: Awaited<ReturnType<typeof seed>>, cardOnly = false) {
  const { createRefund } = await import('@/app/actions/sales')
  const result = await createRefund(order.id, [
    ...(cardOnly ? [] : [{ lineId: order.goodsLine, productId: w.goods.id, description: 'Widget', qty: 1, totalBase: 100, lineKind: 'sale' as const, chargedTaxForeign: 20 }]),
    { lineId: order.cardLine, productId: w.card.id, description: 'Gift card', qty: 1, totalBase: 50, lineKind: 'sale', chargedTaxForeign: 0 },
  ], 'gift card test')
  assert.equal(result.success, true, result.error)
  const row = await w.db.salesOrderRefund.findFirstOrThrow({ where: { orderId: order.id } })
  return { note: await sent(w, row.id, 'CREDIT_NOTE'), row }
}

for (const [label, posted, expected] of [
  ['the account the invoice used, not a changed setting', '816', '816'],
  ['Sales, where the invoice had booked the card there before this rule', '200', '200'],
] as const) {
  test(`[gift card liability] a refunded card is credited back to ${label}`, SKIP, async (t) => {
    const w = await rig(t)
    const order = await seed(w, posted)
    await setSetting(w.db, SOLD, '817')
    const { note } = await refund(w, order)
    assert.equal(note.status, 'PENDING')
    assert.deepEqual(accounts(note.lines), [['Gift card', expected, 'NONE', 'gift-card-no-tax'], ['Widget', '200', 'OUTPUT2', null]])
  })
}

/** The seeded invoice as one posted before cards were marked: its card line booked as zero-rated goods on `account` (null: no card line at all). */
async function bookedAsGoods(t: T, w: World, orderId: string, account: string | null) {
  const zero = await w.db.taxRate.create({ data: { name: `GB Zero ${uid()}`, rate: '0', usedFor: 'SALES', taxCategory: 'STANDARD', accountingTaxType: 'ZERORATEDOUTPUT', countryCode: 'GB', active: true } })
  t.after(async () => { await w.db.taxRate.deleteMany({ where: { id: zero.id } }) })
  await w.db.salesOrderLine.updateMany({ where: { orderId, productId: w.card.id }, data: { taxRateId: zero.id } })
  const row = await w.db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: orderId, type: 'SALES_INVOICE' } })
  const payload = row.payload as { lines: Array<Record<string, unknown>> }
  const [goods, card] = payload.lines
  const { noTaxKind: _marker, ...unmarked } = card!
  void _marker
  const asGoods = { ...unmarked, accountCode: account, taxType: 'ZERORATEDOUTPUT', taxRateId: zero.id }
  await w.db.accountingSyncLog.update({ where: { id: row.id }, data: { payload: { ...payload, lines: account === null ? [goods!] : [goods!, asGoods] } as never } })
}

test('[gift card liability] a card an older invoice booked as goods is credited on that invoice\u2019s account, not the Sales account set now', SKIP, async (t) => {
  const w = await rig(t)
  const order = await seed(w, '816')
  await bookedAsGoods(t, w, order.id, '190')
  const { note } = await refund(w, order)
  assert.equal(note.status, 'PENDING')
  assert.deepEqual(accounts(note.lines), [['Gift card', '190', 'ZERORATEDOUTPUT', null], ['Widget', '200', 'OUTPUT2', null]])
})

test('[gift card liability] a card the recorded invoice does not show is not guessed: the credit note is refused', SKIP, async (t) => {
  const w = await rig(t)
  const order = await seed(w, '816')
  await bookedAsGoods(t, w, order.id, null)
  const { note, row } = await refund(w, order)
  assert.deepEqual(note.lines, [], 'a hand-post row, which sends nothing')
  const queued = await w.db.accountingSyncLog.findFirstOrThrow({ where: { type: 'CREDIT_NOTE', referenceId: row.id } })
  const refused = (queued.payload as unknown as { _euVatCreditNoteRefused: { reason: string } })._euVatCreditNoteRefused
  assert.match(refused.reason, /cannot tell from its record of the posted invoice/)
})

test('[gift card liability] a card refunded before shipment takes nothing out of Unearned Revenue', SKIP, async (t) => {
  const w = await rig(t)
  const order = await seed(w, '816', { status: 'PROCESSING', paidAt: new Date('2026-04-02T10:00:00Z'), revenueDeferredDate: new Date('2026-04-02T12:00:00Z'), unearnedRevenueAmount: 100 })
  const { row } = await refund(w, order, true)
  assert.equal(Number(row.unearnedReversedAmount ?? 0), 0)
})

async function edit(w: World, order: Awaited<ReturnType<typeof seed>>, goodsQty: number) {
  const { updateSalesOrder } = await import('@/app/actions/sales')
  const version = (await w.db.salesOrder.findUniqueOrThrow({ where: { id: order.id }, select: { updatedAt: true } })).updatedAt.toISOString()
  return updateSalesOrder(order.id, {
    customerName: 'Gift Card Customer', billingAddress: { line1: '1 Bill St', country: 'GB' }, shippingAddress: { line1: '2 Ship St', country: 'GB' },
    currency: 'GBP', shipFromWarehouseId: w.warehouse.id, taxRateName: w.rate.name, taxRateValue: 0.2, pricesIncludeVat: false, shippingForeign: 0, isDraft: false,
    lines: [
      { orderLineId: order.goodsLine, productId: w.goods.id, sku: w.goods.sku, description: 'Widget', qty: goodsQty, unitPriceForeign: 100, taxRateId: w.rate.id },
      { orderLineId: order.cardLine, productId: w.card.id, sku: w.card.sku, description: 'Gift card', qty: 1, unitPriceForeign: 50, taxRateId: null },
    ],
  } as never, version, { acknowledgeShopDesync: true })
}

test('[gift card liability] an edit of an invoiced order updates the invoice with the card on the liability account', SKIP, async (t) => {
  const w = await rig(t)
  const order = await seed(w, '816', { status: 'PROCESSING' })
  const result = await edit(w, order, 2)
  assert.equal(result.success, true, result.error)
  assert.deepEqual(accounts((await sent(w, order.id, 'SALES_INVOICE_UPDATE')).lines), [CARD_816, GOODS_200])
})

test('[gift card liability] an edit is refused, with nothing changed, while the liability account is not set', SKIP, async (t) => {
  const w = await rig(t)
  const order = await seed(w, '816', { status: 'PROCESSING' })
  await setSetting(w.db, SOLD, null)
  const result = await edit(w, order, 2)
  assert.equal(result.success, false)
  assert.match(result.error ?? '', new RegExp(SOLD))
  assert.equal(Number((await w.db.salesOrder.findUniqueOrThrow({ where: { id: order.id } })).totalForeign), 170)
  assert.equal(await w.db.accountingSyncLog.count({ where: { referenceId: order.id, type: 'SALES_INVOICE_UPDATE' } }), 0)
})

test('[gift card liability] finalising a draft: the invoice books the card to the liability account, and is refused without one', SKIP, async (t) => {
  const w = await rig(t)
  const { updateSalesOrderStatus } = await import('@/app/actions/sales')
  const refused = await seed(w, null)
  await setSetting(w.db, SOLD, null)
  const no = await updateSalesOrderStatus(refused.id, 'PROCESSING' as never)
  assert.equal(no.success, false)
  assert.match(no.error ?? '', new RegExp(SOLD))
  assert.equal(await w.db.accountingSyncLog.count({ where: { referenceId: refused.id } }), 0)

  await setSetting(w.db, SOLD, '816')
  const order = await seed(w, null)
  const yes = await updateSalesOrderStatus(order.id, 'PROCESSING' as never)
  assert.equal(yes.success, true, yes.error)
  assert.deepEqual(accounts((await sent(w, order.id, 'SALES_INVOICE')).lines), [CARD_816, GOODS_200])
})

// ── a gift card line added by hand takes the No VAT rate ────────────────────

/** Only this test's No VAT rates are active while it runs; the ones the shared database already has are switched off and put back. */
async function noVatRates(t: T, w: World, names: string[]) {
  const others = await w.db.taxRate.findMany({ where: { active: true, accountingTaxType: 'NONE' }, select: { id: true } })
  await w.db.taxRate.updateMany({ where: { id: { in: others.map((r) => r.id) } }, data: { active: false } })
  const made: Array<{ id: string }> = []
  for (const name of names) made.push(await w.db.taxRate.create({ data: { name: `${name} ${w.tag}`, rate: '0', usedFor: 'BOTH', accountingTaxType: 'NONE', active: true } }))
  t.after(async () => {
    await w.db.salesOrderLine.updateMany({ where: { taxRateId: { in: made.map((r) => r.id) } }, data: { taxRateId: null } })
    await w.db.taxRate.deleteMany({ where: { id: { in: made.map((r) => r.id) } } })
    await w.db.taxRate.updateMany({ where: { id: { in: others.map((r) => r.id) } }, data: { active: true } })
  })
  await w.db.product.update({ where: { id: w.card.id }, data: { giftCard: true } })
  return made.map((r) => r.id)
}

const handInput = (w: World, products: Array<{ id: string; sku: string }>, extra: Record<string, unknown> = {}) => ({
  customerName: 'Gift Card Customer', billingAddress: { line1: '1 Bill St', country: 'GB' }, shippingAddress: { line1: '2 Ship St', country: 'GB' },
  currency: 'GBP', shipFromWarehouseId: w.warehouse.id, pricesIncludeVat: true, shippingForeign: 0,
  lines: products.map((p) => ({ productId: p.id, sku: p.sku, description: p.id === w.card.id ? 'Gift card' : 'Widget', qty: 1, unitPriceForeign: p.id === w.card.id ? 50 : 120 })),
  ...extra,
})

// What the Clone form sends for a gift card line: the source order, the line it continues, and no rate, so the card takes the No VAT rate.
async function cloneInput(w: World, sourceId: string, header: Record<string, unknown>) {
  const source = await w.db.salesOrderLine.findFirstOrThrow({ where: { orderId: sourceId } })
  return handInput(w, [w.card], { ...header, isDraft: true, clonedFromOrderId: sourceId, lines: [{ orderLineId: source.id, productId: w.card.id, sku: w.card.sku, description: 'Gift card', qty: 1, unitPriceForeign: 60 }] })
}

async function orderLines(w: World, orderId: string) {
  const rows = await w.db.salesOrderLine.findMany({ where: { orderId }, select: { productId: true, taxRateId: true, taxForeign: true, totalForeign: true } })
  return Object.fromEntries(rows.map((r) => [r.productId === w.card.id ? 'card' : 'goods', { rate: r.taxRateId, vat: Number(r.taxForeign), net: Number(r.totalForeign) }]))
}

test('[gift card liability] a card line added by hand takes the No VAT rate and the order is invoiced', SKIP, async (t) => {
  const w = await rig(t)
  const [noVat] = await noVatRates(t, w, ['No VAT'])
  const { createSalesOrder } = await import('@/app/actions/sales')
  // Shipping with no order VAT Rate takes the goods' rate: the card is not goods.
  const result = await createSalesOrder(handInput(w, [w.goods, w.card], { shippingForeign: 12 }) as never)
  assert.equal(result.success, true, result.error)
  const id = result.order!.id
  w.orderIds.push(id)
  assert.deepEqual(await orderLines(w, id), { card: { rate: noVat, vat: 0, net: 50 }, goods: { rate: w.rate.id, vat: 20, net: 100 } })
  assert.equal(Number((await w.db.salesOrder.findUniqueOrThrow({ where: { id } })).totalForeign), 182)
  assert.deepEqual(accounts((await sent(w, id, 'SALES_INVOICE')).lines), [CARD_816, GOODS_200])
})

test('[gift card liability] a chosen rate stays, and with two No VAT rates nothing is guessed', SKIP, async (t) => {
  const w = await rig(t)
  await noVatRates(t, w, ['No VAT', 'No VAT again'])
  const { createSalesOrder } = await import('@/app/actions/sales')
  const guessed = await createSalesOrder(handInput(w, [w.card], { taxRateName: w.rate.name, taxRateValue: 0.2 }) as never)
  assert.equal(guessed.success, false, 'today: the card takes the usual rate, and the invoice is refused')
  assert.match(guessed.error ?? '', /carries VAT/)

  const draft = await createSalesOrder(handInput(w, [w.card], { isDraft: true, taxRateName: w.rate.name, taxRateValue: 0.2 }) as never)
  assert.equal(draft.success, true, draft.error)
  w.orderIds.push(draft.order!.id)
  assert.equal((await orderLines(w, draft.order!.id)).card!.rate, w.rate.id)

  await w.db.taxRate.updateMany({ where: { name: `No VAT again ${w.tag}` }, data: { active: false } })
  const chosen = await createSalesOrder(handInput(w, [w.card], { isDraft: true, lines: [{ productId: w.card.id, sku: w.card.sku, description: 'Gift card', qty: 1, unitPriceForeign: 60, taxRateId: w.rate.id }], taxRateName: w.rate.name, taxRateValue: 0.2 }) as never)
  assert.equal(chosen.success, true, chosen.error)
  w.orderIds.push(chosen.order!.id)
  assert.deepEqual((await orderLines(w, chosen.order!.id)).card, { rate: w.rate.id, vat: 10, net: 50 })
})

test('[gift card liability] a card added by an order edit, and a clone of a card that carried VAT, take the No VAT rate', SKIP, async (t) => {
  const w = await rig(t)
  const [noVat] = await noVatRates(t, w, ['No VAT'])
  const { createSalesOrder, updateSalesOrder } = await import('@/app/actions/sales')
  const header = { taxRateName: w.rate.name, taxRateValue: 0.2 }
  const created = await createSalesOrder(handInput(w, [w.goods], header) as never)
  assert.equal(created.success, true, created.error)
  const id = created.order!.id
  w.orderIds.push(id)
  const saved = await w.db.salesOrderLine.findFirstOrThrow({ where: { orderId: id } })
  await w.db.accountingSyncLog.updateMany({ where: { referenceId: id, type: 'SALES_INVOICE' }, data: { status: 'SYNCED', externalTransactionId: `XERO-${id}` } })
  await w.db.salesOrder.update({ where: { id }, data: { accountingInvoiceId: `XERO-${id}`, accountingInvoiceConnector: 'xero', invoicedAt: new Date() } })
  const version = (await w.db.salesOrder.findUniqueOrThrow({ where: { id } })).updatedAt.toISOString()
  const input = handInput(w, [w.goods, w.card], header)
  const edited = await updateSalesOrder(id, { ...input, lines: [{ ...input.lines[0], orderLineId: saved.id, taxRateId: w.rate.id }, input.lines[1]] } as never, version)
  assert.equal(edited.success, true, edited.error)
  assert.deepEqual((await orderLines(w, id)).card, { rate: noVat, vat: 0, net: 50 })
  assert.deepEqual(accounts((await sent(w, id, 'SALES_INVOICE_UPDATE')).lines), [CARD_816, GOODS_200])

  // A draft saved with VAT on the card (a chosen rate): the clone drops it and keeps the price.
  const taxed = await createSalesOrder(handInput(w, [w.card], { ...header, isDraft: true, lines: [{ productId: w.card.id, sku: w.card.sku, description: 'Gift card', qty: 1, unitPriceForeign: 60, taxRateId: w.rate.id }] }) as never)
  assert.equal(taxed.success, true, taxed.error)
  w.orderIds.push(taxed.order!.id)
  const clone = await createSalesOrder(await cloneInput(w, taxed.order!.id, header) as never)
  assert.equal(clone.success, true, clone.error)
  w.orderIds.push(clone.order!.id)
  assert.deepEqual((await orderLines(w, clone.order!.id)).card, { rate: noVat, vat: 0, net: 60 })
  const money = await w.db.salesOrder.findUniqueOrThrow({ where: { id: clone.order!.id } })
  assert.deepEqual([money.subtotalForeign, money.taxForeign, money.totalForeign].map(Number), [60, 0, 60])
})

test('[gift card liability] a clone writes the replacement of a re-keyed No VAT rate, not the retired row', SKIP, async (t) => {
  const w = await rig(t)
  const [noVat] = await noVatRates(t, w, ['No VAT'])
  const { createSalesOrder } = await import('@/app/actions/sales')
  const taxed = await createSalesOrder(handInput(w, [w.card], { taxRateName: w.rate.name, taxRateValue: 0.2, isDraft: true, lines: [{ productId: w.card.id, sku: w.card.sku, description: 'Gift card', qty: 1, unitPriceForeign: 60, taxRateId: w.rate.id }] }) as never)
  assert.equal(taxed.success, true, taxed.error)
  w.orderIds.push(taxed.order!.id)
  // The row is still active, so the look-up finds it; only the check under the lock follows the replacement.
  const replacement = await w.db.taxRate.create({ data: { name: `No VAT replacement ${w.tag}`, rate: '0', usedFor: 'BOTH', accountingTaxType: 'ZERORATEDOUTPUT', active: true } })
  await w.db.taxRate.update({ where: { id: noVat }, data: { replacedById: replacement.id } })
  t.after(async () => {
    await w.db.salesOrderLine.updateMany({ where: { taxRateId: replacement.id }, data: { taxRateId: null } })
    await w.db.taxRate.updateMany({ where: { id: noVat }, data: { replacedById: null } })
    await w.db.taxRate.deleteMany({ where: { id: replacement.id } })
  })
  const clone = await createSalesOrder(await cloneInput(w, taxed.order!.id, { taxRateName: w.rate.name, taxRateValue: 0.2 }) as never)
  assert.equal(clone.success, true, clone.error)
  w.orderIds.push(clone.order!.id)
  assert.equal((await orderLines(w, clone.order!.id)).card!.rate, replacement.id)
})
