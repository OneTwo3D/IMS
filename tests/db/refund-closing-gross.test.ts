import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * THE REFUND THAT TAKES THE LAST OF AN ORDER TAKES WHAT IS LEFT OF ITS VAT-INCLUSIVE TOTAL, and an order whose stored total is a penny less than
 * its parts can still be refunded in full. Against a real Postgres, with the options an operator's refund runs under.
 * Gated on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/refund-closing-gross.test.ts would have been skipped.')
}

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const { db } = await import('../../lib/db')
  const { Prisma } = await import('../../app/generated/prisma/client')
  const { createSalesOrderRefund } = await import('../../lib/domain/sales/refund-service')
  const { refundSafeguards } = await import('../../lib/domain/sales/refund-target-balances')
  return { db, Prisma, createSalesOrderRefund, refundSafeguards }
}

type LineSpec = { net: string; tax: string; rate: string; qty?: number; reverseCharge?: boolean }
type OrderSpec = { lines: LineSpec[]; total: string; tax: string; currency?: string; fx?: number; shipping?: string; discount?: string; storeCredit?: string }

async function scenario(t: { after: (fn: () => Promise<void>) => void }) {
  const deps = await load()
  const { db, Prisma, createSalesOrderRefund, refundSafeguards } = deps
  const sfx = randomUUID().slice(0, 8)
  const orderIds: string[] = []
  const rates = new Map<string, { id: string; name: string }>()
  t.after(async () => {
    for (const orderId of orderIds) {
      // A refund of a shop order leaves a "Refund in WooCommerce" task and the order a link: later files read both tables.
      await db.wmsOperatorTask.deleteMany({ where: { orderId } }).catch(() => {})
      await db.shoppingOrderLink.deleteMany({ where: { orderId } }).catch(() => {})
      await db.accountingSyncLog.deleteMany({ where: { referenceId: orderId } }).catch(() => {})
      await db.activityLog.deleteMany({ where: { entityId: orderId } }).catch(() => {})
      await db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId } } }).catch(() => {})
      await db.salesOrderRefund.deleteMany({ where: { orderId } }).catch(() => {})
      await db.salesOrderLine.deleteMany({ where: { orderId } }).catch(() => {})
      await db.salesOrder.delete({ where: { id: orderId } }).catch(() => {})
    }
    await db.taxRate.deleteMany({ where: { id: { in: [...rates.values()].map((r) => r.id) } } }).catch(() => {})
  })

  const D = (v: string | number) => new Prisma.Decimal(v)
  const rateFor = async (rate: string, reverseCharge = false) => {
    const key = reverseCharge ? `${rate}rc` : rate
    const existing = rates.get(key)
    if (existing) return existing
    const created = await db.taxRate.create({ data: { name: `CG-${key}-${sfx}`, rate, reverseCharge, accountingTaxType: `CG-${key}-${sfx}`, countryCode: 'ZZ' }, select: { id: true, name: true } })
    rates.set(key, created)
    return created
  }

  const order = async (spec: OrderSpec) => {
    const fx = spec.fx ?? 1
    const base = (v: string) => D(v).div(fx).toDecimalPlaces(4)
    const lineData = []
    for (const line of spec.lines) {
      lineData.push({
        description: 'Widget', qty: D(line.qty ?? 1), unitPriceForeign: D(line.net).div(line.qty ?? 1).toDecimalPlaces(4), unitPriceBase: base(line.net).div(line.qty ?? 1).toDecimalPlaces(4),
        totalForeign: D(line.net), totalBase: base(line.net), taxForeign: D(line.tax), taxBase: base(line.tax), taxRateId: (await rateFor(line.rate, line.reverseCharge)).id,
      })
    }
    const header = await rateFor(spec.lines[0]!.rate, spec.lines[0]!.reverseCharge)
    const net = D(spec.total).sub(spec.tax).toFixed(4)
    const created = await db.salesOrder.create({
      data: {
        orderNumber: `CG-${randomUUID().slice(0, 8)}`, status: 'SHIPPED', currency: spec.currency ?? 'GBP', fxRateToBase: D(fx), pricesIncludeVat: false,
        taxRateName: header.name, taxRatePercent: D(spec.lines[0]!.rate),
        subtotalForeign: D(net), subtotalBase: base(net), taxForeign: D(spec.tax), taxBase: base(spec.tax), totalForeign: D(spec.total), totalBase: base(spec.total),
        shippingForeign: D(spec.shipping ?? 0), shippingBase: base(spec.shipping ?? '0'), discountAmount: D(spec.discount ?? 0),
        ...(spec.storeCredit ? { storeCreditForeign: D(spec.storeCredit), storeCreditAssessment: 'ASSESSED' as const } : {}),
        lines: { create: lineData },
      },
      select: { id: true, lines: { select: { id: true, totalForeign: true }, orderBy: { id: 'asc' } } },
    })
    orderIds.push(created.id)
    return created
  }

  const refund = (orderId: string, picks: { lineId: string; qty: number }[]) => createSalesOrderRefund(db, {
    orderId,
    // The stated money is a preview only: the server cuts each line from what it has left.
    lines: picks.map((p) => ({ lineId: p.lineId, productId: null, description: 'Widget', qty: p.qty, totalForeign: 0, totalBase: 0, lineKind: 'sale' as const })),
    reason: 'closing', creditNotePrefix: `CNCG${sfx}-`, ...refundSafeguards({ isInternal: false }),
  })
  const accept = async (orderId: string, picks: { lineId: string; qty: number }[]) => {
    const result = await refund(orderId, picks)
    assert.equal(result.success, true, result.success ? '' : result.error)
  }
  const refundShipping = (orderId: string, net: number) => createSalesOrderRefund(db, {
    orderId,
    lines: [{ lineId: null, productId: null, description: 'Shipping', qty: 0, totalForeign: net, totalBase: net, lineKind: 'shipping' as const }],
    reason: 'closing', creditNotePrefix: `CNCG${sfx}-`, ...refundSafeguards({ isInternal: false }),
  })
  /** The stored net of the order's live refunds, in the order's currency. */
  const refundedNet = async (orderId: string) => {
    const rows = await db.salesOrderRefundLine.findMany({ where: { refund: { orderId, deletedAt: null } }, select: { totalForeign: true } })
    return rows.reduce((sum, r) => sum.add(r.totalForeign), D(0))
  }
  const repointDefaultRate = async (orderId: string, rate: string) => {
    await db.salesOrder.update({ where: { id: orderId }, data: { taxRateName: (await rateFor(rate)).name } })
  }
  return { ...deps, repointDefaultRate, order, refund, refundShipping, accept, refundedNet }
}

