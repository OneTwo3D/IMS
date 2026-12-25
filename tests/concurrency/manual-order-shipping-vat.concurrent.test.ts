import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import test from 'node:test'
import { salesDocumentTaxTypeRefusal } from '@/lib/domain/accounting/sales-document-tax-types'
import { rescaleGrossAmount, shippingAmountRate } from '@/lib/tax/manual-order-shipping-rate'
import { SKIP, seedWorld, type Payload, type World } from './manual-order-shipping-vat-world'

/** VAT ON THE SHIPPING OF A MANUAL SALES ORDER WITH NO ORDER VAT RATE CHOSEN, through the real create and edit actions and the real queued invoice payload. No network. */

test('a manual order with shipping and no order VAT rate taxes shipping at the goods rate and can be invoiced', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  const { createSalesOrder } = await import('@/app/actions/sales')
  for (const country of ['GB', 'DE', 'NO', 'MC']) {
    const address = { line1: '1 Test St', country }
    const created = await createSalesOrder({ customerName: 'Ship Customer', currency: 'GBP', shipFromWarehouseId: w.warehouseId, billingAddress: address, shippingAddress: address, pricesIncludeVat: false, shippingForeign: 5, isDraft: false, lines: [{ productId: w.products.standard.id, sku: w.products.standard.sku, description: 'Goods', qty: 1, unitPriceForeign: 10 }] } as never)
    assert.equal(created.success, true, `${country}: ${created.error}`)
    w.orderIds.push(created.order!.id)
    const row = await w.db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: created.order!.id, type: 'SALES_INVOICE' } })
    const payload = row.payload as unknown as Payload
    assert.equal(salesDocumentTaxTypeRefusal('Sales invoice', payload), null, country)
    const rate = { GB: 0.2, DE: 0.19, NO: 0.25, MC: 0.2 }[country]!
    assert.equal(created.order!.totalForeign, Math.round(15 * (1 + rate) * 100) / 100, country)
  }
})

const addr = (country: string) => ({ line1: '1 Test St', country })
const goods = (w: World, product: keyof World['products'] = 'standard', extra: Record<string, unknown> = {}) =>
  ({ productId: w.products[product].id, sku: w.products[product].sku, description: 'Goods', qty: 1, unitPriceForeign: 10, ...extra })
const input = (w: World, country: string, extra: Record<string, unknown> = {}) => ({
  customerName: 'Ship Customer', currency: 'GBP', shipFromWarehouseId: w.warehouseId, billingAddress: addr(country), shippingAddress: addr(country),
  pricesIncludeVat: false, shippingForeign: 5, lines: [goods(w)], ...extra,
})

async function create(w: World, country: string, extra: Record<string, unknown> = {}) {
  const { createSalesOrder } = await import('@/app/actions/sales')
  const result = await createSalesOrder(input(w, country, extra) as never)
  if (result.success) w.orderIds.push(result.order!.id)
  return result
}
async function created(w: World, country: string, extra: Record<string, unknown> = {}) {
  const result = await create(w, country, extra)
  assert.equal(result.success, true, `${country}: ${result.error}`)
  return result.order!.id
}
/** An edit that sends back the saved lines (kept by id), as the form does. */
async function edit(w: World, id: string, country: string, extra: Record<string, unknown> = {}) {
  const { updateSalesOrder } = await import('@/app/actions/sales')
  const current = await w.db.salesOrder.findUniqueOrThrow({ where: { id }, select: { updatedAt: true, lines: { select: { id: true }, orderBy: { id: 'asc' } } } })
  const lines = (extra.lines as Array<Record<string, unknown>> | undefined) ?? [goods(w)]
  return updateSalesOrder(id, input(w, country, { ...extra, lines: lines.map((l, i) => ({ ...l, orderLineId: current.lines[i]?.id })) }) as never, current.updatedAt.toISOString(), extra.options as never)
}
const stored = async (w: World, id: string) => {
  const o = await w.db.salesOrder.findUniqueOrThrow({ where: { id }, select: { taxRateName: true, taxRatePercent: true, shippingForeign: true, taxForeign: true, totalForeign: true, status: true } })
  return { rate: o.taxRateName?.replace(` ${w.tag}`, '') ?? null, percent: o.taxRatePercent === null ? null : Number(o.taxRatePercent), shipping: Number(o.shippingForeign), tax: Number(o.taxForeign), total: Number(o.totalForeign), status: o.status }
}
const payloadOf = async (w: World, id: string, type: 'SALES_INVOICE' | 'SALES_INVOICE_UPDATE' = 'SALES_INVOICE'): Promise<Payload> =>
  (await w.db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: id, type }, orderBy: { createdAt: 'desc' } })).payload as unknown as Payload

