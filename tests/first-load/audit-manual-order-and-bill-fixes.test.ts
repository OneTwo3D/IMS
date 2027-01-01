/**
 * Three money defects found by the 2026-11 workflow audit, each against a real scratch database and the real actions (permission, cache and outbound hooks stubbed).
 *
 *  1. A manual order whose prices include VAT but whose default VAT rate is "No VAT" (the form's default state) while a line carries VAT: the stored amounts read the
 *     typed price as gross and the ledger received it as NET, so the VAT was added a second time. Refused now; a chosen default rate posts the order inclusive.
 *  2. A clone (and any allocation of a DRAFT) moved the order to ALLOCATED without finalising it, so no sales invoice was ever queued.
 *  3. A bill edited before its first posting reached the ledger was never re-sent: the queued create posted the pre-edit figures.
 *
 * Every arm names the mutation that turns it red.
 */
import assert from 'node:assert/strict'
import test, { after, before, mock } from 'node:test'
import { startScratch, type Scratch } from './apply-scratch'

mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireRole: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
    requireFreshPermission: async () => ({ user: { id: 'test-user', role: 'ADMIN' } }),
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })
mock.module('@/lib/notifications', { namedExports: { notify: async () => {} } })

let s: Scratch
let productId: string
let vat20Id: string
let zeroId: string
let supplierId: string
let warehouseId: string
let seq = 0

before(async () => {
  s = await startScratch('ims-audit-fixes')
  for (const [key, value] of [['plugin_xero_enabled', 'true'], ['xero_sync_enabled', 'true'], ['xero_sales_account', '200'], ['xero_shipping_account', '210'], ['xero_discount_account', '220'], ['xero_transit_account', '631']] as const) {
    await s.db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  }
  productId = (await s.db.product.create({ data: { sku: 'AUD-1', name: 'AUD 1', type: 'SIMPLE' }, select: { id: true } })).id
  vat20Id = (await s.db.taxRate.create({ data: { name: 'AUD Sales 20', rate: '0.2', usedFor: 'SALES', accountingTaxType: 'OUTPUT2', active: true }, select: { id: true } })).id
  zeroId = (await s.db.taxRate.create({ data: { name: 'AUD Zero', rate: '0', usedFor: 'SALES', accountingTaxType: 'ZEROOUT', active: true }, select: { id: true } })).id
  supplierId = (await s.db.supplier.create({ data: { name: 'AUD Supplier', currency: 'GBP', prepaid: true }, select: { id: true } })).id
  const wh = await s.db.warehouse.findFirstOrThrow({ where: { availableForSale: true }, select: { id: true } })
  warehouseId = wh.id
  await s.db.stockLevel.create({ data: { productId, warehouseId, quantity: '50', reservedQty: '0' } })
})
after(async () => { await s?.stop() })

const line = (unitPriceForeign: number, extra: Record<string, unknown> = {}) => ({ productId, sku: 'AUD-1', description: 'x', qty: 1, unitPriceForeign, taxRateId: vat20Id, ...extra })
const orderInput = (extra: Record<string, unknown> = {}) => ({ customerName: `Cust ${++seq}`, currency: 'GBP', lines: [line(120)], ...extra })
const invoiceRows = (orderId: string) => s.db.accountingSyncLog.findMany({ where: { referenceId: orderId, type: { in: ['SALES_INVOICE', 'SALES_INVOICE_UPDATE'] } }, select: { id: true, type: true, payload: true } })
type InvoicePayload = { lineAmountsIncludeTax: boolean; lines: Array<{ unitAmount: number; taxType?: string }> }

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// 1. Inclusive prices with no default VAT rate
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------

// [mutation: delete the inclusivePricesWithoutOrderRate refusal in createSalesOrder]
test('SO-H1: prices including VAT with "No VAT" as the default rate, a line carrying 20%: refused, nothing written', async () => {
  const { createSalesOrder } = await import('@/app/actions/sales')
  const before = await s.db.salesOrder.count()
  const r = await createSalesOrder(orderInput({ pricesIncludeVat: true, taxRateValue: 0 }) as never)
  assert.equal(r.success, false, 'a £120 gross price at 20% with no order rate must not be stored')
  assert.match(String(r.error), /no default VAT rate/)
  assert.equal(await s.db.salesOrder.count(), before, 'no order was written')
  const noRate = await createSalesOrder(orderInput({ pricesIncludeVat: true }) as never)
  assert.equal(noRate.success, false, 'taxRateValue left out is the same combination')
  const mixed = await createSalesOrder(orderInput({ pricesIncludeVat: true, lines: [line(120), line(50, { taxRateId: zeroId })] }) as never)
  assert.equal(mixed.success, false, 'one taxed line among zero-rated ones is enough')
  const allZero = await createSalesOrder(orderInput({ pricesIncludeVat: true, lines: [line(50, { taxRateId: zeroId })] }) as never)
  assert.equal(allZero.success, true, allZero.error)
})

// [mutation: lineAmountsIncludeTax stops following the header rate, or the refusal is removed]
test('SO-H1: with the default rate chosen, £120 gross is stored as net 100 + tax 20 = 120 and queued to the ledger INCLUSIVE at 120 (not 120 + 24)', async () => {
  const { createSalesOrder } = await import('@/app/actions/sales')
  const r = await createSalesOrder(orderInput({ pricesIncludeVat: true, taxRateName: 'AUD Sales 20', taxRateValue: 0.2 }) as never)
  assert.equal(r.success, true, r.error)
  const so = await s.db.salesOrder.findUniqueOrThrow({ where: { id: r.order!.id }, include: { lines: true } })
  assert.equal(Number(so.subtotalForeign), 100)
  assert.equal(Number(so.taxForeign), 20)
  assert.equal(Number(so.totalForeign), 120)
  assert.equal(Number(so.lines[0]!.unitPriceForeign), 120, 'the operator\'s typed gross price is kept')
  const rows = await invoiceRows(so.id)
  assert.equal(rows.length, 1, JSON.stringify(r.postCommitWarnings))
  const p = rows[0]!.payload as InvoicePayload
  assert.equal(p.lineAmountsIncludeTax, true)
  assert.equal(p.lines[0]!.unitAmount, 120)
  assert.equal(p.lines[0]!.taxType, 'OUTPUT2')
})

test('SO-H1: exclusive prices keep working with and without a default rate (net 100 + 20 = 120 either way)', async () => {
  const { createSalesOrder } = await import('@/app/actions/sales')
  for (const extra of [{ taxRateName: 'AUD Sales 20', taxRateValue: 0.2 }, { taxRateValue: 0 }]) {
    const r = await createSalesOrder(orderInput({ pricesIncludeVat: false, lines: [line(100)], ...extra }) as never)
    assert.equal(r.success, true, r.error)
    const so = await s.db.salesOrder.findUniqueOrThrow({ where: { id: r.order!.id } })
    assert.equal(Number(so.subtotalForeign), 100)
    assert.equal(Number(so.taxForeign), 20)
    assert.equal(Number(so.totalForeign), 120)
    const rows = await invoiceRows(so.id)
    assert.equal(rows.length, 1, JSON.stringify(r.postCommitWarnings))
    const p = rows[0]!.payload as InvoicePayload
    assert.equal(p.lineAmountsIncludeTax, false)
    assert.equal(p.lines[0]!.unitAmount, 100)
  }
})

