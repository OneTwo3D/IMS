import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import './no-warehouse-connected'
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { loadEnv, uid } from './po-landed-fixtures'

/**
 * A GIFT CARD ON AN EDIT OF AN IMPORTED ORDER WHOSE INVOICE IS POSTED, against a real database, through the real edit and refund paths. The posted invoice carries the card on No VAT (`gift-card-no-tax`). The edit must leave the card
 * without VAT on the order AND on the invoice update, so that the card's credit note is accepted afterwards. No Xero call is made: the queue writes a row and nothing posts.
 */

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const

const actor = { user: { id: 'test-user', role: 'ADMIN' } }
mock.module('@/lib/auth/server', { namedExports: { requirePermission: async () => actor, requireInternalUser: async () => actor, requireRole: async () => actor, requireFreshPermission: async () => actor, freshAuthFailureResult: () => null } })
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {}, unstable_cache: (fn: unknown) => fn } })
mock.module('next/headers', { namedExports: { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined, getAll: () => [], has: () => false }) } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })
mock.module('@/lib/domain/sales/post-refund-release', { namedExports: { releaseReservationsAfterRefund: async () => undefined } })

type Country = 'DE' | 'GB'
type Shape = {
  country?: Country
  percent?: number
  inclusive?: boolean
  /** The goods are on a 0% rate (code ZERO). */
  zeroGoods?: boolean
  noCard?: boolean
  /** The posted invoice names the card under another item code and description: nothing matches the order's card line. */
  unmatched?: boolean
  /** A discount of 15.00 over the whole order, taxed per line rate (the apportionment switched on by the edit). */
  discount?: boolean
  /** The order names no default VAT rate (an export): goods zero-rated, no shipping. */
  noDefault?: boolean
  /** The discount's amount, where not 15.00. */
  discountAmount?: number
  /** The card lines come before the goods line; `cards` of them, 50.00 each. */
  cardFirst?: boolean
  cards?: number
  noShipping?: boolean
}
type World = Awaited<ReturnType<typeof seed>>