type Scenario = Awaited<ReturnType<typeof scenario>>
const L2499: LineSpec = { net: '20.83', tax: '4.16', rate: '0.2' }
/** The same line as an imported order can hold it: VAT rounded up, so the parts come to 25.00 where the order's total says 24.99. */
const L2500: LineSpec = { net: '20.83', tax: '4.17', rate: '0.2' }
const lines = (spec: LineSpec, n: number) => Array.from({ length: n }, () => spec)
const all = (o: { lines: { id: string }[] }, qty = 1) => o.lines.map((l) => ({ lineId: l.id, qty }))
const sorted = (o: { lines: { id: string; totalForeign: unknown }[] }) => [...o.lines].sort((a, b) => Number(a.totalForeign) - Number(b.totalForeign))

/** Refunds and returns the closing figure the writer used, or null where this refund closed nothing. */
async function closingOf(s: Scenario, orderId: string, picks: { lineId: string; qty: number }[]) {
  const result = await s.refund(orderId, picks)
  assert.equal(result.success, true, result.success ? '' : result.error)
  return result.success ? (result.closing ?? null) : null
}
const refused = async (s: Scenario, orderId: string, picks: { lineId: string; qty: number }[]) => {
  const result = await s.refund(orderId, picks)
  assert.equal(result.success, false, 'a refund beyond rounding must be refused')
  return result.success === false ? result.error : ''
}

test('[db] an order a penny below its parts is refunded in full: one line of 20.83 + 4.17 on 24.99', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await s.order({ lines: [L2500], total: '24.99', tax: '4.17' })
  assert.deepEqual(await closingOf(s, o.id, all(o)), { grossForeign: 24.99, adjustmentForeign: -0.01 })
  assert.equal((await s.refundedNet(o.id)).toFixed(2), '20.83')
  assert.equal((await s.db.salesOrder.findUniqueOrThrow({ where: { id: o.id }, select: { refundStatus: true } })).refundStatus, 'FULL')
})

