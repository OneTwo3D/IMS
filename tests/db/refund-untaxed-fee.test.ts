import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

import { INTEGRATION_PLUGIN_SETTING_KEYS } from '@/lib/integration-plugin-keys'

/**
 * A REFUND OF A FEE THE INVOICE POSTED AS NO VAT (a duty or handling fee: no tax rate, no tax), through the real `createRefund` against a real database. No Xero
 * call is made. The invoice each order was posted with is a seeded sync row, as the poster leaves it. GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/refund-untaxed-fee.test.ts would have been skipped')
}
process.env.SETTINGS_ENCRYPTION_KEY ||= 'a'.repeat(64)

mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
mock.module('@/lib/shopping', { namedExports: { enqueueStockSync: async () => {} } })

const SETTINGS: Array<[string, string]> = [
  [INTEGRATION_PLUGIN_SETTING_KEYS.xero, 'true'], ['xero_sync_enabled', 'true'], ['xero_sync_credit_note', 'draft'], ['xero_sync_sales_invoice', 'draft'],
  ['xero_sales_account', '200'], ['xero_shipping_account', '260'], ['xero_discount_account', '270'], ['xero_eu_vat_ioss_account', '820'], ['xero_eu_vat_ddp_account', '821'],
  ['xero_eu_fee_account', '232'], ['xero_rounding_difference_account', '860'],
]

type Shape = {
  /** A DDP order under the EU scheme, or an ordinary taxed one. */
  regime: 'DDP' | 'none'
  link?: 'imported'
  /** The fee line: marked as the import marks it, or only rate-less and untaxed. */
  marked?: boolean
  /** What the posted invoice carried the fee line on; null: no posted invoice at all. */
  feePosted?: 'no-vat' | 'taxed' | null
}

