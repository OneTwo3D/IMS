import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Prisma, SalesOrderStatus } from '@/app/generated/prisma/client'
import {
  getApAgingReport,
  getArAgingReport,
  getCurrencySummaryReport,
  getFxGainLossReport,
  getVatReport,
  type FinanceAnalyticsClient,
} from '@/lib/domain/finance/finance-period-analytics'
import { SourceScanTooLargeError } from '@/lib/security/source-scan-error'

function decimal(value: string | number): Prisma.Decimal {
  return new Prisma.Decimal(value)
}

function unusedClient(): FinanceAnalyticsClient {
  const unused = { findMany: async () => [] }
  return {
    salesOrder: unused,
    salesOrderLine: unused,
    payment: unused,
    purchaseInvoice: unused,
    fxRate: unused,
  }
}

const settings = async () => ({
  accountsReceivableAccount: '110',
  accountsPayableAccount: '210',
  realisedFxGainLossAccount: '610',
})

/** A salesOrder stand-in that pages by id, as the database does. */
function pagedOrders(orders: Array<{ id: string }>): FinanceAnalyticsClient['salesOrder'] {
  return {
    findMany: async (args?: unknown) => {
      const { take, where } = args as { take: number; where: { AND?: Array<{ id?: { gt?: string } }> } }
      const after = where.AND?.find((c) => c.id?.gt)?.id?.gt
      const from = after ? orders.findIndex((o) => o.id === after) + 1 : 0
      return orders.slice(from, from + take)
    },
  }
}

function agingOrder(id: string, paid: string) {
  const invoicedAt = new Date('2026-05-01T00:00:00.000Z')
  return {
    id, customerId: 'customer-1', customerName: 'Customer A', customerEmail: 'a@example.com', createdAt: invoicedAt, invoicedAt,
    paymentDueAt: null, paidAt: null, totalBase: decimal('100'),
    payments: [{ amount: decimal(paid), paidAt: new Date('2026-05-02T00:00:00.000Z'), refundId: null }],
  }
}

function arAging(orders: Array<{ id: string }>, arScan: { rowLimit: number; pageSize: number }) {
  return getArAgingReport({}, {
    deps: { client: { ...unusedClient(), salesOrder: pagedOrders(orders) }, now: () => new Date('2026-06-30T00:00:00.000Z'), baseCurrency: async () => 'GBP', arScan },
  })
}

test('AR aging row limit counts only orders still owing, so settled history does not refuse the report', async () => {
  const settled = Array.from({ length: 7 }, (_, index) => agingOrder(`a-settled-${index}`, '100'))
  const orders = [...settled, agingOrder('b-owing', '40'), agingOrder('c-credit', '130'), agingOrder('d-owing', '0')]

  const report = await arAging(orders, { rowLimit: 2, pageSize: 3 })

  assert.equal(report.totals.outstandingBase, '160')
  assert.equal(report.totals.creditBalanceBase, '30')
  assert.equal(report.rows[0]?.documentCount, 2)
})

test('AR aging report throws a typed source-scan error when the orders still owing pass the row limit', async () => {
  await assert.rejects(
    arAging([agingOrder('so-1', '0'), agingOrder('so-2', '0'), agingOrder('so-3', '0')], { rowLimit: 2, pageSize: 2 }),
    (error: unknown) => error instanceof SourceScanTooLargeError && /AR aging source rows exceed 2;/.test(error.message),
  )
})

test('VAT report subtracts tax from taxable base for tax-inclusive orders', async () => {
  const client: FinanceAnalyticsClient = {
    ...unusedClient(),
    salesOrderLine: {
      findMany: async () => [
        {
          taxRateId: 'tax-20',
          taxForeign: decimal('20'),
          taxBase: decimal('20'),
          totalBase: decimal('120'),
          order: { shippingAddress: { country: 'gb' }, pricesIncludeVat: true },
          taxRate: { name: 'UK Standard', rate: decimal('0.2'), accountingTaxType: 'OUTPUT2', countryCode: 'GB' },
        },
      ],
    },
  }

  const report = await getVatReport(
    { dateFrom: '2026-06-01', dateTo: '2026-06-30' },
    { deps: { client, now: () => new Date('2026-06-30T00:00:00.000Z') } },
  )

  assert.equal(report.rows[0]?.taxableBase, '100')
  assert.equal(report.rows[0]?.taxBase, '20')
  assert.equal(report.totals.taxableBase, '100')
  assert.equal(report.totals.taxBase, '20')
})

test('finance analytics formats base amounts with the configured base currency minor units', async () => {
  const client: FinanceAnalyticsClient = {
    ...unusedClient(),
    salesOrderLine: {
      findMany: async () => [
        {
          taxRateId: 'tax-0',
          taxForeign: decimal('0'),
          taxBase: decimal('0'),
          totalBase: decimal('100.5'),
          order: { shippingAddress: { country: 'JP' }, pricesIncludeVat: false },
          taxRate: { name: 'No VAT', rate: decimal('0'), accountingTaxType: 'NONE', countryCode: 'JP' },
        },
      ],
    },
  }

  const report = await getVatReport(
    { dateFrom: '2026-06-01', dateTo: '2026-06-30' },
    { deps: { client, now: () => new Date('2026-06-30T00:00:00.000Z'), baseCurrency: async () => 'JPY' } },
  )

  assert.equal(report.totals.taxableBase, '101')
})