/** What the accounting system totals the document to: each part's VAT at the rate of the code it is sent on, to the penny. */
function invoiceTotal(p: Payload, rateOf: Record<string, number>) {
  const round = (n: number) => Math.round(n * 100) / 100
  const parts = [
    ...p.lines.map((l) => ({ amount: l.quantity * l.unitAmount - (l.discountAmount ?? 0), code: l.taxType! })),
    ...(p.shippingAmount ? [{ amount: p.shippingAmount, code: p.shippingTaxType! }] : []),
    ...(p.discountAmount ? [{ amount: -p.discountAmount, code: p.discountTaxType! }] : []),
  ]
  return round(parts.reduce((sum, part) => sum + part.amount + (p.lineAmountsIncludeTax ? 0 : round(part.amount * rateOf[part.code]!)), 0))
}

test('the invoice totals the order to the penny: with and without VAT in the prices, with a discount and in a foreign currency', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  // A currencies row left behind makes the scratch guard refuse every later test file: remove the one made here.
  const made = !(await w.db.currency.findUnique({ where: { code: 'EUR' } }))
  if (made) await w.db.currency.create({ data: { code: 'EUR', name: 'Euro', symbol: 'E' } })
  const fx = await w.db.fxRate.create({ data: { fromCurrency: 'GBP', toCurrency: 'EUR', rate: 1.3, fetchedAt: new Date('2026-01-01T00:00:00Z'), source: 'manual', manualOverride: true }, select: { id: true } })
  t.after(async () => {
    await w.db.fxRate.deleteMany({ where: { id: fx.id } })
    if (made) await w.db.currency.deleteMany({ where: { code: 'EUR' } })
  })
  for (const [country, code, rate] of [['GB', 'OUTPUT2', 0.2], ['DE', 'OSSOUTPUT', 0.19], ['NO', 'OUTPUT', 0.25], ['MC', 'OUTPUT', 0.2], ['US', 'ZERORATEDOUTPUT', 0]] as const) {
    for (const [label, extra] of [
      ['excl', {}],
      ['incl', { pricesIncludeVat: true }],
      ['discount excl', { orderDiscountForeign: 1.11, orderDiscountStr: '1.11' }],
      ['discount incl', { orderDiscountForeign: 1.11, orderDiscountStr: '1.11', pricesIncludeVat: true }],
      ['EUR with a fee', { currency: 'EUR', shippingForeign: 7.33, fees: [{ description: 'Handling', amount: 0.99 }] }],
      ['a zero-priced line', { lines: [goods(w), goods(w, 'standard', { unitPriceForeign: 0 })] }],
    ] as const) {
      const id = await created(w, country, { ...extra, isDraft: false })
      const o = await stored(w, id)
      const p = await payloadOf(w, id)
      const where = `${country} ${label}`
      assert.equal(salesDocumentTaxTypeRefusal('Sales invoice', p), null, where)
      assert.equal(p.shippingTaxType, code, where)
      assert.equal(invoiceTotal(p, { [code]: rate }), Math.round(o.total * 100) / 100, where)
      assert.equal(o.percent, country === 'US' ? null : rate, where)
    }
  }
})

