import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * SHIPPING VAT ON AN ORDER WHOSE DISCOUNT WAS TAXED PER LINE RATE, against a real Postgres. The IMS order writer takes the discount's VAT off the order's total VAT, so on an imported order edited in IMS
 * "order VAT less line VAT" is shipping's VAT less the discount's. The refund writer, the accounting retry and the Sync > Exceptions inbox must all add the stored split back, and must all still refuse
 * a tax code that does not carry the rate shipping was charged at. Gated on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/refund-shipping-vat-discount-split.test.ts would have been skipped.')
}

mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { id: null } }),
    requireFreshPermission: async () => ({ user: { id: null } }),
    freshAuthFailureResult: () => null,
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {} } })

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db')
  const { Prisma } = await import('../../app/generated/prisma/client')
  const refunds = await import('../../lib/domain/sales/refund-service')
  const { buildSalesOrderWriteModel } = await import('../../lib/domain/sales/sales-order-write-model')
  const { activeRefundParkWhere } = await import('../../lib/domain/sales/refund-park-recovery')
  const inbox = await import('../../app/actions/sync-exceptions')
  return { db, Prisma, refunds, buildSalesOrderWriteModel, activeRefundParkWhere, inbox }
}

type Scenario = {
  rate?: string
  secondRate?: string
  discount: number
  inclVat?: boolean
  fx?: number
  currency?: string
  regime?: 'IOSS' | 'VOEC' | 'DDP'
  /** false: the IMS edit stored no split (the apportionment switch off). */
  split?: boolean
}

