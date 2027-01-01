import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock, type TestContext } from 'node:test'
import { config } from 'dotenv'

/**
 * A shop order placed in another language, against a real PostgreSQL and the real importer: staff text in English, the customer's wording kept, and the
 * accounting document the same as an English order's. Plus the two one-off scripts' writers.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const skip = !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1'

// The refund writer revalidates pages; there is no request here.
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })

let mocked = false
async function mockAccounting() {
  if (mocked) return
  const actual = await import('@/lib/accounting')
  mock.module('@/lib/accounting', {
    namedExports: {
      ...actual,
      getAccountingSettings: async () => ({ connector: 'xero', salesAccount: '200', shippingAccount: '260', discountAccount: '270', reverseChargeSalesTaxType: '' }),
      isAccountingSyncTypeEnabledFor: async () => false,
      queueAccountingSyncTxWithOutcome: async (tx: { accountingSyncLog: { create(args: unknown): Promise<unknown> } }, params: { type: string; referenceType: string; referenceId: string; payload: Record<string, unknown> }) => {
        await tx.accountingSyncLog.create({ data: { type: params.type, status: 'PENDING', referenceType: params.referenceType, referenceId: params.referenceId, payload: params.payload } })
        return { queued: true, connector: 'xero' }
      },
    },
  })
  mocked = true
}

async function loadDb() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  return db
}
type Db = Awaited<ReturnType<typeof loadDb>>

const ADDRESS = { first_name: 'A', last_name: 'B', company: '', address_1: '1 St', address_2: '', city: 'Berlin', state: '', postcode: '10115', country: 'DE', email: 'a@b.c', phone: '' }
const newExternalId = () => Math.floor(Math.random() * 2_000_000_000)

type Item = { id: number; name: string; sku: string; quantity: number }
function payload(externalId: number, options: { lang?: string; items: Item[]; status?: string; modified?: string; noFee?: boolean }) {
  const total = options.items.reduce((sum, i) => sum + i.quantity * 10, 0) + (options.noFee ? 0 : 5)
  const money = (n: number) => n.toFixed(2)
  const modified = options.modified ?? '2026-11-02T09:00:00'
  return {
    id: externalId, number: String(externalId), order_key: `wc_order_${externalId}`, status: options.status ?? 'processing', currency: 'GBP',
    ...(options.lang ? { lang: options.lang } : {}),
    prices_include_tax: false, customer_note: '', customer_id: 0, payment_method: 'bacs', payment_method_title: 'Bank', transaction_id: '',
    date_paid_gmt: null, date_created: '2026-11-02T09:00:00', date_created_gmt: '2026-11-02T09:00:00', date_modified: modified, date_modified_gmt: modified,
    billing: ADDRESS, shipping: ADDRESS, meta_data: [{ id: 4, key: '_wcpdf_invoice_number', value: `INV-${externalId}` }],
    line_items: options.items.map((i) => ({ id: i.id, name: i.name, product_id: 0, variation_id: 0, quantity: i.quantity, tax_class: '', subtotal: money(i.quantity * 10), subtotal_tax: '0.00', total: money(i.quantity * 10), total_tax: '0.00', sku: i.sku, price: 10, taxes: [], meta_data: [] })),
    fee_lines: options.noFee ? [] : [{ id: 11, name: 'Handling &amp; packing', tax_class: '', total: '5.00', total_tax: '0.00', taxes: [], meta_data: [] }],
    tax_lines: [], shipping_lines: [], coupon_lines: [], refunds: [],
    total: money(total), total_tax: '0.00', discount_total: '0.00', discount_tax: '0.00', shipping_total: '0.00', shipping_tax: '0.00',
  }
}

/** A variation product, an unlinked item and a warehouse; everything removed by its own id afterwards. */
async function world(t: TestContext, db: Db) {
  const key = randomUUID().slice(0, 8)
  const parent = await db.product.create({ data: { sku: `LP-${key}`, name: 'Toolhead board', type: 'VARIABLE' } })
  const product = await db.product.create({ data: { sku: `LV-${key}`, name: 'Toolhead board — 2-pin / Black', type: 'VARIANT', parentId: parent.id } })
  const warehouse = await db.warehouse.create({ data: { code: `WOL-${key}`, name: 'Order language test', syncToStore: true, availableForSale: true } })
  const externalIds: number[] = []
  t.after(async () => {
    for (const externalId of externalIds) {
      const link = await db.shoppingOrderLink.findFirst({ where: { connector: 'woocommerce', externalOrderId: String(externalId) }, select: { orderId: true } })
      if (!link) continue
      const orderId = link.orderId
      const refunds = await db.salesOrderRefund.findMany({ where: { orderId }, select: { id: true } })
      await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: [orderId, ...refunds.map((r) => r.id)] } } })
      await db.activityLog.deleteMany({ where: { entityId: orderId } })
      await db.shoppingSyncLog.deleteMany({ where: { entityId: orderId } })
      await db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId } } })
      await db.salesOrderRefund.deleteMany({ where: { orderId } })
      await db.orderAllocation.deleteMany({ where: { orderId } })
      await db.payment.deleteMany({ where: { orderId } })
      await db.shoppingOrderLink.deleteMany({ where: { orderId } })
      await db.salesOrderLine.deleteMany({ where: { orderId } })
      await db.salesOrder.deleteMany({ where: { id: orderId } })
    }
    await db.product.deleteMany({ where: { id: product.id } })
    await db.product.deleteMany({ where: { id: parent.id } })
    await db.warehouse.deleteMany({ where: { id: warehouse.id } })
  })
  const german = (quantity = 1): Item[] => [
    { id: 1, name: 'Werkzeugkopfplatine &#8211; 2-pin, Schwarz', sku: product.sku, quantity },
    { id: 2, name: 'Sonderst&uuml;ck', sku: `NONE-${key}`, quantity: 1 },
  ]
  const english: Item[] = [
    { id: 1, name: 'Toolhead board - 2-pin, Black', sku: product.sku, quantity: 1 },
    { id: 2, name: 'Sonderstück', sku: `NONE-${key}`, quantity: 1 },
  ]
  return { product, german, english, externalIds }
}