test('mixed rates, a product with no rate and no charged line are refused; a chosen rate is as before', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  const mixed = [goods(w), goods(w, 'reduced')]
  for (const [label, country, lines, expected] of [
    ['mixed', 'GB', mixed, /goods are on different VAT rates \(GB Reduced .* 5%, GB Standard .* 20%\)/],
    ['mixed US', 'US', [goods(w), goods(w, 'standard', { taxRateId: w.rates.gbStandard.id })], /different VAT rates/],
    ['no rate', 'GB', [goods(w, 'exempt')], /a product line has no VAT rate/],
    ['one without', 'GB', [goods(w), goods(w, 'exempt')], /a product line has no VAT rate/],
    ['nothing charged', 'GB', [goods(w, 'standard', { unitPriceForeign: 0 })], /no product line on this order charges anything/],
  ] as const) {
    for (const isDraft of [true, false]) {
      const r = await create(w, country, { lines, isDraft })
      assert.equal(r.success, false, label)
      assert.match(r.error!, expected, label)
    }
    // With no shipping there is nothing to decide, and with a rate chosen it is as it was.
    assert.equal((await create(w, country, { lines, shippingForeign: 0, isDraft: true })).success, true, label)
    const chosen = await created(w, country, { lines, isDraft: true, taxRateName: w.rates.gbStandard.name })
    assert.equal((await stored(w, chosen)).rate, 'GB Standard', label)
  }
  const chosen = await created(w, 'GB', { lines: mixed, isDraft: false, taxRateName: w.rates.gbReduced.name })
  assert.equal((await payloadOf(w, chosen)).shippingTaxType, 'RRINPUT')
})

test('a saved rate is kept on edit, a country change included; choosing "from the products" again follows the goods', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  for (const isDraft of [true, false]) {
    // A confirmed order can only be edited once its invoice is posted.
    const id = isDraft ? await created(w, 'GB', { isDraft }) : await posted(w, 'GB', {})
    assert.deepEqual([(await stored(w, id)).rate, (await stored(w, id)).total], ['GB Standard', 18])
    // As the form sends it on opening: the stored rate, selected. The goods move to DE, shipping stays as selected.
    const kept = await edit(w, id, 'DE', { taxRateName: w.rates.gbStandard.name, taxRateValue: 0.2 })
    assert.equal(kept.success, true, kept.error)
    assert.deepEqual([(await stored(w, id)).rate, (await stored(w, id)).total], ['GB Standard', 17.9])
    // Switched back to "from the products".
    const moved = await edit(w, id, 'DE')
    assert.equal(moved.success, true, moved.error)
    assert.deepEqual([(await stored(w, id)).rate, (await stored(w, id)).total], ['DE VAT', 17.85])
    const refused = await edit(w, id, 'GB', { lines: [goods(w), goods(w, 'reduced')] })
    assert.equal(refused.success, false)
    assert.match(refused.error!, /different VAT rates/)
    assert.equal((await stored(w, id)).total, 17.85, 'nothing was written')
    const unshipped = await edit(w, id, 'GB', { shippingForeign: 0 })
    assert.equal(unshipped.success, true, unshipped.error)
    assert.deepEqual([(await stored(w, id)).rate, (await stored(w, id)).total], [null, 12])
  }
})

test('an order saved without VAT on its shipping keeps it until an edit, which says that the total changed', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  const { updateSalesOrderAddressesAndNotes, cloneSalesOrder } = await import('@/app/actions/sales')
  const id = await created(w, 'GB', { isDraft: true })
  // As the code before this rule stored it: no order rate, no VAT on the shipping.
  await w.db.salesOrder.update({ where: { id }, data: { taxRateName: null, taxRatePercent: null, taxForeign: 2, taxBase: 2, totalForeign: 17, totalBase: 17 } })
  const before = await stored(w, id)
  const { updatedAt } = await w.db.salesOrder.findUniqueOrThrow({ where: { id }, select: { updatedAt: true } })
  const notes = await updateSalesOrderAddressesAndNotes(id, { billingAddress: addr('GB'), shippingAddress: addr('GB'), notes: 'ring first' }, updatedAt.toISOString())
  assert.equal(notes.success, true, notes.error)
  assert.deepEqual(await stored(w, id), before)
  const clone = await cloneSalesOrder(id)
  w.orderIds.push(clone.newId!)
  assert.equal((await stored(w, clone.newId!)).total, 17)
  const edited = await edit(w, id, 'GB')
  assert.equal(edited.success, true, edited.error)
  assert.equal((await stored(w, id)).total, 18)
  assert.match((edited.postCommitWarnings ?? []).join(' '), /had no VAT on its shipping before.*GB Standard.*from 17\.00 to 18\.00 GBP/)
  const again = await edit(w, id, 'GB')
  assert.equal(again.postCommitWarnings, undefined)
})