test('VAT report keeps totalBase as taxable base for tax-exclusive orders', async () => {
  const client: FinanceAnalyticsClient = {
    ...unusedClient(),
    salesOrderLine: {
      findMany: async () => [
        {
          taxRateId: 'tax-20',
          taxForeign: decimal('10'),
          taxBase: decimal('10'),
          totalBase: decimal('50'),
          order: { shippingAddress: { country: 'GB' }, pricesIncludeVat: false },
          taxRate: { name: 'UK Standard', rate: decimal('0.2'), accountingTaxType: 'OUTPUT2', countryCode: 'GB' },
        },
      ],
    },
  }

  const report = await getVatReport(
    { dateFrom: '2026-06-01', dateTo: '2026-06-30' },
    { deps: { client, now: () => new Date('2026-06-30T00:00:00.000Z') } },
  )

  assert.equal(report.rows[0]?.taxableBase, '50')
  assert.equal(report.rows[0]?.taxBase, '10')
  assert.equal(report.totals.taxableBase, '50')
  assert.equal(report.totals.taxBase, '10')
})

test('VAT report includes purchase invoice input tax by prorating source PO line tax', async () => {
  const client: FinanceAnalyticsClient = {
    ...unusedClient(),
    salesOrderLine: { findMany: async () => [] },
    purchaseInvoice: {
      findMany: async () => [
        {
          invoiceDate: new Date('2026-06-15T00:00:00.000Z'),
          po: { supplier: { country: 'GB' } },
          lines: [{
            qtyBilled: decimal('2'),
            totalBase: decimal('100'),
            poLine: {
              qty: decimal('4'),
              taxRateId: 'tax-20',
              taxBase: decimal('40'),
              taxRate: { name: 'UK Standard', rate: decimal('0.2'), accountingTaxType: 'INPUT2', countryCode: 'GB' },
            },
          }],
        },
      ],
    },
  }

  const report = await getVatReport(
    { dateFrom: '2026-06-01', dateTo: '2026-06-30' },
    { deps: { client, now: () => new Date('2026-06-30T00:00:00.000Z') } },
  )

  assert.equal(report.rows[0]?.side, 'purchases')
  assert.equal(report.rows[0]?.taxableBase, '100')
  assert.equal(report.rows[0]?.taxBase, '20')
  assert.equal(report.totals.purchaseTaxBase, '20')
  assert.equal(report.totals.taxBase, '-20')
})

test('AR aging subtracts non-refund payments and uses configurable buckets', async () => {
  const client: FinanceAnalyticsClient = {
    ...unusedClient(),
    salesOrder: {
      findMany: async () => [{
        id: 'so-1',
        customerId: 'customer-1',
        customerName: 'Customer A',
        customerEmail: 'a@example.com',
        createdAt: new Date('2026-05-01T00:00:00.000Z'),
        invoicedAt: new Date('2026-05-01T00:00:00.000Z'),
        paymentDueAt: null,
        paidAt: null,
        totalBase: decimal('120'),
        payments: [
          { amount: decimal('20'), paidAt: new Date('2026-05-05T00:00:00.000Z'), refundId: null },
          { amount: decimal('50'), paidAt: new Date('2026-06-05T00:00:00.000Z'), refundId: null },
          { amount: decimal('-5'), paidAt: new Date('2026-05-06T00:00:00.000Z'), refundId: 'refund-1' },
        ],
        status: SalesOrderStatus.PROCESSING,
      }],
    },
  }

  const report = await getArAgingReport(
    { bucket1Days: 10, bucket2Days: 20, bucket3Days: 40 },
    { deps: { client, now: () => new Date('2026-06-01T00:00:00.000Z') } },
  )

  // As of 1 Jun: 120 - receipts (20 on 5 May, less 5 cash paid back out on 6 May = 15); the 5 Jun payment is after the cutoff.
  assert.equal(report.rows[0]?.bucket3, '105')
  assert.equal(report.rows[0]?.outstandingBase, '105')
  assert.equal(report.totals.outstandingBase, '105')
  assert.equal(report.totals.bucket1Days, '10')
})

test('AR aging uses paymentDueAt and separates customer credit balances', async () => {
  const client: FinanceAnalyticsClient = {
    ...unusedClient(),
    salesOrder: {
      findMany: async () => [
        {
          id: 'so-1',
          customerId: 'customer-1',
          customerName: 'Customer A',
          customerEmail: 'a@example.com',
          createdAt: new Date('2026-04-01T00:00:00.000Z'),
          invoicedAt: new Date('2026-04-01T00:00:00.000Z'),
          paymentDueAt: new Date('2026-05-25T00:00:00.000Z'),
          paidAt: null,
          totalBase: decimal('1000'),
          payments: [
            { amount: decimal('300'), paidAt: new Date('2026-05-15T00:00:00.000Z'), refundId: null },
            { amount: decimal('200'), paidAt: new Date('2026-05-20T00:00:00.000Z'), refundId: 'refund-1' },
          ],
          status: SalesOrderStatus.PROCESSING,
        },
        {
          id: 'so-credit',
          customerId: 'customer-1',
          customerName: 'Customer A',
          customerEmail: 'a@example.com',
          createdAt: new Date('2026-05-01T00:00:00.000Z'),
          invoicedAt: new Date('2026-05-01T00:00:00.000Z'),
          paymentDueAt: new Date('2026-05-01T00:00:00.000Z'),
          paidAt: null,
          totalBase: decimal('100'),
          payments: [{ amount: decimal('150'), paidAt: new Date('2026-05-02T00:00:00.000Z'), refundId: null }],
          status: SalesOrderStatus.PROCESSING,
        },
      ],
    },
  }

  const report = await getArAgingReport(
    { bucket1Days: 10, bucket2Days: 20, bucket3Days: 40, dateTo: '2026-06-01' },
    { deps: { client, now: () => new Date('2026-06-01T00:00:00.000Z') } },
  )

  // 1000 - receipts (300 paid, less 200 cash paid back out = 100) = 900: a cash refund-out puts money back on the receivable.
  assert.equal(report.rows[0]?.bucket1, '900')
  assert.equal(report.rows[0]?.outstandingBase, '900')
  assert.equal(
    decimal(report.rows[0]?.current ?? 0)
      .add(report.rows[0]?.bucket1 ?? 0)
      .add(report.rows[0]?.bucket2 ?? 0)
      .add(report.rows[0]?.bucket3 ?? 0)
      .add(report.rows[0]?.bucket4 ?? 0)
      .toString(),
    report.rows[0]?.outstandingBase,
  )
  assert.equal(report.totals.creditBalanceBase, '50')
})

