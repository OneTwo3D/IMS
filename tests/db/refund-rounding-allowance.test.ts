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
type OrderSpec = { lines: LineSpec[]; total: string; tax: string; currency?: string; fx?: number }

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
  /** The stored net of the order's live refunds, in the order's currency. */
  const refundedNet = async (orderId: string) => {
    const rows = await db.salesOrderRefundLine.findMany({ where: { refund: { orderId, deletedAt: null } }, select: { totalForeign: true } })
    return rows.reduce((sum, r) => sum.add(r.totalForeign), D(0))
  }
  return { ...deps, order, refund, accept, refundedNet }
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

test('[db] the allowance does not add up over many refunds: single units under a wrong tax code stop within a penny', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await s.order({ lines: [{ net: '5.00', tax: '0', rate: '0.2', qty: 100 }], total: '5.00', tax: '0' })
  let accepted = 0
  let refusal = ''
  while (accepted < 100) {
    const result = await s.refund(o.id, all(o))
    if (!result.success) { refusal = result.error; break }
    accepted += 1
  }
  assert.match(refusal, /more than the 5\.00 it was paid|would exceed what the order was paid/)
  assert.ok((await s.refundedNet(o.id)).mul('1.2').lte('5.01'), `refunded ${accepted} units`)
})