async function orderOf(db: Db, externalId: number) {
  const link = await db.shoppingOrderLink.findFirstOrThrow({ where: { connector: 'woocommerce', externalOrderId: String(externalId) }, select: { orderId: true } })
  return db.salesOrder.findUniqueOrThrow({ where: { id: link.orderId }, include: { lines: { orderBy: [{ externalLineItemId: { sort: 'asc', nulls: 'last' } }] } } })
}
const texts = (lines: Array<{ description: string; customerDescription: string | null }>) => lines.map((l) => [l.description, l.customerDescription])
const GERMAN_TEXTS = [['Toolhead board - 2-pin, Black', 'Werkzeugkopfplatine – 2-pin, Schwarz'], ['Sonderstück', null], ['Handling & packing', null]]

async function invoiceLines(db: Db, orderId: string) {
  const row = await db.accountingSyncLog.findFirstOrThrow({ where: { type: 'SALES_INVOICE', referenceId: orderId } })
  return (row.payload as { lines: Array<Record<string, unknown>> }).lines
}

test('a German order: English staff text, the wording kept, the same accounting lines as an English order, unchanged by a second read', { skip }, async (t) => {
  const db = await loadDb()
  await mockAccounting()
  const { importWcOrder } = await import('@/lib/connectors/woocommerce/sync/order-import')
  const w = await world(t, db)
  const germanId = newExternalId()
  const englishId = newExternalId()
  w.externalIds.push(germanId, englishId)

  for (const wc of [payload(germanId, { lang: 'de', items: w.german() }), payload(englishId, { lang: 'en', items: w.english })]) {
    const result = await importWcOrder(wc as never)
    assert.equal(result.success, true, JSON.stringify(result))
  }
  const de = await orderOf(db, germanId)
  const en = await orderOf(db, englishId)
  assert.equal(de.language, 'de')
  assert.equal(en.language, 'en')
  assert.deepEqual(texts(de.lines), GERMAN_TEXTS)
  assert.deepEqual(texts(en.lines), GERMAN_TEXTS.map(([description]) => [description, null]))
  assert.equal(JSON.stringify(await invoiceLines(db, de.id)), JSON.stringify(await invoiceLines(db, en.id)))

  const again = await importWcOrder(payload(germanId, { lang: 'de', items: w.german() }) as never)
  assert.equal(again.success, true, JSON.stringify(again))
  const reread = await orderOf(db, germanId)
  assert.deepEqual(reread.lines.map((l) => [l.id, l.description, l.customerDescription]), de.lines.map((l) => [l.id, l.description, l.customerDescription]))
  assert.equal(reread.editedInImsAt, null)
})

