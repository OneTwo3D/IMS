import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
/**
 * Editing an order a webshop checkout made: it is a shop order, so its VAT is left as it was. A hand-made order, and one joined to a shop order by
 * hand, still take the goods' rate on shipping where no rate is chosen.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { seedWorld, SKIP, type World } from './manual-order-shipping-vat-world'

const addr = (country: string) => ({ line1: '1 Test St', country })
type Kind = 'hand-made' | 'webshop' | 'hand-linked' | 'imported'

const goods = (w: World, product: keyof World['products']) => ({ productId: w.products[product].id, sku: w.products[product].sku, description: 'Goods', qty: 1, unitPriceForeign: 10 })

/**
 * An order with shipping of 5 and no VAT rate stored for the order, as a checkout leaves one whose shipping names none. Written with no shipping
 * (so that nothing is derived at creation) and given it afterwards.
 */
async function order(w: World, kind: Kind, args: { posted?: boolean; draft?: boolean; products?: Array<keyof World['products']> } = {}) {
  const { createSalesOrder } = await import('@/app/actions/sales')
  const result = await createSalesOrder({
    customerName: 'Edit Customer', currency: 'GBP', shipFromWarehouseId: w.warehouseId, billingAddress: addr('GB'), shippingAddress: addr('GB'), pricesIncludeVat: false,
    shippingForeign: 0, lines: (args.products ?? ['standard']).map((p) => goods(w, p)), isDraft: args.draft ?? !args.posted,
  } as never)
  assert.equal(result.success, true, result.error)
  const id = result.order!.id
  w.orderIds.push(id)
  const made = await w.db.salesOrder.findUniqueOrThrow({ where: { id } })
  await w.db.salesOrder.update({
    where: { id },
    data: { taxRateName: null, taxRatePercent: null, shippingForeign: 5, shippingBase: 5, totalForeign: made.totalForeign.add(5), totalBase: made.totalBase.add(5) },
  })
  if (args.posted) {
    await w.db.accountingSyncLog.updateMany({ where: { referenceId: id, type: 'SALES_INVOICE' }, data: { status: 'SYNCED', externalTransactionId: `XERO-${id}`, syncedAt: new Date() } })
    await w.db.salesOrder.update({ where: { id }, data: { accountingInvoiceId: `XERO-${id}`, accountingInvoiceConnector: 'xero', invoiceNumber: `INV-${id}`, invoicedAt: new Date('2026-09-30T00:00:00Z') } })
  }
  if (kind === 'webshop') {
    await w.db.cartCheckout.create({ data: { cartVersion: 1, status: 'COMPLETED', frozenQuote: {}, quoteHash: 'x', amountDue: 1, currency: 'GBP', holdExpiresAt: new Date(), salesOrderId: id } })
  }
  if (kind === 'hand-linked' || kind === 'imported') {
    await w.db.shoppingOrderLink.create({ data: { orderId: id, connector: 'woocommerce', externalOrderId: `EXT-${id}`, externalOrderNumber: `EXT-${id}`, handLinked: kind === 'hand-linked' } })
  }
  return id
}

/** Save the order as the edit form sends it after opening it, with no VAT rate chosen. */
async function save(w: World, id: string, destination = 'GB') {
  const { updateSalesOrder } = await import('@/app/actions/sales')
  const stored = await w.db.salesOrder.findUniqueOrThrow({ where: { id }, include: { lines: { orderBy: { id: 'asc' } } } })
  return updateSalesOrder(id, {
    customerName: stored.customerName!, currency: 'GBP', shipFromWarehouseId: w.warehouseId, billingAddress: addr(destination), shippingAddress: addr(destination), pricesIncludeVat: false,
    shippingForeign: Number(stored.shippingForeign), isDraft: stored.status === 'DRAFT',
    lines: stored.lines.map((l) => ({ orderLineId: l.id, productId: l.productId!, sku: l.sku!, description: l.description, qty: Number(l.qty), unitPriceForeign: Number(l.unitPriceForeign), taxRateId: null })),
  } as never, stored.updatedAt.toISOString(), { acknowledgeShopDesync: true })
}

/** Edit the addresses alone. */
async function move(w: World, id: string, destination: string) {
  const { updateSalesOrderAddressesAndNotes } = await import('@/app/actions/sales')
  const { updatedAt } = await w.db.salesOrder.findUniqueOrThrow({ where: { id }, select: { updatedAt: true } })
  return updateSalesOrderAddressesAndNotes(id, { billingAddress: addr(destination), shippingAddress: addr(destination) }, updatedAt.toISOString(), { acknowledgeShopDesync: true })
}