test('AP aging reconciles unpaid supplier invoices into aging buckets', async () => {
  const client: FinanceAnalyticsClient = {
    ...unusedClient(),
    purchaseInvoice: {
      findMany: async () => [{
        id: 'pi-1',
        invoiceNumber: 'PI-1',
        invoiceDate: new Date('2026-05-01T00:00:00.000Z'),
        dueDate: new Date('2026-05-15T00:00:00.000Z'),
        paidAt: null,
        totalBase: decimal('75'),
        po: { supplierId: 'supplier-1', supplier: { name: 'Supplier A', email: 'supplier@example.com' } },
      }],
    },
  }

  const report = await getApAgingReport(
    { bucket1Days: 30, bucket2Days: 60, bucket3Days: 90 },
    { deps: { client, now: () => new Date('2026-06-01T00:00:00.000Z') } },
  )

  assert.equal(report.rows[0]?.bucket1, '75')
  assert.equal(report.rows[0]?.outstandingBase, '75')
  assert.equal(report.totals.outstandingBase, '75')
})

test('currency summary rolls up sales, purchases, AR and AP by document currency', async () => {
  const client: FinanceAnalyticsClient = {
    ...unusedClient(),
    salesOrder: {
      findMany: async () => [
        {
          id: 'so-usd',
          currency: 'USD',
          totalForeign: decimal('120'),
          totalBase: decimal('100'),
          paidAt: null,
          payments: [{ amount: decimal('20'), currency: 'USD', paidAt: new Date('2026-06-12T00:00:00.000Z'), refundId: null }],
        },
      ],
    },
    purchaseInvoice: {
      findMany: async () => [
        {
          id: 'pi-eur',
          paidAt: null,
          totalForeign: decimal('60'),
          totalBase: decimal('50'),
          po: { currency: 'EUR' },
        },
      ],
    },
  }

  const report = await getCurrencySummaryReport(
    { dateFrom: '2026-06-01', dateTo: '2026-06-30' },
    { deps: { client, now: () => new Date('2026-06-30T00:00:00.000Z') } },
  )

  const eur = report.rows.find((row) => row.currency === 'EUR')
  const usd = report.rows.find((row) => row.currency === 'USD')

  assert.equal(usd?.salesForeign, '120')
  assert.equal(usd?.salesBase, '100')
  assert.equal(usd?.arOutstandingForeign, '100')
  assert.equal(usd?.arOutstandingBase, '83.33')
  assert.equal(eur?.purchasesForeign, '60')
  assert.equal(eur?.purchasesBase, '50')
  assert.equal(eur?.apOutstandingForeign, '60')
  assert.equal(eur?.apOutstandingBase, '50')
  assert.equal(report.totals.salesBase, '100')
  assert.equal(report.totals.apOutstandingBase, '50')
})

test('FX gain/loss uses latest settlement rate and configured Xero accounts', async () => {
  const client: FinanceAnalyticsClient = {
    ...unusedClient(),
    payment: {
      findMany: async () => [{
        id: 'payment-1',
        amount: decimal('120'),
        currency: 'USD',
        paidAt: new Date('2026-06-10T00:00:00.000Z'),
        refundId: null,
        order: {
          id: 'so-1',
          orderNumber: 'SO-1',
          invoiceNumber: 'INV-1',
          currency: 'USD',
          fxRateToBase: decimal('1.2'),
          customerName: 'Customer A',
          customerEmail: null,
        },
      }],
    },
    fxRate: {
      findMany: async () => [
        { fromCurrency: 'GBP', toCurrency: 'USD', rate: decimal('1.5'), fetchedAt: new Date('2026-06-09T00:00:00.000Z') },
        { fromCurrency: 'GBP', toCurrency: 'USD', rate: decimal('1.1'), fetchedAt: new Date('2026-06-11T00:00:00.000Z') },
      ],
    },
  }

  const report = await getFxGainLossReport(
    { dateFrom: '2026-06-01', dateTo: '2026-06-30' },
    { deps: { client, now: () => new Date('2026-06-30T00:00:00.000Z'), accountingSettings: settings } },
  )

  assert.equal(report.rows[0]?.bookedBase, '100')
  assert.equal(report.rows[0]?.settlementId, 'payment-1')
  assert.equal(report.rows[0]?.settlementBase, '80')
  assert.equal(report.rows[0]?.gainLossBase, '-20')
  assert.equal(report.rows[0]?.fxGainLossAccount, '610')
  assert.equal(report.totals.lossesBase, '20')
})