/** An order as the WooCommerce import stores it (net amounts, the card with no rate and no VAT) with its posted invoice: goods 100.00, a gift card 50.00, shipping 10.00. */
async function seed(t: { after: (fn: () => Promise<void>) => void }, shape: Shape = {}) {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  loadEnv()
  const { db } = await import('@/lib/db')
  const tag = uid()
  const country = shape.country ?? 'DE'
  const percent = shape.percent ?? 0.19
  const goodsPercent = shape.zeroGoods || shape.noDefault ? 0 : percent
  const shipping = shape.inclusive || shape.noDefault || shape.noShipping ? 0 : 10
  const leftover = await db.setting.findMany({ where: { OR: [{ key: { startsWith: 'xero_' } }, { key: 'plugin_xero_enabled' }, { key: 'return_exchange_enabled' }] } })
  await db.setting.deleteMany({ where: { key: { in: leftover.map((r) => r.key) } } })
  const settings: Array<[string, string]> = [['plugin_xero_enabled', 'true'], ['xero_sync_enabled', 'true'], ['xero_sync_sales_invoice', 'submitted'], ['xero_sync_credit_note', 'draft'], ['xero_sales_account', '200'], ['xero_shipping_account', '260'], ['return_exchange_enabled', 'true'], ['xero_discount_account', '270'], ...(shape.discount ? [['sales_order_discount_tax_apportion_enabled', 'true'] as [string, string]] : [])]
  for (const [key, value] of settings) await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  await db.user.upsert({ where: { id: 'test-user' }, create: { id: 'test-user', email: 'test-user@example.invalid', name: 'test user', passwordHash: 'x' }, update: {} })
  const code = `GCU_STD_${tag}`
  const zeroCode = `GCU_ZERO_${tag}`
  const rate = await db.taxRate.create({ data: { name: `GCU Std ${tag}`, rate: String(percent), usedFor: 'SALES', taxCategory: 'STANDARD', accountingTaxType: code, active: true } })
  const zero = await db.taxRate.create({ data: { name: `GCU Zero ${tag}`, rate: '0', usedFor: 'SALES', taxCategory: 'ZERO', accountingTaxType: zeroCode, active: true } })
  const goodsRate = shape.zeroGoods || shape.noDefault ? zero : rate
  const warehouse = await db.warehouse.create({ data: { code: `GU${tag.slice(0, 8)}`, name: `Gift card update ${tag}`, active: true, availableForSale: true, syncToStore: true } })
  const goods = await db.product.create({ data: { sku: `GCU-G-${tag}`, name: 'Widget', type: 'SIMPLE', taxCategory: 'STANDARD', oversellAllowed: false } })
  const card = await db.product.create({ data: { sku: `GCU-C-${tag}`, name: 'Gift card', type: 'NON_INVENTORY', taxCategory: 'STANDARD' } })
  await db.stockLevel.create({ data: { productId: goods.id, warehouseId: warehouse.id, quantity: 50 } })

  const cards = shape.noCard ? 0 : shape.cards ?? 1
  const cardNet = 50 * cards
  const off = shape.discount ? shape.discountAmount ?? 15 : 0
  const cardNames = Array.from({ length: cards }, (_, i) => (i === 0 ? 'Gift card' : `Gift card ${i + 1}`))
  const ordered = <T,>(goodsItem: T, cardItems: T[]): T[] => (shape.cardFirst ? [...cardItems, goodsItem] : [goodsItem, ...cardItems])
  // The order as the import stores it: the discount's VAT at the header rate.
  const vat = 100 * goodsPercent + (shipping - off) * percent
  const total = 100 + cardNet + shipping - off + vat
  const invoiceId = `XERO-GCU-${tag}`
  const line = (productId: string, sku: string, description: string, net: number, tax: number, taxRateId: string | null) => ({ productId, sku, description, qty: 1, unitPriceForeign: net, unitPriceBase: net, discountAmount: 0, taxForeign: tax, taxBase: tax, totalForeign: net, totalBase: net, taxRateId })
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `GCU-${tag}`, status: 'PROCESSING', currency: 'GBP', fxRateToBase: 1, pricesIncludeVat: shape.inclusive === true, taxRateName: shape.noDefault ? null : rate.name, taxRatePercent: shape.noDefault ? null : percent, customerName: 'Gift Card Customer',
      shippingAddress: { line1: '2 Ship St', country }, billingAddress: { line1: '1 Bill St', country }, shipFromWarehouseId: warehouse.id,
      subtotalForeign: 100 + cardNet, subtotalBase: 100 + cardNet, taxForeign: vat, taxBase: vat, totalForeign: total, totalBase: total, shippingForeign: shipping, shippingBase: shipping, ...(off ? { discountAmount: off } : {}),
      accountingInvoiceId: invoiceId, accountingInvoiceConnector: 'xero', invoiceNumber: `INV-GCU-${tag}`, invoicedAt: new Date('2026-09-30T00:00:00Z'),
      lines: { create: ordered(line(goods.id, goods.sku, 'Widget', 100, 100 * goodsPercent, goodsRate.id), cardNames.map((name) => line(card.id, card.sku, name, 50, 0, null))) },
    },
    select: { id: true, lines: { orderBy: { id: 'asc' }, select: { id: true, productId: true, description: true } } },
  })
  await db.shoppingOrderLink.create({ data: { orderId: order.id, connector: 'woocommerce', externalOrderId: `gcu-${tag}` } })
  const goodsCode = goodsRate.accountingTaxType!
  await db.accountingSyncLog.create({
    data: {
      connector: 'xero', type: 'SALES_INVOICE', status: 'SYNCED', externalTransactionId: invoiceId, referenceType: 'SalesOrder', referenceId: order.id, createdAt: new Date(Date.now() - 120_000),
      payload: {
        date: '2026-09-30', currency: 'GBP', lineAmountsIncludeTax: false, ...(shipping ? { shippingAmount: shipping, shippingAccountCode: '260', shippingTaxType: code, shippingTaxRateId: rate.id } : {}),
        lines: ordered<object>(
          { itemCode: goods.sku, description: 'Widget', quantity: 1, unitAmount: 100, accountCode: '200', taxType: goodsCode, taxRateId: goodsRate.id },
          cardNames.map((name) => ({ itemCode: shape.unmatched ? `OLD-${tag}` : card.sku, description: shape.unmatched ? 'Voucher' : name, quantity: 1, unitAmount: 50, accountCode: '200', taxType: 'NONE', noTaxKind: 'gift-card-no-tax' })),
        ),
      },
    },
  })

  const world = {
    db, tag, orderId: order.id, invoiceId, warehouseId: warehouse.id, rate, zero, goodsRate, goods, card, code, zeroCode, country, percent, shipping, off, noDefault: shape.noDefault === true, inclusive: shape.inclusive === true,
    goodsLineId: order.lines.find((l) => l.productId === goods.id)!.id, cardLineId: order.lines.find((l) => l.productId === card.id)?.id ?? null,
    cardLines: order.lines.filter((l) => l.productId === card.id).map((l) => ({ id: l.id, description: l.description! })), cardFirst: shape.cardFirst === true,
  }
  t.after(async () => {
    const id = order.id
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
    await db.activityLog.deleteMany({ where: { entityId: id } })
    await db.shoppingOrderLink.deleteMany({ where: { orderId: id } })
    await db.salesOrderLine.deleteMany({ where: { orderId: id } })
    await db.salesOrder.deleteMany({ where: { id } })
    await db.stockMovement.deleteMany({ where: { productId: { in: [goods.id, card.id] } } })
    await db.stockLevel.deleteMany({ where: { warehouseId: warehouse.id } })
    await db.product.deleteMany({ where: { id: { in: [goods.id, card.id] } } })
    await db.warehouse.deleteMany({ where: { id: warehouse.id } })
    await db.taxRate.deleteMany({ where: { id: { in: [rate.id, zero.id] } } })
    await db.setting.deleteMany({ where: { key: { in: [...settings.map(([k]) => k), ...leftover.map((r) => r.key)] } } })
    for (const r of leftover) await db.setting.create({ data: { key: r.key, value: r.value } })
    // The scratch guard refuses a database that holds users, so the one the mocked session names is removed again.
    await db.user.deleteMany({ where: { id: 'test-user' } })
  })
  return world
}

