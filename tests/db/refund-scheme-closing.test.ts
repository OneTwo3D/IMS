import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * THE CREDIT NOTES OF AN EU IOSS / VOEC / DDP ORDER ADD UP TO ITS INVOICE. A scheme refund freezes its VAT-inclusive figure
 * (`statedGrossForeign`) when it is recorded, and the credit note totals exactly that. Through the real refund writer against Postgres.
 * Gated on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/refund-scheme-closing.test.ts would have been skipped.')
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

type OrderSpec = {
  lines: Array<{ net: string; tax: string; qty: number }>; total: string; tax: string; currency?: string; fx?: number; shipping?: string; scheme?: boolean; rate?: string
  /** The index of the line that sold a gift card: no VAT rate, and a posted invoice that carries it on No VAT. */
  card?: number
}
type Pick = { lineId: string; qty: number } | { shipping: number } | { goodwill: number }

async function scenario(t: { after: (fn: () => Promise<void>) => void }) {
  const { db, Prisma, createSalesOrderRefund, refundSafeguards } = await load()
  const sfx = randomUUID().slice(0, 8)
  const orderIds: string[] = []
  const D = (v: string | number) => new Prisma.Decimal(v)
  const rate = await db.taxRate.create({
    data: { name: `SC-${sfx}`, rate: D('0.2'), accountingTaxType: `SC-${sfx}`, countryCode: 'ZZ', reportingCategory: 'IOSS', schemePostingTaxType: 'TAX131' },
    select: { id: true, name: true },
  })
  t.after(async () => {
    for (const orderId of orderIds) {
      await db.wmsOperatorTask.deleteMany({ where: { orderId } }).catch(() => {})
      await db.shoppingOrderLink.deleteMany({ where: { orderId } }).catch(() => {})
      await db.accountingSyncLog.deleteMany({ where: { referenceId: orderId } }).catch(() => {})
      await db.activityLog.deleteMany({ where: { entityId: orderId } }).catch(() => {})
      await db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId } } }).catch(() => {})
      await db.salesOrderRefund.deleteMany({ where: { orderId } }).catch(() => {})
      await db.salesOrderLine.deleteMany({ where: { orderId } }).catch(() => {})
      await db.salesOrder.delete({ where: { id: orderId } }).catch(() => {})
    }
    await db.taxRate.deleteMany({ where: { id: rate.id } }).catch(() => {})
  })

  const order = async (spec: OrderSpec) => {
    const fx = spec.fx ?? 1
    if (spec.rate) await db.taxRate.update({ where: { id: rate.id }, data: { rate: D(spec.rate) } })
    const invoiceId = spec.card === undefined ? null : `INV-SC-${randomUUID().slice(0, 8)}`
    const base = (v: string) => D(v).div(fx).toDecimalPlaces(4)
    const net = D(spec.total).sub(spec.tax).toFixed(4)
    const created = await db.salesOrder.create({
      data: {
        orderNumber: `SC-${randomUUID().slice(0, 8)}`, status: 'SHIPPED', currency: spec.currency ?? 'GBP', fxRateToBase: D(fx), pricesIncludeVat: false,
        taxRateName: rate.name, taxRatePercent: D(spec.rate ?? '0.2'), accountingInvoiceId: invoiceId,
        subtotalForeign: D(net), subtotalBase: base(net), taxForeign: D(spec.tax), taxBase: base(spec.tax), totalForeign: D(spec.total), totalBase: base(spec.total),
        shippingForeign: D(spec.shipping ?? 0), shippingBase: base(spec.shipping ?? '0'),
        ...(spec.scheme === false ? {} : { euVatRegime: 'IOSS' as const, euVatLineAccount: '821', euVatRegimeStampedAt: new Date(), euVatRegimeBasis: { version: 1, outcome: 'SCHEME', scheme: { imsRateIds: [rate.id], schemePostingTaxType: 'TAX131' }, warnings: [] } }),
        lines: {
          create: spec.lines.map((line, index) => ({
            description: `Widget ${index}`, qty: D(line.qty), unitPriceForeign: D(line.net).div(line.qty).toDecimalPlaces(6), unitPriceBase: base(line.net).div(line.qty).toDecimalPlaces(6),
            totalForeign: D(line.net), totalBase: base(line.net), taxForeign: D(line.tax), taxBase: base(line.tax), taxRateId: index === spec.card ? null : rate.id,
            ...(index === spec.card ? { giftCard: true } : {}),
          })),
        },
      },
      select: { id: true, lines: { select: { id: true, description: true } } },
    })
    orderIds.push(created.id)
    if (spec.card !== undefined) {
      await db.accountingSyncLog.create({
        data: {
          connector: 'xero', type: 'SALES_INVOICE', status: 'SYNCED', externalTransactionId: invoiceId, referenceType: 'SalesOrder', referenceId: created.id,
          payload: { lines: [{ description: `Widget ${spec.card}`, quantity: spec.lines[spec.card]!.qty, unitAmount: Number(spec.lines[spec.card]!.net), accountCode: '200', taxType: 'NONE', noTaxKind: 'gift-card-no-tax' }] },
        },
      })
    }
    return { id: created.id, lines: [...created.lines].sort((a, b) => a.description.localeCompare(b.description, 'en', { numeric: true })).map((l) => l.id) }
  }

  const refund = async (orderId: string, picks: Pick[], extra: { statedGrossForeign?: number } = {}) => {
    const o = await db.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { fxRateToBase: true } })
    const fx = Number(o.fxRateToBase)
    const amount = (net: number) => ({ totalForeign: net, totalBase: Math.round((net / fx) * 10000) / 10000 })
    const result = await createSalesOrderRefund(db, {
      orderId,
      lines: picks.map((p) => 'lineId' in p
        ? { lineId: p.lineId, productId: null, description: 'Widget', qty: p.qty, totalForeign: 0, totalBase: 0, lineKind: 'sale' as const }
        : 'shipping' in p
          ? { lineId: null, productId: null, description: 'Shipping', qty: 0, ...amount(p.shipping), lineKind: 'shipping' as const }
          : { lineId: null, productId: null, description: 'Goodwill', qty: 0, ...amount(p.goodwill), lineKind: 'sale' as const }),
      // An amount without a quantity comes only from an internal route.
      reason: 'scheme closing', creditNotePrefix: `CNSC${sfx}-`, ...refundSafeguards({ isInternal: picks.some((p) => 'goodwill' in p) }),
      euVatSchemeSnapshot: true, ...extra,
    })
    assert.equal(result.success, true, result.success ? '' : result.error)
    return result.success ? result : (undefined as never)
  }
  /** The frozen figures of the order's live refunds, oldest first. */
  const grosses = async (orderId: string) => (await db.salesOrderRefund.findMany({ where: { orderId, deletedAt: null }, orderBy: { createdAt: 'asc' }, select: { statedGrossForeign: true } }))
    .map((r) => r.statedGrossForeign?.toFixed(2) ?? null)
  return { db, order, refund, grosses }
}

