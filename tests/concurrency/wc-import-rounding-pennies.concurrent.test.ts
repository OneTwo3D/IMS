import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

import { ORDER_186232, ORDER_186236, ORDER_186243, wcRoundingPayload, type RoundingOrder } from '../fixtures/wc-rounding-orders'

/**
 * Orders a few pennies of rounding out, through the real `importWcOrder` against a real PostgreSQL: the order is created and marked, the queued invoice carries the
 * figure the ledger document must total to, and an invoice held for its number (or rebuilt from the order as it is now) still carries it.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const skip = !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1'

let accountingMocked = false
async function mockAccounting() {
  if (accountingMocked) return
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
  accountingMocked = true
}

async function loadDb() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  return db
}
type Db = Awaited<ReturnType<typeof loadDb>>

async function rig(db: Db, t: test.TestContext) {
  const wcRateId = 900_000 + Math.floor(Math.random() * 90_000)
  const externalIds: number[] = []
  const rate = await db.taxRate.create({ data: { name: `GB Standard ${randomUUID()}`, rate: 0.2, usedFor: 'SALES', accountingTaxType: 'OUTPUT2', countryCode: 'GB', taxCategory: 'STANDARD', active: true } })
  await db.shoppingTaxRateMapping.create({ data: { connector: 'woocommerce', externalTaxRateId: String(wcRateId), externalName: 'GB VAT', externalCountry: 'GB', externalRatePct: 20, taxRateId: rate.id } })
  const warehouse = await db.warehouse.create({ data: { code: `RND-${randomUUID().slice(0, 8)}`, name: 'Rounding import test warehouse', syncToStore: true, availableForSale: true } })
  // Only the currencies this test added are removed again: a database holding currencies is refused by the next file's scratch guard.
  const addedCurrencies: string[] = []
  for (const [code, symbol] of [['GBP', '£'], ['EUR', '€']] as const) {
    if (await db.currency.findUnique({ where: { code } })) continue
    await db.currency.create({ data: { code, name: code, symbol } })
    addedCurrencies.push(code)
  }
  const fx = await db.fxRate.create({ data: { fromCurrency: 'GBP', toCurrency: 'EUR', rate: 1.17, fetchedAt: new Date('2026-11-01T00:00:00Z'), source: 'manual', manualOverride: true } })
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
    await db.fxRate.deleteMany({ where: { id: fx.id } })
    await db.currency.deleteMany({ where: { code: { in: addedCurrencies } } })
    await db.shoppingTaxRateMapping.deleteMany({ where: { taxRateId: rate.id } })
    await db.warehouse.deleteMany({ where: { id: warehouse.id } })
    await db.taxRate.deleteMany({ where: { id: rate.id } })
  })
  return (o: RoundingOrder, extra: { invoiceNumber?: string | null } = {}) => {
    const externalId = externalIds.at(-1) && extra.invoiceNumber !== undefined && extra.invoiceNumber !== null ? externalIds.at(-1)! : Math.floor(Math.random() * 2_000_000_000)
    if (!externalIds.includes(externalId)) externalIds.push(externalId)
    return { externalId, wc: wcRoundingPayload(o, { externalId, wcRateId, ...extra }) }
  }
}

async function orderOf(db: Db, externalId: number) {
  const link = await db.shoppingOrderLink.findFirstOrThrow({ where: { connector: 'woocommerce', externalOrderId: String(externalId) }, select: { orderId: true } })
  return db.salesOrder.findUniqueOrThrow({ where: { id: link.orderId } })
}

async function invoiceOf(db: Db, orderId: string) {
  return (await db.accountingSyncLog.findFirstOrThrow({ where: { type: 'SALES_INVOICE', referenceId: orderId } })).payload as Record<string, unknown>
}

test('the three refused orders import, are marked, and queue an invoice that must total the order', { skip }, async (t) => {
  const db = await loadDb()
  await mockAccounting()
  const { importWcOrder, buildShadowWcSalesInvoice } = await import('@/lib/connectors/woocommerce/sync/order-import')
  const build = await rig(db, t)
  for (const [o, pinned] of [[ORDER_186236, 95.26], [ORDER_186232, 587.61], [ORDER_186243, 30.75]] as const) {
    const { externalId, wc } = build(o)
    const result = await importWcOrder(wc as never)
    assert.equal(result.success, true, `${o.number}: ${JSON.stringify(result)}`)
    assert.equal((result as { skipped?: string }).skipped, undefined, `${o.number} was not refused: ${JSON.stringify(result)}`)
    const order = await orderOf(db, externalId)
    assert.equal(order.ledgerTotalPinned, true, o.number)
    assert.equal(order.totalForeign.toFixed(2), o.total)
    const body = await invoiceOf(db, order.id)
    assert.equal(body.orderTotal, pinned, o.number)
    assert.equal(body.orderTotalRequired, true)
    if (!o.credits) {
      // The invoice rebuilt from the order as it is now (what a held invoice is compared with) reads the stored mark.
      const fresh = await buildShadowWcSalesInvoice(order.id, wc as never)
      assert.equal(fresh.kind, 'built', JSON.stringify(fresh))
      assert.equal(fresh.kind === 'built' && fresh.payload.orderTotal, pinned)
    }
  }
})

test('an exact order is not marked and its invoice carries no figure to total to', { skip }, async (t) => {
  const db = await loadDb()
  await mockAccounting()
  const { importWcOrder } = await import('@/lib/connectors/woocommerce/sync/order-import')
  const build = await rig(db, t)
  const { externalId, wc } = build({ ...ORDER_186243, total: '30.76' })
  assert.equal((await importWcOrder(wc as never)).success, true)
  const order = await orderOf(db, externalId)
  assert.equal(order.ledgerTotalPinned, false)
  const body = await invoiceOf(db, order.id)
  assert.equal('orderTotal' in body, false)
  assert.equal('orderTotalRequired' in body, false)
})

test('an invoice held for its number keeps the figure when it is released', { skip }, async (t) => {
  const db = await loadDb()
  await mockAccounting()
  const { importWcOrder } = await import('@/lib/connectors/woocommerce/sync/order-import')
  const build = await rig(db, t)
  const first = build(ORDER_186243, { invoiceNumber: null })
  assert.equal((await importWcOrder(first.wc as never)).success, true)
  const order = await orderOf(db, first.externalId)
  assert.equal(await db.accountingSyncLog.count({ where: { type: 'SALES_INVOICE', referenceId: order.id } }), 0, 'held: nothing queued yet')
  const second = build(ORDER_186243, { invoiceNumber: `INV-${first.externalId}` })
  assert.equal(second.externalId, first.externalId)
  assert.equal((await importWcOrder(second.wc as never)).success, true)
  const body = await invoiceOf(db, order.id)
  assert.equal(body.invoiceNumber, `INV-${first.externalId}`)
  assert.equal(body.orderTotal, 30.75)
  assert.equal(body.orderTotalRequired, true)
})