test('an unpaid German order rewritten from the shop keeps the English text and the wording', { skip }, async (t) => {
  const db = await loadDb()
  await mockAccounting()
  const { importWcOrder } = await import('@/lib/connectors/woocommerce/sync/order-import')
  const { rewriteUnpaidOrderFromWc } = await import('@/lib/connectors/woocommerce/sync/order-unpaid-rewrite')
  const w = await world(t, db)
  const externalId = newExternalId()
  w.externalIds.push(externalId)

  assert.equal((await importWcOrder(payload(externalId, { lang: 'de', items: w.german(1).slice(0, 1), noFee: true }) as never)).success, true)
  const first = await orderOf(db, externalId)
  assert.deepEqual(texts(first.lines), GERMAN_TEXTS.slice(0, 1))
  // Unpaid and not yet invoiced: the only order the rewrite applies to.
  await db.accountingSyncLog.deleteMany({ where: { referenceId: first.id } })
  await db.salesOrder.update({ where: { id: first.id }, data: { invoiceNumber: null, invoicedAt: null, salesInvoiceOwedAt: null } })

  const outcome = await rewriteUnpaidOrderFromWc(first.id, payload(externalId, { lang: 'de', items: w.german(3).slice(0, 1), noFee: true, modified: '2026-11-02T10:00:00' }) as never, null)
  assert.equal(outcome.kind, 'rewritten', JSON.stringify(outcome))
  const second = await orderOf(db, externalId)
  assert.equal(second.lines[0]!.qty.toString(), '3', 'the order was rewritten from the shop')
  assert.deepEqual(texts(second.lines), GERMAN_TEXTS.slice(0, 1))
  assert.equal(second.language, 'de')
})

test('a German order refunded by line and by fee: both refund lines name the order lines in English', { skip }, async (t) => {
  const db = await loadDb()
  await mockAccounting()
  const { importWcOrder } = await import('@/lib/connectors/woocommerce/sync/order-import')
  const { syncWcRefund } = await import('@/lib/connectors/woocommerce/sync/refund-sync')
  const w = await world(t, db)
  const externalId = newExternalId()
  w.externalIds.push(externalId)
  assert.equal((await importWcOrder(payload(externalId, { lang: 'de', items: w.german() }) as never)).success, true)

  const refundId = newExternalId()
  const result = await syncWcRefund(externalId, {
    id: refundId, parent_id: externalId, date_created: '2026-11-17T10:00:00', date_created_gmt: '2026-11-17T10:00:00', amount: '15.00', reason: '', refunded_by: 1, refunded_payment: true, meta_data: [], shipping_lines: [],
    line_items: [{ id: 9001, name: 'Werkzeugkopfplatine &#8211; 2-pin, Schwarz', product_id: 0, variation_id: 0, quantity: -1, total: '-10.00', total_tax: '0.00', subtotal: '-10.00', subtotal_tax: '0.00', sku: w.product.sku, price: 10, taxes: [], meta_data: [{ id: 1, key: '_refunded_item_id', value: '1' }] }],
    fee_lines: [{ id: 9002, name: 'Handling &amp; packing', total: '-5.00', total_tax: '0.00', taxes: [], meta_data: [] }],
  } as never)
  assert.equal(result.outcome, 'applied', JSON.stringify(result))
  const order = await orderOf(db, externalId)
  const refundLines = await db.salesOrderRefundLine.findMany({ where: { refund: { orderId: order.id } }, select: { description: true, salesOrderLineId: true } })
  assert.deepEqual(
    refundLines.map((l) => [l.description, l.salesOrderLineId]).sort(),
    [['Handling & packing', order.lines[2]!.id], ['Toolhead board - 2-pin, Black', order.lines[0]!.id]],
  )
})