test('an edit of a shop order writes what it always wrote: no rate is taken from the goods', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  const id = await created(w, 'GB', { isDraft: true })
  await w.db.shoppingOrderLink.create({ data: { orderId: id, connector: 'woocommerce', externalOrderId: `MS-${w.tag}` } })
  for (const lines of [[goods(w)], [goods(w), goods(w, 'reduced')]]) {
    const r = await edit(w, id, 'GB', { lines, options: { acknowledgeShopDesync: true } })
    assert.equal(r.success, true, r.error)
    const o = await stored(w, id)
    assert.deepEqual([o.rate, o.percent, o.shipping], [null, null, 5])
    assert.equal(o.total, lines.length === 1 ? 17 : 27.5)
  }
  // A hand-linked order is the operator's own: the rule applies.
  await w.db.shoppingOrderLink.updateMany({ where: { orderId: id }, data: { handLinked: true } })
  const r = await edit(w, id, 'GB', { options: { acknowledgeShopDesync: true } })
  assert.equal(r.success, true, r.error)
  assert.equal((await stored(w, id)).total, 18)
})

/** Creates a live order and marks its invoice posted. */
async function posted(w: World, country: string, extra: Record<string, unknown>) {
  const id = await created(w, country, { ...extra, isDraft: false })
  await w.db.accountingSyncLog.updateMany({ where: { referenceId: id, type: 'SALES_INVOICE' }, data: { status: 'SYNCED', externalTransactionId: `XERO-${id}`, syncedAt: new Date() } })
  await w.db.salesOrder.update({ where: { id }, data: { accountingInvoiceId: `XERO-${id}`, accountingInvoiceConnector: 'xero', invoiceNumber: `INV-${id}`, invoicedAt: new Date('2026-09-30T00:00:00Z') } })
  return id
}

test('a posted US invoice moved to GB is updated with a code on shipping, or the edit is refused with the reason', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  const zeroLine = [goods(w, 'standard', { taxRateId: w.rates.gbZero.id })]
  const kept = await posted(w, 'US', {})
  const moved = await edit(w, kept, 'GB', { lines: zeroLine })
  assert.equal(moved.success, true, moved.error)
  assert.equal(salesDocumentTaxTypeRefusal('Sales invoice', await payloadOf(w, kept, 'SALES_INVOICE_UPDATE')), null)
  // A chosen rate with no accounting tax type would send shipping with none: refused, not reported as saved.
  const untyped = await w.db.taxRate.create({ data: { name: `Untyped ${w.tag}`, rate: '0', taxCategory: 'STANDARD', usedFor: 'SALES', countryCode: 'zz', active: true }, select: { id: true, name: true } })
  t.after(() => w.db.taxRate.deleteMany({ where: { id: untyped.id } }))
  const refused = await posted(w, 'US', {})
  const before = await stored(w, refused)
  const result = await edit(w, refused, 'GB', { lines: zeroLine, taxRateName: untyped.name })
  assert.equal(result.success, false)
  assert.match(result.error!, /would carry no accounting tax type on shipping/)
  assert.deepEqual(await stored(w, refused), before)
  // With the update switched off nothing is sent, so nothing is refused.
  await w.db.setting.update({ where: { key: 'xero_sync_sales_invoice' }, data: { value: 'off' } })
  const unsent = await edit(w, refused, 'GB', { lines: zeroLine, taxRateName: untyped.name })
  await w.db.setting.update({ where: { key: 'xero_sync_sales_invoice' }, data: { value: 'submitted' } })
  assert.equal(unsent.success, true, unsent.error)
})

