import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * The AR aging scan leaves orders the database can prove settled unread. Whatever it leaves out, the report must be the one reading every
 * order gives. Dated in 1998 so no other test's orders are in range. Gated on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/ar-aging-settled-filter.test.ts would have been skipped.')
}

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db')
  const mod = await import('../../lib/domain/finance/finance-period-analytics')
  return { db, mod }
}

const at = new Date('1998-03-01T10:00:00.000Z')
const later = new Date('1998-09-01T10:00:00.000Z')
// Dates are London business days: 30 June 1998 ends at 23:00 UTC.
const lastInstant = new Date('1998-06-30T22:59:59.999Z')
const justAfter = new Date('1998-06-30T23:00:00.000Z')

test('[db] AR aging: leaving settled orders unread changes nothing in the report', { skip }, async (t) => {
  const { db, mod } = await load()
  const run = `ARF-${randomUUID().slice(0, 8)}`
  const ids: string[] = []
  t.after(async () => {
    await db.payment.deleteMany({ where: { orderId: { in: ids } } })
    await db.salesOrderRefund.deleteMany({ where: { orderId: { in: ids } } })
    await db.paymentRemovalReconciliation.deleteMany({ where: { orderId: { in: ids } } })
    await db.salesOrder.deleteMany({ where: { id: { in: ids } } })
  })

  type Pay = { amount: string; currency?: string; paidAt?: Date; creditNote?: boolean; rate?: string }
  type Spec = {
    currency?: string
    totalForeign?: string
    totalBase?: string
    paidAt?: Date | null
    invoicedAt?: Date | null
    payments?: Pay[]
    refund?: { total: string; basis: 'GROSS' | 'NET' | null; deleted?: boolean; refundedAt?: Date }
    removal?: { amount: string; at: Date }
    events?: Array<{ paidAt: Date | null; previousPaidAt: Date | null; effectiveAt: Date }>
  }
  /** `unread`: the database can prove it settled. Everything else must be read and judged. */
  const cases: Array<{ name: string; unread: boolean; spec: Spec }> = [
    { name: 'paid in full', unread: true, spec: { paidAt: at, payments: [{ amount: '100' }] } },
    { name: 'held as paid with no payment row', unread: true, spec: { paidAt: at } },
    { name: 'held as paid with a part payment row', unread: true, spec: { paidAt: at, payments: [{ amount: '30' }] } },
    { name: 'foreign order paid in its currency at a rate that does not divide', unread: true, spec: { currency: 'EUR', totalForeign: '119.99', totalBase: '103.4713', paidAt: at, payments: [{ amount: '40', currency: 'EUR' }, { amount: '79.99', currency: 'EUR' }] } },
    { name: 'paid at the last instant of the as-of date', unread: true, spec: { paidAt: lastInstant } },
    { name: 'paid history says paid', unread: true, spec: { paidAt: null, events: [{ paidAt: at, previousPaidAt: null, effectiveAt: at }] } },
    { name: 'cleared after the as-of date', unread: true, spec: { paidAt: null, events: [{ paidAt: at, previousPaidAt: null, effectiveAt: at }, { paidAt: null, previousPaidAt: at, effectiveAt: later }] } },
    { name: 'paid before the history began, changed only after the date', unread: true, spec: { paidAt: null, events: [{ paidAt: null, previousPaidAt: at, effectiveAt: later }] } },
    { name: 'paid without an invoice date', unread: true, spec: { invoicedAt: null, paidAt: at } },

    { name: 'unpaid', unread: false, spec: {} },
    { name: 'part paid', unread: false, spec: { payments: [{ amount: '40' }] } },
    { name: 'paid by payments but never marked paid', unread: false, spec: { payments: [{ amount: '100' }] } },
    { name: 'over-paid', unread: false, spec: { paidAt: at, payments: [{ amount: '130' }] } },
    { name: 'over-paid by two pence', unread: false, spec: { paidAt: at, payments: [{ amount: '100.02' }] } },
    { name: 'paid after the as-of date', unread: false, spec: { paidAt: justAfter, payments: [{ amount: '100', paidAt: justAfter }] } },
    { name: 'paid then cleared by the as-of date', unread: false, spec: { paidAt: at, events: [{ paidAt: at, previousPaidAt: null, effectiveAt: at }, { paidAt: null, previousPaidAt: at, effectiveAt: at }] } },
    { name: 'history says paid only after the date, column says before', unread: false, spec: { paidAt: at, events: [{ paidAt: later, previousPaidAt: null, effectiveAt: later }] } },
    { name: 'paid and credited', unread: false, spec: { paidAt: at, payments: [{ amount: '100' }], refund: { total: '25', basis: 'GROSS' } } },
    { name: 'paid with a credit that cannot be placed', unread: false, spec: { paidAt: at, refund: { total: '0', basis: null } } },
    { name: 'unpaid with a credit that cannot be placed', unread: false, spec: { refund: { total: '10', basis: null } } },
    { name: 'paid with a deleted credit', unread: true, spec: { paidAt: at, refund: { total: '25', basis: 'GROSS', deleted: true } } },
    { name: 'cash paid back out', unread: false, spec: { paidAt: at, payments: [{ amount: '100' }, { amount: '-15', creditNote: true }], refund: { total: '15', basis: 'GROSS', deleted: true } } },
    { name: 'paid in another currency', unread: false, spec: { paidAt: at, payments: [{ amount: '90', currency: 'EUR', rate: '1.2' }] } },
    { name: 'part of the payment removed from the ledger', unread: false, spec: { paidAt: at, payments: [{ amount: '100' }], removal: { amount: '35', at } } },
    { name: 'negative receipt', unread: false, spec: { paidAt: at, payments: [{ amount: '-5' }] } },
    { name: 'neither invoice date nor paid date', unread: false, spec: { invoicedAt: null, paidAt: null, events: [{ paidAt: at, previousPaidAt: null, effectiveAt: at }] } },
    { name: 'nothing to pay and not marked paid', unread: false, spec: { totalForeign: '0', totalBase: '0' } },
  ]

  const idOf = new Map<string, string>()
  for (const [index, { name, spec }] of cases.entries()) {
    const currency = spec.currency ?? 'GBP'
    const totalForeign = spec.totalForeign ?? '100'
    const totalBase = spec.totalBase ?? '100'
    const order = await db.salesOrder.create({
      data: {
        orderNumber: `${run}-${index}`, status: 'PROCESSING', accountingInvoiceId: `inv-${randomUUID()}`, customerName: `${run} ${name}`, currency, fxRateToBase: '1',
        subtotalForeign: totalForeign, totalForeign, subtotalBase: totalBase, taxBase: '0', totalBase,
        createdAt: at, invoicedAt: spec.invoicedAt === undefined ? at : spec.invoicedAt, paidAt: spec.paidAt ?? null,
      },
      select: { id: true },
    })
    ids.push(order.id)
    idOf.set(name, order.id)
    let refundId: string | undefined
    if (spec.refund) {
      refundId = (await db.salesOrderRefund.create({
        data: {
          orderId: order.id, totalForeign: spec.refund.total, totalBase: spec.refund.total, totalsBasis: spec.refund.basis,
          refundedAt: spec.refund.refundedAt ?? at, deletedAt: spec.refund.deleted ? at : null,
        },
        select: { id: true },
      })).id
    }
    for (const pay of spec.payments ?? []) {
      await db.payment.create({
        data: { orderId: order.id, amount: pay.amount, currency: pay.currency ?? currency, paidAt: pay.paidAt ?? at, refundId: pay.creditNote ? refundId : null, settlementRateToBase: pay.rate },
      })
    }
    for (const event of spec.events ?? []) await db.salesOrderPaidEvent.create({ data: { orderId: order.id, source: 'test', ...event } })
    if (spec.removal) {
      await db.paymentRemovalReconciliation.create({
        data: {
          orderId: order.id, connector: 'xero', accountingInvoiceId: `inv-${index}`, kind: 'REMOVED', amountForeign: spec.removal.amount, currency,
          recordedPaidForeign: '100', ledgerPaidForeign: '65', documentTotalForeign: '100', shortfallBeforeForeign: '0', shortfallAfterForeign: spec.removal.amount,
          createdAt: spec.removal.at,
        },
      })
    }
  }

  const report = async (dateTo: string, pageSize: number, readEveryOrder: boolean) => {
    const full = await mod.getArAgingReport({ dateTo, pageSize: 500 }, { deps: { baseCurrency: async () => 'GBP', arScan: { pageSize, readEveryOrder } } })
    return { rows: full.rows, totals: full.totals, notices: full.notices }
  }
  // The as-of date the cases are written for, one before any payment and one after every later change; pages that split and pages that do not.
  for (const dateTo of ['1998-06-30', '1998-02-28', '1998-12-31']) {
    const everything = await report(dateTo, 1000, true)
    for (const pageSize of [1, 4, 1000]) assert.deepEqual(await report(dateTo, pageSize, false), everything, `as of ${dateTo}, pages of ${pageSize}`)
  }
  assert.ok((await report('1998-06-30', 1000, true)).rows.length >= 10, 'the comparison is over a report with rows in it')

  await t.test('an order that cannot be in the report is not a candidate, one that may be is', async () => {
    const { arAgingCandidateOrderIds } = await import('../../lib/domain/finance/ar-aging-candidates.ts')
    const add = async (name: string, data: { status?: 'DRAFT' | 'CANCELLED'; accountingInvoiceId?: string | null; invoiceNumber?: string; invoicedAt?: Date | null; paidAt?: Date; createdAt?: Date }) => {
      const order = await db.salesOrder.create({
        data: {
          orderNumber: `${run}-c-${name}`, status: 'PROCESSING', accountingInvoiceId: `inv-${randomUUID()}`, currency: 'GBP', fxRateToBase: '1',
          subtotalForeign: '100', totalForeign: '100', subtotalBase: '100', taxBase: '0', totalBase: '100', createdAt: at, invoicedAt: at, ...data,
        },
        select: { id: true },
      })
      ids.push(order.id)
      return order.id
    }
    const later = new Date('1998-07-01T00:00:00.000Z')
    const never = [
      await add('draft', { status: 'DRAFT' }), await add('cancelled', { status: 'CANCELLED' }), await add('uninvoiced', { accountingInvoiceId: null }),
      await add('invoiced later', { invoicedAt: later }), await add('paid later', { invoicedAt: null, paidAt: later }), await add('ordered later', { invoicedAt: null, createdAt: later }),
    ]
    const may = [
      await add('open', {}), await add('invoice number only', { accountingInvoiceId: null, invoiceNumber: `${run}-n` }),
      await add('last instant', { invoicedAt: new Date(later.getTime() - 1) }),
    ]
    const found = new Set(await arAgingCandidateOrderIds(db, { asOf: new Date(later.getTime() - 1), afterId: '', take: 100000 }))
    assert.deepEqual(never.filter((id) => found.has(id)), [])
    assert.deepEqual(may.filter((id) => !found.has(id)), [])
  })

  await t.test('settled history is not loaded', async () => {
    const loaded = new Set<string>()
    const client = {
      $queryRaw: db.$queryRaw.bind(db),
      salesOrder: {
        findMany: async (args: unknown) => {
          const rows = await db.salesOrder.findMany(args as Parameters<typeof db.salesOrder.findMany>[0])
          for (const row of rows) loaded.add(row.id)
          return rows
        },
      },
    } as unknown as NonNullable<NonNullable<NonNullable<Parameters<typeof mod.getArAgingReport>[1]>['deps']>['client']>
    await mod.getArAgingReport({ dateTo: '1998-06-30' }, { deps: { client, baseCurrency: async () => 'GBP', arScan: { pageSize: 4 } } })
    const read = cases.filter(({ name }) => loaded.has(idOf.get(name)!)).map(({ name }) => name)
    assert.deepEqual(read, cases.filter(({ unread }) => !unread).map(({ name }) => name))
  })
})