async function makeOrder(t: { after: (fn: () => Promise<void>) => void }, scenario: Scenario) {
  const { db, Prisma, refunds, buildSalesOrderWriteModel, activeRefundParkWhere, inbox } = await load()
  const sfx = randomUUID().slice(0, 8)
  const rate = scenario.rate ?? '0.2'
  const fx = scenario.fx ?? 1
  const inclVat = scenario.inclVat ?? false
  const currency = scenario.currency ?? 'GBP'
  const mkRate = (key: string, value: string) => db.taxRate.create({ data: { name: `SV-${key}-${sfx}`, rate: value, accountingTaxType: `SV${key}-${sfx}`, countryCode: 'ZZ' } as never, select: { id: true, name: true } })
  const header = await mkRate('A', rate)
  const second = scenario.secondRate ? await mkRate('B', scenario.secondRate) : null
  const goods = [{ taxRate: header, rate: Number(rate), code: `SVA-${sfx}` }, ...(second ? [{ taxRate: second, rate: Number(scenario.secondRate), code: `SVB-${sfx}` }] : [])]
  // The figures are the IMS writer's own: shipping 10.00 net, taxed at the header rate, the discount's VAT taken off the order's VAT.
  const gross = (net: number, r: number) => (inclVat ? Math.round(net * (1 + r) * 100) / 100 : net)
  const model = buildSalesOrderWriteModel({
    fxRate: fx,
    vatRate: Number(rate),
    pricesIncludeVat: inclVat,
    shippingForeign: gross(10, Number(rate)),
    orderDiscountForeign: scenario.discount,
    apportionDiscountTax: scenario.split !== false,
    lines: goods.map((g) => ({ input: { productId: 'x', sku: 'SV', description: 'goods', qty: 1, unitPriceForeign: gross(100, g.rate) }, rate: g.rate, taxRateId: g.taxRate.id, accountingTaxType: g.code, reverseCharge: false })),
  })
  const m = model.totals
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `SV-${sfx}`, status: 'SHIPPED', currency, fxRateToBase: new Prisma.Decimal(fx), pricesIncludeVat: inclVat, taxRateName: header.name, taxRatePercent: new Prisma.Decimal(rate),
      subtotalForeign: m.subtotalForeign, subtotalBase: m.subtotalBase, shippingForeign: m.shippingForeign, shippingBase: m.shippingBase,
      taxForeign: m.taxForeign, taxBase: m.taxBase, totalForeign: m.totalForeign, totalBase: m.totalBase, discountAmount: m.discountAmount,
      discountTaxSplit: model.discountTaxSplit ? (model.discountTaxSplit as unknown as object) : Prisma.DbNull,
      // Imported from the shop, then its lines edited in IMS.
      editedInImsAt: new Date(), wcLineBaseline: { totalForeign: 0, lines: [] },
      ...(scenario.regime ? { euVatRegime: scenario.regime, euVatLineAccount: '821', euVatRegimeStampedAt: new Date() } : {}),
      shoppingLinks: { create: { connector: 'woocommerce', externalOrderId: `sv-${sfx}` } },
      lines: { create: model.lines.map((line) => ({ ...line, productId: null, externalLineItemId: null })) },
    },
    select: { id: true },
  })
  t.after(async () => {
    const refundIds = (await db.salesOrderRefund.findMany({ where: { orderId: order.id }, select: { id: true } })).map((r) => r.id)
    await db.activityLog.deleteMany({ where: { entityId: { in: [order.id, ...refundIds] } } })
    await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: [order.id, ...refundIds] } } })
    await db.shoppingSyncLog.deleteMany({ where: { entityId: order.id } })
    await db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId: order.id } } })
    await db.salesOrderRefund.deleteMany({ where: { orderId: order.id } })
    await db.salesOrderLine.deleteMany({ where: { orderId: order.id } })
    await db.salesOrder.delete({ where: { id: order.id } })
    await db.taxRate.deleteMany({ where: { id: { in: [header.id, ...(second ? [second.id] : [])] } } })
  })

  const shippingNet = m.shippingForeign
  const shippingBase = m.shippingBase
  const shippingGross = Math.round(shippingNet * (1 + Number(rate)) * 100) / 100
  const refundShipping = (creditNotePostingEnabled: boolean) => refunds.createSalesOrderRefund(db, {
    orderId: order.id,
    lines: [{ lineId: null, productId: null, description: 'Shipping', qty: 0, totalForeign: shippingNet, totalBase: shippingBase, lineKind: 'shipping' }] as never,
    reason: 'sv', creditNotePrefix: `CNSV${sfx}-`, enforcePerTargetBalances: true, deriveSaleLineNetsFromStoredBalance: true, creditNotePostingEnabled,
  })
  const retry = async (refundId: string) => {
    // A credit note still owed: the posted-VAT check holds back the retry only for a refund with one to queue.
    await db.salesOrderRefund.update({ where: { id: refundId }, data: { accountingRetryRequired: true, accountingRetrySyncs: [{ type: 'CREDIT_NOTE', referenceType: 'SalesOrderRefund', referenceId: refundId, payload: {} }] } })
    return refunds.retrySalesOrderRefundAccounting(db, { refundId, accountingSettings: {} as never, creditNotePostingEnabled: true })
  }
  const park = async () => {
    const externalId = String(Math.floor(Math.random() * 1_000_000_000) + 1)
    const row = await db.shoppingSyncLog.create({
      data: {
        connector: activeRefundParkWhere().connector, direction: activeRefundParkWhere().direction, entityType: activeRefundParkWhere().entityType, recordKind: activeRefundParkWhere().recordKind,
        status: 'QUARANTINED', entityId: order.id, externalId, payload: { id: Number(externalId), amount: shippingGross.toFixed(2) },
      },
      select: { id: true },
    })
    return row.id
  }
  /** What the inbox offers for shipping on this order's park. */
  const inboxShipping = async (parkId: string) => {
    const data = await inbox.getExceptionInboxData()
    return data.refundSyncParks.find((p) => p.id === parkId)?.allocationTargets.find((target) => target.kind === 'shipping')
  }
  const record = (parkId: string) => inbox.recordRefundParkManually(parkId, [{ lineId: null, lineKind: 'shipping', grossAmountForeign: shippingGross }], 'sv')
  /** The tax code shipping posts under stops carrying the rate shipping was charged at. */
  const zeroTheCode = () => db.taxRate.update({ where: { id: header.id }, data: { rate: 0 } })
  return { db, model, refundShipping, retry, park, inboxShipping, record, zeroTheCode, shippingGross, shippingNet }
}