/** The edit as the order form sends it: a line's stored rate is sent only where it is a manual one, and the card (which stores none) sends none. */
async function edit(w: World, qty: { goods: number; card?: number }, cardRate: string | null = null) {
  const { updateSalesOrder } = await import('@/app/actions/sales')
  const version = (await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.orderId }, select: { updatedAt: true } })).updatedAt.toISOString()
  return updateSalesOrder(w.orderId, {
    customerName: 'Gift Card Customer', billingAddress: { line1: '1 Bill St', country: w.country }, shippingAddress: { line1: '2 Ship St', country: w.country },
    currency: 'GBP', shipFromWarehouseId: w.warehouseId, ...(w.noDefault ? {} : { taxRateName: w.rate.name, taxRateValue: w.percent }), ...(w.off ? { orderDiscountForeign: w.off } : {}), pricesIncludeVat: w.inclusive, shippingForeign: w.shipping, isDraft: false,
    lines: (() => {
      const goodsLine = { orderLineId: w.goodsLineId, productId: w.goods.id, sku: w.goods.sku, description: 'Widget', qty: qty.goods, unitPriceForeign: 100, taxRateId: w.goodsRate.id }
      const cardLines = w.cardLines.map((l) => ({ orderLineId: l.id, productId: w.card.id, sku: w.card.sku, description: l.description, qty: qty.card ?? 1, unitPriceForeign: 50, taxRateId: cardRate }))
      return w.cardFirst ? [...cardLines, goodsLine] : [goodsLine, ...cardLines]
    })(),
  } as never, version, { acknowledgeShopDesync: true })
}

type Sent = { description: string; quantity: number; taxType: string; noTaxKind?: string }
/** The newest queued update; it is then confirmed, as the sync would, so the next read sees it as the posted record. */
async function takeUpdate(w: World): Promise<{ lines: Sent[] }> {
  const row = await w.db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: w.orderId, type: 'SALES_INVOICE_UPDATE', status: 'PENDING' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] })
  return row.payload as unknown as { lines: Sent[] }
}
async function confirmUpdates(w: World) {
  await w.db.accountingSyncLog.updateMany({ where: { referenceId: w.orderId, type: 'SALES_INVOICE_UPDATE', status: 'PENDING' }, data: { status: 'SYNCED', externalTransactionId: w.invoiceId, syncedAt: new Date() } })
}
const shape = (p: { lines: Sent[] }) => p.lines.map((l) => [l.description, l.quantity, l.taxType, l.noTaxKind ?? null]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))
const CARD = (qty = 1) => ['Gift card', qty, 'NONE', 'gift-card-no-tax']