test('[db] two such lines on 49.98, at once and one by one', { skip }, async (t) => {
  const s = await scenario(t)
  const spec: OrderSpec = { lines: lines(L2500, 2), total: '49.98', tax: '8.34' }
  const once = await s.order(spec)
  assert.equal((await closingOf(s, once.id, all(once)))?.grossForeign, 49.98)
  const each = await s.order(spec)
  const [first, second] = all(each)
  assert.equal(await closingOf(s, each.id, [first!]), null)
  assert.equal((await closingOf(s, each.id, [second!]))?.grossForeign, 24.98)
  assert.equal((await s.refundedNet(each.id)).toFixed(2), '41.66')
})

test('[db] a line of 20.829 + 4.1658 under a header of 24.99 / 4.17, and the same in EUR', { skip }, async (t) => {
  const s = await scenario(t)
  const line: LineSpec = { net: '20.829', tax: '4.1658', rate: '0.2' }
  for (const currency of [{}, { currency: 'EUR', fx: 1.15 }]) {
    const o = await s.order({ lines: [line], total: '24.99', tax: '4.17', ...currency })
    await s.accept(o.id, all(o))
    assert.equal((await s.refundedNet(o.id)).toFixed(3), '20.829')
  }
})

test('[db] JPY: two lines of 259 + 26 on an order of 569 are refunded in full (the parts come to 570)', { skip }, async (t) => {
  const s = await scenario(t)
  const line: LineSpec = { net: '259', tax: '26', rate: '0.1' }
  const o = await s.order({ lines: [line, line], total: '569', tax: '52', currency: 'JPY', fx: 190 })
  assert.equal((await closingOf(s, o.id, all(o)))?.grossForeign, 569)
  // A total two yen short of the parts is beyond the bound here: it is a minor unit for each part, but never more than 1.00 of the currency.
  const short = await s.order({ lines: [line, line], total: '568', tax: '52', currency: 'JPY', fx: 190 })
  await refused(s, short.id, all(short))
})

test('[db] the bound, from both sides: a minor unit for each part of the order, and no more', { skip }, async (t) => {
  const s = await scenario(t)
  const one = await s.order({ lines: [L2500], total: '24.98', tax: '4.17' })
  assert.match(await refused(s, one.id, all(one)), /would exceed order total/)
  const twoWithin = await s.order({ lines: lines(L2500, 2), total: '49.98', tax: '8.34' })
  await s.accept(twoWithin.id, all(twoWithin))
  const twoBeyond = await s.order({ lines: lines(L2500, 2), total: '49.97', tax: '8.34' })
  assert.match(await refused(s, twoBeyond.id, all(twoBeyond)), /would exceed order total/)
})

test('[db] four lines of 20.83 + 4.16 on 99.96: at once 99.96, one by one 25.00 three times then 24.96', { skip }, async (t) => {
  const s = await scenario(t)
  const spec: OrderSpec = { lines: lines(L2499, 4), total: '99.96', tax: '16.64' }
  const once = await s.order(spec)
  assert.deepEqual(await closingOf(s, once.id, all(once)), { grossForeign: 99.96, adjustmentForeign: -0.04 })
  const each = await s.order(spec)
  const picks = all(each)
  for (const pick of picks.slice(0, 3)) assert.equal(await closingOf(s, each.id, [pick]), null)
  assert.deepEqual(await closingOf(s, each.id, [picks[3]!]), { grossForeign: 24.96, adjustmentForeign: -0.04 })
  // The accounting reversal is the net, which does not move with the closing figure.
  const rows = await s.db.salesOrderRefund.findMany({ where: { orderId: each.id }, select: { totalForeign: true, statedGrossForeign: true, paidGrossForeign: true } })
  assert.deepEqual(rows.map((r) => [r.totalForeign.toFixed(2), r.statedGrossForeign, r.paidGrossForeign]), rows.map(() => ['20.83', null, null]))
})