const units = (net: string, tax: string, total: string, extra: Partial<OrderSpec> = {}): OrderSpec => ({ lines: [{ net, tax, qty: 2 }], tax, total, ...extra })

for (const currency of [{}, { currency: 'EUR', fx: 1.15 }] as const) {
  const name = 'currency' in currency ? currency.currency : 'GBP'
  // 28.64 net, VAT 5.73, invoice 34.37; one unit on its own comes to 17.184, so two of them are a penny short.
  test(`[db] ${name}: two part refunds of a scheme order add up to the invoice, upwards`, { skip }, async (t) => {
    const s = await scenario(t)
    const o = await s.order(units('28.64', '5.73', '34.37', currency))
    await s.refund(o.id, [{ lineId: o.lines[0]!, qty: 1 }])
    const last = await s.refund(o.id, [{ lineId: o.lines[0]!, qty: 1 }])
    assert.deepEqual(await s.grosses(o.id), ['17.18', '17.19'])
    assert.deepEqual(last.closing, { grossForeign: 17.19, adjustmentForeign: 0.01 })
  })
  // 28.66 net, VAT 5.73, invoice 34.39; one unit comes to 17.196, so two of them are a penny over.
  test(`[db] ${name}: two part refunds of a scheme order add up to the invoice, downwards`, { skip }, async (t) => {
    const s = await scenario(t)
    const o = await s.order(units('28.66', '5.73', '34.39', currency))
    await s.refund(o.id, [{ lineId: o.lines[0]!, qty: 1 }])
    await s.refund(o.id, [{ lineId: o.lines[0]!, qty: 1 }])
    assert.deepEqual(await s.grosses(o.id), ['17.20', '17.19'])
  })
}

