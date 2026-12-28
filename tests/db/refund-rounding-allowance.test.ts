import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * A FULL REFUND IS NOT REFUSED FOR A ROUNDING PENNY, against a real Postgres, with the options an operator's refund runs under.
 * An order stores net and VAT at two decimals, so a line of 20.83 + 4.16 grosses back up to 24.996 against 24.99 paid. The two ceilings that
 * hold a credit note, including VAT, to what was paid allow that rounding, and nothing that adds up with the number of refunds.
 * Gated on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/refund-rounding-allowance.test.ts would have been skipped.')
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

type LineSpec = { net: string; tax: string; rate: string; qty?: number }
type OrderSpec = { lines: LineSpec[]; total: string; tax: string; currency?: string; fx?: number; shipping?: string; discount?: string }

async function scenario(t: { after: (fn: () => Promise<void>) => void }) {
  const deps = await load()
  const { db, Prisma, createSalesOrderRefund, refundSafeguards } = deps
  const sfx = randomUUID().slice(0, 8)
  const orderIds: string[] = []
  const rates = new Map<string, { id: string; name: string }>()
  t.after(async () => {
    for (const orderId of orderIds) {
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
  const rateFor = async (rate: string) => {
    const existing = rates.get(rate)
    if (existing) return existing
    const created = await db.taxRate.create({ data: { name: `RA-${rate}-${sfx}`, rate, accountingTaxType: `RA-${rate}-${sfx}`, countryCode: 'ZZ' }, select: { id: true, name: true } })
    rates.set(rate, created)
    return created
  }

  const order = async (spec: OrderSpec) => {
    const fx = spec.fx ?? 1
    const base = (v: string) => D(v).div(fx).toDecimalPlaces(4)
    const lineData = []
    for (const line of spec.lines) {
      lineData.push({
        description: 'Widget', qty: D(line.qty ?? 1), unitPriceForeign: D(line.net).div(line.qty ?? 1).toDecimalPlaces(4), unitPriceBase: base(line.net).div(line.qty ?? 1).toDecimalPlaces(4),
        totalForeign: D(line.net), totalBase: base(line.net), taxForeign: D(line.tax), taxBase: base(line.tax), taxRateId: (await rateFor(line.rate)).id,
      })
    }
    const header = await rateFor(spec.lines[0]!.rate)
    const net = D(spec.total).sub(spec.tax).toFixed(4)
    const created = await db.salesOrder.create({
      data: {
        orderNumber: `RA-${randomUUID().slice(0, 8)}`, status: 'SHIPPED', currency: spec.currency ?? 'GBP', fxRateToBase: D(fx), pricesIncludeVat: false,
        taxRateName: header.name, taxRatePercent: D(spec.lines[0]!.rate),
        subtotalForeign: D(net), subtotalBase: base(net), taxForeign: D(spec.tax), taxBase: base(spec.tax), totalForeign: D(spec.total), totalBase: base(spec.total),
        shippingForeign: D(spec.shipping ?? 0), shippingBase: base(spec.shipping ?? '0'), discountAmount: D(spec.discount ?? 0),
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
    reason: 'rounding', creditNotePrefix: `CNRA${sfx}-`, ...refundSafeguards({ isInternal: false }),
  })
  const accept = async (orderId: string, picks: { lineId: string; qty: number }[]) => {
    const result = await refund(orderId, picks)
    assert.equal(result.success, true, result.success ? '' : result.error)
  }
  const refundShipping = (orderId: string, net: number) => createSalesOrderRefund(db, {
    orderId,
    lines: [{ lineId: null, productId: null, description: 'Shipping', qty: 0, totalForeign: net, totalBase: net, lineKind: 'shipping' as const }],
    reason: 'rounding', creditNotePrefix: `CNRA${sfx}-`, ...refundSafeguards({ isInternal: false }),
  })
  /** The stored net of the order's live refunds, in the order's currency. */
  const refundedNet = async (orderId: string) => {
    const rows = await db.salesOrderRefundLine.findMany({ where: { refund: { orderId, deletedAt: null } }, select: { totalForeign: true } })
    return rows.reduce((sum, r) => sum.add(r.totalForeign), D(0))
  }
  return { ...deps, order, refund, refundShipping, accept, refundedNet }
}

const L2499: LineSpec = { net: '20.83', tax: '4.16', rate: '0.2' }
const lines = (spec: LineSpec, n: number) => Array.from({ length: n }, () => spec)
const all = (o: { lines: { id: string }[] }, qty = 1) => o.lines.map((l) => ({ lineId: l.id, qty }))

test('[db] a line of 24.99 (20.83 + 4.16) is refunded in full', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await s.order({ lines: [L2499], total: '24.99', tax: '4.16' })
  await s.accept(o.id, all(o))
  assert.equal((await s.refundedNet(o.id)).toFixed(2), '20.83')
})

for (const count of [4, 10]) {
  test(`[db] ${count} lines of 24.99 are refunded in one refund`, { skip }, async (t) => {
    const s = await scenario(t)
    const o = await s.order({ lines: lines(L2499, count), total: (24.99 * count).toFixed(2), tax: (4.16 * count).toFixed(2) })
    await s.accept(o.id, all(o))
    assert.equal((await s.refundedNet(o.id)).toFixed(2), (20.83 * count).toFixed(2))
  })

  test(`[db] ${count} lines of 24.99 are refunded one refund at a time`, { skip }, async (t) => {
    const s = await scenario(t)
    const o = await s.order({ lines: lines(L2499, count), total: (24.99 * count).toFixed(2), tax: (4.16 * count).toFixed(2) })
    for (const pick of all(o)) await s.accept(o.id, [pick])
    assert.equal((await s.refundedNet(o.id)).toFixed(2), (20.83 * count).toFixed(2))
  })
}

test('[db] a line of two units at 24.875 + 4.97 is refunded one unit at a time', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await s.order({ lines: [{ net: '24.875', tax: '4.97', rate: '0.2', qty: 2 }], total: '29.845', tax: '4.97' })
  await s.accept(o.id, all(o))
  await s.accept(o.id, all(o))
  assert.equal((await s.refundedNet(o.id)).toFixed(3), '24.875')
})

test('[db] JPY: four lines of 500 (455 + 45 at 10 %) are refunded in full, at once and one by one', { skip }, async (t) => {
  const s = await scenario(t)
  const spec: OrderSpec = { lines: lines({ net: '455', tax: '45', rate: '0.1' }, 4), total: '2000', tax: '180', currency: 'JPY', fx: 190 }
  const once = await s.order(spec)
  await s.accept(once.id, all(once))
  const each = await s.order(spec)
  for (const pick of all(each)) await s.accept(each.id, [pick])
  assert.equal((await s.refundedNet(each.id)).toFixed(0), '1820')
})

test('[db] two rates: lines of 24.99 at 20 % and of 19.99 at 5 % are refunded in full', { skip }, async (t) => {
  const s = await scenario(t)
  const reduced: LineSpec = { net: '19.04', tax: '0.95', rate: '0.05' }
  const o = await s.order({ lines: [L2499, L2499, reduced, reduced], total: '89.96', tax: '10.22' })
  for (const pick of all(o)) await s.accept(o.id, [pick])
})

test('[db] a tax code worth 20 % on a line charged no VAT is still refused', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await s.order({ lines: [{ net: '20.00', tax: '0', rate: '0.2' }], total: '20.00', tax: '0' })
  const result = await s.refund(o.id, all(o))
  assert.equal(result.success, false)
  assert.match(result.success === false ? result.error : '', /more than the 20\.00 it was paid/)
})

test('[db] an overpayment beyond rounding is still refused: per line', { skip }, async (t) => {
  const s = await scenario(t)
  // Paid 24.97, posts 24.996: 0.026 over.
  const o = await s.order({ lines: [{ net: '20.83', tax: '4.14', rate: '0.2' }], total: '24.97', tax: '4.14' })
  const result = await s.refund(o.id, all(o))
  assert.equal(result.success, false)
  assert.match(result.success === false ? result.error : '', /more than the 24\.97 it was paid/)
})

test('[db] an overpayment beyond rounding is still refused: over the order, when every line is within its own penny', { skip }, async (t) => {
  const s = await scenario(t)
  // The lines add up to 99.96, the order was paid 99.93 (and 99.90 net of the same VAT would fail the net ceiling instead).
  const o = await s.order({ lines: lines(L2499, 4), total: '99.93', tax: '16.61' })
  const result = await s.refund(o.id, all(o))
  assert.equal(result.success, false)
  assert.match(result.success === false ? result.error : '', /including VAT, would exceed what the order was paid/)
})

test('[db] BHD: a line of 10.02 + 2.00 (0.004 over) is refunded, as under the former half penny of 0.005', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await s.order({ lines: [{ net: '10.02', tax: '2.00', rate: '0.2' }], total: '12.02', tax: '2.00', currency: 'BHD', fx: 2 })
  await s.accept(o.id, all(o))
})

// The two bounds are held apart below, so that either one growing with the number of refunds fails on its own.
test('[db] the line allowance does not add up over many refunds: single units under a wrong tax code stop within a penny', { skip }, async (t) => {
  const s = await scenario(t)
  // A second line that is never refunded: the order total stays far above the refunds, so only the line's own bound can refuse.
  const o = await s.order({ lines: [{ net: '5.00', tax: '0', rate: '0.2', qty: 100 }, { net: '100.00', tax: '20.00', rate: '0.2' }], total: '125.00', tax: '20.00' })
  const lineId = o.lines.find((l) => Number(l.totalForeign) === 5)!.id
  let accepted = 0
  let refusal = ''
  while (accepted < 100) {
    const result = await s.refund(o.id, [{ lineId, qty: 1 }])
    if (!result.success) { refusal = result.error; break }
    accepted += 1
  }
  assert.match(refusal, /more than the 5\.00 it was paid/)
  // 83 units come to 4.98 with VAT; the 84th would make 5.04 on a line paid 5.00.
  assert.equal(accepted, 83)
})

test('[db] the order allowance does not add up over many refunds, and counts shipping once however many refunds it takes', { skip }, async (t) => {
  const s = await scenario(t)
  // Shipping of 0.30 was charged no VAT and posts at 20 %. No line bound covers shipping: only the order's can refuse.
  const o = await s.order({ lines: [{ net: '10.00', tax: '2.00', rate: '0.2' }], total: '12.30', tax: '2.00', shipping: '0.30' })
  await s.accept(o.id, all(o))
  let accepted = 0
  let refusal = ''
  while (accepted < 30) {
    const result = await s.refundShipping(o.id, 0.01)
    if (!result.success) { refusal = result.error; break }
    accepted += 1
  }
  assert.match(refusal, /including VAT, would exceed what the order was paid/)
  assert.equal(accepted, 26)
})

test('[db] the order allowance counts a discount rate once however many refunds reverse it', { skip }, async (t) => {
  const s = await scenario(t)
  // 20 units of 1.00 less a discount of 2.00 comes to 21.60 with VAT; the order was paid 3p less.
  const o = await s.order({ lines: [{ net: '20.00', tax: '4.00', rate: '0.2', qty: 20 }], total: '21.57', tax: '3.57', discount: '2.00' })
  for (let unit = 1; unit <= 19; unit += 1) await s.accept(o.id, all(o))
  const last = await s.refund(o.id, all(o))
  assert.equal(last.success, false)
  assert.match(last.success === false ? last.error : '', /including VAT, would exceed what the order was paid/)
})