test('[db] two units of 24.875 + 4.97 on 29.845: the second takes what is left', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await s.order({ lines: [{ net: '24.875', tax: '4.97', rate: '0.2', qty: 2 }], total: '29.845', tax: '4.97' })
  await s.accept(o.id, all(o))
  // 14.93 went back on the first unit; 14.915 is left, and no more than whole pennies of it are paid.
  assert.equal((await closingOf(s, o.id, all(o)))?.grossForeign, 14.91)
})

test('[db] an earlier refund counts at what was paid for it: 11.49, then 18.34 on 29.83', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await s.order({ lines: [{ net: '9.57', tax: '1.91', rate: '0.2' }, { net: '15.29', tax: '3.06', rate: '0.2' }], total: '29.83', tax: '4.97' })
  const [small, large] = sorted(o)
  await s.accept(o.id, [{ lineId: small!.id, qty: 1 }])
  await s.db.salesOrderRefund.updateMany({ where: { orderId: o.id }, data: { paidGrossForeign: '11.49' } })
  assert.equal((await closingOf(s, o.id, [{ lineId: large!.id, qty: 1 }]))?.grossForeign, 18.34)
})

test('[db] store credit counts in the total, and the money recorded as paid is not taken for an earlier refund figure', { skip }, async (t) => {
  const s = await scenario(t)
  // 29.98 in money and 20.00 in store credit: 49.98 in all.
  const o = await s.order({ lines: lines(L2499, 2), total: '29.98', tax: '8.32', storeCredit: '20.00' })
  const [first, second] = all(o)
  await s.accept(o.id, [first!])
  await s.db.salesOrderRefund.updateMany({ where: { orderId: o.id }, data: { paidGrossForeign: '5.00' } })
  assert.equal((await closingOf(s, o.id, [second!]))?.grossForeign, 24.98)
})

test('[db] two rates, and a discount reversed with the lines', { skip }, async (t) => {
  const s = await scenario(t)
  const two = await s.order({ lines: [L2499, { net: '19.04', tax: '0.95', rate: '0.05' }], total: '44.98', tax: '5.11' })
  assert.deepEqual(await closingOf(s, two.id, all(two)), { grossForeign: 44.98, adjustmentForeign: -0.01 })
  const discounted = await s.order({ lines: lines(L2499, 4), total: '89.99', tax: '15.00', discount: '8.33' })
  assert.deepEqual(await closingOf(s, discounted.id, all(discounted)), { grossForeign: 89.99, adjustmentForeign: -0.01 })
})

test('[db] reverse charge: no VAT, and an order a penny below its line is refunded at what was paid', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await s.order({ lines: [{ net: '20.83', tax: '0', rate: '0', reverseCharge: true }], total: '20.82', tax: '0' })
  assert.deepEqual(await closingOf(s, o.id, all(o)), { grossForeign: 20.82, adjustmentForeign: -0.01 })
})

test('[db] deleting an earlier refund takes it out of the count', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await s.order({ lines: lines(L2499, 2), total: '49.98', tax: '8.32' })
  const [first, second] = all(o)
  await s.accept(o.id, [first!])
  await s.db.salesOrderRefund.updateMany({ where: { orderId: o.id }, data: { deletedAt: new Date() } })
  await s.db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId: o.id } } })
  assert.equal(await closingOf(s, o.id, [second!]), null, 'half the order is still to refund')
  assert.equal((await closingOf(s, o.id, [first!]))?.grossForeign, 24.98)
})

test('[db] two refunds at once still end on the order total', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await s.order({ lines: lines(L2499, 2), total: '49.98', tax: '8.32' })
  const closings = await Promise.all(all(o).map((pick) => closingOf(s, o.id, [pick])))
  assert.deepEqual(closings.filter((c) => c !== null).map((c) => c!.grossForeign), [24.98])
})