test('FX gain/loss keeps partial receivable payments as separate settlement rows', async () => {
  const client: FinanceAnalyticsClient = {
    ...unusedClient(),
    payment: {
      findMany: async () => [
        {
          id: 'payment-1',
          amount: decimal('120'),
          currency: 'USD',
          paidAt: new Date('2026-01-10T00:00:00.000Z'),
          refundId: null,
          order: {
            id: 'so-1',
            orderNumber: 'SO-1',
            invoiceNumber: 'INV-1',
            currency: 'USD',
            fxRateToBase: decimal('1.2'),
            customerName: 'Customer A',
            customerEmail: null,
          },
        },
        {
          id: 'payment-2',
          amount: decimal('120'),
          currency: 'USD',
          paidAt: new Date('2026-02-10T00:00:00.000Z'),
          refundId: null,
          order: {
            id: 'so-1',
            orderNumber: 'SO-1',
            invoiceNumber: 'INV-1',
            currency: 'USD',
            fxRateToBase: decimal('1.2'),
            customerName: 'Customer A',
            customerEmail: null,
          },
        },
      ],
    },
    fxRate: {
      findMany: async () => [
        { fromCurrency: 'GBP', toCurrency: 'USD', rate: decimal('1.1'), fetchedAt: new Date('2026-01-09T00:00:00.000Z') },
        { fromCurrency: 'GBP', toCurrency: 'USD', rate: decimal('1.5'), fetchedAt: new Date('2026-02-09T00:00:00.000Z') },
      ],
    },
  }

  const report = await getFxGainLossReport(
    { dateFrom: '2026-01-01', dateTo: '2026-02-28' },
    { deps: { client, now: () => new Date('2026-02-28T00:00:00.000Z'), accountingSettings: settings } },
  )

  assert.deepEqual(report.rows.map((row) => row.settlementId), ['payment-1', 'payment-2'])
  assert.deepEqual(report.rows.map((row) => row.settlementRateToBase), ['1.1', '1.5'])
  assert.match(report.notices.join(' '), /one row per Payment\.id/)
})

test('VAT report groups same rate across reporting categories into separate rows', async () => {
  const client: FinanceAnalyticsClient = {
    ...unusedClient(),
    salesOrderLine: {
      findMany: async () => [
        {
          taxRateId: 'tax-uk-domestic',
          taxForeign: decimal('20'),
          taxBase: decimal('20'),
          totalBase: decimal('100'),
          order: { shippingAddress: { country: 'GB' }, pricesIncludeVat: false },
          taxRate: { name: 'UK Standard', rate: decimal('0.2'), accountingTaxType: 'OUTPUT2', countryCode: 'GB', reportingCategory: 'DOMESTIC' },
        },
        {
          taxRateId: 'tax-eu-oss',
          taxForeign: decimal('20'),
          taxBase: decimal('20'),
          totalBase: decimal('100'),
          order: { shippingAddress: { country: 'DE' }, pricesIncludeVat: false },
          taxRate: { name: 'DE Standard via OSS', rate: decimal('0.2'), accountingTaxType: 'OUTPUT2', countryCode: 'DE', reportingCategory: 'OSS' },
        },
      ],
    },
  }

  const report = await getVatReport(
    { dateFrom: '2026-06-01', dateTo: '2026-06-30' },
    { deps: { client, now: () => new Date('2026-06-30T00:00:00.000Z') } },
  )

  assert.equal(report.rows.length, 2)
  const categories = report.rows.map((row) => row.reportingCategory).sort()
  assert.deepEqual(categories, ['DOMESTIC', 'OSS'])
  assert.equal(report.totals.salesTaxBase, '40')
})

test('VAT report filters rows by vatReportingCategory', async () => {
  const client: FinanceAnalyticsClient = {
    ...unusedClient(),
    salesOrderLine: {
      findMany: async (args: { where: { taxRate?: { reportingCategory?: { equals: string } } } }) => {
        const filter = args.where?.taxRate?.reportingCategory?.equals
        const all = [
          {
            taxRateId: 'tax-uk-domestic',
            taxForeign: decimal('20'),
            taxBase: decimal('20'),
            totalBase: decimal('100'),
            order: { shippingAddress: { country: 'GB' }, pricesIncludeVat: false },
            taxRate: { name: 'UK Standard', rate: decimal('0.2'), accountingTaxType: 'OUTPUT2', countryCode: 'GB', reportingCategory: 'DOMESTIC' },
          },
          {
            taxRateId: 'tax-eu-oss',
            taxForeign: decimal('20'),
            taxBase: decimal('20'),
            totalBase: decimal('100'),
            order: { shippingAddress: { country: 'DE' }, pricesIncludeVat: false },
            taxRate: { name: 'DE Standard via OSS', rate: decimal('0.2'), accountingTaxType: 'OUTPUT2', countryCode: 'DE', reportingCategory: 'OSS' },
          },
        ]
        return filter ? all.filter((line) => line.taxRate.reportingCategory === filter) : all
      },
    },
  }

  const report = await getVatReport(
    { dateFrom: '2026-06-01', dateTo: '2026-06-30', vatReportingCategory: 'OSS' },
    { deps: { client, now: () => new Date('2026-06-30T00:00:00.000Z') } },
  )

  assert.equal(report.rows.length, 1)
  assert.equal(report.rows[0]?.reportingCategory, 'OSS')
  assert.equal(report.totals.salesTaxBase, '20')
})

test('VAT report skips purchase invoice lines whose taxRate category does not match the filter', async () => {
  const client: FinanceAnalyticsClient = {
    ...unusedClient(),
    purchaseInvoice: {
      findMany: async () => [
        {
          invoiceDate: new Date('2026-06-15T00:00:00.000Z'),
          po: { supplier: { country: 'GB' } },
          lines: [
            {
              qtyBilled: decimal('1'),
              totalBase: decimal('50'),
              poLine: {
                qty: decimal('1'),
                taxRateId: 'tax-uk-domestic',
                taxBase: decimal('10'),
                taxRate: { name: 'UK Standard', rate: decimal('0.2'), accountingTaxType: 'INPUT2', countryCode: 'GB', reportingCategory: 'DOMESTIC' },
              },
            },
            {
              qtyBilled: decimal('1'),
              totalBase: decimal('50'),
              poLine: {
                qty: decimal('1'),
                taxRateId: 'tax-rc',
                taxBase: decimal('0'),
                taxRate: { name: 'Reverse charge', rate: decimal('0'), accountingTaxType: 'REVERSECHARGES', countryCode: 'GB', reportingCategory: 'REVERSE_CHARGE' },
              },
            },
          ],
        },
      ],
    },
  }

  const report = await getVatReport(
    { dateFrom: '2026-06-01', dateTo: '2026-06-30', vatReportingCategory: 'REVERSE_CHARGE' },
    { deps: { client, now: () => new Date('2026-06-30T00:00:00.000Z') } },
  )

  assert.equal(report.rows.length, 1)
  assert.equal(report.rows[0]?.reportingCategory, 'REVERSE_CHARGE')
  assert.equal(report.rows[0]?.taxBase, '0')
})