const HALF = units('28.64', '5.73', '34.37')

test('[db] a refund that states the shop\'s figure keeps it, and the manual refund of the rest takes what is left after it', { skip }, async (t) => {
  const s = await scenario(t)
  const shop = await s.order(HALF)
  await s.refund(shop.id, [{ lineId: shop.lines[0]!, qty: 1 }], { statedGrossForeign: 17.19 })
  await s.refund(shop.id, [{ lineId: shop.lines[0]!, qty: 1 }])
  assert.deepEqual(await s.grosses(shop.id), ['17.19', '17.18'])
  // Stated last: the shop's figure is not changed, whatever the total says.
  const last = await s.order(HALF)
  await s.refund(last.id, [{ lineId: last.lines[0]!, qty: 1 }])
  await s.refund(last.id, [{ lineId: last.lines[0]!, qty: 1 }], { statedGrossForeign: 17.18 })
  assert.deepEqual(await s.grosses(last.id), ['17.18', '17.18'])
  // A stated figure far from the lines (a real difference) is not taken up by the last refund.
  const short = await s.order(HALF)
  await s.refund(short.id, [{ lineId: short.lines[0]!, qty: 1 }], { statedGrossForeign: 12 })
  await s.refund(short.id, [{ lineId: short.lines[0]!, qty: 1 }])
  assert.deepEqual(await s.grosses(short.id), ['12.00', '17.18'])
})

test('[db] a deleted earlier refund does not count; one that stands does', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await s.order(units('28.64', '5.73', '34.37'))
  const first = await s.refund(o.id, [{ lineId: o.lines[0]!, qty: 1 }])
  await s.db.salesOrderRefund.updateMany({ where: { orderId: o.id, creditNoteNumber: first.creditNoteNumber }, data: { deletedAt: new Date() } })
  // What a deleted refund took back was not given back, so the other unit alone is not the last of the order: its own figure.
  await s.refund(o.id, [{ lineId: o.lines[0]!, qty: 1 }])
  assert.deepEqual(await s.grosses(o.id), ['17.18'])
})

test('[db] three parts with shipping and an amount-only refund add up to the invoice', { skip }, async (t) => {
  const s = await scenario(t)
  // Lines 14.32 + 14.32, shipping 5.01: VAT 2.86 + 2.86 + 1.00, invoice 40.37. Each part on its own: 17.18, 17.18 and 6.01.
  const spec: OrderSpec = { lines: [{ net: '14.32', tax: '2.86', qty: 1 }, { net: '14.32', tax: '2.86', qty: 1 }], shipping: '5.01', tax: '6.72', total: '40.37' }
  const o = await s.order(spec)
  await s.refund(o.id, [{ lineId: o.lines[0]!, qty: 1 }])
  await s.refund(o.id, [{ shipping: 5.01 }])
  await s.refund(o.id, [{ lineId: o.lines[1]!, qty: 1 }])
  assert.deepEqual(await s.grosses(o.id), ['17.18', '6.01', '17.18'])
  // Goodwill first, then the goods: what is left of net after the last is more than rounding, so nothing is taken up.
  const g = await s.order(units('28.64', '5.73', '34.37'))
  await s.refund(g.id, [{ goodwill: 5 }])
  await s.refund(g.id, [{ lineId: g.lines[0]!, qty: 1 }])
  assert.deepEqual(await s.grosses(g.id), ['6.00', '17.18'])
  // An amount that takes the last of the order after one unit is closed like a unit.
  const h = await s.order(units('28.64', '5.73', '34.37'))
  await s.refund(h.id, [{ lineId: h.lines[0]!, qty: 1 }])
  await s.refund(h.id, [{ goodwill: 14.32 }])
  assert.deepEqual(await s.grosses(h.id), ['17.18', '17.19'])
})