test('[db] shipping refunded in steps gains no further rounding allowance when the rate it posts under changes', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await s.order({ lines: [{ net: '10.00', tax: '2.00', rate: '0.2' }], total: '12.30', tax: '2.00', shipping: '0.30' })
  await s.accept(o.id, all(o))
  // 26 pennies of net come to 0.312 with VAT, at the edge of what the line and the shipping charge allow.
  for (let step = 0; step < 26; step += 1) {
    const result = await s.refundShipping(o.id, 0.01)
    assert.equal(result.success, true, result.success ? '' : result.error)
  }
  await s.repointDefaultRate(o.id, '0.21')
  const result = await s.refundShipping(o.id, 0.001)
  assert.equal(result.success, false)
  assert.match(result.success === false ? result.error : '', /including VAT, would exceed what the order was paid/)
})

test('[db] no upward figure while net is left: the last penny of shipping is not paid twice', { skip }, async (t) => {
  const s = await scenario(t)
  const line: LineSpec = { net: '20.80', tax: '4.16', rate: '0.2' }
  const o = await s.order({ lines: lines(line, 6), total: '149.82', tax: '24.97', shipping: '0.05' })
  assert.equal(await closingOf(s, o.id, all(o)), null, '0.05 net of shipping is still to refund')
  const shipping = await s.refundShipping(o.id, 0.05)
  assert.equal(shipping.success, true, shipping.success ? '' : shipping.error)
  assert.equal(shipping.success ? shipping.closing?.grossForeign : null, 0.06)
})

test('[db] a hundred lines on an order 1.00 short: the 99th does not take what the 100th will', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await s.order({ lines: lines({ net: '1.00', tax: '0.20', rate: '0.2' }, 100), total: '119.00', tax: '20.00' })
  const picks = all(o)
  assert.equal(await closingOf(s, o.id, picks.slice(0, 99)), null)
  // 118.80 has gone back, so 0.20 is left of 119.00.
  assert.equal((await closingOf(s, o.id, [picks[99]!]))?.grossForeign, 0.2)
})

test('[db] JPY: the net that may be left is the base allowance in yen, so an order marked fully refunded also takes what is left', { skip }, async (t) => {
  const s = await scenario(t)
  const line: LineSpec = { net: '259', tax: '26', rate: '0.1' }
  // 1 yen of shipping stays: within 0.01 GBP (1.90 yen), so the order is FULL.
  const o = await s.order({ lines: [line, line], total: '569', tax: '50', shipping: '1', currency: 'JPY', fx: 190 })
  assert.equal((await closingOf(s, o.id, all(o)))?.grossForeign, 569)
  assert.equal((await s.db.salesOrder.findUniqueOrThrow({ where: { id: o.id }, select: { refundStatus: true } })).refundStatus, 'FULL')
})

test('[db] a shop order gets no closing figure: its WooCommerce task asks for the refund\'s own', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await s.order({ lines: lines(L2499, 4), total: '99.96', tax: '16.64' })
  await s.db.shoppingOrderLink.create({ data: { orderId: o.id, connector: 'woocommerce', externalOrderId: `CG-${randomUUID()}` } })
  assert.equal(await closingOf(s, o.id, all(o)), null)
})

test('[db] a refund with an exchange gets no closing figure', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await s.order({ lines: lines(L2499, 4), total: '99.96', tax: '16.64' })
  const result = await s.createSalesOrderRefund(s.db, {
    orderId: o.id,
    lines: all(o).map((p) => ({ lineId: p.lineId, productId: null, description: 'Widget', qty: 1, totalForeign: 0, totalBase: 0, lineKind: 'sale' as const })),
    reason: 'closing', creditNotePrefix: `CNCGX${randomUUID().slice(0, 6)}-`, ...s.refundSafeguards({ isInternal: false }),
    exchange: { check: async () => null, apply: async () => ({ addedNetBase: 100 }) },
  })
  assert.equal(result.success, true, result.success ? '' : result.error)
  assert.equal(result.success ? result.closing : null, undefined)
})

test('[db] a refund asked for by a return case gets no closing figure', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await s.order({ lines: lines(L2499, 4), total: '99.96', tax: '16.64' })
  const result = await s.createSalesOrderRefund(s.db, {
    orderId: o.id,
    lines: all(o).map((p) => ({ lineId: p.lineId, productId: null, description: 'Widget', qty: 1, totalForeign: 20.83, totalBase: 20.83, lineKind: 'sale' as const })),
    reason: 'closing', creditNotePrefix: `CNCGC${randomUUID().slice(0, 6)}-`, ...s.refundSafeguards({ isInternal: false }),
    returnCaseRequest: { discountable: all(o).map(() => true), check: async () => null, apply: async () => {} },
  })
  assert.equal(result.success, true, result.success ? '' : result.error)
  assert.equal(result.success ? result.closing : null, undefined)
})