async function stored(w: World) {
  const order = await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.orderId }, select: { totalForeign: true, taxForeign: true, lines: { select: { sku: true, taxRateId: true, taxForeign: true } } } })
  const card = order.lines.find((l) => l.sku === w.card.sku)
  return { total: Number(order.totalForeign), vat: Number(order.taxForeign), card: card ? { taxRateId: card.taxRateId, vat: Number(card.taxForeign) } : null }
}
const UNTAXED = { taxRateId: null, vat: 0 }

/** The card refunded in full: its credit note carries it on No VAT. */
async function refundCard(w: World) {
  const { createRefund } = await import('@/app/actions/sales')
  await w.db.salesOrder.update({ where: { id: w.orderId }, data: { status: 'SHIPPED' } })
  const result = await createRefund(w.orderId, [{ lineId: w.cardLineId, productId: w.card.id, description: 'Gift card', qty: 1, totalBase: 50, lineKind: 'sale', chargedTaxForeign: 0 }], 'gift card test')
  assert.equal(result.success, true, result.error)
  const refund = await w.db.salesOrderRefund.findFirstOrThrow({ where: { orderId: w.orderId }, select: { id: true } })
  const note = await w.db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: refund.id, type: 'CREDIT_NOTE' }, select: { status: true, payload: true } })
  assert.equal(note.status, 'PENDING', JSON.stringify(note.payload))
  assert.deepEqual((note.payload as unknown as { lines: Sent[] }).lines.map((l) => [l.taxType, l.noTaxKind ?? null]), [['NONE', 'gift-card-no-tax']])
}

test('goods quantity, then card quantity, on an imported order with a gift card: the card stays without VAT both times and its credit note is accepted', SKIP, async (t) => {
  const w = await seed(t)
  const first = await edit(w, { goods: 2 })
  assert.equal(first.success, true, first.error)
  assert.deepEqual(await stored(w), { total: 299.9, vat: 39.9, card: UNTAXED })
  assert.deepEqual(shape(await takeUpdate(w)), [CARD(), ['Widget', 2, w.code, null]])
  await confirmUpdates(w)

  const second = await edit(w, { goods: 2, card: 2 })
  assert.equal(second.success, true, second.error)
  assert.deepEqual(await stored(w), { total: 349.9, vat: 39.9, card: UNTAXED })
  assert.deepEqual(shape(await takeUpdate(w)), [CARD(2), ['Widget', 2, w.code, null]])
  await confirmUpdates(w)
  await refundCard(w)
})

test('a home order at 20%: two edits in a row with the first update still queued keep the card on No VAT', SKIP, async (t) => {
  const w = await seed(t, { country: 'GB', percent: 0.2 })
  assert.equal((await edit(w, { goods: 2 })).success, true)
  const again = await edit(w, { goods: 3 })
  assert.equal(again.success, true, again.error)
  assert.deepEqual(await stored(w), { total: 422, vat: 62, card: UNTAXED })
  assert.deepEqual(shape(await takeUpdate(w)), [CARD(), ['Widget', 3, w.code, null]])
  await confirmUpdates(w)
  await refundCard(w)
})

test('prices shown VAT-inclusive (zero-rated goods beside the card): the card stays on No VAT', SKIP, async (t) => {
  const w = await seed(t, { country: 'GB', percent: 0.2, inclusive: true, zeroGoods: true })
  const result = await edit(w, { goods: 2, card: 2 })
  assert.equal(result.success, true, result.error)
  assert.deepEqual(await stored(w), { total: 300, vat: 0, card: UNTAXED })
  assert.deepEqual(shape(await takeUpdate(w)), [CARD(2), ['Widget', 2, w.zeroCode, null]])
})