function fxGainLossClient(rates: Array<{ rate: string; at: string }>): FinanceAnalyticsClient {
  return {
    ...unusedClient(),
    payment: {
      findMany: async () => [{
        id: 'payment-1',
        amount: decimal('120'),
        currency: 'USD',
        paidAt: new Date('2026-06-10T00:00:00.000Z'),
        refundId: null,
        order: { id: 'so-1', orderNumber: 'SO-1', invoiceNumber: 'INV-1', currency: 'USD', fxRateToBase: decimal('1.2'), customerName: 'Customer A', customerEmail: null },
      }],
    },
    fxRate: {
      findMany: async () => rates.map((r) => ({ fromCurrency: 'GBP', toCurrency: 'USD', rate: decimal(r.rate), fetchedAt: new Date(r.at) })),
    },
  }
}
const fxOpts = (client: FinanceAnalyticsClient) => ({ deps: { client, now: () => new Date('2026-06-30T00:00:00.000Z'), accountingSettings: settings } })

const fxWindow = { dateFrom: '2026-06-01', dateTo: '2026-06-30' }

async function assertUnusableRateRow(rates: Array<{ rate: string; at: string }>, reason: RegExp) {
  const report = await getFxGainLossReport(fxWindow, fxOpts(fxGainLossClient(rates)))
  const row = report.rows[0]
  assert.equal(report.rows.length, 1, 'the report continues instead of aborting')
  assert.equal(row?.outcome, 'not_computable')
  assert.match(String(row?.notComputableReason), reason)
  assert.equal(row?.settlementRateToBase, '', 'no rate shown')
  assert.equal(row?.gainLossBase, '', 'no value computed at the booked rate or at 1')
  assert.equal(report.totals.unconvertedCount, '1')
}

test('FX gain/loss: two different rates at the latest instant list the row as not computable (ambiguous) and the report continues', async () => {
  await assertUnusableRateRow([{ rate: '1.5', at: '2026-06-09T00:00:00.000Z' }, { rate: '1.6', at: '2026-06-09T00:00:00.000Z' }], /Ambiguous GBP FX rate for USD/)
})

test('FX gain/loss: a stored zero rate lists the row as not computable with its reason (it used to abort the report)', async () => {
  await assertUnusableRateRow([{ rate: '0', at: '2026-06-09T00:00:00.000Z' }], /Invalid stored GBP FX rate for USD.*not a positive number/)
})

test('FX gain/loss: a stored negative rate lists the row as not computable with its reason', async () => {
  await assertUnusableRateRow([{ rate: '-1.5', at: '2026-06-09T00:00:00.000Z' }], /Invalid stored GBP FX rate for USD.*not a positive number/)
})

test('FX gain/loss: a non-finite stored rate lists the row as not computable with its reason', async () => {
  await assertUnusableRateRow([{ rate: 'Infinity', at: '2026-06-09T00:00:00.000Z' }], /not a positive number/)
})

test('FX gain/loss: an unusable rate on one currency does not blank the other rows or the totals', async () => {
  const base = fxGainLossClient([{ rate: '1.5', at: '2026-06-09T00:00:00.000Z' }])
  const rates = [
    { fromCurrency: 'GBP', toCurrency: 'USD', rate: decimal('1.5'), fetchedAt: new Date('2026-06-09T00:00:00.000Z') },
    { fromCurrency: 'GBP', toCurrency: 'CHF', rate: decimal('0'), fetchedAt: new Date('2026-06-09T00:00:00.000Z') },
  ]
  const client: FinanceAnalyticsClient = {
    ...base,
    fxRate: { findMany: async () => rates },
    payment: {
      findMany: async () => [
        { id: 'payment-1', amount: decimal('120'), currency: 'USD', paidAt: new Date('2026-06-10T00:00:00.000Z'), refundId: null, order: { id: 'so-1', orderNumber: 'SO-1', invoiceNumber: 'INV-1', currency: 'USD', fxRateToBase: decimal('1.2'), customerName: 'A', customerEmail: null } },
        { id: 'payment-2', amount: decimal('50'), currency: 'CHF', paidAt: new Date('2026-06-12T00:00:00.000Z'), refundId: null, order: { id: 'so-2', orderNumber: 'SO-2', invoiceNumber: 'INV-2', currency: 'CHF', fxRateToBase: decimal('1.1'), customerName: 'B', customerEmail: null } },
      ],
    },
  }
  const report = await getFxGainLossReport(fxWindow, fxOpts(client))
  assert.deepEqual(report.rows.map((r) => [r.settlementId, r.outcome]), [['payment-1', 'loss'], ['payment-2', 'not_computable']])
  assert.match(String(report.rows[1]?.notComputableReason), /not a positive number/)
  assert.equal(report.totals.lossesBase, '20')
  assert.equal(report.totals.unconvertedCount, '1')
})

test('FX gain/loss: a paid BILL with an unusable (zero) rate is also listed as not computable (the payable path)', async () => {
  const client: FinanceAnalyticsClient = {
    ...fxGainLossClient([]),
    fxRate: { findMany: async () => [{ fromCurrency: 'GBP', toCurrency: 'CHF', rate: decimal('0'), fetchedAt: new Date('2026-06-09T00:00:00.000Z') }] },
    payment: { findMany: async () => [] },
    purchaseInvoice: {
      findMany: async () => [{
        id: 'inv-1', invoiceNumber: 'BILL-1', paidAt: new Date('2026-06-10T00:00:00.000Z'), totalForeign: decimal('100'), totalBase: decimal('80'),
        fxRateToBase: decimal('1.25'), po: { reference: 'PO-1', currency: 'CHF', supplier: { name: 'Supplier' } },
      }],
    },
  } as unknown as FinanceAnalyticsClient
  const report = await getFxGainLossReport(fxWindow, fxOpts(client))
  assert.equal(report.rows[0]?.side, 'payable')
  assert.equal(report.rows[0]?.outcome, 'not_computable')
  assert.match(String(report.rows[0]?.notComputableReason), /not a positive number/)
})