const vatOf = async (w: World, id: string) => {
  const o = await w.db.salesOrder.findUniqueOrThrow({ where: { id } })
  return { rate: o.taxRateName?.replace(` ${w.tag}`, '') ?? null, tax: Number(o.taxForeign), total: Number(o.totalForeign) }
}

const cleanUp = (w: World) => async () => {
  await w.db.cartCheckout.deleteMany({ where: { salesOrderId: { in: w.orderIds } } })
  await w.db.shoppingOrderLink.deleteMany({ where: { orderId: { in: w.orderIds } } })
  await w.teardown()
}

test('an edit without a VAT choice leaves a webshop order\'s VAT as it was, and derives it for a hand-made and a hand-linked order', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(cleanUp(w))
  const { getSalesOrder } = await import('@/app/actions/sales')
  for (const [kind, shopOrder, after] of [
    ['webshop', true, { rate: null, tax: 2, total: 17 }],
    ['imported', true, { rate: null, tax: 2, total: 17 }],
    ['hand-made', false, { rate: 'GB Standard', tax: 3, total: 18 }],
    ['hand-linked', false, { rate: 'GB Standard', tax: 3, total: 18 }],
  ] as const) {
    const id = await order(w, kind)
    assert.equal((await getSalesOrder(id))!.shopOrder, shopOrder, `${kind}: what the form is told`)
    const saved = await save(w, id)
    assert.equal(saved.success, true, `${kind}: ${saved.error}`)
    assert.deepEqual(await vatOf(w, id), after, kind)
  }
})

test('a posted webshop order whose shipping names no rate is saved, as an imported one is; a hand-made one is refused', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(cleanUp(w))
  // A shop order is re-reserved from a warehouse the storefront sells from.
  await w.db.warehouse.update({ where: { id: w.warehouseId }, data: { syncToStore: true } })
  const products = ['standard', 'reduced'] as Array<keyof World['products']>
  const manual = await save(w, await order(w, 'hand-made', { posted: true, products }))
  assert.equal(manual.success, false)
  assert.match(manual.error!, /different VAT rates/)
  for (const kind of ['webshop', 'imported'] as const) {
    const id = await order(w, kind, { posted: true, products })
    const saved = await save(w, id)
    assert.equal(saved.success, true, `${kind}: ${saved.error}`)
    assert.equal((await vatOf(w, id)).rate, null, kind)
    assert.equal(await w.db.accountingSyncLog.count({ where: { referenceId: id, type: 'SALES_INVOICE_UPDATE' } }), 1, kind)
  }
})

/** The addresses edit works out no VAT, so it goes by the storefront link alone: a link of either kind is a shop order's. */
test('moving the destination of a draft by its addresses is refused for a hand-made order, not for a hand-linked or an imported one', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(cleanUp(w))
  for (const [kind, moves] of [['hand-made', false], ['hand-linked', true], ['imported', true]] as const) {
    const saved = await move(w, await order(w, kind, { draft: true }), 'DE')
    assert.equal(saved.success, moves, `${kind}: ${saved.error}`)
  }
})

test('a webshop order moved out of an export destination by its addresses keeps the VAT warning and its activity entry', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(cleanUp(w))
  const { createSalesOrder } = await import('@/app/actions/sales')
  const made = await createSalesOrder({
    customerName: 'Export Customer', currency: 'GBP', shipFromWarehouseId: w.warehouseId, billingAddress: addr('US'), shippingAddress: addr('US'), pricesIncludeVat: false,
    lines: [goods(w, 'standard')], isDraft: true,
  } as never)
  assert.equal(made.success, true, made.error)
  const id = made.order!.id
  w.orderIds.push(id)
  // As a checkout leaves it: confirmed, with its checkout and no storefront link.
  await w.db.salesOrder.update({ where: { id }, data: { status: 'PROCESSING' } })
  await w.db.cartCheckout.create({ data: { cartVersion: 1, status: 'COMPLETED', frozenQuote: {}, quoteHash: 'x', amountDue: 1, currency: 'GBP', holdExpiresAt: new Date(), salesOrderId: id } })
  const saved = await move(w, id, 'GB')
  assert.equal(saved.success, true, saved.error)
  assert.match(saved.warning ?? '', /its VAT rates were not chosen again/)
  assert.equal(await w.db.activityLog.count({ where: { entityId: id, action: 'order_destination_vat_warning', level: 'WARNING' } }), 1)
})
