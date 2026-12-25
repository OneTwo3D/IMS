import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { SKIP, seedWorld, type Payload, type World } from './manual-order-shipping-vat-world'
import { salesDocumentTaxTypeRefusal } from '@/lib/domain/accounting/sales-document-tax-types'

/**
 * BEFORE AGAINST AFTER. The baseline file holds what the code BEFORE the goods-rate shipping rule saved and sent for every case of this matrix whose invoice was accepted then. Every one of those must still save,
 * with the same order money and the same invoice tax codes and amounts: the rule may only change cases that could not be invoiced.
 * It was written by running this file against that code with SHIPVAT_CAPTURE_BASELINE=1; do not regenerate it from newer code to make a failure go away.
 */

const BASELINE = join(process.cwd(), 'tests/concurrency/manual-order-shipping-vat-baseline.json')

type Outcome = { saved: boolean; accepted: boolean; money?: string; invoice?: string; error?: string }

async function run(w: World, c: { country: string; goods: string; shipping: number; discount: number; inclusive: boolean; header: string }): Promise<Outcome> {
  const { createSalesOrder } = await import('@/app/actions/sales')
  const address = { line1: '1 Test St', country: c.country }
  const lines = c.goods.split('+').map((entry) => {
    const [product, price] = entry.split('@') as [keyof World['products'], string | undefined]
    return { productId: w.products[product].id, sku: w.products[product].sku, description: 'Goods', qty: 1, unitPriceForeign: price === undefined ? 10 : Number(price) }
  })
  const header = c.header === 'none' ? null : w.rates[c.header as keyof World['rates']]
  const created = await createSalesOrder({
    customerName: 'Matrix Customer', currency: 'GBP', shipFromWarehouseId: w.warehouseId, billingAddress: address, shippingAddress: address,
    pricesIncludeVat: c.inclusive, shippingForeign: c.shipping, orderDiscountForeign: c.discount, ...(c.discount ? { orderDiscountStr: String(c.discount) } : {}),
    ...(header ? { taxRateName: header.name } : {}), isDraft: false, lines,
  } as never)
  if (!created.success) return { saved: false, accepted: false, error: created.error }
  const id = created.order!.id
  w.orderIds.push(id)
  const order = await w.db.salesOrder.findUniqueOrThrow({ where: { id }, select: { totalForeign: true, taxForeign: true, shippingForeign: true, subtotalForeign: true, discountAmount: true, lines: { select: { taxForeign: true, totalForeign: true } } } })
  const row = await w.db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: id, type: 'SALES_INVOICE' } })
  const p = row.payload as unknown as Payload
  const money = [order.totalForeign, order.taxForeign, order.subtotalForeign, order.shippingForeign, order.discountAmount, ...order.lines.map((l) => `${l.totalForeign}/${l.taxForeign}`).sort()].map(String).join(' ')
  const invoice = JSON.stringify([p.lineAmountsIncludeTax, p.lines.map((l) => `${l.unitAmount}:${l.taxType}`).sort(), p.shippingAmount ?? null, p.shippingTaxType ?? null, p.discountAmount ?? null, p.discountAmount ? p.discountTaxType ?? null : null, p.discountParts?.map((d) => `${d.amount}:${d.taxType}`).sort() ?? null])
  return { saved: true, accepted: salesDocumentTaxTypeRefusal('Sales invoice', p) === null, money, invoice }
}

function cases(apportion: boolean) {
  const list: Array<{ key: string; c: Parameters<typeof run>[1] }> = []
  const goodsSets = ['standard', 'reduced', 'zero', 'exempt', 'standard+reduced', 'standard+zero', 'standard+exempt', 'standard+standard@0', 'standard@0', 'zero+exempt']
  for (const country of ['GB', 'DE', 'NO', 'MC', 'US', 'CH', 'JE']) {
    for (const goods of goodsSets) for (const shipping of [0, 5]) for (const discount of [0, 1]) for (const inclusive of [false, true]) {
      for (const header of inclusive || shipping === 0 ? ['none'] : ['none', 'gbStandard']) {
        list.push({ key: `${apportion ? 'split' : 'header'}|${country}|${goods}|s${shipping}|d${discount}|${inclusive ? 'incl' : 'excl'}|${header}`, c: { country, goods, shipping, discount, inclusive, header } })
      }
    }
  }
  return list
}

test('every order that could be invoiced before saves and invoices exactly as it did', SKIP, async (t) => {
  process.env.SETTINGS_ENCRYPTION_KEY ??= 'a1'.repeat(32)
  const w = await seedWorld()
  t.after(() => w.teardown())
  t.after(() => w.db.setting.deleteMany({ where: { key: 'sales_order_discount_tax_apportion_enabled' } }))
  const capture = process.env.SHIPVAT_CAPTURE_BASELINE === '1'
  const baseline = capture ? {} : JSON.parse(readFileSync(BASELINE, 'utf8')) as Record<string, { money: string; invoice: string }>
  const written: Record<string, { money: string; invoice: string }> = {}
  const changed: string[] = []
  let ran = 0
  let newlyAccepted = 0
  const stillRefused: string[] = []
  for (const apportion of [false, true]) {
    await w.db.setting.upsert({ where: { key: 'sales_order_discount_tax_apportion_enabled' }, create: { key: 'sales_order_discount_tax_apportion_enabled', value: String(apportion) }, update: { value: String(apportion) } })
    for (const { key, c } of cases(apportion)) {
      const got = await run(w, c)
      ran += 1
      if (capture) {
        if (got.saved && got.accepted) written[key] = { money: got.money!, invoice: got.invoice! }
        continue
      }
      const before = baseline[key]
      if (before) {
        if (!got.saved || !got.accepted || got.money !== before.money || got.invoice !== before.invoice) changed.push(`${key}\n  before ${before.money} ${before.invoice}\n  after  ${got.saved ? `${got.accepted ? '' : 'REFUSED AT INVOICE '}${got.money} ${got.invoice}` : got.error}`)
      } else if (got.saved && got.accepted) newlyAccepted += 1
      // With shipping, an order that saves must be one the invoice accepts.
      else if (got.saved && c.shipping > 0 && c.header === 'none') stillRefused.push(key)
    }
  }
  if (capture) {
    writeFileSync(BASELINE, `${JSON.stringify(written, null, 1)}\n`)
    console.log(`captured ${Object.keys(written).length} accepted of ${ran}`)
    return
  }
  console.log(`ran ${ran}; accepted before ${Object.keys(baseline).length}; newly accepted ${newlyAccepted}; saved with shipping but not invoiceable ${stillRefused.length}`)
  assert.equal(changed.length, 0, `${changed.length} case(s) changed:\n${changed.slice(0, 15).join('\n')}`)
  assert.deepEqual(stillRefused, [])
})