test('FX gain/loss: an error that is not an FX-rate refusal still aborts the report (only MissingFxRateError becomes a row)', async () => {
  const poisoned = { fromCurrency: 'GBP', toCurrency: 'USD', fetchedAt: new Date('2026-06-09T00:00:00.000Z'), get rate(): never { throw new Error('rate store exploded') } }
  const client: FinanceAnalyticsClient = { ...fxGainLossClient([]), fxRate: { findMany: async () => [poisoned] as never } }
  await assert.rejects(getFxGainLossReport(fxWindow, fxOpts(client)), /rate store exploded/)
})

test('FX gain/loss: no stored rate on or before the payment lists the item as NOT COMPUTABLE with the reason, never at the booked rate or 1', async () => {
  const client = fxGainLossClient([{ rate: '1.1', at: '2026-06-11T00:00:00.000Z' }]) // after paidAt
  const report = await getFxGainLossReport({ dateFrom: '2026-06-01', dateTo: '2026-06-30' }, fxOpts(client))
  const row = report.rows[0]
  assert.equal(row?.outcome, 'not_computable')
  assert.match(String(row?.notComputableReason), /Missing GBP FX rate for USD/)
  assert.match(String(row?.notComputableReason), /Settings -> Currencies/)
  assert.equal(row?.settlementRateToBase, '', 'no rate shown')
  assert.equal(row?.settlementBase, '')
  assert.equal(row?.gainLossBase, '', 'no value computed at the booked rate or at 1')
  assert.equal(row?.bookedRateToBase, '1.2', 'the booked rate is shown as a fact about the document, not used')
  assert.equal(report.totals.unconvertedCount, '1')
  assert.equal(report.totals.rowCount, '1')
  assert.equal(report.totals.gainLossBase, '0', 'the unconverted row adds nothing to the totals')
  assert.equal(report.totals.lossesBase, '0')
})

test('FX gain/loss: computable and not-computable rows sit side by side and only the computable one is totalled', async () => {
  const base = fxGainLossClient([{ rate: '1.5', at: '2026-06-09T00:00:00.000Z' }])
  const client: FinanceAnalyticsClient = {
    ...base,
    payment: {
      findMany: async () => [
        { id: 'payment-1', amount: decimal('120'), currency: 'USD', paidAt: new Date('2026-06-10T00:00:00.000Z'), refundId: null, order: { id: 'so-1', orderNumber: 'SO-1', invoiceNumber: 'INV-1', currency: 'USD', fxRateToBase: decimal('1.2'), customerName: 'A', customerEmail: null } },
        { id: 'payment-2', amount: decimal('50'), currency: 'CHF', paidAt: new Date('2026-06-12T00:00:00.000Z'), refundId: null, order: { id: 'so-2', orderNumber: 'SO-2', invoiceNumber: 'INV-2', currency: 'CHF', fxRateToBase: decimal('1.1'), customerName: 'B', customerEmail: null } },
      ],
    },
  }
  const report = await getFxGainLossReport({ dateFrom: '2026-06-01', dateTo: '2026-06-30' }, fxOpts(client))
  assert.deepEqual(report.rows.map((r) => [r.settlementId, r.outcome]), [['payment-1', 'loss'], ['payment-2', 'not_computable']])
  assert.equal(report.totals.lossesBase, '20')
  assert.equal(report.totals.unconvertedCount, '1')
  assert.equal(report.totals.rowCount, '2')
})

test('FX gain/loss: a rated foreign settlement is computed from the table and counts no unconverted rows', async () => {
  const client = fxGainLossClient([{ rate: '1.5', at: '2026-06-09T00:00:00.000Z' }])
  const report = await getFxGainLossReport({ dateFrom: '2026-06-01', dateTo: '2026-06-30' }, fxOpts(client))
  assert.equal(report.rows[0]?.outcome, 'loss')
  assert.equal(report.totals.unconvertedCount, '0')
})

test('FX gain/loss: a paid BILL with no rate is also listed as not computable (the payable path)', async () => {
  const client: FinanceAnalyticsClient = {
    ...fxGainLossClient([]),
    payment: { findMany: async () => [] },
    purchaseInvoice: {
      findMany: async () => [{
        id: 'inv-1', invoiceNumber: 'BILL-1', paidAt: new Date('2026-06-10T00:00:00.000Z'), totalForeign: decimal('100'), totalBase: decimal('80'),
        fxRateToBase: decimal('1.25'), po: { reference: 'PO-1', currency: 'CHF', supplier: { name: 'Supplier' } },
      }],
    },
  } as unknown as FinanceAnalyticsClient
  const report = await getFxGainLossReport({ dateFrom: '2026-06-01', dateTo: '2026-06-30' }, fxOpts(client))
  assert.equal(report.rows[0]?.side, 'payable')
  assert.equal(report.rows[0]?.outcome, 'not_computable')
  assert.equal(report.rows[0]?.gainLossBase, '')
  assert.equal(report.totals.unconvertedCount, '1')
})

test('[q0x56.16] FX gain/loss: a date-only (midnight) paidAt reads a rate fetched at 09:00 that day, as the payment did', async () => {
  const client = fxGainLossClient([{ rate: '1.5', at: '2026-06-09T00:00:00.000Z' }, { rate: '1.6', at: '2026-06-10T09:00:00.000Z' }])
  const report = await getFxGainLossReport({ dateFrom: '2026-06-01', dateTo: '2026-06-30' }, fxOpts(client))
  assert.equal(report.rows[0]?.settlementRateToBase, '1.6')
})