// [mutation: delete the STORED_INCLUSIVE guard in updateSalesOrderStatus / queueSalesInvoiceForOrder]
test('SO-H1: a draft ALREADY stored with that combination is not finalised and no invoice is queued for it (existing orders are not re-read either way)', async () => {
  const { updateSalesOrderStatus } = await import('@/app/actions/sales')
  const legacy = await s.db.salesOrder.create({
    data: {
      orderNumber: `LEG-H1-${++seq}`, customerName: 'Legacy', currency: 'GBP', fxRateToBase: 1, status: 'DRAFT', pricesIncludeVat: true,
      subtotalForeign: '100', taxForeign: '20', totalForeign: '120', subtotalBase: '100', taxBase: '20', totalBase: '120',
      lines: { create: [{ productId, sku: 'AUD-1', description: 'x', qty: 1, unitPriceForeign: '120', unitPriceBase: '120', taxForeign: '20', taxBase: '20', totalForeign: '100', totalBase: '100', taxRateId: vat20Id }] },
    } as never,
    select: { id: true },
  })
  const r = await updateSalesOrderStatus(legacy.id, 'PENDING_PAYMENT')
  assert.equal(r.success, false)
  assert.match(String(r.error), /no default VAT rate/)
  assert.equal((await s.db.salesOrder.findUniqueOrThrow({ where: { id: legacy.id } })).status, 'DRAFT', 'the order did not move')
  assert.equal((await invoiceRows(legacy.id)).length, 0)
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// 2. A draft (a clone included) is finalised like any order
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------

// [mutation: call autoAllocateOrder on a draft create again, or let the allocator promote a DRAFT]
test('SO-H2: a clone stays DRAFT with no stock held and no invoice, then finalising it allocates AND queues exactly one invoice', async () => {
  const { createSalesOrder, updateSalesOrderStatus } = await import('@/app/actions/sales')
  const src = await createSalesOrder(orderInput({ pricesIncludeVat: true, taxRateName: 'AUD Sales 20', taxRateValue: 0.2 }) as never)
  assert.equal(src.success, true, src.error)
  const cloned = await createSalesOrder(orderInput({ pricesIncludeVat: true, taxRateName: 'AUD Sales 20', taxRateValue: 0.2, isDraft: true, clonedFromOrderId: src.order!.id }) as never)
  assert.equal(cloned.success, true, cloned.error)
  const clone = await s.db.salesOrder.findUniqueOrThrow({ where: { id: cloned.order!.id }, include: { lines: true } })
  assert.equal(clone.status, 'DRAFT', 'the clone is a draft, as the UI says')
  assert.equal(clone.pricesIncludeVat, true, 'the clone reads the copied gross prices the way the source did')
  assert.equal(await s.db.orderAllocation.count({ where: { orderId: clone.id } }), 0, 'a draft holds no stock')
  assert.equal((await invoiceRows(clone.id)).length, 0, 'a draft is not invoiced')

  const done = await updateSalesOrderStatus(clone.id, 'PENDING_PAYMENT')
  assert.equal(done.success, true, done.error)
  const rows = await invoiceRows(clone.id)
  assert.equal(rows.length, 1, 'finalisation queued the invoice')
  const p = rows[0]!.payload as InvoicePayload
  assert.equal(p.lineAmountsIncludeTax, true, 'the clone of an inclusive order posts inclusive')
  assert.equal(p.lines[0]!.unitAmount, 120)
})

// [mutation: put 'DRAFT' back in the allocator's promote list]
test('SO-H2: allocating a DRAFT directly does not promote it (the server action needs only sales.process)', async () => {
  const { createSalesOrder } = await import('@/app/actions/sales')
  const { autoAllocateOrder } = await import('@/app/actions/allocation')
  const d = await createSalesOrder(orderInput({ isDraft: true, pricesIncludeVat: false, lines: [line(100)], taxRateName: 'AUD Sales 20', taxRateValue: 0.2 }) as never)
  assert.equal(d.success, true, d.error)
  const r = await autoAllocateOrder(d.order!.id)
  assert.equal(r.success, false)
  assert.match(String(r.error), /draft order is not allocated/i)
  assert.equal((await s.db.salesOrder.findUniqueOrThrow({ where: { id: d.order!.id } })).status, 'DRAFT')
  assert.equal(await s.db.orderAllocation.count({ where: { orderId: d.order!.id } }), 0)
})

// What the ledger would book for a queued sales invoice, from its payload alone (every line, the shipping and the discount at the one 20% rate).
type FullPayload = { lineAmountsIncludeTax: boolean; lines: Array<{ quantity: number; unitAmount: number; discountAmount?: number; taxType?: string }>; shippingAmount?: number; discountAmount?: number }
const ledgerTotal = (p: FullPayload) => {
  // Priced from the code each part is sent on: NONE is 0%, every other code in this file is the 20% one.
  const net = p.lines.map((l) => l.quantity * l.unitAmount - (l.discountAmount ?? 0))
  const sum = p.lineAmountsIncludeTax
    ? net.reduce((t, n) => t + n, 0) + (p.shippingAmount ?? 0) - (p.discountAmount ?? 0)
    : net.reduce((t, n, i) => t + n * (p.lines[i]!.taxType === 'NONE' ? 1 : 1.2), 0) + ((p.shippingAmount ?? 0) - (p.discountAmount ?? 0)) * 1.2
  return Math.round(sum * 100) / 100
}

async function wooSource(pricesIncludeVat: boolean) {
  // The shape the WooCommerce importer stores whatever the store's display setting says: every amount NET, header rate 20%, 100 + 10 shipping - 5 discount, VAT 21.
  const so = await s.db.salesOrder.create({
    data: {
      orderNumber: `WOO-${++seq}`, customerName: 'Woo', currency: 'GBP', fxRateToBase: 1, status: 'PROCESSING', pricesIncludeVat,
      taxRateName: 'AUD Sales 20', taxRatePercent: '0.2', discountAmount: '5',
      subtotalForeign: '100', shippingForeign: '10', taxForeign: '21', totalForeign: '126', subtotalBase: '100', shippingBase: '10', taxBase: '21', totalBase: '126',
      shoppingLinks: { create: { connector: 'woocommerce', externalOrderId: `wc-${seq}` } },
      lines: { create: [{ productId, sku: 'AUD-1', description: 'x', qty: 1, unitPriceForeign: '100', unitPriceBase: '100', taxForeign: '20', taxBase: '20', totalForeign: '100', totalBase: '100', taxRateId: vat20Id }] },
    } as never,
    select: { id: true },
  })
  return so.id
}

// A DRAFT carrying another order's stored amounts unchanged, read on the basis they were stored in (what the removed server-side clone wrote, and drafts saved by it
// still exist): finalising one must invoice exactly what it says.
async function draftCopy(sourceId: string) {
  const { storedAmountsIncludeVat } = await import('@/lib/domain/sales/sales-order-vat-basis')
  const { lines, shoppingLinks, ...order } = await s.db.salesOrder.findUniqueOrThrow({ where: { id: sourceId }, include: { lines: true, shoppingLinks: { select: { connector: true, handLinked: true } } } })
  // The stored values as they are, less what identifies the source row.
  const kept = (row: object, drop: string[]) => Object.fromEntries(Object.entries(row).filter(([key, value]) => value !== null && !drop.includes(key)))
  const copy = await s.db.salesOrder.create({
    data: {
      ...kept(order, ['id', 'orderNumber', 'externalOrderNumber', 'status', 'createdAt', 'updatedAt']), orderNumber: `COPY-${++seq}`, status: 'DRAFT',
      pricesIncludeVat: storedAmountsIncludeVat({ ...order, shoppingLinks }),
      lines: { create: lines.map((l) => kept(l, ['id', 'orderId'])) },
    } as never,
    select: { id: true },
  })
  return copy.id
}

// [mutation: storedAmountsIncludeVat returns the order's own flag for a WooCommerce order]
for (const [label, source] of [
  ['manual, prices including VAT', async () => (await (await import('@/app/actions/sales')).createSalesOrder(orderInput({ pricesIncludeVat: true, taxRateName: 'AUD Sales 20', taxRateValue: 0.2, shippingForeign: 12, orderDiscountForeign: 6 }) as never)).order!.id],
  ['manual, prices excluding VAT', async () => (await (await import('@/app/actions/sales')).createSalesOrder(orderInput({ pricesIncludeVat: false, lines: [line(100)], taxRateName: 'AUD Sales 20', taxRateValue: 0.2, shippingForeign: 10, orderDiscountForeign: 5 }) as never)).order!.id],
  ['WooCommerce, store shows prices including tax', () => wooSource(true)],
  ['WooCommerce, store shows prices excluding tax', () => wooSource(false)],
] as const) {
  test(`SO-H2: a draft copy of a ${label} source (with shipping and an order discount) is invoiced at exactly its stored total`, async () => {
    const { updateSalesOrderStatus } = await import('@/app/actions/sales')
    const cloned = { newId: await draftCopy(await source()) }
    const done = await updateSalesOrderStatus(cloned.newId, 'PENDING_PAYMENT')
    assert.equal(done.success, true, done.error)
    const clone = await s.db.salesOrder.findUniqueOrThrow({ where: { id: cloned.newId! } })
    assert.equal(Number(clone.totalForeign), 126, 'the clone carries the source total')
    const rows = await invoiceRows(clone.id)
    assert.equal(rows.length, 1)
    assert.equal(ledgerTotal(rows[0]!.payload as FullPayload), Number(clone.totalForeign), 'the invoice the ledger would book equals the order')
  })
}

// [mutation: delete the reconciliation refusal in updateSalesOrderStatus / queueSalesInvoiceForOrder]
test('SO-H2: a WooCommerce order whose shipping is ZERO-RATED on a 20% order cannot be copied into a mis-taxed invoice: finalisation is refused, nothing moves, nothing is queued', async () => {
  const { updateSalesOrderStatus } = await import('@/app/actions/sales')
  // 100 net at 20% + 10 shipping at 0%: the order is 130, but the invoice's shipping takes the order's 20% type (the importer's own invoice sends shipping with its own rate, which the order does not store).
  const src = await s.db.salesOrder.create({
    data: {
      orderNumber: `WOO-ZS-${++seq}`, customerName: 'Woo', currency: 'GBP', fxRateToBase: 1, status: 'PROCESSING', pricesIncludeVat: true,
      taxRateName: 'AUD Sales 20', taxRatePercent: '0.2',
      subtotalForeign: '100', shippingForeign: '10', taxForeign: '20', totalForeign: '130', subtotalBase: '100', shippingBase: '10', taxBase: '20', totalBase: '130',
      shoppingLinks: { create: { connector: 'woocommerce', externalOrderId: `wc-zs-${seq}` } },
      lines: { create: [{ productId, sku: 'AUD-1', description: 'x', qty: 1, unitPriceForeign: '100', unitPriceBase: '100', taxForeign: '20', taxBase: '20', totalForeign: '100', totalBase: '100', taxRateId: vat20Id }] },
    } as never,
    select: { id: true },
  })
  const cloned = { newId: await draftCopy(src.id) }
  const refused = await updateSalesOrderStatus(cloned.newId!, 'PENDING_PAYMENT')
  assert.equal(refused.success, false)
  assert.match(String(refused.error), /would total 132\.00 GBP but the order totals 130\.00 GBP/)
  assert.equal((await s.db.salesOrder.findUniqueOrThrow({ where: { id: cloned.newId! } })).status, 'DRAFT', 'the copy did not move')
  assert.equal((await invoiceRows(cloned.newId!)).length, 0)
  assert.equal(await s.db.orderAllocation.count({ where: { orderId: cloned.newId! } }), 0)
})

// 100 net at 20% + a 10 fee the shop charged NO tax on (what the importer stores for a forced no-tax fee: no product, no rate, no VAT) = 130.
async function wooFeeSource(stripMarker: boolean) {
  const so = await s.db.salesOrder.create({
    data: {
      orderNumber: `WOO-FEE-${++seq}`, customerName: 'Woo', currency: 'GBP', fxRateToBase: 1, status: 'PROCESSING', pricesIncludeVat: false,
      taxRateName: 'AUD Sales 20', taxRatePercent: '0.2',
      subtotalForeign: '110', shippingForeign: '0', taxForeign: '20', totalForeign: '130', subtotalBase: '110', shippingBase: '0', taxBase: '20', totalBase: '130',
      shoppingLinks: { create: { connector: 'woocommerce', externalOrderId: `wc-fee-${seq}` } },
      lines: { create: [
        { productId, sku: 'AUD-1', description: 'x', qty: 1, unitPriceForeign: '100', unitPriceBase: '100', taxForeign: '20', taxBase: '20', totalForeign: '100', totalBase: '100', taxRateId: vat20Id },
        { productId: stripMarker ? productId : null, sku: null, description: 'Import Duty', qty: 1, unitPriceForeign: '10', unitPriceBase: '10', taxForeign: '0', taxBase: '0', totalForeign: '10', totalBase: '10', taxRateId: null },
      ] },
    } as never,
    select: { id: true },
  })
  return so.id
}

// [mutation: drop the isNoTaxFee identity in the invoice builder, or price the lines from stored VAT in the reconciliation]
test('SO-H2: a WooCommerce order with a no-tax fee (100 + 20% + 10 exempt = 130) is copied, finalised and posts 130 with the fee on the no-tax code', async () => {
  const { updateSalesOrderStatus } = await import('@/app/actions/sales')
  const cloned = { newId: await draftCopy(await wooFeeSource(false)) }
  const done = await updateSalesOrderStatus(cloned.newId!, 'PENDING_PAYMENT')
  assert.equal(done.success, true, done.error)
  const rows = await invoiceRows(cloned.newId!)
  assert.equal(rows.length, 1)
  const p = rows[0]!.payload as FullPayload & { lines: Array<{ taxType?: string; noTaxKind?: string }> }
  assert.equal(p.lines[0]!.taxType, 'OUTPUT2')
  assert.equal(p.lines[1]!.taxType, 'NONE')
  assert.equal(p.lines[1]!.noTaxKind, 'fee-no-tax')
  assert.equal(ledgerTotal(p), 130)
  assert.equal(Number((await s.db.salesOrder.findUniqueOrThrow({ where: { id: cloned.newId! } })).totalForeign), 130)
})

test('SO-H2: the same fee with its no-tax identity stripped (a product on the line) would be sent on the taxable code and is refused, not posted at 132', async () => {
  const { updateSalesOrderStatus } = await import('@/app/actions/sales')
  const cloned = { newId: await draftCopy(await wooFeeSource(true)) }
  const refused = await updateSalesOrderStatus(cloned.newId!, 'PENDING_PAYMENT')
  assert.equal(refused.success, false)
  assert.match(String(refused.error), /would total 132\.00 GBP but the order totals 130\.00 GBP/)
  assert.equal((await invoiceRows(cloned.newId!)).length, 0)
})

// [mutation: stop passing the shipping / discount code's rate to the reconciliation (it then falls back to the stored header percent)]
test('SO-H2: shipping and the order discount are priced from the code they are sent on, not the stored header percent', async () => {
  const { updateSalesOrderStatus } = await import('@/app/actions/sales')
  // No stored header percent, but the header names the 20% code: shipping 10 and a discount 5 are sent on it. 100 + 20 VAT + 12 - 6 = 126.
  const so = await s.db.salesOrder.create({
    data: {
      orderNumber: `RATE-${++seq}`, customerName: 'Rate', currency: 'GBP', fxRateToBase: 1, status: 'DRAFT', pricesIncludeVat: false, taxRateName: 'AUD Sales 20', discountAmount: '5',
      subtotalForeign: '100', shippingForeign: '10', taxForeign: '21', totalForeign: '126', subtotalBase: '100', shippingBase: '10', taxBase: '21', totalBase: '126',
      lines: { create: [{ productId, sku: 'AUD-1', description: 'x', qty: 1, unitPriceForeign: '100', unitPriceBase: '100', taxForeign: '20', taxBase: '20', totalForeign: '100', totalBase: '100', taxRateId: vat20Id }] },
    } as never,
    select: { id: true },
  })
  const r = await updateSalesOrderStatus(so.id, 'PENDING_PAYMENT')
  assert.equal(r.success, true, r.error)
})

// [mutation: widen the no-tax fee identity (ignore the rate id, or the stored VAT)]
test('SO-H2: only a line with NO product, NO rate and NO VAT is a no-tax fee: a productless line with a rate keeps its own code, one with VAT takes the order\'s', async () => {
  const { updateSalesOrderStatus } = await import('@/app/actions/sales')
  const mk = (extraLine: Record<string, unknown>, total: string, tax: string) => s.db.salesOrder.create({
    data: {
      orderNumber: `FEE-${++seq}`, customerName: 'Fee', currency: 'GBP', fxRateToBase: 1, status: 'DRAFT', pricesIncludeVat: false, taxRateName: 'AUD Sales 20', taxRatePercent: '0.2',
      subtotalForeign: '110', taxForeign: tax, totalForeign: total, subtotalBase: '110', taxBase: tax, totalBase: total,
      lines: { create: [
        { productId, sku: 'AUD-1', description: 'x', qty: 1, unitPriceForeign: '100', unitPriceBase: '100', taxForeign: '20', taxBase: '20', totalForeign: '100', totalBase: '100', taxRateId: vat20Id },
        { productId: null, sku: null, description: 'Fee', qty: 1, unitPriceForeign: '10', unitPriceBase: '10', totalForeign: '10', totalBase: '10', ...extraLine },
      ] },
    } as never,
    select: { id: true },
  })
  const zeroRated = await mk({ taxRateId: zeroId, taxForeign: '0', taxBase: '0' }, '130', '20')
  assert.equal((await updateSalesOrderStatus(zeroRated.id, 'PENDING_PAYMENT')).success, true)
  const zl = ((await invoiceRows(zeroRated.id))[0]!.payload as { lines: Array<{ taxType?: string; noTaxKind?: string }> }).lines[1]!
  assert.equal(zl.taxType, 'ZEROOUT', 'a zero-rated fee keeps its rate\'s code')
  assert.equal(zl.noTaxKind, undefined)
  const taxed = await mk({ taxRateId: null, taxForeign: '2', taxBase: '2' }, '132', '22')
  assert.equal((await updateSalesOrderStatus(taxed.id, 'PENDING_PAYMENT')).success, true)
  const tl = ((await invoiceRows(taxed.id))[0]!.payload as { lines: Array<{ taxType?: string; noTaxKind?: string }> }).lines[1]!
  assert.equal(tl.taxType, 'OUTPUT2', 'a fee that carries VAT takes the order\'s taxable code')
  assert.equal(tl.noTaxKind, undefined)
})

// [mutation: price an ambiguous code from the first rate that carries it]
test('SO-H2: a code carried by two active rates with different values is not priced from either: the line\'s stored VAT stands', async () => {
  const { updateSalesOrderStatus } = await import('@/app/actions/sales')
  await s.db.taxRate.create({ data: { name: 'AUD Dual 20', rate: '0.2', usedFor: 'SALES', accountingTaxType: 'DUALOUT', active: true } })
  const dual10 = await s.db.taxRate.create({ data: { name: 'AUD Dual 10', rate: '0.1', usedFor: 'SALES', accountingTaxType: 'DUALOUT', active: true }, select: { id: true } })
  const so = await s.db.salesOrder.create({
    data: {
      orderNumber: `DUAL-${++seq}`, customerName: 'Dual', currency: 'GBP', fxRateToBase: 1, status: 'DRAFT', pricesIncludeVat: false, taxRateName: 'AUD Dual 10', taxRatePercent: '0.1',
      subtotalForeign: '100', taxForeign: '10', totalForeign: '110', subtotalBase: '100', taxBase: '10', totalBase: '110',
      lines: { create: [{ productId, sku: 'AUD-1', description: 'x', qty: 1, unitPriceForeign: '100', unitPriceBase: '100', taxForeign: '10', taxBase: '10', totalForeign: '100', totalBase: '100', taxRateId: dual10.id }] },
    } as never,
    select: { id: true },
  })
  const r = await updateSalesOrderStatus(so.id, 'PENDING_PAYMENT')
  assert.equal(r.success, true, r.error)
})

// [mutation: drop the in-transaction reconciliation in createSalesOrder, or make it a warning]
test('SO-H2: a LIVE order whose invoice would not book to its total is refused at creation: nothing is saved, nothing is allocated, nothing is queued', async () => {
  const { createSalesOrder } = await import('@/app/actions/sales')
  const orders = await s.db.salesOrder.count()
  const allocations = await s.db.orderAllocation.count()
  const syncRows = await s.db.accountingSyncLog.count()
  // The header names the 20% code but the order is told 10%: shipping would be stored with 10% VAT and sent on the 20% code, so the invoice would not book to the total. The header rate guard now refuses this
  // mismatch before the reconciliation is reached (the named rate's value wins), so the operator sees TAX_RATE_CHANGED; either way nothing is written. A consistent order still reconciles and goes through below.
  const r = await createSalesOrder(orderInput({ pricesIncludeVat: false, lines: [line(100)], taxRateName: 'AUD Sales 20', taxRateValue: 0.1, shippingForeign: 10 }) as never)
  assert.equal(r.success, false)
  assert.match(String(r.error), /^TAX_RATE_CHANGED: the tax rate is now 0\.2 but this order was prepared with 0\.1/, 'the operator sees the message itself, not an error class')
  assert.equal(await s.db.salesOrder.count(), orders, 'no order was written')
  assert.equal(await s.db.orderAllocation.count(), allocations, 'no stock was allocated')
  assert.equal(await s.db.accountingSyncLog.count(), syncRows, 'no invoice was queued')
  // The same mismatched header is refused as a DRAFT too (the header rate is checked when the order is prepared), and the consistent live order still goes through.
  const draft = await createSalesOrder(orderInput({ isDraft: true, pricesIncludeVat: false, lines: [line(100)], taxRateName: 'AUD Sales 20', taxRateValue: 0.1, shippingForeign: 10 }) as never)
  assert.equal(draft.success, false)
  assert.match(String(draft.error), /^TAX_RATE_CHANGED/)
  const ok = await createSalesOrder(orderInput({ pricesIncludeVat: false, lines: [line(100)], taxRateName: 'AUD Sales 20', taxRateValue: 0.2, shippingForeign: 10 }) as never)
  assert.equal(ok.success, true, ok.error)
  assert.equal((await invoiceRows(ok.order!.id)).length, 1)
})

// [mutation: reconcile against the amounts instead of the lines the connector emits; or drop the missing-mapping refusal]
test('SO-H2: shipping or an order discount whose account is not mapped would be DROPPED by the connector: live creation and finalisation refuse, naming the mapping', async () => {
  const { createSalesOrder, updateSalesOrderStatus } = await import('@/app/actions/sales')
  const keys = ['xero_shipping_account', 'xero_discount_account']
  const saved = await s.db.setting.findMany({ where: { key: { in: keys } } })
  const restore = async () => { for (const r of saved) await s.db.setting.upsert({ where: { key: r.key }, create: { key: r.key, value: r.value }, update: { value: r.value } }) }
  const base = { pricesIncludeVat: false, lines: [line(100)], taxRateName: 'AUD Sales 20', taxRateValue: 0.2 }
  try {
    // (a) no shipping account
    await s.db.setting.deleteMany({ where: { key: 'xero_shipping_account' } })
    const before = await s.db.salesOrder.count()
    const noShip = await createSalesOrder(orderInput({ ...base, shippingForeign: 10 }) as never)
    assert.equal(noShip.success, false)
    assert.match(String(noShip.error), /^This order has shipping of 10\.00 GBP, but the shipping account is not set/)
    assert.equal(await s.db.salesOrder.count(), before, 'nothing was saved')
    const draft = await createSalesOrder(orderInput({ ...base, shippingForeign: 10, isDraft: true }) as never)
    assert.equal(draft.success, true, draft.error)
    const fin = await updateSalesOrderStatus(draft.order!.id, 'PENDING_PAYMENT')
    assert.equal(fin.success, false)
    assert.match(String(fin.error), /shipping account is not set/)
    assert.equal((await s.db.salesOrder.findUniqueOrThrow({ where: { id: draft.order!.id } })).status, 'DRAFT')
    const plain = await createSalesOrder(orderInput(base) as never)
    assert.equal(plain.success, true, 'an order with no shipping does not need the mapping: ' + plain.error)
    await restore()
    // (b) shipping mapped, no discount account
    await s.db.setting.deleteMany({ where: { key: 'xero_discount_account' } })
    const noDisc = await createSalesOrder(orderInput({ ...base, shippingForeign: 10, orderDiscountForeign: 5 }) as never)
    assert.equal(noDisc.success, false)
    assert.match(String(noDisc.error), /^This order has an order discount of 5\.00 GBP, but the discount account is not set/)
    const shipOnly = await createSalesOrder(orderInput({ ...base, shippingForeign: 10 }) as never)
    assert.equal(shipOnly.success, true, 'shipping alone does not need the discount mapping: ' + shipOnly.error)
  } finally {
    await restore()
    await s.db.setting.upsert({ where: { key: 'xero_discount_account' }, create: { key: 'xero_discount_account', value: '220' }, update: { value: '220' } })
    await s.db.setting.upsert({ where: { key: 'xero_shipping_account' }, create: { key: 'xero_shipping_account', value: '210' }, update: { value: '210' } })
  }
})

// [mutation: read the display flag again instead of storedAmountsIncludeVat in the invoice builder]
test('SO-H2: an INCLUSIVE WooCommerce draft (stored net 100 + 20 VAT, display flag true) finalises through invoice enqueue as a 120 invoice, not a 100 one', async () => {
  const { updateSalesOrderStatus } = await import('@/app/actions/sales')
  // A storefront order allocates only from storefront-synced warehouses.
  const syncedWh = await s.db.warehouse.create({ data: { code: `AUD-WS-${seq}-${Date.now()}`, name: 'AUD storefront wh', type: 'STANDARD', availableForSale: true, syncToStore: true }, select: { id: true } })
  await s.db.stockLevel.create({ data: { productId, warehouseId: syncedWh.id, quantity: '50', reservedQty: '0' } })
  const so = await s.db.salesOrder.create({
    data: {
      orderNumber: `WOO-INC-${++seq}`, customerName: 'Woo', currency: 'GBP', fxRateToBase: 1, status: 'DRAFT', pricesIncludeVat: true, taxRateName: 'AUD Sales 20', taxRatePercent: '0.2',
      subtotalForeign: '100', taxForeign: '20', totalForeign: '120', subtotalBase: '100', taxBase: '20', totalBase: '120',
      shoppingLinks: { create: { connector: 'woocommerce', externalOrderId: `wc-inc-${seq}` } },
      lines: { create: [{ productId, sku: 'AUD-1', description: 'x', qty: 1, unitPriceForeign: '100', unitPriceBase: '100', taxForeign: '20', taxBase: '20', totalForeign: '100', totalBase: '100', taxRateId: vat20Id }] },
    } as never,
    select: { id: true },
  })
  const r = await updateSalesOrderStatus(so.id, 'PENDING_PAYMENT')
  assert.equal(r.success, true, r.error)
  const rows = await invoiceRows(so.id)
  assert.equal(rows.length, 1)
  const p = rows[0]!.payload as FullPayload
  assert.equal(p.lineAmountsIncludeTax, false, 'net amounts are sent as net')
  assert.equal(p.lines[0]!.unitAmount, 100)
  assert.equal(ledgerTotal(p), 120)
})

// [mutation: queue the invoice after the commit again (swallowing a failure), or allocate outside the finalisation transaction]
test('SO-H2: draft finalisation is ONE transaction: a failed invoice enqueue leaves the draft a draft, with no reservation and no invoice row; live creation likewise saves nothing', async () => {
  const { createSalesOrder, updateSalesOrderStatus } = await import('@/app/actions/sales')
  const draft = await createSalesOrder(orderInput({ isDraft: true, pricesIncludeVat: false, lines: [line(100)], taxRateName: 'AUD Sales 20', taxRateValue: 0.2 }) as never)
  assert.equal(draft.success, true, draft.error)
  const reserved = async () => Number((await s.db.stockLevel.findFirstOrThrow({ where: { productId, warehouseId }, select: { reservedQty: true } })).reservedQty)
  const reservedBefore = await reserved()
  await s.sql(`create or replace function aud_block_sync() returns trigger language plpgsql as $$ begin raise exception 'forced enqueue failure'; end $$`)
  await s.sql('create trigger aud_block_sync before insert on accounting_sync_logs for each row execute function aud_block_sync()')
  try {
    const failed = await updateSalesOrderStatus(draft.order!.id, 'PENDING_PAYMENT')
    assert.equal(failed.success, false)
    assert.equal((await s.db.salesOrder.findUniqueOrThrow({ where: { id: draft.order!.id } })).status, 'DRAFT', 'the status did not move')
    assert.equal(await s.db.orderAllocation.count({ where: { orderId: draft.order!.id } }), 0, 'nothing is allocated')
    assert.equal(await reserved(), reservedBefore, 'no stock is reserved')
    assert.equal((await invoiceRows(draft.order!.id)).length, 0)
    const orders = await s.db.salesOrder.count()
    const live = await createSalesOrder(orderInput({ pricesIncludeVat: false, lines: [line(100)], taxRateName: 'AUD Sales 20', taxRateValue: 0.2 }) as never)
    assert.equal(live.success, false)
    assert.equal(await s.db.salesOrder.count(), orders, 'the live order was not saved')
  } finally {
    await s.sql('drop trigger if exists aud_block_sync on accounting_sync_logs')
  }
  const ok = await updateSalesOrderStatus(draft.order!.id, 'PENDING_PAYMENT')
  assert.equal(ok.success, true, ok.error)
  assert.equal((await invoiceRows(draft.order!.id)).length, 1)
  assert.ok(await reserved() > reservedBefore, 'finalised: stock is reserved')
})

// [mutation: ignore a refused enqueue inside the finalisation transaction (postingIsOwed)]
test('SO-H2: an enqueue the accounting queue REFUSES (a retired tax code) rolls the finalisation back: the draft stays a draft with nothing allocated', async () => {
  const { updateSalesOrderStatus } = await import('@/app/actions/sales')
  const retiring = await s.db.taxRate.create({ data: { name: `AUD Retiring ${++seq}`, rate: '0.2', usedFor: 'SALES', accountingTaxType: 'RETIREDOUT', active: true }, select: { id: true } })
  const so = await s.db.salesOrder.create({
    data: {
      orderNumber: `RET-${seq}`, customerName: 'Ret', currency: 'GBP', fxRateToBase: 1, status: 'DRAFT', pricesIncludeVat: false, taxRateName: 'AUD Retiring ' + seq, taxRatePercent: '0.2',
      subtotalForeign: '100', taxForeign: '20', totalForeign: '120', subtotalBase: '100', taxBase: '20', totalBase: '120',
      lines: { create: [{ productId, sku: 'AUD-1', description: 'x', qty: 1, unitPriceForeign: '100', unitPriceBase: '100', taxForeign: '20', taxBase: '20', totalForeign: '100', totalBase: '100', taxRateId: retiring.id }] },
    } as never,
    select: { id: true },
  })
  const retired = JSON.stringify({ RETIREDOUT: { rateId: retiring.id, newCode: 'OUTPUT3', at: new Date().toISOString() } })
  await s.db.taxRate.update({ where: { id: retiring.id }, data: { active: false } })
  await s.db.setting.upsert({ where: { key: 'tax_rekey_retired_codes' }, create: { key: 'tax_rekey_retired_codes', value: retired }, update: { value: retired } })
  try {
    const r = await updateSalesOrderStatus(so.id, 'PENDING_PAYMENT')
    assert.equal(r.success, false, 'a refused enqueue refuses the finalisation')
    assert.equal((await s.db.salesOrder.findUniqueOrThrow({ where: { id: so.id } })).status, 'DRAFT')
    assert.equal(await s.db.orderAllocation.count({ where: { orderId: so.id } }), 0)
    assert.equal((await invoiceRows(so.id)).length, 0)
  } finally {
    await s.db.setting.deleteMany({ where: { key: 'tax_rekey_retired_codes' } })
  }
})

// [mutation: the finalisation guard reads the display flag instead of the stored-amount basis; or an allocation failure is not thrown inside the finalisation transaction]
test('SO-H2: a WooCommerce draft flagged inclusive with NO header rate but VAT on its lines is net, so it finalises; a draft with no stock to allocate is refused and stays a draft', async () => {
  const { updateSalesOrderStatus } = await import('@/app/actions/sales')
  const syncedWh = await s.db.warehouse.create({ data: { code: `AUD-WH-${++seq}-${Date.now()}`, name: 'AUD storefront wh 2', type: 'STANDARD', availableForSale: true, syncToStore: true }, select: { id: true } })
  await s.db.stockLevel.create({ data: { productId, warehouseId: syncedWh.id, quantity: '50', reservedQty: '0' } })
  const woo = await s.db.salesOrder.create({
    data: {
      orderNumber: `WOO-NH-${seq}`, customerName: 'Woo', currency: 'GBP', fxRateToBase: 1, status: 'DRAFT', pricesIncludeVat: true,
      subtotalForeign: '100', taxForeign: '20', totalForeign: '120', subtotalBase: '100', taxBase: '20', totalBase: '120',
      shoppingLinks: { create: { connector: 'woocommerce', externalOrderId: `wc-nh-${seq}` } },
      lines: { create: [{ productId, sku: 'AUD-1', description: 'x', qty: 1, unitPriceForeign: '100', unitPriceBase: '100', taxForeign: '20', taxBase: '20', totalForeign: '100', totalBase: '100', taxRateId: vat20Id }] },
    } as never,
    select: { id: true },
  })
  const r = await updateSalesOrderStatus(woo.id, 'PENDING_PAYMENT')
  assert.equal(r.success, true, r.error)
  // No stock: a product with no stock level anywhere.
  const bare = (await s.db.product.create({ data: { sku: `AUD-NOSTOCK-${seq}`, name: 'no stock', type: 'SIMPLE', oversellAllowed: false }, select: { id: true } })).id
  const draft = await s.db.salesOrder.create({
    data: {
      orderNumber: `NOSTK-${seq}`, customerName: 'None', currency: 'GBP', fxRateToBase: 1, status: 'DRAFT', pricesIncludeVat: false, taxRateName: 'AUD Sales 20', taxRatePercent: '0.2',
      subtotalForeign: '100', taxForeign: '20', totalForeign: '120', subtotalBase: '100', taxBase: '20', totalBase: '120',
      lines: { create: [{ productId: bare, sku: `AUD-NOSTOCK-${seq}`, description: 'x', qty: 1, unitPriceForeign: '100', unitPriceBase: '100', taxForeign: '20', taxBase: '20', totalForeign: '100', totalBase: '100', taxRateId: vat20Id }] },
    } as never,
    select: { id: true },
  })
  const refused = await updateSalesOrderStatus(draft.id, 'PENDING_PAYMENT')
  assert.equal(refused.success, false)
  assert.equal((await s.db.salesOrder.findUniqueOrThrow({ where: { id: draft.id } })).status, 'DRAFT')
  assert.equal((await invoiceRows(draft.id)).length, 0, 'no invoice for a finalisation that did not happen')
})

// [mutation: drop the returned-allocation reading in createSalesOrder (the failure is silent again)]
test('design: a live order with NO stock to allocate is created WITH its invoice, stays unallocated, and the operator is told (a warning on the result and an activity entry)', async () => {
  const { createSalesOrder } = await import('@/app/actions/sales')
  const bare = await s.db.product.create({ data: { sku: `AUD-BO-${++seq}`, name: 'backorder', type: 'SIMPLE', oversellAllowed: false }, select: { id: true, sku: true } })
  const r = await createSalesOrder({ customerName: `Cust ${seq}`, currency: 'GBP', pricesIncludeVat: false, taxRateName: 'AUD Sales 20', taxRateValue: 0.2, lines: [{ productId: bare.id, sku: bare.sku, description: 'x', qty: 1, unitPriceForeign: 100, taxRateId: vat20Id }] } as never)
  assert.equal(r.success, true, r.error)
  assert.ok((r.postCommitWarnings ?? []).some((w) => /stock was NOT allocated/.test(w)), JSON.stringify(r.postCommitWarnings))
  const so = await s.db.salesOrder.findUniqueOrThrow({ where: { id: r.order!.id } })
  assert.equal(so.status, 'PENDING_PAYMENT', 'live, unallocated')
  assert.equal(await s.db.orderAllocation.count({ where: { orderId: so.id } }), 0)
  assert.equal((await invoiceRows(so.id)).length, 1, 'the invoice does not wait for allocation')
  const logged = await s.db.activityLog.count({ where: { entityId: so.id, action: { in: ['allocation_failed', 'backorder_recorded'] } } })
  assert.ok(logged >= 1, 'the shortfall is on the order\'s activity log')
})

test('SO-H2: the reconciliation also refuses a stored order whose amounts are net but flagged gross, and lets every consistent order through', async () => {
  const { updateSalesOrderStatus } = await import('@/app/actions/sales')
  const mk = (flag: boolean, unit: string, total: string) => s.db.salesOrder.create({
    data: {
      orderNumber: `REC-${++seq}`, customerName: 'Rec', currency: 'GBP', fxRateToBase: 1, status: 'DRAFT', pricesIncludeVat: flag, taxRateName: 'AUD Sales 20', taxRatePercent: '0.2',
      subtotalForeign: '100', taxForeign: '20', totalForeign: total, subtotalBase: '100', taxBase: '20', totalBase: total,
      lines: { create: [{ productId, sku: 'AUD-1', description: 'x', qty: 1, unitPriceForeign: unit, unitPriceBase: unit, taxForeign: '20', taxBase: '20', totalForeign: '100', totalBase: '100', taxRateId: vat20Id }] },
    } as never,
    select: { id: true },
  })
  const bad = await mk(true, '100', '120') // net 100 stored under a gross flag: the invoice would book 100
  const refused = await updateSalesOrderStatus(bad.id, 'PENDING_PAYMENT')
  assert.equal(refused.success, false)
  assert.match(String(refused.error), /would total 100\.00 GBP but the order totals 120\.00 GBP/)
  assert.equal((await s.db.salesOrder.findUniqueOrThrow({ where: { id: bad.id } })).status, 'DRAFT')
  for (const [flag, unit] of [[true, '120'], [false, '100']] as const) {
    const good = await mk(flag, unit, '120')
    const ok = await updateSalesOrderStatus(good.id, 'PENDING_PAYMENT')
    assert.equal(ok.success, true, `${flag}: ${ok.error}`)
    assert.equal((await invoiceRows(good.id)).length, 1)
  }
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// 3. A bill edited before its first posting
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------

async function seedBill() {
  const { createPurchaseOrder, createInvoice } = await import('@/app/actions/purchase-orders')
  const ref = `AUD-PO-${++seq}-${Date.now()}`
  const created = await createPurchaseOrder({
    reference: ref, supplierId, currency: 'GBP', destinationWarehouseId: warehouseId, pricesIncludeVat: false, taxRateValue: 0,
    lines: [{ productId, sku: 'AUD-1', productName: 'AUD 1', qty: 10, unitCostForeign: 12 }],
  } as never)
  assert.equal(created.success, true, String(created.error))
  const po = await s.db.purchaseOrder.findUniqueOrThrow({ where: { reference: ref }, select: { id: true } })
  await s.db.purchaseOrder.update({ where: { id: po.id }, data: { status: 'PO_SENT' } })
  const bill = await createInvoice(po.id, { invoiceDate: '2026-11-01', invoiceNumber: 'SUP-1', allowDuplicateInvoiceNumber: true, lines: [{ kind: 'product', poLineId: (await s.db.purchaseOrderLine.findFirstOrThrow({ where: { poId: po.id }, select: { id: true } })).id, qtyBilled: 10, unitCostForeign: 12 }] } as never)
  assert.equal(bill.success, true, String(bill.error))
  const invoice = await s.db.purchaseInvoice.findFirstOrThrow({ where: { poId: po.id }, select: { id: true, lines: { select: { id: true } } } })
  return { poId: po.id, invoice }
}
const createRows = (invoiceId: string) => s.db.accountingSyncLog.findMany({ where: { type: 'PURCHASE_INVOICE', referenceType: 'PurchaseInvoice', referenceId: invoiceId }, select: { id: true, status: true, payload: true } })
type BillPayload = { _idempotencyKey?: string; accountingInvoiceId?: string; lines: Array<{ quantity: number; unitAmount: number }> }

// [mutation: skip refreshPendingPurchaseInvoiceCreate in updateInvoice]
test('PO-H3: 10 x 12 corrected to 10 x 10 before the first posting: the ONE queued create now carries 100 (no update row, no second posting)', async () => {
  const { updateInvoice } = await import('@/app/actions/purchase-orders')
  const { poId, invoice } = await seedBill()
  const before = await createRows(invoice.id)
  assert.equal(before.length, 1)
  assert.equal(before[0]!.status, 'PENDING')
  const stampBefore = (before[0]!.payload as BillPayload)._idempotencyKey
  const pBefore = before[0]!.payload as BillPayload
  assert.equal(pBefore.lines.reduce((t, l) => t + l.quantity * l.unitAmount, 0), 120)

  const r = await updateInvoice(invoice.id, { invoiceDate: '2026-11-01', invoiceNumber: 'SUP-1', lines: [{ id: invoice.lines[0]!.id, qtyBilled: 10, unitCostForeign: 10 }] } as never)
  assert.equal(r.success, true, r.error)
  const bill = await s.db.purchaseInvoice.findUniqueOrThrow({ where: { id: invoice.id } })
  assert.equal(Number(bill.subtotalForeign), 100, 'IMS holds 100')
  const after = await createRows(invoice.id)
  assert.equal(after.length, 1, 'still the one create row')
  assert.equal(after[0]!.id, before[0]!.id)
  assert.equal(after[0]!.status, 'PENDING')
  const p = after[0]!.payload as BillPayload
  assert.equal(p.lines.reduce((t, l) => t + l.quantity * l.unitAmount, 0), 100, 'the first posting carries the edit')
  assert.equal(p._idempotencyKey, stampBefore, 'the row keeps its identity')
  assert.equal(p.accountingInvoiceId, undefined)
  assert.equal(await s.db.accountingSyncLog.count({ where: { type: 'PURCHASE_INVOICE_UPDATE', referenceId: poId } }), 0, 'no update was queued for a document that does not exist yet')
  const movements = await s.db.transitSubledgerMovement.findMany({ where: { sourceRef: poId }, select: { sourceType: true, baseDelta: true } })
  assert.deepEqual(movements.map((m) => m.sourceType).sort(), ['PURCHASE_BILL', 'PURCHASE_BILL_UPDATE'])
  assert.equal(movements.reduce((t, m) => t + Number(m.baseDelta), 0), 100, 'the transit subledger nets to the posted 100 (+120 at the bill, -20 at the edit)')
})

// [mutation: let the refresh run on a row that has been claimed / attempted]
test('PO-H3: once the first posting may have left (claimed, attempted, or posted but unlinked) the edit is refused and nothing is saved', async () => {
  const { updateInvoice } = await import('@/app/actions/purchase-orders')
  for (const [label, patch] of [
    ['claimed', { status: 'PROCESSING' }],
    ['failed (never provable unsent)', { status: 'FAILED' }],
    ['attempted then failed', { status: 'FAILED', remoteAttemptedAt: new Date() }],
    ['claimed once and released', { attemptRevision: 1 }],
    ['posted but not linked back', { status: 'SYNCED', externalTransactionId: 'XERO-BILL-ORPHAN' }],
  ] as const) {
    const { invoice } = await seedBill()
    const rows = await createRows(invoice.id)
    await s.db.accountingSyncLog.update({ where: { id: rows[0]!.id }, data: patch as never })
    const r = await updateInvoice(invoice.id, { invoiceDate: '2026-11-01', invoiceNumber: 'SUP-1', lines: [{ id: invoice.lines[0]!.id, qtyBilled: 10, unitCostForeign: 10 }] } as never)
    assert.equal(r.success, false, label)
    assert.match(String(r.error), /Nothing was saved/, label)
    assert.equal(Number((await s.db.purchaseInvoice.findUniqueOrThrow({ where: { id: invoice.id } })).subtotalForeign), 120, `${label}: IMS still holds the posted figures`)
    const p = (await createRows(invoice.id))[0]!.payload as BillPayload
    assert.equal(p.lines.reduce((t, l) => t + l.quantity * l.unitAmount, 0), 120, `${label}: the row is untouched`)
  }
})

// [mutation: delete the retiredTaxCodesInPayload refusal in updateInvoice]
test('PO-H3: an edit that would put a retired tax code into the unsent first posting is refused and nothing is saved', async () => {
  const { createPurchaseOrder, createInvoice, updateInvoice } = await import('@/app/actions/purchase-orders')
  const rate = await s.db.taxRate.create({ data: { name: `AUD Bill ${++seq}`, rate: '0.2', usedFor: 'PURCHASE', accountingTaxType: 'TAX003', active: true }, select: { id: true } })
  const supplier = await s.db.supplier.create({ data: { name: `AUD Supplier ${seq}`, currency: 'GBP', prepaid: true, taxRateId: rate.id }, select: { id: true } })
  const ref = `AUD-PO-RC-${seq}-${Date.now()}`
  const created = await createPurchaseOrder({ reference: ref, supplierId: supplier.id, currency: 'GBP', destinationWarehouseId: warehouseId, pricesIncludeVat: false, taxRateValue: 0, lines: [{ productId, sku: 'AUD-1', productName: 'AUD 1', qty: 10, unitCostForeign: 12 }] } as never)
  assert.equal(created.success, true, String(created.error))
  const po = await s.db.purchaseOrder.findUniqueOrThrow({ where: { reference: ref }, select: { id: true, lines: { select: { id: true } } } })
  await s.db.purchaseOrder.update({ where: { id: po.id }, data: { status: 'PO_SENT' } })
  // The line is recorded at the rate's 20% (tax 24 on the net 120), as a line priced at that rate is: a new bill bills at the RECORDED rate, so a line left recorded at 0% would be billed on a 0% code and
  // never carry TAX003 (which is what this arm needs to retire).
  await s.db.purchaseOrderLine.updateMany({ where: { poId: po.id }, data: { taxRateId: rate.id, taxForeign: '24' } })
  const bill = await createInvoice(po.id, { invoiceDate: '2026-11-01', invoiceNumber: 'SUP-RC', lines: [{ kind: 'product', poLineId: po.lines[0]!.id, qtyBilled: 10, unitCostForeign: 12 }] } as never)
  assert.equal(bill.success, true, String(bill.error))
  const invoice = await s.db.purchaseInvoice.findFirstOrThrow({ where: { poId: po.id }, select: { id: true, lines: { select: { id: true } } } })
  assert.equal((await createRows(invoice.id)).length, 1, 'the first posting is queued')
  // A tax re-key retires the code after the bill was queued: the rate is replaced and the old code is on the retired list.
  const replacement = await s.db.taxRate.create({ data: { name: `AUD Bill repl ${seq}`, rate: '0.2', usedFor: 'PURCHASE', accountingTaxType: 'TAX004', active: true }, select: { id: true } })
  await s.db.taxRate.update({ where: { id: rate.id }, data: { active: false, replacedById: replacement.id } })
  await s.db.setting.upsert({ where: { key: 'tax_rekey_retired_codes' }, create: { key: 'tax_rekey_retired_codes', value: JSON.stringify({ TAX003: { rateId: rate.id, newCode: 'TAX004', at: new Date().toISOString() } }) }, update: { value: JSON.stringify({ TAX003: { rateId: rate.id, newCode: 'TAX004', at: new Date().toISOString() } }) } })
  try {
    const r = await updateInvoice(invoice.id, { invoiceDate: '2026-11-01', invoiceNumber: 'SUP-RC', lines: [{ id: invoice.lines[0]!.id, qtyBilled: 10, unitCostForeign: 10 }] } as never)
    assert.equal(r.success, false)
    assert.match(String(r.error), /no longer accepts/)
    assert.equal(Number((await s.db.purchaseInvoice.findUniqueOrThrow({ where: { id: invoice.id } })).subtotalForeign), 120)
  } finally {
    await s.db.setting.deleteMany({ where: { key: 'tax_rekey_retired_codes' } })
  }
})

// A bill with an UNDECIDED tax type is not saved, and a blank booked snapshot is not a booking.
// [mutation: save the bill with the blank type -> the first arm finds a bill and a queued create; mutation: freeze a blank snapshot -> the second arm keeps the blank]
async function poOnRate(rateId: string, label: string) {
  const { createPurchaseOrder } = await import('@/app/actions/purchase-orders')
  const supplierRow = await s.db.supplier.create({ data: { name: `AUD ${label} supplier ${++seq}`, currency: 'GBP', prepaid: true, taxRateId: rateId }, select: { id: true } })
  const ref = `AUD-PO-${label}-${seq}-${Date.now()}`
  const created = await createPurchaseOrder({ reference: ref, supplierId: supplierRow.id, currency: 'GBP', destinationWarehouseId: warehouseId, pricesIncludeVat: false, taxRateValue: 0, lines: [{ productId, sku: 'AUD-1', productName: 'AUD 1', qty: 10, unitCostForeign: 12 }] } as never)
  assert.equal(created.success, true, String(created.error))
  const po = await s.db.purchaseOrder.findUniqueOrThrow({ where: { reference: ref }, select: { id: true, lines: { select: { id: true } } } })
  await s.db.purchaseOrder.update({ where: { id: po.id }, data: { status: 'PO_SENT' } })
  // The line is recorded at the rate's 20% (tax 24 on the net 120), as a line priced at that rate is.
  await s.db.purchaseOrderLine.updateMany({ where: { poId: po.id }, data: { taxRateId: rateId, taxForeign: '24' } })
  return po
}

test('PO-H3 recovery: a new bill on an UNMAPPED rate is refused and nothing is saved; map the rate and the same create saves with the code', async () => {
  const { createInvoice } = await import('@/app/actions/purchase-orders')
  const rate = await s.db.taxRate.create({ data: { name: `AUD Unmapped ${++seq}`, rate: '0.2', usedFor: 'PURCHASE', accountingTaxType: null, active: true }, select: { id: true } })
  const po = await poOnRate(rate.id, 'UM')
  const input = { invoiceDate: '2026-11-01', invoiceNumber: 'SUP-UM', lines: [{ kind: 'product', poLineId: po.lines[0]!.id, qtyBilled: 10, unitCostForeign: 12 }] } as never
  const queuedBefore = await s.db.accountingSyncLog.count({ where: { type: 'PURCHASE_INVOICE' } })
  const refused = await createInvoice(po.id, input)
  assert.equal(refused.success, false)
  assert.match(String(refused.error), /The bill was not saved: no tax type on line 1/)
  assert.equal(await s.db.purchaseInvoice.count({ where: { poId: po.id } }), 0, 'no bill saved')
  assert.equal(await s.db.accountingSyncLog.count({ where: { type: 'PURCHASE_INVOICE' } }), queuedBefore, 'nothing queued')

  await s.db.taxRate.update({ where: { id: rate.id }, data: { accountingTaxType: 'TAX007' } })
  const saved = await createInvoice(po.id, input)
  assert.equal(saved.success, true, String(saved.error))
  const invoice = await s.db.purchaseInvoice.findFirstOrThrow({ where: { poId: po.id }, select: { id: true, lines: { select: { taxType: true, taxBookedAt: true, taxRateId: true } } } })
  assert.equal(invoice.lines[0]!.taxType, 'TAX007')
  assert.ok(invoice.lines[0]!.taxBookedAt)
  const payload = (await createRows(invoice.id))[0]!.payload as { lines: Array<{ taxType?: string }> }
  assert.equal(payload.lines[0]!.taxType, 'TAX007')
})

test('PO-H3 recovery: a bill whose snapshot froze a BLANK type is re-derived by an UNCHANGED save after the rate is mapped, and its queued create carries the corrected type', async () => {
  const { createInvoice, updateInvoice } = await import('@/app/actions/purchase-orders')
  const rate = await s.db.taxRate.create({ data: { name: `AUD Frozen ${++seq}`, rate: '0.2', usedFor: 'PURCHASE', accountingTaxType: 'TAX007', active: true }, select: { id: true } })
  const po = await poOnRate(rate.id, 'FZ')
  const made = await createInvoice(po.id, { invoiceDate: '2026-11-01', invoiceNumber: 'SUP-FZ', lines: [{ kind: 'product', poLineId: po.lines[0]!.id, qtyBilled: 10, unitCostForeign: 12 }] } as never)
  assert.equal(made.success, true, String(made.error))
  const invoice = await s.db.purchaseInvoice.findFirstOrThrow({ where: { poId: po.id }, select: { id: true, lines: { select: { id: true } } } })
  // A legacy bill whose booked snapshot froze "undecided", and whose queued create still carries the blank; the rate is then mapped to the CORRECT code.
  await s.db.purchaseInvoiceLine.updateMany({ where: { invoiceId: invoice.id }, data: { taxType: null, taxRateValue: '0.2', taxRateId: rate.id, taxReverseCharge: false, taxBookedAt: new Date() } })
  const [row] = await createRows(invoice.id)
  const blanked = row!.payload as { lines: Array<Record<string, unknown>> }
  await s.db.accountingSyncLog.update({ where: { id: row!.id }, data: { payload: { ...blanked, lines: blanked.lines.map(({ taxType: _t, ...rest }) => rest) } as never } })
  await s.db.taxRate.update({ where: { id: rate.id }, data: { accountingTaxType: 'TAX008' } })

  const saved = await updateInvoice(invoice.id, { invoiceDate: '2026-11-01', invoiceNumber: 'SUP-FZ', lines: [{ id: invoice.lines[0]!.id, qtyBilled: 10, unitCostForeign: 12 }] } as never)
  assert.equal(saved.success, true, String(saved.error))
  assert.equal((saved as { notice?: string }).notice, undefined, 'an unchanged save is NOT an early "no changes" exit when a line has no booked treatment')
  const line = await s.db.purchaseInvoiceLine.findFirstOrThrow({ where: { invoiceId: invoice.id }, select: { taxType: true, taxBookedAt: true } })
  assert.equal(line.taxType, 'TAX008', 'the corrected mapping is booked')
  assert.ok(line.taxBookedAt)
  const rows = await createRows(invoice.id)
  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.status, 'PENDING')
  assert.equal((rows[0]!.payload as { lines: Array<{ taxType?: string }> }).lines[0]!.taxType, 'TAX008', 'the queued create carries the corrected type')
})

// Inactive rates are refused; a booking is not re-priced by an edit; an undecided edit is refused (mutation pass of the PR).
test('PO-H3 inactive: a new bill priced on an INACTIVE rate is refused with nothing saved; so is an edit of a bill booked on a rate that is since inactive (a re-key\'s retired rate is not)', async () => {
  const { createInvoice, updateInvoice } = await import('@/app/actions/purchase-orders')
  const dead = await s.db.taxRate.create({ data: { name: `AUD Dead ${++seq}`, rate: '0.2', usedFor: 'PURCHASE', accountingTaxType: 'TAX009', active: false }, select: { id: true } })
  const poDead = await poOnRate(dead.id, 'DD')
  const queuedBefore = await s.db.accountingSyncLog.count({ where: { type: 'PURCHASE_INVOICE' } })
  const refused = await createInvoice(poDead.id, { invoiceDate: '2026-11-01', invoiceNumber: 'SUP-DD', lines: [{ kind: 'product', poLineId: poDead.lines[0]!.id, qtyBilled: 10, unitCostForeign: 12 }] } as never)
  assert.equal(refused.success, false)
  assert.match(String(refused.error), /priced on a VAT rate that is inactive/)
  assert.equal(await s.db.purchaseInvoice.count({ where: { poId: poDead.id } }), 0)
  assert.equal(await s.db.accountingSyncLog.count({ where: { type: 'PURCHASE_INVOICE' } }), queuedBefore)

  const live = await s.db.taxRate.create({ data: { name: `AUD Live ${++seq}`, rate: '0.2', usedFor: 'PURCHASE', accountingTaxType: 'TAX010', active: true }, select: { id: true } })
  const po = await poOnRate(live.id, 'LV')
  const made = await createInvoice(po.id, { invoiceDate: '2026-11-01', invoiceNumber: 'SUP-LV', lines: [{ kind: 'product', poLineId: po.lines[0]!.id, qtyBilled: 10, unitCostForeign: 12 }] } as never)
  assert.equal(made.success, true, String(made.error))
  const invoice = await s.db.purchaseInvoice.findFirstOrThrow({ where: { poId: po.id }, select: { id: true, lines: { select: { id: true } } } })
  await s.db.taxRate.update({ where: { id: live.id }, data: { active: false } })
  const edit = { invoiceDate: '2026-11-01', invoiceNumber: 'SUP-LV', lines: [{ id: invoice.lines[0]!.id, qtyBilled: 10, unitCostForeign: 10 }] } as never
  const editRefused = await updateInvoice(invoice.id, edit)
  assert.equal(editRefused.success, false)
  assert.match(String(editRefused.error), /priced on a VAT rate that is inactive/)
  assert.equal(Number((await s.db.purchaseInvoice.findUniqueOrThrow({ where: { id: invoice.id } })).subtotalForeign), 120, 'nothing saved')
  // A rate a tax re-key RETIRED (it names its replacement) is not "inactive": the edit goes through.
  const replacement = await s.db.taxRate.create({ data: { name: `AUD Repl ${++seq}`, rate: '0.2', usedFor: 'PURCHASE', accountingTaxType: 'TAX011', active: true }, select: { id: true } })
  await s.db.taxRate.update({ where: { id: live.id }, data: { replacedById: replacement.id } })
  const editOk = await updateInvoice(invoice.id, edit)
  assert.equal(editOk.success, true, String(editOk.error))
})

test('PO-H3 booked: an edit keeps the BOOKED code and rate after the rate row changed; an edit of a bill with an unbooked, undecided line is refused with nothing saved', async () => {
  const { createInvoice, updateInvoice } = await import('@/app/actions/purchase-orders')
  const rate = await s.db.taxRate.create({ data: { name: `AUD Booked ${++seq}`, rate: '0.2', usedFor: 'PURCHASE', accountingTaxType: 'TAX007', active: true }, select: { id: true } })
  const po = await poOnRate(rate.id, 'BK')
  const made = await createInvoice(po.id, { invoiceDate: '2026-11-01', invoiceNumber: 'SUP-BK', lines: [{ kind: 'product', poLineId: po.lines[0]!.id, qtyBilled: 10, unitCostForeign: 12 }] } as never)
  assert.equal(made.success, true, String(made.error))
  const invoice = await s.db.purchaseInvoice.findFirstOrThrow({ where: { poId: po.id }, select: { id: true, lines: { select: { id: true } } } })
  const bookedAt = (await s.db.purchaseInvoiceLine.findFirstOrThrow({ where: { invoiceId: invoice.id }, select: { taxBookedAt: true } })).taxBookedAt
  // The rate row changes AFTER booking (a non-draft order is not refreshed): the edit must keep the booked treatment.
  await s.db.taxRate.update({ where: { id: rate.id }, data: { rate: '0.05', accountingTaxType: 'TAX008' } })
  const edited = await updateInvoice(invoice.id, { invoiceDate: '2026-11-01', invoiceNumber: 'SUP-BK', lines: [{ id: invoice.lines[0]!.id, qtyBilled: 10, unitCostForeign: 10 }] } as never)
  assert.equal(edited.success, true, String(edited.error))
  const line = await s.db.purchaseInvoiceLine.findFirstOrThrow({ where: { invoiceId: invoice.id }, select: { taxType: true, taxRateValue: true } })
  assert.deepEqual([line.taxType, Number(line.taxRateValue)], ['TAX007', 0.2], 'the booking stands')
  assert.equal((await s.db.purchaseInvoiceLine.findFirstOrThrow({ where: { invoiceId: invoice.id }, select: { taxBookedAt: true } })).taxBookedAt?.getTime(), bookedAt?.getTime(), 'and is not re-booked by the edit')
  assert.equal(Number((await s.db.purchaseInvoice.findUniqueOrThrow({ where: { id: invoice.id } })).taxForeign), 20, 'VAT at the booked 20% on 100')
  assert.equal(((await createRows(invoice.id))[0]!.payload as { lines: Array<{ taxType?: string }> }).lines[0]!.taxType, 'TAX007')

  // A bill whose snapshot froze a blank, with the rate still UNMAPPED: the edit is refused and nothing is saved.
  await s.db.purchaseInvoiceLine.updateMany({ where: { invoiceId: invoice.id }, data: { taxType: null, taxBookedAt: new Date() } })
  await s.db.taxRate.update({ where: { id: rate.id }, data: { rate: '0.2', accountingTaxType: null } })
  const refused = await updateInvoice(invoice.id, { invoiceDate: '2026-11-01', invoiceNumber: 'SUP-BK', lines: [{ id: invoice.lines[0]!.id, qtyBilled: 10, unitCostForeign: 9 }] } as never)
  assert.equal(refused.success, false)
  assert.match(String(refused.error), /The bill was not saved: no tax type on line 1/)
  assert.equal(Number((await s.db.purchaseInvoice.findUniqueOrThrow({ where: { id: invoice.id } })).subtotalForeign), 100, 'nothing saved')
})

// ---- legacy create rows (keyed to the purchase order, naming no bill)
async function legacyKeyed(invoiceId: string, poId: string) {
  const [row] = await createRows(invoiceId)
  await s.db.accountingSyncLog.update({ where: { id: row!.id }, data: { referenceType: 'PurchaseOrder', referenceId: poId } })
  return row!.id
}
const legacyRowPayload = (id: string) => s.db.accountingSyncLog.findUniqueOrThrow({ where: { id }, select: { payload: true, referenceType: true } })

// [mutation: skip the legacy lookup in refreshPendingPurchaseInvoiceCreate]
test('PO-H3: a LEGACY purchase-order-keyed create row that is this bill\'s and unsent carries the edit; one that may have left refuses it', async () => {
  const { updateInvoice } = await import('@/app/actions/purchase-orders')
  const edit = (invoice: { id: string; lines: Array<{ id: string }> }) => updateInvoice(invoice.id, { invoiceDate: '2026-11-01', invoiceNumber: 'SUP-1', lines: [{ id: invoice.lines[0]!.id, qtyBilled: 10, unitCostForeign: 10 }] } as never)
  {
    const { poId, invoice } = await seedBill()
    const rowId = await legacyKeyed(invoice.id, poId)
    const r = await edit(invoice)
    assert.equal(r.success, true, r.error)
    const row = await legacyRowPayload(rowId)
    assert.equal(row.referenceType, 'PurchaseOrder')
    assert.equal((row.payload as BillPayload).lines.reduce((t, l) => t + l.quantity * l.unitAmount, 0), 100, 'the legacy row now carries 100')
    assert.equal(await s.db.accountingSyncLog.count({ where: { type: 'PURCHASE_INVOICE_UPDATE', referenceId: poId } }), 0)
  }
  {
    const { poId, invoice } = await seedBill()
    const rowId = await legacyKeyed(invoice.id, poId)
    await s.db.accountingSyncLog.update({ where: { id: rowId }, data: { status: 'PROCESSING' } })
    const r = await edit(invoice)
    assert.equal(r.success, false)
    assert.match(String(r.error), /Nothing was saved/)
    assert.equal(Number((await s.db.purchaseInvoice.findUniqueOrThrow({ where: { id: invoice.id } })).subtotalForeign), 120)
    assert.equal((await legacyRowPayload(rowId) as unknown as { payload: BillPayload }).payload.lines.reduce((t, l) => t + l.quantity * l.unitAmount, 0), 120)
  }
})
