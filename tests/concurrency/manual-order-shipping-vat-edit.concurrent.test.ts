import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
/**
 * Editing a manual order that stores a VAT rate: the form opens with that rate selected and saving keeps it, whatever the products now are and whether or not there is still shipping.
 * Every case here behaves the same without the shipping rule (the file passes against the code before it).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { salesDocumentTaxTypeRefusal } from '@/lib/domain/accounting/sales-document-tax-types'
import { editSelectedRateId } from '@/lib/tax/manual-order-shipping-rate'

import { seedWorld, SKIP, type Payload, type World } from './manual-order-shipping-vat-world'

const addr = (country: string) => ({ line1: '1 Test St', country })
const goods = (w: World, product: keyof World['products'] = 'standard') => ({ productId: w.products[product].id, sku: w.products[product].sku, description: 'Goods', qty: 1, unitPriceForeign: 10 })
const round = (n: number) => Math.round(n * 100) / 100

async function createOrder(w: World, args: { incl: boolean; posted: boolean; discount: number; taxRateName?: string }) {
  const { createSalesOrder } = await import('@/app/actions/sales')
  const result = await createSalesOrder({
    customerName: 'Edit Customer', currency: 'GBP', shipFromWarehouseId: w.warehouseId, billingAddress: addr('GB'), shippingAddress: addr('GB'), pricesIncludeVat: args.incl,
    shippingForeign: 5, lines: [goods(w)], taxRateName: args.taxRateName, orderDiscountForeign: args.discount, orderDiscountStr: args.discount ? String(args.discount) : undefined, isDraft: !args.posted,
  } as never)
  assert.equal(result.success, true, result.error)
  const id = result.order!.id
  w.orderIds.push(id)
  if (args.posted) {
    await w.db.accountingSyncLog.updateMany({ where: { referenceId: id, type: 'SALES_INVOICE' }, data: { status: 'SYNCED', externalTransactionId: `XERO-${id}`, syncedAt: new Date() } })
    await w.db.salesOrder.update({ where: { id }, data: { accountingInvoiceId: `XERO-${id}`, accountingInvoiceConnector: 'xero', invoiceNumber: `INV-${id}`, invoicedAt: new Date('2026-09-30T00:00:00Z') } })
  }
  return id
}

/** Save the order as the edit form sends it after opening it, with the changes made in it. */
async function formEdit(w: World, id: string, changes: { shippingForeign?: number; products?: Array<keyof World['products']> } = {}) {
  const { updateSalesOrder } = await import('@/app/actions/sales')
  const order = await w.db.salesOrder.findUniqueOrThrow({ where: { id }, include: { lines: { orderBy: { id: 'asc' } } } })
  const rates = await w.db.taxRate.findMany({ where: { active: true } })
  const selected = rates.find((r) => r.id === editSelectedRateId(order.taxRateName, rates))
  const vat = Number(order.taxRatePercent ?? 0)
  const shipping = round(order.pricesIncludeVat && vat > 0 ? Number(order.shippingForeign) * (1 + vat) : Number(order.shippingForeign))
  const lines = changes.products
    ? changes.products.map((p, i) => ({ ...goods(w, p), orderLineId: order.lines[i]?.id }))
    : order.lines.map((l) => ({ orderLineId: l.id, productId: l.productId!, sku: l.sku!, description: l.description, qty: Number(l.qty), unitPriceForeign: Number(l.unitPriceForeign) }))
  return updateSalesOrder(id, {
    customerName: order.customerName!, currency: order.currency, shipFromWarehouseId: w.warehouseId, billingAddress: addr('GB'), shippingAddress: addr('GB'), pricesIncludeVat: order.pricesIncludeVat,
    shippingForeign: changes.shippingForeign ?? shipping, taxRateName: selected?.name, taxRateValue: selected ? Number(selected.rate) : 0,
    orderDiscountForeign: Number(order.discountAmount ?? 0), orderDiscountStr: order.discountStr ?? undefined, lines: lines.map((l) => ({ ...l, taxRateId: null })), isDraft: order.status === 'DRAFT',
  } as never, order.updatedAt.toISOString())
}

const stored = async (w: World, id: string) => {
  const o = await w.db.salesOrder.findUniqueOrThrow({ where: { id } })
  return { rate: o.taxRateName?.replace(` ${w.tag}`, '') ?? null, tax: Number(o.taxForeign), total: Number(o.totalForeign) }
}
const payloadOf = async (w: World, id: string, type: 'SALES_INVOICE' | 'SALES_INVOICE_UPDATE') =>
  (await w.db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: id, type }, orderBy: { createdAt: 'desc' } })).payload as unknown as Payload