test('[q0x56.16] FX gain/loss: a real timestamp stays an instant (the 09:00 rate is invisible to an 08:00 payment)', async () => {
  const client: FinanceAnalyticsClient = {
    ...fxGainLossClient([{ rate: '1.5', at: '2026-06-09T00:00:00.000Z' }, { rate: '1.6', at: '2026-06-10T09:00:00.000Z' }]),
    payment: {
      findMany: async () => [{ id: 'payment-1', amount: decimal('120'), currency: 'USD', paidAt: new Date('2026-06-10T08:00:00.000Z'), refundId: null, order: { id: 'so-1', orderNumber: 'SO-1', invoiceNumber: 'INV-1', currency: 'USD', fxRateToBase: decimal('1.2'), customerName: 'A', customerEmail: null } }],
    },
  }
  const report = await getFxGainLossReport({ dateFrom: '2026-06-01', dateTo: '2026-06-30' }, fxOpts(client))
  assert.equal(report.rows[0]?.settlementRateToBase, '1.5')
})

test('FX gain/loss: a payment at an EXPLICIT 00:00:00Z instant reads the midnight rate (as its journal did), a date-only one reads the end of day', async () => {
  const rates = [{ rate: '1.5', at: '2026-06-09T00:00:00.000Z' }, { rate: '1.6', at: '2026-06-10T09:00:00.000Z' }]
  const midnight = new Date('2026-06-10T00:00:00.000Z')
  const row = (extra: Record<string, unknown>) => ({ id: 'payment-1', amount: decimal('120'), currency: 'USD', paidAt: midnight, ...extra, refundId: null, order: { id: 'so-1', orderNumber: 'SO-1', invoiceNumber: 'INV-1', currency: 'USD', fxRateToBase: decimal('1.2'), customerName: 'A', customerEmail: null } })
  const selects: Array<Record<string, unknown>> = []
  const clientWith = (extra: Record<string, unknown>): FinanceAnalyticsClient => ({ ...fxGainLossClient(rates), payment: { findMany: async (args: { select: Record<string, unknown> }) => { selects.push(args.select); return [row(extra)] } } })
  const explicit = await getFxGainLossReport(fxWindow, fxOpts(clientWith({ paidAtExplicitInstant: midnight })))
  assert.equal(explicit.rows[0]?.settlementRateToBase, '1.5', 'explicit midnight instant: the 09:00 rate is not yet visible')
  const dateOnly = await getFxGainLossReport(fxWindow, fxOpts(clientWith({ paidAtExplicitInstant: null })))
  assert.equal(dateOnly.rows[0]?.settlementRateToBase, '1.6', 'date-only: the end of the business day')
  const unknown = await getFxGainLossReport(fxWindow, fxOpts(clientWith({})))
  assert.equal(unknown.rows[0]?.settlementRateToBase, '1.6', 'no provenance (older row): today\'s reading')
  const stale = await getFxGainLossReport(fxWindow, fxOpts(clientWith({ paidAtExplicitInstant: new Date('2026-06-09T00:00:00.000Z') })))
  assert.equal(stale.rows[0]?.settlementRateToBase, '1.6', 'provenance of another instant is not evidence')
  assert.ok(selects.length > 0 && selects.every((sel) => sel.paidAtExplicitInstant === true), 'the report reads the provenance column')
})

test('FX gain/loss: a bill paid at an EXPLICIT 00:00:00Z instant reads the midnight rate', async () => {
  const rates = [{ rate: '1.5', at: '2026-06-09T00:00:00.000Z' }, { rate: '1.6', at: '2026-06-10T09:00:00.000Z' }]
  const midnight = new Date('2026-06-10T00:00:00.000Z')
  const bill = (extra: Record<string, unknown>) => ({
    id: 'inv-1', invoiceNumber: 'BILL-1', paidAt: midnight, ...extra, totalForeign: decimal('100'), totalBase: decimal('80'), fxRateToBase: decimal('1.25'), po: { reference: 'PO-1', currency: 'USD', supplier: { name: 'S' } },
  })
  const billSelects: Array<Record<string, unknown>> = []
  const clientWith = (extra: Record<string, unknown>): FinanceAnalyticsClient => ({
    ...fxGainLossClient(rates), payment: { findMany: async () => [] }, purchaseInvoice: { findMany: async (args: { select: Record<string, unknown> }) => { billSelects.push(args.select); return [bill(extra)] } },
  } as FinanceAnalyticsClient)
  assert.equal((await getFxGainLossReport(fxWindow, fxOpts(clientWith({ paidAtExplicitInstant: midnight })))).rows[0]?.settlementRateToBase, '1.5')
  assert.equal((await getFxGainLossReport(fxWindow, fxOpts(clientWith({ paidAtExplicitInstant: null })))).rows[0]?.settlementRateToBase, '1.6')
  assert.ok(billSelects.length > 0 && billSelects.every((sel) => sel.paidAtExplicitInstant === true), 'the report reads the provenance column')
})

test('VAT report does not filter out archived orders (o3d-hqvrp.325)', async () => {
  let where: unknown
  const client: FinanceAnalyticsClient = {
    ...unusedClient(),
    salesOrderLine: { findMany: async (args: { where?: unknown }) => { where = args.where; return [] } },
  }

  const report = await getVatReport(
    { dateFrom: '2026-06-01', dateTo: '2026-06-30' },
    { deps: { client, now: () => new Date('2026-06-30T00:00:00.000Z') } },
  )

  const order = (where as { order: Record<string, unknown> }).order
  assert.equal('archived' in order, false, 'archiving must not remove an invoiced order from the statutory VAT figure')
  assert.equal(order.status !== undefined, true, 'cancelled orders stay excluded')
  assert.doesNotMatch(report.notices.join(' '), /archived sales orders are excluded|Cancelled and archived/)
})