test('[db] a scheme refund that takes the last of its order is closed by its own rule; an ordinary refund after a scheme one is not closed', { skip }, async (t) => {
  const s = await scenario(t)
  const scheme = async (orderId: string) => {
    await s.db.salesOrder.update({ where: { id: orderId }, data: { euVatRegime: 'IOSS', euVatLineAccount: '200', euVatRegimeStampedAt: new Date(), euVatRegimeBasis: { scheme: { schemePostingTaxType: 'ZERORATEDOUTPUT' } } } })
  }
  const refundUnder = async (orderId: string, picks: { lineId: string; qty: number }[], underScheme: boolean) => {
    const result = await s.createSalesOrderRefund(s.db, {
      orderId,
      lines: picks.map((p) => ({ lineId: p.lineId, productId: null, description: 'Widget', qty: p.qty, totalForeign: 0, totalBase: 0, lineKind: 'sale' as const })),
      reason: 'closing', creditNotePrefix: `CNCGS${randomUUID().slice(0, 6)}-`, ...s.refundSafeguards({ isInternal: false }),
      ...(underScheme ? { euVatSchemeSnapshot: true } : {}),
    })
    assert.equal(result.success, true, result.success ? '' : result.error)
    return result.success ? result.closing : undefined
  }
  const spec: OrderSpec = { lines: lines(L2499, 2), total: '49.98', tax: '8.32' }
  const once = await s.order(spec)
  await scheme(once.id)
  // The scheme refund freezes what is left of the order, and its credit note totals it (tests/db/refund-scheme-closing.test.ts).
  assert.deepEqual(await refundUnder(once.id, all(once), true), { grossForeign: 49.98, adjustmentForeign: -0.01 })
  const after = await s.order(spec)
  await scheme(after.id)
  const [first, second] = all(after)
  await refundUnder(after.id, [first!], true)
  assert.equal(await refundUnder(after.id, [second!], false), undefined)
  // The order page decides with the same function, so its preview and the writer agree: unstamped with evidence of a scheme sale, and the switch off.
  const { resolveRefundScheme } = await import('../../lib/domain/sales/refund-scheme-posting')
  const unstamped = await s.order(spec)
  assert.equal((await resolveRefundScheme(s.db, unstamped.id, true)).treated, false, 'no evidence: an ordinary order')
  await s.db.accountingSyncLog.create({ data: { connector: 'xero', type: 'SALES_INVOICE', referenceType: 'SalesOrder', referenceId: unstamped.id, status: 'SYNCED', payload: { _euVatTreatment: { applied: true } } } })
  assert.equal((await resolveRefundScheme(s.db, unstamped.id, true)).treated, true)
  assert.equal((await resolveRefundScheme(s.db, unstamped.id, false)).treated, false, 'the switch is off: written as an ordinary refund')
  assert.equal(await refundUnder(unstamped.id, all(unstamped), true), undefined)
  const off = await s.order(spec)
  await scheme(off.id)
  assert.equal((await resolveRefundScheme(s.db, off.id, false)).treated, false)
  assert.equal((await refundUnder(off.id, all(off), false))?.grossForeign, 49.98)
})

test('[db] a deleted refund is not counted, even while its lines are still there', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await s.order({ lines: lines(L2499, 2), total: '49.98', tax: '8.32' })
  const [first, second] = all(o)
  await s.accept(o.id, [first!])
  await s.db.salesOrderRefund.updateMany({ where: { orderId: o.id }, data: { deletedAt: new Date() } })
  assert.equal(await closingOf(s, o.id, [second!]), null, 'half the order is still to refund')
})

test('[db] the VAT-inclusive ceiling allows an order short of its parts: two zero-rated lines of 20.00 on 39.98', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await s.order({ lines: lines({ net: '20.00', tax: '0', rate: '0' }, 2), total: '39.98', tax: '0' })
  await s.accept(o.id, all(o))
})