test('an earlier update put the card on a tax code without the marker: the next one still reads the invoice that first posted the card, and puts it back', SKIP, async (t) => {
  const w = await seed(t)
  await w.db.accountingSyncLog.create({
    data: {
      connector: 'xero', type: 'SALES_INVOICE_UPDATE', status: 'SYNCED', externalTransactionId: w.invoiceId, referenceType: 'SalesOrder', referenceId: w.orderId, createdAt: new Date(Date.now() - 60_000),
      payload: { accountingInvoiceId: w.invoiceId, date: '2026-09-30', lines: [{ itemCode: w.card.sku, description: 'Gift card', quantity: 1, unitAmount: 50, accountCode: '200', taxType: w.code }] },
    },
  })
  const result = await edit(w, { goods: 2 })
  assert.equal(result.success, true, result.error)
  assert.deepEqual(shape(await takeUpdate(w)), [CARD(), ['Widget', 2, w.code, null]])
})

test('a VAT rate the operator picks on the card line is respected', SKIP, async (t) => {
  const w = await seed(t)
  const result = await edit(w, { goods: 1 }, w.rate.id)
  assert.equal(result.success, true, result.error)
  assert.deepEqual(await stored(w), { total: 190.4, vat: 30.4, card: { taxRateId: w.rate.id, vat: 9.5 } })
  assert.deepEqual(shape(await takeUpdate(w)), [['Gift card', 1, w.code, null], ['Widget', 1, w.code, null]])
})

test('a card line that cannot be matched to the posted card is not guessed: the edit is refused and nothing changes', SKIP, async (t) => {
  const w = await seed(t, { unmatched: true })
  const result = await edit(w, { goods: 2 })
  assert.equal(result.success, false)
  assert.match(result.error ?? '', /out of step with its total/)
  assert.deepEqual(await stored(w), { total: 180.9, vat: 20.9, card: UNTAXED })
  assert.equal(await w.db.accountingSyncLog.count({ where: { referenceId: w.orderId, type: 'SALES_INVOICE_UPDATE' } }), 0)
})

test('an order with no gift card: the update is what it was', SKIP, async (t) => {
  const w = await seed(t, { noCard: true })
  const result = await edit(w, { goods: 2 })
  assert.equal(result.success, true, result.error)
  assert.deepEqual((await takeUpdate(w)).lines, [{ itemCode: w.goods.sku, description: 'Widget', quantity: 2, unitAmount: 100, accountCode: '200', taxType: w.code, taxRateId: w.goodsRate.id, taxRateBasis: 'sales_line' }])
})

test('a return with a replacement (the exchange) adds lines and leaves the card alone: its update keeps the card on No VAT', SKIP, async (t) => {
  const w = await seed(t)
  const { createRefund } = await import('@/app/actions/sales')
  const result = await createRefund(w.orderId, [{ lineId: w.goodsLineId, productId: w.goods.id, description: 'Widget', qty: 1, totalBase: 100, lineKind: 'sale', chargedTaxForeign: 19 }], 'swap', undefined, { exchange: { lines: [{ productId: w.goods.id, qty: 1, unitPriceForeign: 100, taxRateId: w.rate.id }], acknowledgeShopDesync: true } })
  assert.equal(result.success, true, result.error)
  assert.deepEqual(shape(await takeUpdate(w)), [CARD(), ['Widget', 1, w.code, null], ['Widget', 1, w.code, null]])
})

