import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { salesDocumentTaxTypeRefusal, type SalesDocumentTaxTypeInput } from '@/lib/domain/accounting/sales-document-tax-types'
import { loadEnv, uid } from './po-landed-fixtures'

/**
 * VAT ON THE SHIPPING OF A MANUAL SALES ORDER WITH NO ORDER VAT RATE CHOSEN, through the real create and edit actions and the real queued invoice payload. No network.
 */

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const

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

async function seedWorld() {
  loadEnv()
  const { db } = await import('@/lib/db')
  const tag = uid()
  const leftover = await db.setting.findMany({ where: { OR: [{ key: { startsWith: 'xero_' } }, { key: 'plugin_xero_enabled' }] } })
  await db.setting.deleteMany({ where: { key: { in: leftover.map((r) => r.key) } } })
  const settings: Array<[string, string]> = [['plugin_xero_enabled', 'true'], ['xero_sync_enabled', 'true'], ['xero_sync_sales_invoice', 'submitted'], ['xero_sales_account', '200'], ['xero_shipping_account', '260'], ['xero_discount_account', '210']]
  for (const [key, value] of settings) await db.setting.create({ data: { key, value } })
  await db.user.upsert({ where: { id: 'test-user' }, create: { id: 'test-user', email: 'test-user@example.invalid', name: 'test user', passwordHash: 'x' }, update: {} })
  const org = await db.organisation.findFirst({ select: { id: true, country: true } })
  if (org) await db.organisation.update({ where: { id: org.id }, data: { country: 'GB' } })
  const madeOrg = org ? null : await db.organisation.create({ data: { name: `MS ${tag}`, country: 'GB' }, select: { id: true } })
  // Only the rates below are active: any other general rate in the shared scratch database would change the choice.
  const others = await db.taxRate.findMany({ where: { active: true }, select: { id: true } })
  await db.taxRate.updateMany({ where: { id: { in: others.map((r) => r.id) } }, data: { active: false } })
  const mkRate = (name: string, rate: string, countryCode: string | null, taxCategory: 'STANDARD' | 'ZERO' | 'REDUCED', accountingTaxType: string, usedFor = 'SALES') =>
    db.taxRate.create({ data: { name: `${name} ${tag}`, rate, countryCode, taxCategory, accountingTaxType, usedFor, active: true }, select: { id: true, name: true } })
  const general = await mkRate('Taxes & Duties', '0', null, 'STANDARD', 'NONE', 'BOTH')
  const gbStandard = await mkRate('GB Standard', '0.2', 'gb', 'STANDARD', 'OUTPUT2')
  const gbZero = await mkRate('Zero Rated (0%)', '0', 'gb', 'ZERO', 'ZERORATEDOUTPUT')
  const de = await mkRate('DE VAT', '0.19', 'de', 'STANDARD', 'OSSOUTPUT')
  // Countries IMS charges VAT in although they are outside the UK and the EU: only a standard rate each.
  const no = await mkRate('NO VAT', '0.25', 'no', 'STANDARD', 'OUTPUT')
  const mc = await mkRate('MC VAT', '0.2', 'mc', 'STANDARD', 'OUTPUT')
  const warehouse = await db.warehouse.create({ data: { code: `MS${tag.slice(0, 8)}`, name: `Export ${tag}`, active: true, availableForSale: true }, select: { id: true } })
  const mkProduct = (k: string, taxCategory: 'STANDARD' | 'EXEMPT' | 'REDUCED' | 'ZERO') => db.product.create({ data: { sku: `MS-${k}-${tag}`, name: k, type: 'SIMPLE', taxCategory }, select: { id: true, sku: true } })
  const products = { standard: await mkProduct('STD', 'STANDARD'), exempt: await mkProduct('EXM', 'EXEMPT'), reduced: await mkProduct('RED', 'REDUCED'), zero: await mkProduct('ZRO', 'ZERO') }
  for (const p of Object.values(products)) await db.stockLevel.create({ data: { productId: p.id, warehouseId: warehouse.id, quantity: 100 } })
  const orderIds: string[] = []
  const teardown = async () => {
    await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: orderIds } } })
    await db.activityLog.deleteMany({ where: { entityId: { in: orderIds } } })
    const refunds = (await db.salesOrderRefund.findMany({ where: { orderId: { in: orderIds } }, select: { id: true } })).map((r) => r.id)
    await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: refunds } } })
    await db.salesOrderRefundLine.deleteMany({ where: { refundId: { in: refunds } } })
    await db.salesOrderRefund.deleteMany({ where: { id: { in: refunds } } })
    await db.payment.deleteMany({ where: { orderId: { in: orderIds } } })
    await db.salesOrderLine.deleteMany({ where: { orderId: { in: orderIds } } })
    await db.salesOrder.deleteMany({ where: { id: { in: orderIds } } })
    await db.stockLevel.deleteMany({ where: { warehouseId: warehouse.id } })
    await db.product.deleteMany({ where: { id: { in: Object.values(products).map((p) => p.id) } } })
    await db.warehouse.deleteMany({ where: { id: warehouse.id } })
    await db.taxRate.deleteMany({ where: { id: { in: [general.id, gbStandard.id, gbZero.id, de.id, no.id, mc.id] } } })
    await db.taxRate.updateMany({ where: { id: { in: others.map((r) => r.id) } }, data: { active: true } })
    if (org) await db.organisation.update({ where: { id: org.id }, data: { country: org.country } })
    if (madeOrg) await db.organisation.delete({ where: { id: madeOrg.id } })
    await db.setting.deleteMany({ where: { key: { in: [...settings.map(([k]) => k), ...leftover.map((r) => r.key)] } } })
    for (const r of leftover) await db.setting.create({ data: { key: r.key, value: r.value } })
    await db.user.deleteMany({ where: { id: 'test-user' } })
  }
  return { db, tag, warehouseId: warehouse.id, products, rates: { general, gbStandard, gbZero, de, no, mc }, orderIds, teardown }
}

type World = Awaited<ReturnType<typeof seedWorld>>
type Payload = SalesDocumentTaxTypeInput & { lines: Array<{ taxType?: string }>; shippingTaxType?: string; shippingAmount?: number }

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
