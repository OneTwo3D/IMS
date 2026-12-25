import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import test from 'node:test'
import { salesDocumentTaxTypeRefusal } from '@/lib/domain/accounting/sales-document-tax-types'
import { SKIP, seedWorld, type Payload } from './manual-order-shipping-vat-world'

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