test('beside a fee the shop charged no tax on, the card keeps the card marker and the fee its own (a fee line blocks the edit form, so the lines are given to the marker directly)', SKIP, async (t) => {
  const w = await seed(t, { country: 'GB', percent: 0.2 })
  await w.db.salesOrderLine.create({ data: { orderId: w.orderId, sku: null, description: 'Packing fee', qty: 1, unitPriceForeign: 5, unitPriceBase: 5, discountAmount: 0, taxForeign: 0, taxBase: 0, totalForeign: 5, totalBase: 5 } })
  const create = await w.db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: w.orderId, type: 'SALES_INVOICE' } })
  const body = create.payload as { lines: object[] }
  await w.db.accountingSyncLog.update({ where: { id: create.id }, data: { payload: { ...body, lines: [...body.lines, { description: 'Packing fee', quantity: 1, unitAmount: 5, accountCode: '200', taxType: 'NONE', noTaxKind: 'fee-no-tax' }] } as never } })
  const order = await w.db.salesOrder.findUniqueOrThrow({
    where: { id: w.orderId },
    select: { id: true, accountingInvoiceId: true, shoppingLinks: { select: { connector: true, handLinked: true } }, lines: { orderBy: { id: 'asc' }, select: { productId: true, sku: true, description: true, qty: true, unitPriceForeign: true, taxRateId: true, taxForeign: true, wclcFeeKind: true } } },
  })
  // As the builder has them before the marker: the card on the default code, the fee already on No VAT.
  const sent = order.lines.map((l) => ({ description: l.description!, ...(l.productId ? { taxType: w.code } : { taxType: 'NONE', noTaxKind: 'fee-no-tax' }) }))
  const { invoicedGiftCardsOnUpdate } = await import('@/lib/domain/sales/invoiced-gift-card-update')
  const mark = async (of: typeof order, lines: typeof sent) => (await invoicedGiftCardsOnUpdate(w.db, of)).apply({ lines, lineAmountsIncludeTax: false }, null, () => null)
  await mark(order, sent)
  const byDescription = Object.fromEntries(sent.map(({ description, ...line }) => [description, line]))
  assert.deepEqual(byDescription, { Widget: { taxType: w.code }, 'Gift card': { taxType: 'NONE', noTaxKind: 'gift-card-no-tax' }, 'Packing fee': { taxType: 'NONE', noTaxKind: 'fee-no-tax' } })
  // A hand-linked (manual) order is not touched.
  const manual = order.lines.map((l) => ({ description: l.description!, taxType: w.code }))
  await mark({ ...order, shoppingLinks: [{ connector: 'woocommerce', handLinked: true }] }, manual)
  assert.deepEqual(manual, order.lines.map((l) => ({ description: l.description!, taxType: w.code })))
})

type Doc = { lines: Sent[]; discountParts?: Array<{ amount: number; taxType?: string; noTaxKind?: string }>; shippingAmount?: number }
const parts = (p: Doc) => (p.discountParts ?? []).map((part) => [part.amount, part.taxType, part.noTaxKind ?? null]).sort((a, b) => Number(b[0]) - Number(a[0]))

test('a discount over the whole order taxed per line rate: the card\'s share is on No VAT, the goods\' share as ever, and the order and the invoice agree; the whole-order credit note can be posted', SKIP, async (t) => {
  const w = await seed(t, { discount: true })
  const first = await edit(w, { goods: 1 })
  assert.equal(first.success, true, first.error)
  assert.deepEqual(await stored(w), { total: 164, vat: 19, card: UNTAXED })
  const doc = await takeUpdate(w) as Doc
  assert.deepEqual(parts(doc), [[10, w.code, null], [5, 'NONE', 'gift-card-no-tax']])
  const { salesDocumentTaxTypeRefusal } = await import('@/lib/domain/accounting/sales-document-tax-types')
  assert.equal(salesDocumentTaxTypeRefusal('The update', { ...doc, discountAmount: 15, discountAccountCode: '270', shippingAccountCode: '260', shippingTaxType: w.code }), null)
  await confirmUpdates(w)

  const second = await edit(w, { goods: 2 })
  assert.equal(second.success, true, second.error)
  assert.deepEqual(parts(await takeUpdate(w) as Doc), [[12, w.code, null], [3, 'NONE', 'gift-card-no-tax']])
  await confirmUpdates(w)

  const { createRefund } = await import('@/app/actions/sales')
  await w.db.salesOrder.update({ where: { id: w.orderId }, data: { status: 'SHIPPED' } })
  const result = await createRefund(w.orderId, [
    { lineId: w.goodsLineId, productId: w.goods.id, description: 'Widget', qty: 2, totalBase: 200, lineKind: 'sale', chargedTaxForeign: 38 },
    { lineId: w.cardLineId, productId: w.card.id, description: 'Gift card', qty: 1, totalBase: 50, lineKind: 'sale', chargedTaxForeign: 0 },
    { lineId: null, productId: null, description: 'Shipping', qty: 0, totalBase: 10, lineKind: 'shipping', chargedTaxForeign: 1.9 },
  ], 'whole order')
  assert.equal(result.success, true, result.error)
  const refund = await w.db.salesOrderRefund.findFirstOrThrow({ where: { orderId: w.orderId }, select: { id: true } })
  const note = await w.db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: refund.id, type: 'CREDIT_NOTE' }, select: { status: true, payload: true } })
  assert.equal(note.status, 'PENDING', JSON.stringify(note.payload))
  const lines = (note.payload as unknown as { lines: Array<Sent & { unitAmount: number }> }).lines
  assert.equal(salesDocumentTaxTypeRefusal('The credit note', { lines }), null, JSON.stringify(lines))
  const reversed = (lines as Array<Sent & { unitAmount: number; description: string }>).filter((l) => l.description === 'Order discount')
  assert.deepEqual(reversed.map((l) => [Math.abs(l.unitAmount), l.taxType, l.noTaxKind ?? null]).sort((a, b) => Number(b[0]) - Number(a[0])), [[12, w.code, null], [3, 'NONE', 'gift-card-no-tax']])
})