test('a posted export invoice can still be edited after one of its zero rates was re-mapped', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  const second = await w.db.taxRate.create({ data: { name: `Zero two ${w.tag}`, rate: '0', taxCategory: 'ZERO', accountingTaxType: 'ZERORATEDOUTPUT', usedFor: 'SALES', active: true }, select: { id: true } })
  t.after(() => w.db.taxRate.deleteMany({ where: { id: second.id } }))
  const lines = [goods(w, 'standard', { taxRateId: w.rates.gbZero.id }), goods(w, 'standard', { taxRateId: second.id })]
  const id = await posted(w, 'US', { lines })
  await w.db.taxRate.update({ where: { id: second.id }, data: { accountingTaxType: 'EXEMPTOUTPUT' } })
  const edited = await edit(w, id, 'US', { lines, shippingForeign: 6 })
  assert.equal(edited.success, true, edited.error)
  assert.equal((await payloadOf(w, id, 'SALES_INVOICE_UPDATE')).shippingTaxType, 'ZERORATEDOUTPUT')
})

test('a discount takes the same VAT with or without shipping when it is split per rate; with the header rate it follows the shipping', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  t.after(() => w.db.setting.deleteMany({ where: { key: 'sales_order_discount_tax_apportion_enabled' } }))
  const discount = { orderDiscountForeign: 3.33, orderDiscountStr: '3.33', isDraft: true }
  for (const apportion of ['true', 'false']) {
    await w.db.setting.upsert({ where: { key: 'sales_order_discount_tax_apportion_enabled' }, create: { key: 'sales_order_discount_tax_apportion_enabled', value: apportion }, update: { value: apportion } })
    const without = await stored(w, await created(w, 'GB', { ...discount, shippingForeign: 0 }))
    const withShipping = await stored(w, await created(w, 'GB', discount))
    const difference = Math.round((without.tax + 1 - withShipping.tax) * 100) / 100 // 1.00 is the VAT on the 5.00 shipping
    console.log(`apportion ${apportion}: VAT on the discount without shipping ${without.tax}, with shipping ${withShipping.tax} - 1.00; difference ${difference}`)
    // Split: identical. Header rate: with no shipping there is no order rate, so the discount's VAT is not deducted (and such an order cannot be invoiced).
    assert.equal(difference, apportion === 'true' ? 0 : 0.67)
  }
})

test('reverse-charge goods: shipping is not taken from them', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  const reverse = await w.db.taxRate.create({ data: { name: `Reverse ${w.tag}`, rate: '0', taxCategory: 'STANDARD', accountingTaxType: 'ZERORATEDOUTPUT', reverseCharge: true, usedFor: 'SALES', countryCode: 'zz', active: true }, select: { id: true, name: true } })
  await w.db.setting.create({ data: { key: 'accounting_reverse_charge_sales_tax_type', value: 'ECOUTPUTSERVICES' } })
  t.after(async () => {
    await w.db.setting.deleteMany({ where: { key: 'accounting_reverse_charge_sales_tax_type' } })
    await w.db.taxRate.deleteMany({ where: { id: reverse.id } })
  })
  const lines = [goods(w, 'standard', { taxRateId: reverse.id })]
  const refused = await create(w, 'DE', { lines, isDraft: false })
  assert.equal(refused.success, false)
  assert.match(refused.error!, /reverse-charge order/)
  // The fault left alone, with a rate CHOSEN: the goods go on the reverse-charge type, shipping on the rate's own.
  const chosen = await created(w, 'DE', { lines, isDraft: false, taxRateName: reverse.name })
  const p = await payloadOf(w, chosen)
  console.log(`reverse charge, chosen rate: goods ${p.lines[0]!.taxType}, shipping ${p.shippingTaxType}`)
  assert.deepEqual([p.lines[0]!.taxType, p.shippingTaxType], ['ECOUTPUTSERVICES', 'ZERORATEDOUTPUT'])
})