test('the language backfill translates a stored order once, keeps updatedAt, and gives an invoiced one its language alone', { skip }, async (t) => {
  const db = await loadDb()
  const { planOrderLanguageBackfill, applyOrderLanguageBackfill } = await import('@/lib/connectors/woocommerce/sync/order-language-backfill')
  const w = await world(t, db)
  const ids = [newExternalId(), newExternalId()]
  w.externalIds.push(...ids)
  const stored = 'Werkzeugkopfplatine &#8211; 2-pin, Schwarz'
  for (const [index, externalId] of ids.entries()) {
    await db.salesOrder.create({
      data: {
        status: 'PROCESSING', currency: 'GBP', subtotalForeign: 10, totalForeign: 10, subtotalBase: 10, totalBase: 10,
        ...(index === 1 ? { accountingInvoiceId: `inv-${externalId}` } : {}),
        shoppingLinks: { create: { connector: 'woocommerce', externalOrderId: String(externalId) } },
        lines: { create: [{ productId: w.product.id, externalLineItemId: 1, description: stored, sku: w.product.sku, qty: 1, unitPriceForeign: 10, unitPriceBase: 10, totalForeign: 10, totalBase: 10 }] },
      },
    })
  }
  const before = await Promise.all(ids.map((id) => orderOf(db, id)))
  const read = async () => ({ data: ids.map((id) => ({ id, lang: 'de_DE', line_items: [{ id: 1, name: stored }] })) })
  const mine = new Set(before.map((o) => o.id))
  const planned = await planOrderLanguageBackfill(read)
  const plans = planned.plans.filter((p) => mine.has(p.orderId))
  assert.deepEqual(plans.map((p) => [p.orderId, p.lines.length]).sort(), [[before[0]!.id, 1], [before[1]!.id, 0]].sort())
  assert.match(planned.skipped.find((s) => s.orderId === before[1]!.id)!.reason, /accounting invoice.*only the language is written/)
  assert.deepEqual(texts((await orderOf(db, ids[0]!)).lines), [[stored, null]], 'planning writes nothing')

  assert.deepEqual(await applyOrderLanguageBackfill(plans), { orders: 2, lines: 1, skipped: [] })
  const after = await orderOf(db, ids[0]!)
  assert.equal(after.language, 'de')
  assert.deepEqual(texts(after.lines), [['Toolhead board - 2-pin, Black', 'Werkzeugkopfplatine – 2-pin, Schwarz']])
  assert.equal(after.updatedAt.getTime(), before[0]!.updatedAt.getTime())
  const held = await orderOf(db, ids[1]!)
  assert.deepEqual(texts(held.lines), [[stored, null]])
  assert.equal(held.language, 'de')
  assert.equal(held.updatedAt.getTime(), before[1]!.updatedAt.getTime())
})

test('the language backfill writes the language alone when the text became held after planning', { skip }, async (t) => {
  const db = await loadDb()
  const { planOrderLanguageBackfill, applyOrderLanguageBackfill } = await import('@/lib/connectors/woocommerce/sync/order-language-backfill')
  const w = await world(t, db)
  const externalId = newExternalId()
  w.externalIds.push(externalId)
  const stored = 'Werkzeugkopfplatine &#8211; 2-pin, Schwarz'
  await db.salesOrder.create({
    data: {
      status: 'PROCESSING', currency: 'GBP', subtotalForeign: 10, totalForeign: 10, subtotalBase: 10, totalBase: 10,
      shoppingLinks: { create: { connector: 'woocommerce', externalOrderId: String(externalId) } },
      lines: { create: [{ productId: w.product.id, externalLineItemId: 1, description: stored, sku: w.product.sku, qty: 1, unitPriceForeign: 10, unitPriceBase: 10, totalForeign: 10, totalBase: 10 }] },
    },
  })
  const before = await orderOf(db, externalId)
  const read = async () => ({ data: [{ id: externalId, lang: 'de_DE', line_items: [{ id: 1, name: stored }] }] })
  const plans = (await planOrderLanguageBackfill(read)).plans.filter((p) => p.orderId === before.id)
  assert.equal(plans[0]!.lines.length, 1)
  await db.salesOrder.update({ where: { id: before.id }, data: { accountingInvoiceId: `inv-${externalId}` } })
  const result = await applyOrderLanguageBackfill(plans)
  assert.deepEqual([result.orders, result.lines], [1, 0])
  assert.match(result.skipped[0]!.reason, /only the language was written/)
  const after = await orderOf(db, externalId)
  assert.equal(after.language, 'de')
  assert.deepEqual(texts(after.lines), [[stored, null]])
})