test('the same discount on an order with no gift card: its parts are what they were', SKIP, async (t) => {
  const w = await seed(t, { discount: true, noCard: true })
  const result = await edit(w, { goods: 1 })
  assert.equal(result.success, true, result.error)
  assert.deepEqual(parts(await takeUpdate(w) as Doc), [[15, w.code, null]])
})

test('an export with no default VAT rate: a matched card saves (with and without the per-rate discount)', SKIP, async (t) => {
  for (const discount of [false, true]) {
    await t.test(`discount ${discount}`, async (sub) => {
      const w = await seed(sub, { noDefault: true, country: 'US' as Country, discount })
      const result = await edit(w, { goods: 2 })
      assert.equal(result.success, true, result.error)
      const doc = await takeUpdate(w) as Doc
      assert.deepEqual(shape(doc), [CARD(), ['Widget', 2, w.zeroCode, null]])
      if (discount) assert.deepEqual(parts(doc), [[12, w.zeroCode, null], [3, 'NONE', 'gift-card-no-tax']])
    })
  }
})

test('an export with no default VAT rate and a card that cannot be matched: the update would carry no tax code, so the edit is refused and nothing changes', SKIP, async (t) => {
  for (const discount of [false, true]) {
    await t.test(`discount ${discount}`, async (sub) => {
      const w = await seed(sub, { noDefault: true, country: 'US' as Country, unmatched: true, discount })
      const before = await stored(w)
      const result = await edit(w, { goods: 2 })
      assert.equal(result.success, false)
      // With the discount split the card's share has no code either, which refuses first.
      assert.match(result.error ?? '', discount ? /nothing was changed.*no accounting tax code/i : /nothing was changed.*cannot tell for certain/i)
      assert.deepEqual(await stored(w), before)
      assert.equal(await w.db.accountingSyncLog.count({ where: { referenceId: w.orderId, type: 'SALES_INVOICE_UPDATE' } }), 0)
    })
  }
})

type Money = { quantity: number; unitAmount: number; discountAmount?: number; taxType: string }
/** A document's net per tax code and its VAT (19% on the goods' code, per line, to the penny), as the ledger works them out. */
function money(w: World, lines: Money[], shipping?: { amount: number; taxType: string }, discountParts: Array<{ amount: number; taxType?: string }> = []) {
  const all = [
    ...lines.map((l) => ({ code: l.taxType, net: l.quantity * l.unitAmount - (l.discountAmount ?? 0) })),
    ...(shipping ? [{ code: shipping.taxType, net: shipping.amount }] : []),
    ...discountParts.map((p) => ({ code: p.taxType!, net: -p.amount })),
  ]
  const net: Record<string, number> = {}
  let vat = 0
  for (const l of all) {
    net[l.code] = Math.round(((net[l.code] ?? 0) + l.net) * 100) / 100
    if (l.code === w.code) vat += Math.round(l.net * w.percent * 100)
  }
  return { net, vat: vat / 100, total: Math.round((Object.values(net).reduce((a, b) => a + b, 0) * 100 + vat)) / 100 }
}