test('[db] two refunds of the two halves recorded at the same time still add up', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await s.order(units('28.64', '5.73', '34.37'))
  await Promise.all([s.refund(o.id, [{ lineId: o.lines[0]!, qty: 1 }]), s.refund(o.id, [{ lineId: o.lines[0]!, qty: 1 }])])
  assert.deepEqual((await s.grosses(o.id)).sort(), ['17.18', '17.19'])
})

test('[db] the "Refund in WooCommerce" task of a shop order asks for the figure the credit note totals', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await s.order(units('28.64', '5.73', '34.37'))
  await s.db.shoppingOrderLink.create({ data: { orderId: o.id, connector: 'woocommerce', externalOrderId: `SC-${randomUUID().slice(0, 8)}` } })
  await s.refund(o.id, [{ lineId: o.lines[0]!, qty: 1 }])
  await s.refund(o.id, [{ lineId: o.lines[0]!, qty: 1 }])
  const tasks = await s.db.wmsOperatorTask.findMany({ where: { orderId: o.id, reason: 'SHOP_REFUND_DUE' }, orderBy: { createdAt: 'asc' }, select: { payload: true } })
  assert.deepEqual(tasks.map((task) => (task.payload as { shopRefund: { grossForeign: string } }).shopRefund.grossForeign), ['17.18', '17.19'])
})

test('[db] an order outside the scheme freezes no figure', { skip }, async (t) => {
  const s = await scenario(t)
  const o = await s.order({ ...units('28.64', '5.73', '34.37'), scheme: false })
  await s.refund(o.id, [{ lineId: o.lines[0]!, qty: 1 }])
  await s.refund(o.id, [{ lineId: o.lines[0]!, qty: 1 }])
  assert.deepEqual(await s.grosses(o.id), [null, null])
})

/**
 * A GIFT CARD bears no VAT and its posted invoice line says so. Goods 10.03 + 10.03 and shipping 5.03 at 19% (VAT 4.77), a card of 25.00,
 * invoice 54.86. Each part on its own comes to 11.94, 11.94, 5.99 and 25.00: a penny more than the invoice.
 */
type CardPart = 0 | 1 | 'shipping' | 'card'
for (const sequence of [[0, 1, 'shipping', 'card'], [0, 1, 'card', 'shipping'], ['card', 0, 'shipping', 1]] as CardPart[][]) {
  test(`[db] a scheme order with a gift card adds up to the invoice, refunded as ${sequence.join(', ')}`, { skip }, async (t) => {
    const s = await scenario(t)
    const o = await s.order({
      lines: [{ net: '10.03', tax: '1.91', qty: 1 }, { net: '10.03', tax: '1.91', qty: 1 }, { net: '25.00', tax: '0', qty: 1 }],
      shipping: '5.03', tax: '4.77', total: '54.86', rate: '0.19', card: 2,
    })
    for (const part of sequence) {
      await s.refund(o.id, [part === 'shipping' ? { shipping: 5.03 } : { lineId: o.lines[part === 'card' ? 2 : part]!, qty: 1 }])
    }
    const grosses = await s.grosses(o.id)
    assert.equal(grosses[sequence.indexOf('card')], '25.00', 'the card goes back at its price')
    assert.equal(grosses.reduce((sum, gross) => sum + Math.round(Number(gross) * 100), 0), 5486, grosses.join(' + '))
  })
}