/** The invoice the saved order owes: finalise a draft, or read the queued update; it must be accepted and total the order. */
async function assertInvoiced(w: World, id: string, posted: boolean, where: string) {
  if (!posted) {
    const { updateSalesOrderStatus } = await import('@/app/actions/sales')
    const finalised = await updateSalesOrderStatus(id, 'PENDING_PAYMENT')
    assert.equal(finalised.success, true, `${where}: ${finalised.error}`)
  }
  const p = await payloadOf(w, id, posted ? 'SALES_INVOICE_UPDATE' : 'SALES_INVOICE')
  assert.equal(salesDocumentTaxTypeRefusal('Sales invoice', p), null, where)
  const rateOf: Record<string, number> = { OUTPUT2: 0.2, RRINPUT: 0.05 }
  const parts = [
    ...p.lines.map((l) => ({ amount: l.quantity * l.unitAmount - (l.discountAmount ?? 0), code: l.taxType! })),
    ...(p.shippingAmount ? [{ amount: p.shippingAmount, code: p.shippingTaxType! }] : []),
    ...(p.discountAmount ? [{ amount: -p.discountAmount, code: p.discountTaxType! }] : []),
  ]
  const total = round(parts.reduce((sum, part) => sum + part.amount + (p.lineAmountsIncludeTax ? 0 : round(part.amount * rateOf[part.code]!)), 0))
  assert.equal(total, round((await stored(w, id)).total), where)
  return p
}

const BASES = [false, true].flatMap((incl) => [false, true].map((posted) => ({ incl, posted, label: `${incl ? 'VAT inclusive' : 'net'}, ${posted ? 'posted' : 'draft'}` })))

test('opening and saving an order with a stored VAT rate changes nothing, and removing its shipping keeps the rate (with and without a discount)', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  for (const { incl, posted, label } of BASES) {
    for (const discount of [0, 3.33]) {
      const where = `${label}, discount ${discount}`
      const id = await createOrder(w, { incl, posted, discount, taxRateName: w.rates.gbStandard.name })
      const before = await stored(w, id)
      const unchanged = await formEdit(w, id)
      assert.equal(unchanged.success, true, `${where}: ${unchanged.error}`)
      assert.deepEqual(await stored(w, id), before, where)
      const removed = await formEdit(w, id, { shippingForeign: 0 })
      assert.equal(removed.success, true, `${where}: ${removed.error}`)
      const after = await stored(w, id)
      assert.equal(after.rate, 'GB Standard', where)
      assert.equal(round(after.total), round(incl ? 10 - discount : (10 - discount) * 1.2), where)
      await assertInvoiced(w, id, posted, where)
    }
  }
})

test('a chosen rate stays on shipping when the products move to another rate or one with no rate is added', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  for (const { incl, posted, label } of BASES) {
    for (const [products, net, gross] of [
      [['reduced'], 16.5, 15],
      [['standard', 'reduced'], 28.5, 25],
      [['standard', 'exempt'], 30, 25],
    ] as const) {
      const where = `${label}, ${products.join(' + ')}`
      const id = await createOrder(w, { incl, posted, discount: 0, taxRateName: w.rates.gbStandard.name })
      const edited = await formEdit(w, id, { products: [...products] })
      assert.equal(edited.success, true, `${where}: ${edited.error}`)
      const after = await stored(w, id)
      assert.equal(after.rate, 'GB Standard', where)
      assert.equal(round(after.total), incl ? gross : net, where)
      assert.equal((await assertInvoiced(w, id, posted, where)).shippingTaxType, 'OUTPUT2', where)
    }
  }
})

test('a posted order whose rate has since been mapped to another tax type saves unchanged', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  for (const incl of [false, true]) {
    await w.db.taxRate.update({ where: { id: w.rates.gbStandard.id }, data: { accountingTaxType: 'OUTPUT2' } })
    const id = await createOrder(w, { incl, posted: true, discount: 0, taxRateName: w.rates.gbStandard.name })
    const before = await stored(w, id)
    await w.db.taxRate.update({ where: { id: w.rates.gbStandard.id }, data: { accountingTaxType: 'OUTPUT' } })
    const edited = await formEdit(w, id)
    assert.equal(edited.success, true, edited.error)
    assert.deepEqual(await stored(w, id), before)
  }
})