test('a refund of a fee the invoice posted as No VAT', { skip }, async (t) => {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  const { Prisma } = await import('@/app/generated/prisma/client')
  const { createRefund, retryRefundAccounting } = await import('@/app/actions/sales')
  const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
  const { replaceXeroTaxRateList } = await import('@/lib/connectors/xero/tax-rate-store')
  const { TAX_RATE_DRIFT_LAST_CHECKED_SETTING } = await import('@/lib/connectors/xero/tax-rate-drift-sweeper')
  const { getBaseCurrencyCode } = await import('@/lib/base-currency')
  const currency = await getBaseCurrencyCode()

  const before = await db.setting.findMany({ where: { key: { in: [...SETTINGS.map(([key]) => key), TAX_RATE_DRIFT_LAST_CHECKED_SETTING] } } })
  for (const [key, value] of SETTINGS) await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  const now = new Date()
  await db.accountingToken.deleteMany({ where: { connector: 'xero' } })
  await db.accountingToken.create({ data: { connector: 'xero', accessToken: 'test', expiresAt: new Date(now.getTime() + 3_600_000), tenantId: 'tenant-fee-refund-test' } })
  await db.$transaction(async (tx) => {
    await replaceXeroTaxRateList(tx, {
      tenantId: 'tenant-fee-refund-test', fetchedAt: now,
      rows: [{ taxType: 'TAX131', name: 'TAX131', status: 'ACTIVE' as const, reportTaxType: null, effectiveRate: '0.000000', displayTaxRate: '0.000000', components: [], canApply: { assets: false, equity: false, expenses: false, liabilities: false, revenue: true } }],
    })
    await tx.setting.upsert({ where: { key: TAX_RATE_DRIFT_LAST_CHECKED_SETTING }, create: { key: TAX_RATE_DRIFT_LAST_CHECKED_SETTING, value: now.toISOString() }, update: { value: now.toISOString() } })
  })
  const suffix = randomUUID().slice(0, 8)
  const rate = await db.taxRate.create({
    data: { name: `FEE VAT ${suffix}`, rate: new Prisma.Decimal('0.19'), usedFor: 'SALES', accountingTaxType: `FEE_CHARGED_${suffix}`, countryCode: 'DE', taxCategory: 'STANDARD', active: true, reportingCategory: 'IOSS', schemePostingTaxType: 'TAX131' },
  })
  const product = await db.product.create({ data: { sku: `FEE-${suffix}`, name: `FEE-${suffix}`, type: 'SIMPLE' } })
  const orders: string[] = []
  t.after(async () => {
    const refunds = (await db.salesOrderRefund.findMany({ where: { orderId: { in: orders } }, select: { id: true } })).map((r) => r.id)
    await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: [...orders, ...refunds] } } })
    await db.accountingEvent.deleteMany({ where: { sourceEntityId: { in: refunds } } })
    await db.salesOrderRefundLine.deleteMany({ where: { refundId: { in: refunds } } })
    await db.salesOrderRefund.deleteMany({ where: { id: { in: refunds } } })
    await db.shoppingOrderLink.deleteMany({ where: { orderId: { in: orders } } })
    await db.activityLog.deleteMany({ where: { entityId: { in: orders } } })
    await db.salesOrderLine.deleteMany({ where: { orderId: { in: orders } } })
    await db.salesOrder.deleteMany({ where: { id: { in: orders } } })
    await db.product.delete({ where: { id: product.id } })
    await db.taxRate.delete({ where: { id: rate.id } })
    await db.xeroTaxRateList.deleteMany({ where: { connector: 'xero' } })
    await db.xeroTaxRate.deleteMany({ where: { connector: 'xero' } })
    await db.accountingToken.deleteMany({ where: { connector: 'xero', tenantId: 'tenant-fee-refund-test' } })
    for (const [key] of [...SETTINGS, [TAX_RATE_DRIFT_LAST_CHECKED_SETTING, '']]) {
      const was = before.find((row) => row.key === key)
      if (was) await db.setting.update({ where: { key: key! }, data: { value: was.value } })
      else await db.setting.deleteMany({ where: { key: key! } })
    }
  })

  /** Goods 200.00 (VAT 38.00), a duty fee 12.50 (no VAT), shipping 10.00 (VAT 1.90): 262.40 paid. */
  async function seed({ regime, link, marked = true, feePosted = 'no-vat' }: Shape) {
    const id = randomUUID().slice(0, 8)
    const money = (value: string) => new Prisma.Decimal(value)
    const line = (description: string, net: string, tax: string, more: object) => ({
      description, qty: money('1'), unitPriceForeign: money(net), unitPriceBase: money(net), totalForeign: money(net), totalBase: money(net), taxForeign: money(tax), taxBase: money(tax), ...more,
    })
    const invoiceId = feePosted === null ? null : `inv-fee-${id}`
    const order = await db.salesOrder.create({
      data: {
        orderNumber: `FEE-${id}`, status: 'SHIPPED', currency, fxRateToBase: money('1'), pricesIncludeVat: false, taxRateName: rate.name, taxRatePercent: money('0.19'),
        subtotalForeign: money('212.5'), subtotalBase: money('212.5'), taxForeign: money('39.9'), taxBase: money('39.9'), totalForeign: money('262.4'), totalBase: money('262.4'), shippingForeign: money('10'), shippingBase: money('10'),
        accountingInvoiceId: invoiceId, accountingInvoiceConnector: invoiceId ? 'xero' : null,
        euVatRegimeStampedAt: new Date(),
        ...(regime === 'DDP'
          ? { euVatRegime: 'DDP' as const, euVatLineAccount: '821', euVatRegimeBasis: { version: 1, outcome: 'SCHEME', scheme: { imsRateIds: [rate.id], schemePostingTaxType: 'TAX131' }, warnings: [] } }
          : { euVatRegimeBasis: { version: 1, outcome: 'SKIP', skipReason: 'no_scheme_vat', warnings: [] } }),
        lines: { create: [line('Widget', '200', '38', { taxRateId: rate.id }), line('Duty fee', '12.5', '0', marked ? { wclcFeeKind: 'duty_fee' } : {})] },
      },
      select: { id: true, lines: { select: { id: true, description: true } } },
    })
    orders.push(order.id)
    if (link === 'imported') await db.shoppingOrderLink.create({ data: { orderId: order.id, connector: 'woocommerce', externalOrderId: `fee-${id}` } })
    if (invoiceId) {
      const goodsType = regime === 'DDP' ? 'TAX131' : rate.accountingTaxType!
      const posted = (description: string, unitAmount: number, accountCode: string, taxType: string, more: object = {}) => ({ description, quantity: 1, unitAmount, accountCode, taxType, ...more })
      await db.accountingSyncLog.create({
        data: {
          connector: 'xero', type: 'SALES_INVOICE', status: 'SYNCED', referenceType: 'SalesOrder', referenceId: order.id, externalTransactionId: invoiceId, attemptRevision: 1,
          payload: {
            currency, lineAmountsIncludeTax: false, shippingAmount: 10, shippingAccountCode: '260', shippingTaxType: goodsType, ...(regime === 'DDP' ? {} : { shippingTaxRateId: rate.id }),
            lines: [
              posted('Widget', 200, '200', goodsType, regime === 'DDP' ? {} : { taxRateId: rate.id }),
              feePosted === 'no-vat' ? posted('Duty fee', 12.5, '232', 'NONE', { noTaxKind: 'fee-no-tax' }) : posted('Duty fee', 12.5, '200', goodsType),
              ...(regime === 'DDP' ? [posted('DDP import VAT collected', 39.9, '821', 'NONE', { noTaxKind: 'eu-vat-recovery' })] : []),
            ],
            ...(regime === 'DDP' ? { _euVatTreatment: { applied: true, route: 'scheme', regime: 'DDP' } } : {}),
          },
        },
      })
    }
    const lineId = (description: string) => order.lines.find((l) => l.description === description)!.id
    return { id: order.id, goods: lineId('Widget'), fee: lineId('Duty fee') }
  }

  type Seeded = Awaited<ReturnType<typeof seed>>
  const sale = (lineId: string, description: string, net: number) => ({ lineId, productId: null, description, qty: 0, totalBase: net, totalForeign: net, lineKind: 'sale' as const })
  const parts = {
    goods: (o: Seeded) => sale(o.goods, 'Widget', 200),
    fee: (o: Seeded) => sale(o.fee, 'Duty fee', 12.5),
    shipping: () => ({ lineId: null, productId: null, description: 'Shipping', qty: 0, totalBase: 10, totalForeign: 10, lineKind: 'shipping' as const }),
  }
  const refund = (order: Seeded, lines: Parameters<typeof createRefund>[1]) => createRefund(order.id, lines, 'test', undefined, { internalBypassToken: INTERNAL_ACTION_BYPASS })
  type Line = { description: string; quantity: number; unitAmount: number; accountCode: string; taxType: string; noTaxKind?: string }
  async function creditNote(orderId: string) {
    const rows = await db.accountingSyncLog.findMany({ where: { type: 'CREDIT_NOTE', referenceId: { in: (await db.salesOrderRefund.findMany({ where: { orderId }, select: { id: true } })).map((r) => r.id) } }, orderBy: { createdAt: 'desc' } })
    assert.ok(rows[0], 'a credit note was queued')
    assert.deepEqual([rows[0].status, rows[0].errorMessage], ['PENDING', null])
    return (rows[0].payload as unknown as { lines: Line[] }).lines
  }
  /** What the ledger adds up: every line's net, and the VAT it computes from the code (0.19 on the charged code, none on the scheme type and on NONE). */
  const paidBack = (lines: Line[]) => lines.reduce((sum, l) => sum + l.unitAmount * l.quantity * (l.taxType === rate.accountingTaxType ? 1.19 : 1), 0).toFixed(2)
  const feeLines = (lines: Line[]) => lines.filter((l) => l.noTaxKind === 'fee-no-tax').map((l) => [l.accountCode, l.taxType, l.unitAmount])

  const cases: Array<[string, Shape]> = [
    ['an imported DDP order', { regime: 'DDP', link: 'imported' }],
    ['a DDP order made here', { regime: 'DDP' }],
    ['an imported domestic order with a marked fee', { regime: 'none', link: 'imported' }],
    ['a domestic order with a rate-less fee that is not marked', { regime: 'none', marked: false }],
  ]
  for (const [name, shape] of cases) {
    await t.test(`${name}: full refund, the fee alone, and the goods without it`, async () => {
      // Today's fee account is another one: the credit note takes the invoice's.
      await db.setting.update({ where: { key: 'xero_eu_fee_account' }, data: { value: '999' } })
      try {
        const full = await seed(shape)
        const result = await refund(full, [parts.goods(full), parts.fee(full), parts.shipping()])
        assert.ok(result.success, JSON.stringify(result))
        const lines = await creditNote(full.id)
        assert.deepEqual(feeLines(lines), [['232', 'NONE', 12.5]])
        assert.equal(paidBack(lines), '262.40')
        const stored = await db.salesOrderRefundLine.findFirstOrThrow({ where: { salesOrderLineId: full.fee }, select: { accountingTaxType: true, reverseCharge: true } })
        assert.deepEqual([stored.accountingTaxType, stored.reverseCharge], ['NONE', false])

        const alone = await seed(shape)
        const feeOnly = await refund(alone, [parts.fee(alone)])
        assert.ok(feeOnly.success, JSON.stringify(feeOnly))
        const only = await creditNote(alone.id)
        assert.deepEqual(feeLines(only), [['232', 'NONE', 12.5]])
        assert.equal(paidBack(only), '12.50')
        // And then the rest, which leaves nothing over.
        const rest = await refund(alone, [parts.goods(alone), parts.shipping()])
        assert.ok(rest.success, JSON.stringify(rest))
        const remainder = await creditNote(alone.id)
        assert.deepEqual(feeLines(remainder), [])
        assert.equal(paidBack(remainder), '249.90')

        const goods = await seed(shape)
        const without = await refund(goods, [parts.goods(goods)])
        assert.ok(without.success, JSON.stringify(without))
        const goodsOnly = await creditNote(goods.id)
        assert.deepEqual(feeLines(goodsOnly), [])
        assert.equal(paidBack(goodsOnly), '238.00')
      } finally {
        await db.setting.update({ where: { key: 'xero_eu_fee_account' }, data: { value: '232' } })
      }
    })
  }

  await t.test('the whole-order reversal of a chargeback reverses the fee as the invoice posted it', async () => {
    for (const regime of ['DDP', 'none'] as const) {
      const order = await seed({ regime })
      const result = await createRefund(order.id, [parts.goods(order), parts.fee(order), parts.shipping()], 'Payment reversed (chargeback)', undefined, { internalBypassToken: INTERNAL_ACTION_BYPASS, chargeback: true })
      assert.ok(result.success, `${regime}: ${JSON.stringify(result)}`)
      const lines = await creditNote(order.id)
      assert.deepEqual(feeLines(lines), [['232', 'NONE', 12.5]], regime)
      assert.equal(paidBack(lines), '262.40', regime)
    }
  })

  await t.test('a refund line kept on a tax code is not moved to the fee account', async () => {
    // A refund recorded before the fee was credited as posted keeps its own snapshot: its account and its code stay together. (An EU scheme order's credit note is built by its own treatment.)
    const order = await seed({ regime: 'none' })
    assert.ok((await refund(order, [parts.fee(order)])).success)
    const { id } = await db.salesOrderRefund.findFirstOrThrow({ where: { orderId: order.id }, select: { id: true } })
    await db.accountingSyncLog.deleteMany({ where: { referenceId: id } })
    await db.accountingEvent.deleteMany({ where: { sourceEntityId: id } })
    await db.salesOrderRefundLine.updateMany({ where: { refundId: id }, data: { accountingTaxType: rate.accountingTaxType } })
    await db.salesOrderRefund.update({ where: { id }, data: { accountingRetryRequired: true } })
    const retried = await retryRefundAccounting(id, { internalBypassToken: INTERNAL_ACTION_BYPASS })
    assert.ok(retried.success, JSON.stringify(retried))
    const [line] = await creditNote(order.id)
    assert.deepEqual([line!.accountCode, line!.taxType, line!.noTaxKind], ['200', rate.accountingTaxType, undefined])
  })

  await t.test('a rate-less line the invoice did not post as No VAT is refused as before', async () => {
    for (const [name, shape] of [['posted on a code', { regime: 'none', feePosted: 'taxed' }], ['no posted invoice', { regime: 'none', feePosted: null }]] as const) {
      const order = await seed(shape)
      const result = await refund(order, [parts.fee(order)])
      assert.equal(result.success, false, name)
      assert.match(result.error ?? '', /carries no VAT rate of its own/, name)
      assert.equal(await db.salesOrderRefund.count({ where: { orderId: order.id } }), 0)
    }
    // A line with a product and no rate is not a fee, whatever the invoice says.
    const order = await seed({ regime: 'none' })
    await db.salesOrderLine.update({ where: { id: order.fee }, data: { productId: product.id, wclcFeeKind: null } })
    const result = await refund(order, [{ ...parts.fee(order), productId: product.id }])
    assert.equal(result.success, false)
    assert.match(result.error ?? '', /carries no VAT rate of its own/)
  })
})