test('a posted order re-derived after its goods\' rate was mapped elsewhere is refused with what is true', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  const id = await posted(w, 'GB', {})
  await w.db.taxRate.update({ where: { id: w.rates.gbStandard.id }, data: { accountingTaxType: 'OUTPUT' } })
  const r = await edit(w, id, 'GB')
  assert.equal(r.success, false)
  assert.match(r.error!, /VAT rate "GB Standard .*" now has a different accounting tax type/)
  assert.doesNotMatch(r.error!, /no longer active/)
})

test('a US draft whose stored line rate a re-key has since replaced is accepted', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  const old = await w.db.taxRate.create({ data: { name: `Old zero ${w.tag}`, rate: '0', taxCategory: 'ZERO', accountingTaxType: 'ZERORATEDOUTPUT', usedFor: 'SALES', active: true }, select: { id: true } })
  t.after(async () => {
    await w.teardown()
    await w.db.taxRate.deleteMany({ where: { id: old.id } })
  })
  const lines = [goods(w, 'standard', { taxRateId: old.id })]
  const id = await created(w, 'US', { lines, isDraft: true })
  await w.db.taxRate.update({ where: { id: old.id }, data: { active: false, replacedById: w.rates.gbZero.id } })
  const r = await edit(w, id, 'US', { lines })
  assert.equal(r.success, true, r.error)
})

test('the CSV import dry run reports the refusal that saving would give', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  const { importSalesOrdersCsv } = await import('@/app/actions/import')
  const csv = `orderKey,customerName,currency,sku,qty,unitPriceForeign,shippingForeign\r\nSHIPVAT-${w.tag},Csv Customer,GBP,${w.products.exempt.sku},1,10,5\r\n`
  for (const mode of ['preview', 'execute']) {
    const form = new FormData()
    form.set('file', new File([csv], 'x.csv'))
    form.set('mode', mode)
    assert.match(JSON.stringify(await importSalesOrdersCsv(form)), /a product line has no VAT rate/, mode)
  }
  assert.equal(await w.db.salesOrder.count({ where: { externalOrderNumber: `SHIPVAT-${w.tag}` } }), 0)
})

/** An order with 20% chosen on shipping over goods of the given category, draft or posted. */
async function chosenStandard(w: World, args: { incl: boolean; isPosted: boolean; product?: 'standard' | 'reduced' }) {
  const extra = { lines: [goods(w, args.product ?? 'reduced')], taxRateName: w.rates.gbStandard.name, taxRateValue: 0.2, pricesIncludeVat: args.incl, shippingForeign: args.incl ? 6 : 5 }
  return { id: args.isPosted ? await posted(w, 'GB', extra) : await created(w, 'GB', { ...extra, isDraft: true }), extra }
}
/** What the form sends when the stored rate is gone and nothing was picked: no rate name, the shipping figure it opened with. */
const unpicked = (extra: { lines: Array<Record<string, unknown>>; pricesIncludeVat: boolean; shippingForeign: number }) => ({ lines: extra.lines, pricesIncludeVat: extra.pricesIncludeVat, shippingForeign: extra.shippingForeign, taxRateValue: 0 })
const updates = (w: World, id: string) => w.db.accountingSyncLog.count({ where: { referenceId: id, type: 'SALES_INVOICE_UPDATE' } })
const BASES = [false, true].flatMap((incl) => [false, true].map((isPosted) => ({ incl, isPosted, label: `${incl ? 'VAT inclusive' : 'net'}, ${isPosted ? 'posted' : 'draft'}` })))

