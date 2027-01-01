import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

import { wcRoundingPayload, type RoundingOrder } from '../fixtures/wc-rounding-orders'

/**
 * Through the real `importWcOrder`: (1) a VAT-exempt EU business order the shop charged no tax on is stored at the zero rate with its VAT number; (2) a converted order whose shipping tax was rounded
 * in GBP queues an invoice that must total the order. All figures and numbers are invented.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const skip = !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1'

async function mockAccounting() {
  const actual = await import('@/lib/accounting')
  mock.module('@/lib/accounting', {
    namedExports: {
      ...actual,
      getAccountingSettings: async () => ({ connector: 'xero', salesAccount: '200', shippingAccount: '260', discountAccount: '270', reverseChargeSalesTaxType: '' }),
      isAccountingSyncTypeEnabledFor: async () => false,
      queueAccountingSyncTxWithOutcome: async (tx: { accountingSyncLog: { create(args: unknown): Promise<unknown> } }, params: { type: string; referenceType: string; referenceId: string; payload: Record<string, unknown>; idempotencyKey?: string }) => {
        await tx.accountingSyncLog.create({ data: { type: params.type, status: 'PENDING', referenceType: params.referenceType, referenceId: params.referenceId, payload: { ...params.payload, _idempotencyKey: params.idempotencyKey } } })
        return { queued: true, connector: 'xero' }
      },
    },
  })
}

test('VAT-exempt zero-tax order and converted shipping rounding, through importWcOrder', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  await mockAccounting()
  const { importWcOrder } = await import('@/lib/connectors/woocommerce/sync/order-import')

  const wcRateId = 800_000 + Math.floor(Math.random() * 90_000)
  const mk = (data: { name: string; rate: number; accountingTaxType: string; countryCode?: string }) =>
    db.taxRate.create({ data: { ...data, name: `${data.name} ${randomUUID()}`, usedFor: 'SALES', taxCategory: 'STANDARD', active: true } })
  const norway = await mk({ name: 'NO VAT', rate: 0.25, accountingTaxType: 'OUTPUT2' })
  const croatia = await mk({ name: 'HR VAT', rate: 0.25, accountingTaxType: 'OUTPUT2', countryCode: 'HR' })
  const zero = await mk({ name: 'Zero Rated', rate: 0, accountingTaxType: 'ZERORATEDOUTPUT' })
  await db.shoppingTaxRateMapping.create({ data: { connector: 'woocommerce', externalTaxRateId: String(wcRateId), externalName: 'NO VAT', externalCountry: 'NO', externalRatePct: 25, taxRateId: norway.id } })
  const warehouse = await db.warehouse.create({ data: { code: `VX-${randomUUID().slice(0, 8)}`, name: 'VAT exempt import test warehouse', syncToStore: true, availableForSale: true } })
  const addedCurrencies: string[] = []
  for (const [code, symbol] of [['GBP', '£'], ['EUR', '€'], ['NOK', 'kr']] as const) {
    if (await db.currency.findUnique({ where: { code } })) continue
    await db.currency.create({ data: { code, name: code, symbol } })
    addedCurrencies.push(code)
  }
  const fx: Array<{ id: string }> = []
  for (const [toCurrency, rate] of [['EUR', 1.17], ['NOK', 13.4]] as const) {
    fx.push(await db.fxRate.create({ data: { fromCurrency: 'GBP', toCurrency, rate, fetchedAt: new Date('2026-11-01T00:00:00Z'), source: 'manual', manualOverride: true } }))
  }
  const externalIds: number[] = []
  t.after(async () => {
    for (const externalId of externalIds) {
      const orderIds = (await db.shoppingOrderLink.findMany({ where: { connector: 'woocommerce', externalOrderId: String(externalId) }, select: { orderId: true } })).map((l) => l.orderId)
      for (const orderId of orderIds) {
        await db.accountingSyncLog.deleteMany({ where: { referenceId: orderId } })
        await db.activityLog.deleteMany({ where: { entityId: orderId } })
        await db.shoppingSyncLog.deleteMany({ where: { entityId: orderId } })
        await db.payment.deleteMany({ where: { orderId } })
        await db.salesOrderLine.deleteMany({ where: { orderId } })
        await db.salesOrder.deleteMany({ where: { id: orderId } })
      }
      await db.shoppingSyncLog.deleteMany({ where: { externalId: String(externalId) } })
      await db.shoppingOrderLink.deleteMany({ where: { connector: 'woocommerce', externalOrderId: String(externalId) } })
    }
    await db.fxRate.deleteMany({ where: { id: { in: fx.map((r) => r.id) } } })
    await db.currency.deleteMany({ where: { code: { in: addedCurrencies } } })
    await db.shoppingTaxRateMapping.deleteMany({ where: { taxRateId: norway.id } })
    await db.warehouse.deleteMany({ where: { id: warehouse.id } })
    await db.taxRate.deleteMany({ where: { id: { in: [norway.id, croatia.id, zero.id] } } })
  })

  async function importOrder(o: RoundingOrder, change: (wc: ReturnType<typeof wcRoundingPayload>) => unknown) {
    const externalId = Math.floor(Math.random() * 2_000_000_000)
    externalIds.push(externalId)
    const result = await importWcOrder(change(wcRoundingPayload(o, { externalId, wcRateId })) as never)
    assert.equal(result.success, true, JSON.stringify(result))
    const link = await db.shoppingOrderLink.findFirstOrThrow({ where: { connector: 'woocommerce', externalOrderId: String(externalId) }, select: { orderId: true } })
    const order = await db.salesOrder.findUniqueOrThrow({ where: { id: link.orderId }, include: { lines: true } })
    const invoice = (await db.accountingSyncLog.findFirstOrThrow({ where: { type: 'SALES_INVOICE', referenceId: order.id } })).payload as Record<string, unknown> & { lines: Array<{ taxType?: string }> }
    return { order, invoice }
  }

  await t.test('VAT-exempt EU order', async () => {
    const { order, invoice } = await importOrder(
      { number: 'X1', currency: 'EUR', total: '110.00', products: [['100.00', '0.00']], shipping: ['10.00', '0.00'] },
      (wc) => {
        const address = { ...wc.shipping, country: 'HR' }
        return {
          ...wc, billing: { ...wc.billing, country: 'HR' }, shipping: address, tax_lines: [],
          line_items: wc.line_items.map((l) => ({ ...l, taxes: [] })), shipping_lines: wc.shipping_lines.map((l) => ({ ...l, taxes: [] })),
          meta_data: [...wc.meta_data, { id: 7, key: 'is_vat_exempt', value: 'yes' }, { id: 8, key: 'VAT Number', value: 'HR00000000000' }],
        }
      },
    )
    assert.equal(order.customerVatNumber, 'HR00000000000')
    assert.equal(order.taxRatePercent, null)
    const stored = await db.taxRate.findUniqueOrThrow({ where: { id: order.lines[0]!.taxRateId! } })
    assert.equal(stored.accountingTaxType, 'ZERORATEDOUTPUT')
    assert.equal(Number(stored.rate), 0)
    assert.equal(invoice.lines[0]!.taxType, 'ZERORATEDOUTPUT')
    assert.equal(invoice.shippingTaxType, 'ZERORATEDOUTPUT')
    assert.equal('_taxUnreconciled' in invoice, false)
  })

  await t.test('NOK shipping tax rounded in GBP', async () => {
    const { invoice } = await importOrder(
      { number: 'X2', currency: 'NOK', total: '1405.39', products: [['1000.00', '250.00']], shipping: ['124.34', '31.05'] },
      (wc) => ({ ...wc, billing: { ...wc.billing, country: 'NO' }, shipping: { ...wc.shipping, country: 'NO' } }),
    )
    assert.equal('_taxUnreconciled' in invoice, false)
    assert.equal(invoice.shippingTaxType, 'OUTPUT2')
    assert.equal(invoice.orderTotal, 1405.39)
    assert.equal(invoice.orderTotalRequired, true)
  })
})