test('the card before the goods, the discount taxed per line rate: the whole order credited is the invoice to the penny, VAT included', SKIP, async (t) => {
  for (const cards of [1, 3]) {
    for (const discountAmount of [10, 15, 33.33]) {
      // With a shipping line only at 33.33: below that, a whole-order refund of a discounted order is refused for its shipping VAT, with or without a card (a separate fault in the refund's shipping figure).
      for (const noShipping of discountAmount === 33.33 ? [true, false] : [true]) {
        await t.test(`${cards} card(s), discount ${discountAmount}, ${noShipping ? 'no shipping' : 'shipping'}`, async (sub) => {
          const w = await seed(sub, { discount: true, discountAmount, cardFirst: true, cards, noShipping })
          const edited = await edit(w, { goods: 1 })
          assert.equal(edited.success, true, edited.error)
          const doc = await takeUpdate(w) as unknown as { lines: Money[]; shippingAmount?: number; shippingTaxType?: string; discountParts: Array<{ amount: number; taxType?: string; noTaxKind?: string }> }
          const invoice = money(w, doc.lines, doc.shippingAmount ? { amount: doc.shippingAmount, taxType: doc.shippingTaxType! } : undefined, doc.discountParts)
          assert.equal(invoice.total, Math.round((await stored(w)).total * 100) / 100)
          await confirmUpdates(w)

          const { createRefund } = await import('@/app/actions/sales')
          await w.db.salesOrder.update({ where: { id: w.orderId }, data: { status: 'SHIPPED' } })
          const result = await createRefund(w.orderId, [
            ...w.cardLines.map((l) => ({ lineId: l.id, productId: w.card.id, description: l.description, qty: 1, totalBase: 50, lineKind: 'sale' as const, chargedTaxForeign: 0 })),
            { lineId: w.goodsLineId, productId: w.goods.id, description: 'Widget', qty: 1, totalBase: 100, lineKind: 'sale', chargedTaxForeign: 19 },
            ...(noShipping ? [] : [{ lineId: null, productId: null, description: 'Shipping', qty: 0, totalBase: 10, lineKind: 'shipping' as const, chargedTaxForeign: 1.9 }]),
          ], 'whole order')
          assert.equal(result.success, true, result.error)
          const refund = await w.db.salesOrderRefund.findFirstOrThrow({ where: { orderId: w.orderId }, select: { id: true } })
          const note = await w.db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: refund.id, type: 'CREDIT_NOTE' }, select: { status: true, payload: true } })
          assert.equal(note.status, 'PENDING', JSON.stringify(note.payload))
          assert.deepEqual(money(w, (note.payload as unknown as { lines: Money[] }).lines), invoice, JSON.stringify(note.payload))
        })
      }
    }
  }
})

async function everything(w: World) {
  const refundIds = (await w.db.salesOrderRefund.findMany({ where: { orderId: w.orderId }, select: { id: true } })).map((r) => r.id)
  return {
    order: await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.orderId }, include: { lines: { orderBy: { id: 'asc' } } } }),
    refunds: await w.db.salesOrderRefund.findMany({ where: { orderId: w.orderId }, include: { lines: true } }),
    sync: await w.db.accountingSyncLog.findMany({ where: { referenceId: { in: [w.orderId, ...refundIds] } }, orderBy: { id: 'asc' } }),
    levels: await w.db.stockLevel.findMany({ where: { warehouseId: w.warehouseId }, orderBy: { id: 'asc' } }),
    movements: await w.db.stockMovement.findMany({ where: { productId: { in: [w.goods.id, w.card.id] } }, orderBy: { id: 'asc' } }),
    allocations: await w.db.orderAllocation.findMany({ where: { orderId: w.orderId }, orderBy: { id: 'asc' } }),
  }
}

test('an exchange on an export with no default VAT rate and a card that cannot be matched: refused, and nothing at all is recorded', SKIP, async (t) => {
  const w = await seed(t, { noDefault: true, country: 'US' as Country, unmatched: true })
  const before = await everything(w)
  const { createRefund } = await import('@/app/actions/sales')
  const result = await createRefund(w.orderId, [{ lineId: w.goodsLineId, productId: w.goods.id, description: 'Widget', qty: 1, totalBase: 100, lineKind: 'sale', chargedTaxForeign: 0 }], 'swap', undefined, { exchange: { lines: [{ productId: w.goods.id, qty: 1, unitPriceForeign: 100, taxRateId: w.zero.id }], acknowledgeShopDesync: true } })
  assert.equal(result.success, false)
  assert.match(result.error ?? '', /exchange was refused, so nothing was recorded.*cannot tell for certain/i)
  assert.deepEqual(await everything(w), before)
})