test('a stored rate that was renamed or switched off never moves the shipping VAT unseen', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  const restore = () => w.db.taxRate.update({ where: { id: w.rates.gbStandard.id }, data: { active: true, name: w.rates.gbStandard.name } })
  for (const gone of [{ name: `GB Standard renamed ${w.tag}` }, { active: false }]) {
    for (const { incl, isPosted, label } of BASES) {
      const where = `${label}, ${'name' in gone ? 'renamed' : 'switched off'}`
      await restore()
      const { id, extra } = await chosenStandard(w, { incl, isPosted })
      const before = await stored(w, id)
      await w.db.taxRate.update({ where: { id: w.rates.gbStandard.id }, data: gone })
      const r = await edit(w, id, 'GB', unpicked(extra))
      const after = await stored(w, id)
      // Net: 16.50 becomes 15.75. Inclusive: the typed figures stay and only the VAT in them changes.
      const rederived = incl ? 16 : 15.75
      if (isPosted) {
        assert.equal(r.success, false, where)
        assert.match(r.error!, /The VAT rate "GB Standard .*" is no longer available, choose the VAT rate for shipping/, where)
        assert.deepEqual(after, before, where)
        assert.equal(await updates(w, id), 0, `${where}: nothing queued`)
        // "From the products", picked, saves.
        const picked = await edit(w, id, 'GB', { ...unpicked(extra), shippingRateFromProducts: true })
        assert.equal(picked.success, true, `${where}: ${picked.error}`)
        assert.deepEqual([(await stored(w, id)).rate, (await stored(w, id)).total, await updates(w, id)], ['GB Reduced', rederived, 1], where)
        assert.equal(picked.postCommitWarnings, undefined, where)
      } else {
        assert.equal(r.success, true, `${where}: ${r.error}`)
        assert.deepEqual([after.rate, after.total], ['GB Reduced', rederived], where)
        assert.match((r.postCommitWarnings ?? []).join(' '), /is no longer available; shipping is now taxed at the goods' rate, GB Reduced/, where)
      }
    }
  }
})

test('a renamed rate with the goods on the same percentage, a picked rate and unshipped orders save without a word', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  for (const { incl, isPosted, label } of BASES) {
    await w.db.taxRate.update({ where: { id: w.rates.gbStandard.id }, data: { name: w.rates.gbStandard.name } })
    const same = await chosenStandard(w, { incl, isPosted, product: 'standard' })
    const other = await chosenStandard(w, { incl, isPosted })
    const unshippedExtra = { ...other.extra, shippingForeign: 0 }
    const unshipped = isPosted ? await posted(w, 'GB', unshippedExtra) : await created(w, 'GB', { ...unshippedExtra, isDraft: true })
    const before = await stored(w, same.id)
    await w.db.taxRate.update({ where: { id: w.rates.gbStandard.id }, data: { name: `GB Standard again ${w.tag}` } })
    const r = await edit(w, same.id, 'GB', unpicked(same.extra))
    assert.equal(r.success, true, `${label}: ${r.error}`)
    assert.equal(r.postCommitWarnings, undefined, label)
    assert.deepEqual(await stored(w, same.id), { ...before, rate: 'GB Standard again' }, label)
    // With prices including VAT an unshipped order with no rate selected is refused as it always was (it has no rate to take the VAT out with).
    if (!incl) {
      const none = await edit(w, unshipped, 'GB', unpicked(unshippedExtra))
      assert.equal(none.success, true, `${label}: ${none.error}`)
      assert.equal(none.postCommitWarnings, undefined, label)
    }
    const chosen = await edit(w, other.id, 'GB', { ...other.extra, taxRateName: `GB Standard again ${w.tag}` })
    assert.equal(chosen.success, true, `${label}: ${chosen.error}`)
    assert.equal((await stored(w, other.id)).total, incl ? 16 : 16.5, label)
  }
})

test('a saved rate stays on the shipping of an order moved to an export destination until "From the products" is picked', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  for (const { incl, isPosted, label } of BASES) {
    const extra = { pricesIncludeVat: incl, shippingForeign: incl ? 6 : 5 }
    const id = isPosted ? await posted(w, 'GB', extra) : await created(w, 'GB', { ...extra, isDraft: true })
    assert.equal((await stored(w, id)).rate, 'GB Standard', label)
    // The form has restated the goods price for the US; shipping keeps its figure under the selected rate.
    const kept = await edit(w, id, 'US', { ...extra, taxRateName: w.rates.gbStandard.name, taxRateValue: 0.2 })
    assert.equal(kept.success, true, `${label}: ${kept.error}`)
    assert.deepEqual([(await stored(w, id)).rate, (await stored(w, id)).total], ['GB Standard', 16], label)
    const picked = await edit(w, id, 'US', { pricesIncludeVat: incl, shippingForeign: 5, taxRateValue: 0, shippingRateFromProducts: true })
    assert.equal(picked.success, true, `${label}: ${picked.error}`)
    assert.deepEqual([(await stored(w, id)).rate, (await stored(w, id)).total], [null, 15], label)
    if (isPosted) assert.equal((await payloadOf(w, id, 'SALES_INVOICE_UPDATE')).shippingTaxType, 'ZERORATEDOUTPUT', label)
  }
})