const SCENARIOS: Array<[string, Scenario]> = [
  ['discount 5 at 20%', { discount: 5 }],
  ['discount 10 at 20%', { discount: 10 }],
  ['discount 15 at 20%', { discount: 15 }],
  ['discount 5 at 19%', { rate: '0.19', discount: 5 }],
  ['discount 10 at 19%', { rate: '0.19', discount: 10 }],
  ['discount 15 at 19%', { rate: '0.19', discount: 15 }],
  ['two rates', { secondRate: '0.05', discount: 30 }],
  ['VAT-inclusive prices', { discount: 12, inclVat: true }],
  ['EUR at 1.15', { discount: 10, fx: 1.15, currency: 'EUR' }],
  ['IOSS', { rate: '0.21', discount: 10, fx: 1.15, currency: 'EUR', inclVat: true, regime: 'IOSS' }],
  ['VOEC', { rate: '0.25', discount: 10, fx: 13.2, currency: 'NOK', inclVat: true, regime: 'VOEC' }],
  ['DDP', { rate: '0.19', discount: 25, fx: 1.15, currency: 'EUR', inclVat: true, regime: 'DDP' }],
]

for (const [name, scenario] of SCENARIOS) {
  test(`[db] writer, retry and inbox accept the shipping refund: ${name}`, { skip }, async (t) => {
    const w = await makeOrder(t, scenario)
    const created = await w.refundShipping(true)
    assert.equal(created.success, true, created.success ? '' : created.error)
    const retried = await w.retry(created.success ? created.createdRefund.id : '')
    assert.equal(retried.success, true, retried.success ? '' : retried.error)

    const other = await makeOrder(t, scenario)
    const parkId = await other.park()
    const target = await other.inboxShipping(parkId)
    assert.equal(target?.unrecordableReason, null)
    assert.equal(Number(target?.vatRate), Number(scenario.rate ?? '0.2'))
    assert.equal(target?.remainingGrossForeign, other.shippingGross.toFixed(2))
    const recorded = await other.record(parkId)
    assert.equal(recorded.success, true, recorded.success ? '' : recorded.error)
  })
}

test('[db] writer, retry and inbox all still refuse a tax code that does not carry the rate shipping was charged at', { skip }, async (t) => {
  const writer = await makeOrder(t, { discount: 10 })
  await writer.zeroTheCode()
  const refused = await writer.refundShipping(true)
  assert.equal(refused.success, false)
  assert.match(refused.success ? '' : refused.error, /10\.00 plus 0\.00 of VAT[\s\S]*12\.00|12\.00/)

  const later = await makeOrder(t, { discount: 10 })
  const created = await later.refundShipping(false)
  assert.equal(created.success, true, created.success ? '' : created.error)
  await later.zeroTheCode()
  const retried = await later.retry(created.success ? created.createdRefund.id : '')
  assert.equal(retried.success, false)
  assert.match(retried.success ? '' : retried.error, /12\.00/)

  const parked = await makeOrder(t, { discount: 10 })
  await parked.zeroTheCode()
  const parkId = await parked.park()
  const target = await parked.inboxShipping(parkId)
  assert.match(target?.unrecordableReason ?? '', /charged at 20% [\s\S]* 0%/)
  const recorded = await parked.record(parkId)
  assert.equal(recorded.success, false)
  assert.match(recorded.success ? '' : String(recorded.error), /charged at 20% [\s\S]* 0%/)
})

test('[db] an imported order edited in IMS with a discount and no stored split: shipping VAT cannot be read, so the inbox refuses the allocation', { skip }, async (t) => {
  const w = await makeOrder(t, { discount: 5, split: false })
  const parkId = await w.park()
  const target = await w.inboxShipping(parkId)
  assert.match(target?.unrecordableReason ?? '', /order-level discount/)
  const recorded = await w.record(parkId)
  assert.equal(recorded.success, false)
  assert.match(recorded.success ? '' : String(recorded.error), /order-level discount/)
})