test('the language backfill writes nothing of an order with a line changed after planning, and the next run does it', { skip }, async (t) => {
  const db = await loadDb()
  const { planOrderLanguageBackfill, applyOrderLanguageBackfill } = await import('@/lib/connectors/woocommerce/sync/order-language-backfill')
  const w = await world(t, db)
  const externalId = newExternalId()
  w.externalIds.push(externalId)
  const stored = 'Werkzeugkopfplatine &#8211; 2-pin, Schwarz'
  const line = { productId: w.product.id, sku: w.product.sku, qty: 1, unitPriceForeign: 10, unitPriceBase: 10, totalForeign: 10, totalBase: 10 }
  await db.salesOrder.create({
    data: {
      status: 'PROCESSING', currency: 'GBP', subtotalForeign: 20, totalForeign: 20, subtotalBase: 20, totalBase: 20,
      shoppingLinks: { create: { connector: 'woocommerce', externalOrderId: String(externalId) } },
      lines: { create: [{ ...line, externalLineItemId: 1, description: stored }, { ...line, externalLineItemId: 2, description: stored }] },
    },
  })
  const before = await orderOf(db, externalId)
  const read = async () => ({ data: [{ id: externalId, lang: 'de_DE', line_items: [{ id: 1, name: stored }, { id: 2, name: stored }] }] })
  const mine = async () => (await planOrderLanguageBackfill(read)).plans.filter((p) => p.orderId === before.id)
  const plans = await mine()
  assert.equal(plans[0]!.lines.length, 2)

  // Between planning and writing, the second line gets the shop's text cleaned (the other one-off script does that).
  const cleaned = 'Werkzeugkopfplatine – 2-pin, Schwarz'
  await db.salesOrderLine.update({ where: { id: before.lines[1]!.id }, data: { description: cleaned } })
  const first = await applyOrderLanguageBackfill(plans)
  assert.deepEqual([first.orders, first.lines, first.skipped.map((s) => s.orderId)], [0, 0, [before.id]])
  assert.match(first.skipped[0]!.reason, /a line changed/)
  const untouched = await orderOf(db, externalId)
  assert.equal(untouched.language, null)
  assert.deepEqual(texts(untouched.lines), [[stored, null], [cleaned, null]], 'the line that had not changed is not written either')

  assert.deepEqual(await applyOrderLanguageBackfill(await mine()), { orders: 1, lines: 2, skipped: [] })
  const after = await orderOf(db, externalId)
  assert.equal(after.language, 'de')
  assert.deepEqual(texts(after.lines), [['Toolhead board - 2-pin, Black', cleaned], ['Toolhead board - 2-pin, Black', cleaned]])
})

test('the shop-text refresh writes only a text that is still the old import\'s', { skip }, async (t) => {
  const db = await loadDb()
  const { applyShopTextRefresh } = await import('@/lib/connectors/woocommerce/sync/shop-text-refresh-apply')
  const key = randomUUID().slice(0, 8)
  const product = await db.product.create({ data: { sku: `RF-${key}`, name: 'A &#8211; B', description: 'edited meanwhile', type: 'SIMPLE' } })
  t.after(async () => { await db.product.deleteMany({ where: { id: product.id } }) })
  const written = await applyShopTextRefresh([
    { productId: product.id, sku: product.sku, field: 'name', from: 'A &#8211; B', to: 'A – B' },
    { productId: product.id, sku: product.sku, field: 'description', from: 'what the plan read', to: 'x' },
  ])
  assert.equal(written, 1)
  const after = await db.product.findUniqueOrThrow({ where: { id: product.id } })
  assert.deepEqual([after.name, after.description], ['A – B', 'edited meanwhile'])
})

test('the dispatch e-mail of a German order lists the customer\'s wording', { skip }, async (t) => {
  const db = await loadDb()
  const { prepareQueuedEmail } = await import('@/lib/order-email')
  const order = await db.salesOrder.create({
    data: {
      status: 'SHIPPED', currency: 'GBP', language: 'de', customerEmail: `mail-${randomUUID().slice(0, 8)}@example.test`, subtotalForeign: 10, totalForeign: 10, subtotalBase: 10, totalBase: 10, shippedAt: new Date(),
      lines: { create: [{ description: 'Toolhead board', customerDescription: 'Werkzeugkopfplatine', qty: 1, unitPriceForeign: 10, unitPriceBase: 10, totalForeign: 10, totalBase: 10 }] },
    },
  })
  t.after(async () => {
    await db.salesOrderLine.deleteMany({ where: { orderId: order.id } })
    await db.salesOrder.deleteMany({ where: { id: order.id } })
  })
  const email = await prepareQueuedEmail('SHIPMENT_DISPATCHED', 'SalesOrder', order.id)
  assert.match(email!.html, /1 × Werkzeugkopfplatine/)
  assert.doesNotMatch(email!.html, /Toolhead board/)
})

/**
 * What an English order sends out, pinned to the bytes: the two strings below were written down from the code as it was BEFORE the order language
 * and the cleaning of shop text, for this same shop order. Only the run's own ids are replaced by names.
 */
