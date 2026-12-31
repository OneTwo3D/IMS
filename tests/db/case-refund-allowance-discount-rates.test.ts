import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { type TestContext } from 'node:test'
import { config } from 'dotenv'

/**
 * THE VAT ROUNDING ALLOWANCE OF A RETURN CASE REFUND counts the order discount as the refund writer counts it: one part for each VAT rate
 * the discount is reversed at. Each scenario is asked of the case check (`overpaidWithVat`) and of the writer's own VAT-inclusive check.
 * Gated on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/case-refund-allowance-discount-rates.test.ts would have been skipped.')
}

async function scenario(t: TestContext) {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('../../lib/db')
  const { Prisma } = await import('../../app/generated/prisma/client')
  const { createSalesOrderRefund } = await import('../../lib/domain/sales/refund-service')
  const { refundSafeguards } = await import('../../lib/domain/sales/refund-target-balances')
  const { overpaidWithVat } = await import('../../lib/domain/returns/proposal-gross')
  const D = (value: string | number) => new Prisma.Decimal(value)
  const sfx = randomUUID().slice(0, 8)
  const orderIds: string[] = []
  const rateIds: string[] = []
  t.after(async () => {
    for (const orderId of orderIds) {
      await db.accountingSyncLog.deleteMany({ where: { referenceType: 'SalesOrderRefund', referenceId: { in: (await db.salesOrderRefund.findMany({ where: { orderId }, select: { id: true } })).map((r) => r.id) } } })
      await db.activityLog.deleteMany({ where: { entityId: orderId } })
      await db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId } } })
      await db.salesOrderRefund.deleteMany({ where: { orderId } })
      await db.salesOrderLine.deleteMany({ where: { orderId } })
      await db.salesOrder.delete({ where: { id: orderId } })
    }
    await db.taxRate.updateMany({ where: { id: { in: rateIds } }, data: { active: false } })
  })
  const rate = async (value: string, label: string) => {
    const created = await db.taxRate.create({ data: { name: `AL-${label}-${sfx}`, rate: D(value), usedFor: 'SALES', accountingTaxType: `AL-${label}-${sfx}`, countryCode: 'ZZ', active: true } })
    rateIds.push(created.id)
    return created
  }
  type Rate = Awaited<ReturnType<typeof rate>>

  /** Goods lines of 20.00 and 20.00 less a discount of 2.00 on each, its VAT at the line's rate. `rest`: a third line of 10.00 + 2.00 that stays on the order. */
  const order = async (rates: [Rate, Rate], options: { short?: string; rest?: boolean } = {}) => {
    const lines = rates.map((r) => ({ net: D(20), tax: D(20).mul(r.rate), r }))
    if (options.rest) lines.push({ net: D(10), tax: D(2), r: rates[0] })
    const split = rates.map((r) => ({ taxRateId: r.id, accountingTaxType: r.accountingTaxType, reverseCharge: false, rate: Number(r.rate), netForeign: 2, netBase: 2, taxForeign: 2 * Number(r.rate), taxBase: 2 * Number(r.rate) }))
    const net = lines.reduce((sum, l) => sum.plus(l.net), D(0)).minus(4)
    const tax = lines.reduce((sum, l) => sum.plus(l.tax), D(0)).minus(split[0]!.taxForeign).minus(split[1]!.taxForeign).minus(options.short ?? 0)
    const total = net.plus(tax)
    const created = await db.salesOrder.create({
      data: {
        orderNumber: `AL-${randomUUID().slice(0, 8)}`, status: 'SHIPPED', currency: 'GBP', fxRateToBase: D(1), pricesIncludeVat: false,
        taxRateName: rates[0].name, taxRatePercent: rates[0].rate, subtotalForeign: net.plus(4), subtotalBase: net.plus(4), discountAmount: D(4), discountTaxSplit: split,
        taxForeign: tax, taxBase: tax, totalForeign: total, totalBase: total,
        lines: { create: lines.map((l, index) => ({ description: 'Widget', sku: `AL-${index}-${sfx}`, qty: D(1), unitPriceForeign: l.net, unitPriceBase: l.net, totalForeign: l.net, totalBase: l.net, taxForeign: l.tax, taxBase: l.tax, taxRateId: l.r.id })) },
      },
      select: { id: true, lines: { select: { id: true, sku: true } } },
    })
    orderIds.push(created.id)
    return { id: created.id, lineIds: created.lines.sort((a, b) => a.sku!.localeCompare(b.sku!)).map((l) => l.id), split }
  }

  /** The writer's own check, as a refund of these lines on the order page runs it. */
  const writer = (orderId: string, lineIds: string[]) => createSalesOrderRefund(db, {
    orderId, reason: 'rounding', creditNotePrefix: `CNAL${sfx}-`, ...refundSafeguards({ isInternal: false }),
    lines: lineIds.map((lineId) => ({ lineId, productId: null, description: 'Widget', qty: 1, totalForeign: 0, totalBase: 0, lineKind: 'sale' as const })),
  })

  /** An earlier refund of money that states more with VAT than the third line's 12.00 by `over`, then the case check of these lines. */
  const caseCheck = async (o: Awaited<ReturnType<typeof order>>, indexes: number[], over: string) => {
    const money = await db.salesOrderRefund.create({
      data: { orderId: o.id, creditNoteNumber: `CNAL-M-${randomUUID().slice(0, 8)}`, totalForeign: D(5), totalBase: D(5), totalsBasis: 'NET', reason: 'money', statedGrossForeign: D(12).plus(over) },
    })
    try {
      return await db.$transaction((tx) => overpaidWithVat(tx, {
        orderId: o.id, currency: 'GBP', totalForeign: 18 * indexes.length, totalBase: 18 * indexes.length, discountForeign: 2 * indexes.length,
        rows: indexes.map((i) => ({ salesOrderLineId: o.lineIds[i]!, kind: 'item', qty: 1, amountForeign: 20, amountBase: 20 })) as never,
        discountParts: indexes.map((i) => ({ foreign: 2, base: 2, entry: o.split[i]! })),
      }, null))
    } finally {
      await db.salesOrderRefund.delete({ where: { id: money.id } })
    }
  }
  return { rate, order, writer, caseCheck }
}