test('a rate picked on a VAT-inclusive order whose stored rate is gone saves the shipping net the order had', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  const made = !(await w.db.currency.findUnique({ where: { code: 'EUR' } }))
  if (made) await w.db.currency.create({ data: { code: 'EUR', name: 'Euro', symbol: 'E' } })
  const fx = await w.db.fxRate.create({ data: { fromCurrency: 'GBP', toCurrency: 'EUR', rate: 1.3, fetchedAt: new Date('2026-01-01T00:00:00Z'), source: 'manual', manualOverride: true }, select: { id: true } })
  t.after(async () => {
    await w.db.fxRate.deleteMany({ where: { id: fx.id } })
    if (made) await w.db.currency.delete({ where: { code: 'EUR' } })
  })
  const renamed = `GB Standard renamed ${w.tag}`
  // One shared rate, mixed rates and a line with no VAT: the goods never move the shipping net.
  for (const products of [['reduced'], ['standard', 'reduced'], ['standard', 'exempt']] as const) {
    for (const { currency, isPosted } of [{ currency: 'GBP', isPosted: false }, { currency: 'GBP', isPosted: true }, { currency: 'EUR', isPosted: false }]) {
      for (const pick of [{ id: w.rates.gbStandard.id, name: renamed, rate: 0.2 }, { id: w.rates.gbReduced.id, name: w.rates.gbReduced.name, rate: 0.05 }]) {
        const where = `${products.join(' + ')}, ${currency}, ${isPosted ? 'posted' : 'draft'}, picked ${pick.rate}`
        await w.db.taxRate.update({ where: { id: w.rates.gbStandard.id }, data: { name: w.rates.gbStandard.name } })
        const extra = { currency, pricesIncludeVat: true, shippingForeign: 5, taxRateName: w.rates.gbStandard.name, taxRateValue: 0.2, lines: products.map((p) => goods(w, p)) }
        const id = isPosted ? await posted(w, 'GB', extra) : await created(w, 'GB', { ...extra, isDraft: true })
        const before = await stored(w, id)
        assert.equal(before.shipping, 4.1667, where)
        await w.db.taxRate.update({ where: { id: w.rates.gbStandard.id }, data: { name: renamed } })
        // What the form holds: the stored net grossed by the stored percentage, then moved to the picked rate.
        const rates = await w.db.taxRate.findMany({ where: { active: true }, select: { id: true, name: true, active: true } })
        const from = shippingAmountRate({ opened: { pricesIncludeVat: true, taxRateName: w.rates.gbStandard.name, taxRatePercent: 0.2 }, rates, ratePicked: false, headerRate: products.length === 1 ? 0.05 : 0 })
        const shippingForeign = rescaleGrossAmount(Math.round(before.shipping * 1.2 * 100) / 100, from, pick.rate)
        const r = await edit(w, id, 'GB', { ...extra, shippingForeign, taxRateName: pick.name, taxRateValue: pick.rate })
        assert.equal(r.success, true, `${where}: ${r.error}`)
        const after = await stored(w, id)
        assert.equal(after.rate, pick.name.replace(` ${w.tag}`, ''), where)
        // To the cent the form holds: 5.00 at 20% is 4.1667 net, 4.38 at 5% is 4.1714.
        assert.equal(after.shipping, pick.rate === 0.2 ? 4.1667 : 4.1714, where)
      }
    }
  }
})