test('AR aging keeps an indeterminate zero-balance order as an uncertain row and counts it in the notice (o3d-hqvrp.326)', async () => {
  const order = (id: string, refunds: unknown[]) => ({
    id, customerId: 'c1', customerName: 'Acme', customerEmail: null,
    createdAt: new Date('2026-05-01T00:00:00Z'), invoicedAt: new Date('2026-05-01T00:00:00Z'), paymentDueAt: null, paidAt: null,
    paymentRemovals: [], totalBase: decimal('100'), totalForeign: null, currency: 'GBP',
    payments: [{ amount: decimal('100'), currency: 'GBP', paidAt: new Date('2026-05-02T00:00:00Z'), refundId: null, settlementRateToBase: null }],
    refunds,
  })
  const client: FinanceAnalyticsClient = {
    ...unusedClient(),
    // £100 invoice, £100 receipt, plus an unplaceable credit valued at 0: balance 0 but indeterminate.
    salesOrder: { findMany: async () => [order('so-u', [{ totalBase: decimal('-5'), totalsBasis: null, lines: [], refundedAt: new Date('2026-05-10T00:00:00Z') }]), order('so-s', [])] },
  }

  const report = await getArAgingReport({ dateTo: '2026-06-30' }, { deps: { client, now: () => new Date('2026-06-30T00:00:00.000Z') } })

  assert.equal(report.rows.length, 1)
  assert.equal(report.rows[0].documentCount, 1, 'only the uncertain order is listed; the exactly settled one is not')
  assert.equal(report.rows[0].uncertainDocumentCount, 1)
  assert.equal(report.rows[0].outstandingBase, '0')
  assert.ok(report.notices.some((n) => /1 order nets to a zero balance only because a credit could not be placed/.test(n)), report.notices.join('\n'))
})

// o3d-hqvrp.399 (review): a reverse-charge bill is stored GROSS (net 100 + 20 self-accounted VAT = 120) but what is owed, and what markBillPaid registers, is the NET payable (100).
const reverseChargeLines = [{ totalForeign: decimal('100'), taxRateValue: decimal('0.2'), taxReverseCharge: true }]

test('AP aging counts a reverse-charge bill at its NET payable, not the stored gross (o3d-hqvrp.399)', async () => {
  const client: FinanceAnalyticsClient = {
    ...unusedClient(),
    purchaseInvoice: {
      findMany: async (args: { select: Record<string, unknown> }) => {
        assert.ok(args.select.lines, 'the reverse-charge lines are read')
        return [{
          id: 'pi-rc', invoiceNumber: 'PI-RC', invoiceDate: new Date('2026-05-01T00:00:00.000Z'), dueDate: new Date('2026-05-15T00:00:00.000Z'), paidAt: null,
          totalForeign: decimal('120'), totalBase: decimal('120'), lines: reverseChargeLines,
          po: { supplierId: 'supplier-1', currency: 'GBP', supplier: { name: 'Supplier A', email: null } },
        }]
      },
    },
  }

  const report = await getApAgingReport({ bucket1Days: 30, bucket2Days: 60, bucket3Days: 90 }, { deps: { client, now: () => new Date('2026-06-01T00:00:00.000Z') } })

  assert.equal(report.rows[0]?.outstandingBase, '100')
  assert.equal(report.totals.outstandingBase, '100')
})

test('FX gain/loss measures a paid reverse-charge bill on its NET payable, the figure the payment journal posts (o3d-hqvrp.399)', async () => {
  const rates = [{ rate: '1.5', at: '2026-06-09T00:00:00.000Z' }]
  const bill = {
    id: 'inv-rc', invoiceNumber: 'BILL-RC', paidAt: new Date('2026-06-10T00:00:00.000Z'), totalForeign: decimal('120'), totalBase: decimal('96'), fxRateToBase: decimal('1.25'),
    lines: reverseChargeLines, po: { reference: 'PO-1', currency: 'USD', supplier: { name: 'S' } },
  }
  const client = { ...fxGainLossClient(rates), payment: { findMany: async () => [] }, purchaseInvoice: { findMany: async () => [bill] } } as FinanceAnalyticsClient

  const report = await getFxGainLossReport(fxWindow, fxOpts(client))

  assert.equal(report.rows[0]?.amountForeign, '100', 'the net payable, not the 120 gross')
  assert.equal(report.rows[0]?.bookedBase, '80', 'the stored base total prorated by the payable share: 96 x 100 / 120')
})

test('FX gain/loss rows carry the LONDON day of paidAt beside the UTC instant (23:30Z on 31 July is 1 August)', async () => {
  const client: FinanceAnalyticsClient = {
    ...unusedClient(),
    payment: {
      findMany: async () => [{
        id: 'payment-late', amount: decimal('120'), currency: 'USD', paidAt: new Date('2026-07-31T23:30:00.000Z'), refundId: null,
        order: { id: 'so-1', orderNumber: 'SO-1', invoiceNumber: 'INV-1', currency: 'USD', fxRateToBase: decimal('1.2'), customerName: 'Customer A', customerEmail: null },
      }],
    },
    fxRate: { findMany: async () => [{ fromCurrency: 'GBP', toCurrency: 'USD', rate: decimal('1.1'), fetchedAt: new Date('2026-07-31T00:00:00.000Z') }] },
  }
  const report = await getFxGainLossReport(
    { dateFrom: '2026-08-01', dateTo: '2026-08-31' },
    { deps: { client, now: () => new Date('2026-11-20T12:00:00.000Z'), accountingSettings: settings } },
  )
  assert.equal(report.rows[0]?.paidAt, '2026-07-31T23:30:00.000Z')
  assert.equal(report.rows[0]?.paidDate, '2026-08-01')
})