test('[db] a discount over two VAT rates: 0.02 above what was paid is rounding, 0.03 is not, as for the writer', { skip }, async (t) => {
  const s = await scenario(t)
  const rates: [Awaited<ReturnType<typeof s.rate>>, Awaited<ReturnType<typeof s.rate>>] = [await s.rate('0.2', 'A'), await s.rate('0.05', 'B')]
  // Two lines (20 % and 5 %) and two discount parts make an allowance of 0.0225.
  for (const [short, accepted] of [['0.02', true], ['0.03', false]] as const) {
    const paidShort = await s.order(rates, { short })
    const made = await s.writer(paidShort.id, paidShort.lineIds)
    assert.equal(made.success, accepted, `writer, ${short}: ${made.success ? 'accepted' : made.error}`)
    if (!made.success) assert.match(made.error, /including VAT, would exceed/)
    const o = await s.order(rates, { rest: true })
    const refused = await s.caseCheck(o, [0, 1], short)
    if (accepted) assert.equal(refused, null, `case, ${short}`)
    else assert.match(String(refused), /pay back 0\.03 more/)
  }
})

test('[db] discount parts at one rate count once, an earlier discount refund included, so the case never allows more than the writer', { skip }, async (t) => {
  const s = await scenario(t)
  // Two rates of 20 % with their own codes: the discount is one part, so two lines and the discount make 0.018.
  const rates: [Awaited<ReturnType<typeof s.rate>>, Awaited<ReturnType<typeof s.rate>>] = [await s.rate('0.2', 'C'), await s.rate('0.2', 'D')]
  const paidShort = await s.order(rates, { short: '0.02' })
  const first = await s.writer(paidShort.id, [paidShort.lineIds[1]!])
  assert.equal(first.success, true, first.success ? '' : first.error)
  const last = await s.writer(paidShort.id, [paidShort.lineIds[0]!])
  assert.equal(last.success, false)
  assert.match(last.success === false ? last.error : '', /including VAT, would exceed/)

  const o = await s.order(rates, { rest: true })
  const earlier = await s.writer(o.id, [o.lineIds[1]!])
  assert.equal(earlier.success, true, earlier.success ? '' : earlier.error)
  // The earlier refund of line 2 stands at its 21.60 with VAT; the check adds it itself.
  assert.match(String(await s.caseCheck(o, [0], '0.02')), /pay back 0\.02 more/)
  assert.equal(await s.caseCheck(o, [0], '0.01'), null)
})