const ENGLISH_ACCOUNTING = String.raw`{"date":"2026-11-02","lines":[{"itemCode":"<sku>","quantity":2,"unitAmount":10,"accountCode":"200","description":"Toolhead board - 2-pin, Black"},{"quantity":1,"unitAmount":10,"accountCode":"200","description":"Maker's \"spare\" part, 2 × 5 mm"},{"taxType":"NONE","quantity":1,"noTaxKind":"fee-no-tax","unitAmount":5,"accountCode":"200","description":"Handling and packing"}],"currency":"GBP","reference":"<shop order>","contactName":"A B","_postingMode":"submitted","contactEmail":"a@b.c","invoiceNumber":"INV-<shop order>","_paymentMethod":"bacs","shippingAmount":4,"_registerPayment":false,"currencyRateToBase":1,"discountAccountCode":"270","shippingAccountCode":"260","shippingDescription":"Shipping","lineAmountsIncludeTax":false}`
const ENGLISH_WAREHOUSE = String.raw`{"OrderNumber":"<shop order>","ExternalOrderReference":"<order>","FirstName":"A","LastName":"B","CompanyName":"","Address1":"1 St","Address2":"","Town":"Leeds","County":"","PostCode":"LS1 1AA","Country":"GB","Email":"a@b.c","Phone":"","Currency":"GBP","TotalVat":0,"ShippingTotalExVat":4,"ShippingTotalVat":0,"DiscountTotalExVat":0,"DiscountTotalVat":0,"Comments":"","OrderItems":[{"SKU":"<sku>","Quantity":2,"UnitPrice":10,"UnitPriceVat":0,"Details":"Toolhead board - 2-pin, Black"},{"SKU":"<unlinked sku>","Quantity":1,"UnitPrice":10,"UnitPriceVat":0,"Details":"Maker's \"spare\" part, 2 × 5 mm"}],"WarehouseId":301,"CourierService":"flat_rate:Royal Mail Tracked 24"}`

test('an English order is sent to accounting and to the warehouse byte for byte as before', { skip }, async (t) => {
  const db = await loadDb()
  await mockAccounting()
  const { importWcOrder } = await import('@/lib/connectors/woocommerce/sync/order-import')
  const { buildPushInput, ORDER_PUSH_SELECT } = await import('@/lib/domain/wms/order-push-sweep')
  const { buildPushPayload } = await import('@/lib/connectors/mintsoft/api/order-push')
  const w = await world(t, db)
  const externalId = newExternalId()
  w.externalIds.push(externalId)
  const items: Item[] = [{ ...w.english[0]!, quantity: 2 }, { ...w.english[1]!, name: 'Maker\'s "spare" part, 2 × 5 mm' }]
  const wc = payload(externalId, { lang: 'en', items })
  const address = { ...ADDRESS, city: 'Leeds', postcode: 'LS1 1AA', country: 'GB' }
  // Names without markup or HTML codes: those are cleaned on import now, which is meant to change what is sent for them.
  const order = { ...wc, fee_lines: [{ ...wc.fee_lines[0]!, name: 'Handling and packing' }], billing: address, shipping: address, shipping_total: '4.00', total: '39.00', shipping_lines: [{ id: 21, method_title: 'Royal Mail Tracked 24', method_id: 'flat_rate', total: '4.00', total_tax: '0.00', taxes: [], meta_data: [] }] }
  const result = await importWcOrder(order as never)
  assert.equal(result.success, true, JSON.stringify(result))

  const stored = await orderOf(db, externalId)
  const sent = await db.salesOrder.findUniqueOrThrow({ where: { id: stored.id }, select: ORDER_PUSH_SELECT })
  sent.lines.sort((a, b) => Number(a.externalLineItemId ?? Number.MAX_SAFE_INTEGER) - Number(b.externalLineItemId ?? Number.MAX_SAFE_INTEGER))
  const named = (value: unknown) => [
    [stored.id, '<order>'], [w.product.id, '<product>'], [w.product.sku, '<sku>'], [items[1]!.sku, '<unlinked sku>'], [String(externalId), '<shop order>'],
    ...stored.lines.map((line, index) => [line.id, `<line ${index}>`]),
  ].reduce((text, [from, to]) => text.replaceAll(from!, to!), JSON.stringify(value))

  const invoice = await db.accountingSyncLog.findFirstOrThrow({ where: { type: 'SALES_INVOICE', referenceId: stored.id } })
  assert.equal(named(invoice.payload), ENGLISH_ACCOUNTING)
  assert.equal(named(buildPushPayload(buildPushInput(sent as never, '301'), { kind: 'name' })), ENGLISH_WAREHOUSE)
})
