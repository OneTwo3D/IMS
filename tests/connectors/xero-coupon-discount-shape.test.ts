import assert from 'node:assert/strict'
import test from 'node:test'

import { buildSalesInvoicePayload } from '@/lib/connectors/xero/invoices'
import { couponLineTakesDiscountShape, couponShapeUpdateGuard, orderHasCouponDiscountShapeInvoice } from '@/lib/domain/accounting/coupon-discount-shape'
import { lineTakesDiscountShape, planCouponDiscountLines } from '@/lib/connectors/xero/coupon-discount-lines'
import type { XeroTaxRateOf } from '@/lib/connectors/xero/write-path'
import {
  COUPON_DISCOUNT_ENABLED_AT_KEY,
  COUPON_DISCOUNT_PAYLOAD_KEY,
  COUPON_DISCOUNT_SWITCH_KEY,
  couponDiscountShapeEffective,
  couponsAllowDiscountShape,
  payloadHasCouponDiscountShape,
} from '@/lib/domain/accounting/coupon-discount-shape'
import { postedInvoicePayloadProjection, postedTaxCodesFromPayload } from '@/lib/domain/sales/posted-invoice-tax-codes'

type Line = { Description?: string; Quantity: number; UnitAmount: number; AccountCode?: string; TaxType?: string; DiscountAmount?: number; TaxAmount?: number; ItemCode?: string }
type InvoiceInput = Parameters<typeof buildSalesInvoicePayload>[0]

const RATES: Record<string, number> = { OUTPUT2: 20, OUTPUT: 5, ZERORATEDOUTPUT: 0, EC: 0 }
const rateOf: XeroTaxRateOf = (t) => (t in RATES ? RATES[t]! : null)

// An independent model of what Xero holds, per line and rounded to 2dp (half away from zero), honouring an explicit TaxAmount.
const r2 = (x: number): number => Math.sign(x) * Math.round(Math.abs(x) * 100 + 1e-9) / 100
function xeroDocument(payload: Record<string, unknown>): { net: number; tax: number; byAccount: Map<string, number>; taxByType: Map<string, number> } {
  const inclusive = payload.LineAmountsIncludeTax === true || payload.LineAmountTypes === 'Inclusive'
  let net = 0, tax = 0
  const byAccount = new Map<string, number>(), taxByType = new Map<string, number>()
  for (const l of payload.LineItems as Line[]) {
    const amount = r2(l.Quantity * l.UnitAmount - (l.DiscountAmount ?? 0))
    const rate = l.TaxType === undefined || l.TaxType === 'NONE' ? 0 : RATES[l.TaxType]!
    const natural = inclusive ? r2(amount - amount / (1 + rate / 100)) : r2((amount * rate) / 100)
    const lineTax = l.TaxAmount ?? natural
    net += inclusive ? amount - lineTax : amount
    tax += lineTax
    byAccount.set(l.AccountCode ?? '', r2((byAccount.get(l.AccountCode ?? '') ?? 0) + (inclusive ? amount - lineTax : amount)))
    taxByType.set(l.TaxType ?? '', r2((taxByType.get(l.TaxType ?? '') ?? 0) + lineTax))
  }
  return { net: r2(net), tax: r2(tax), byAccount, taxByType }
}

type L = { description?: string; quantity: number; unitAmount: number; taxType: string; discountAmount?: number; accountCode?: string; itemCode?: string }
function invoice(lines: L[], extra: Partial<InvoiceInput> = {}, shape = false): InvoiceInput {
  return {
    invoiceNumber: 'INV-1', contactName: 'C', date: '2026-12-01', currency: 'GBP',
    lines: lines.map((l, i) => ({ description: l.description ?? `Item ${i + 1}`, accountCode: l.accountCode ?? '200', ...l })),
    discountAccountCode: '220',
    ...(shape ? { couponDiscountToAccount: true } : {}),
    ...extra,
  } as InvoiceInput
}
const build = (data: InvoiceInput, baseCurrency = 'GBP') => buildSalesInvoicePayload(data, 'AUTHORISED', 'contact', new Set(), baseCurrency, null, rateOf)

/** The identity proof: same NET and same TAX per tax type, the discount (only) moved from the sales account to the discount account. */
function assertIdentical(lines: L[], extra: Partial<InvoiceInput> = {}, baseCurrency = 'GBP'): { netted: Record<string, unknown>; split: Record<string, unknown> } {
  const netted = build(invoice(lines, extra, false), baseCurrency)
  const split = build(invoice(lines, extra, true), baseCurrency)
  const a = xeroDocument(netted), b = xeroDocument(split)
  assert.equal(b.tax, a.tax, 'document tax identical')
  assert.equal(r2(b.net), r2(a.net), 'document net identical')
  assert.deepEqual([...b.taxByType].filter(([, v]) => v !== 0).sort(), [...a.taxByType].filter(([, v]) => v !== 0).sort(), 'tax per tax type identical')
  assert.equal(r2(b.net + b.tax), r2(a.net + a.tax), 'total with tax identical')
  return { netted, split }
}

test('shape OFF (no stamp): the payload is exactly what it always was, DiscountAmount netted on the line', () => {
  const data = invoice([{ quantity: 2, unitAmount: 50, taxType: 'OUTPUT2', discountAmount: 10 }])
  const payload = build(data)
  const items = payload.LineItems as Line[]
  assert.equal(items.length, 1)
  assert.equal(items[0]!.DiscountAmount, 10)
  assert.equal(items[0]!.AccountCode, '200')
})

test('shape ON: the goods line is gross on 200 and the coupon is its own negative line on the discount account at the line tax type', () => {
  const { split } = assertIdentical([{ quantity: 2, unitAmount: 50, taxType: 'OUTPUT2', discountAmount: 10, itemCode: 'W1' }])
  const items = split.LineItems as Line[]
  assert.equal(items.length, 2)
  assert.equal(items[0]!.DiscountAmount, undefined)
  assert.equal(items[0]!.UnitAmount, 50)
  assert.equal(items[0]!.AccountCode, '200')
  assert.equal(items[0]!.ItemCode, 'W1')
  assert.deepEqual({ q: items[1]!.Quantity, u: items[1]!.UnitAmount, a: items[1]!.AccountCode, t: items[1]!.TaxType, item: items[1]!.ItemCode }, { q: 1, u: -10, a: '220', t: 'OUTPUT2', item: undefined })
  const doc = xeroDocument(split)
  assert.equal(doc.byAccount.get('200'), 100)
  assert.equal(doc.byAccount.get('220'), -10)
})

test('mixed VAT rates, zero-rated and no-tax lines: each discount line carries its own line tax type; zero-rated stays tax-free', () => {
  const { split } = assertIdentical([
    { quantity: 1, unitAmount: 100, taxType: 'OUTPUT2', discountAmount: 20 },
    { quantity: 3, unitAmount: 19.99, taxType: 'OUTPUT', discountAmount: 5.01 },
    { quantity: 2, unitAmount: 40, taxType: 'ZERORATEDOUTPUT', discountAmount: 8 },
    { quantity: 1, unitAmount: 12.5, taxType: 'OUTPUT2' },
  ])
  const items = split.LineItems as Line[]
  assert.deepEqual(items.slice(4).map((l) => [l.TaxType, l.UnitAmount]), [['OUTPUT2', -20], ['OUTPUT', -5.01], ['ZERORATEDOUTPUT', -8]])
  assert.equal(items.slice(4).every((l) => l.AccountCode === '220'), true)
})

test('VAT-inclusive invoice: discount lines are gross with the VAT extracted, like the goods lines, and the tax is identical', () => {
  const { split } = assertIdentical([
    { quantity: 1, unitAmount: 119.99, taxType: 'OUTPUT2', discountAmount: 24 },
    { quantity: 2, unitAmount: 10.5, taxType: 'OUTPUT', discountAmount: 2.1 },
    { quantity: 1, unitAmount: 15, taxType: 'ZERORATEDOUTPUT', discountAmount: 3 },
  ], { lineAmountsIncludeTax: true })
  assert.equal(split.LineAmountTypes, 'Inclusive')
})

test('foreign currency: same lines, same shape, rate stamped, tax identical', () => {
  const { split } = assertIdentical(
    [{ quantity: 4, unitAmount: 24.95, taxType: 'OUTPUT2', discountAmount: 9.98 }, { quantity: 1, unitAmount: 55, taxType: 'ZERORATEDOUTPUT', discountAmount: 5.5 }],
    { currency: 'EUR', currencyRateToBase: 1.17 },
  )
  assert.equal(split.CurrencyCode, 'EUR')
  assert.equal(split.CurrencyRate, 1.17)
})

test('a free (100%) line is not a discount: it stays netted, the other line splits', () => {
  const lines: L[] = [{ quantity: 1, unitAmount: 40, taxType: 'OUTPUT2', discountAmount: 40 }, { quantity: 1, unitAmount: 40, taxType: 'OUTPUT2', discountAmount: 4 }]
  assert.equal(lineTakesDiscountShape(invoice(lines).lines[0]!), false)
  const { split } = assertIdentical(lines)
  const items = split.LineItems as Line[]
  assert.equal(items.length, 3)
  assert.equal(items[0]!.DiscountAmount, 40)
  assert.equal(items[1]!.DiscountAmount, undefined)
  assert.equal(items[2]!.UnitAmount, -4)
})

test('the order-level residual and shipping are unchanged and follow the coupon lines', () => {
  const { split } = assertIdentical(
    [{ quantity: 1, unitAmount: 100, taxType: 'OUTPUT2', discountAmount: 10 }],
    { shippingAmount: 5, shippingAccountCode: '260', shippingTaxType: 'OUTPUT2', discountAmount: 3, discountTaxType: 'OUTPUT2' },
  )
  const items = split.LineItems as Line[]
  assert.deepEqual(items.map((l) => l.AccountCode), ['200', '220', '260', '220'])
  assert.equal(items[3]!.Description, 'Order discount')
})

test('ROUNDING PENNIES: a deterministic sweep of quantities, 4dp prices, discounts and rates keeps the tax identical, exclusive and inclusive', () => {
  let seed = 123456789
  const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296 }
  const types = ['OUTPUT2', 'OUTPUT', 'ZERORATEDOUTPUT'] as const
  let overrides = 0, cases = 0
  for (let n = 0; n < 4000; n++) {
    const inclusive = n % 2 === 1
    const lines: L[] = []
    for (let k = 0, count = 1 + Math.floor(rnd() * 3); k < count; k++) {
      const quantity = 1 + Math.floor(rnd() * 5)
      const unitAmount = Math.round((0.05 + rnd() * 90) * 10000) / 10000
      const gross = Math.round(quantity * unitAmount * 100) / 100
      const discountAmount = Math.round(rnd() * gross * 0.9 * 100) / 100
      lines.push({ quantity, unitAmount, taxType: types[Math.floor(rnd() * 3)]!, discountAmount: discountAmount > 0 ? discountAmount : undefined })
    }
    if (!lines.some((l) => l.discountAmount)) continue
    cases++
    const { split } = assertIdentical(lines, inclusive ? { lineAmountsIncludeTax: true } : {})
    overrides += (split.LineItems as Line[]).filter((l) => l.TaxAmount !== undefined).length
  }
  assert.ok(cases > 3500)
  assert.ok(overrides > 0)
})

test('a penny case: 33.33 gross, 10.01 discount at 20% pins the discount line tax; the TaxAmount is ALWAYS explicit (netted tax less goods tax)', () => {
  // netted: tax(23.32) = 4.66 ; goods tax(33.33) = 6.67 -> discount line -2.01 (natural -2.00 would be a penny off)
  const split = build(invoice([{ quantity: 1, unitAmount: 33.33, taxType: 'OUTPUT2', discountAmount: 10.01 }], {}, true)).LineItems as Line[]
  assert.equal(split[1]!.TaxAmount, -2.01)
  const clean = build(invoice([{ quantity: 1, unitAmount: 100, taxType: 'OUTPUT2', discountAmount: 20 }], {}, true)).LineItems as Line[]
  assert.equal(clean[1]!.TaxAmount, -20 * 0.2 + 0, 'sent even where rounding agrees')
})

test('refuses, never guesses: a tax type whose rate is not known, and a missing discount account', () => {
  assert.throws(() => build(invoice([{ quantity: 1, unitAmount: 10, taxType: 'MYSTERY', discountAmount: 1 }], {}, true)), /rate of tax type MYSTERY is not known/)
  assert.throws(
    () => planCouponDiscountLines({ lines: invoice([{ quantity: 1, unitAmount: 10, taxType: 'OUTPUT2', discountAmount: 1 }]).lines, inclusive: false, discountAccountCode: '220', rateOf: undefined, what: 'X' }),
    /not known/,
  )
  assert.throws(() => build({ ...invoice([{ quantity: 1, unitAmount: 10, taxType: 'OUTPUT2', discountAmount: 1 }], {}, true), discountAccountCode: undefined }), /no discount account/)
  // A document with no discounted line never needs the list.
  assert.doesNotThrow(() => buildSalesInvoicePayload(invoice([{ quantity: 1, unitAmount: 10, taxType: 'OUTPUT2' }], {}, true), 'AUTHORISED', 'c', new Set(), 'GBP'))
})

test('the effective date: ON and stamped and reached; a missing, unreadable or future stamp is OFF', () => {
  const now = new Date('2026-12-10T12:00:00Z')
  const on = { key: COUPON_DISCOUNT_SWITCH_KEY, value: 'true' }
  assert.equal(couponDiscountShapeEffective([on, { key: COUPON_DISCOUNT_ENABLED_AT_KEY, value: '2026-12-10T11:59:59Z' }], now), true)
  assert.equal(couponDiscountShapeEffective([on, { key: COUPON_DISCOUNT_ENABLED_AT_KEY, value: '2026-12-11T00:00:00Z' }], now), false)
  assert.equal(couponDiscountShapeEffective([on], now), false)
  assert.equal(couponDiscountShapeEffective([on, { key: COUPON_DISCOUNT_ENABLED_AT_KEY, value: 'soon' }], now), false)
  assert.equal(couponDiscountShapeEffective([{ key: COUPON_DISCOUNT_SWITCH_KEY, value: 'false' }, { key: COUPON_DISCOUNT_ENABLED_AT_KEY, value: '2026-01-01T00:00:00Z' }], now), false)
  assert.equal(couponDiscountShapeEffective([], now), false)
})

test('coupons: genuine only; store credit, unknown types and the 100% warranty and giveaway codes keep the netted shape', () => {
  assert.equal(couponsAllowDiscountShape([{ code: 'SAVE10', kind: 'DISCOUNT' }]), true)
  assert.equal(couponsAllowDiscountShape([]), false)
  assert.equal(couponsAllowDiscountShape([{ code: 'SAVE10', kind: 'DISCOUNT' }, { code: 'GC', kind: 'STORE_CREDIT' }]), false)
  assert.equal(couponsAllowDiscountShape([{ code: 'X', kind: 'UNKNOWN' }]), false)
  assert.equal(couponsAllowDiscountShape([{ code: ' Warranty100 ', kind: 'DISCOUNT' }]), false)
  assert.equal(couponsAllowDiscountShape([{ code: 'DISCOUNT100', kind: 'DISCOUNT' }]), false)
})

test('the shape is recorded per invoice: the payload stamp is read by the refund fence and survives retention compaction', () => {
  const payload = { lines: [{ description: 'x', quantity: 1, unitAmount: 1, accountCode: '200', taxType: 'OUTPUT2', discountAmount: 0.1 }], [COUPON_DISCOUNT_PAYLOAD_KEY]: true }
  assert.equal(payloadHasCouponDiscountShape(payload), true)
  assert.equal(payloadHasCouponDiscountShape({ ...payload, [COUPON_DISCOUNT_PAYLOAD_KEY]: 'true' }), false)
  assert.equal(payloadHasCouponDiscountShape({ lines: [] }), false)
  assert.equal(postedTaxCodesFromPayload(payload)?.couponDiscountToAccount, true)
  assert.equal(postedTaxCodesFromPayload({ lines: payload.lines })?.couponDiscountToAccount, undefined)
  const compacted = postedInvoicePayloadProjection(payload)
  assert.equal(postedTaxCodesFromPayload(compacted)?.couponDiscountToAccount, true, 'a compacted row still says which shape it was posted in')
})

test('one arithmetic: the importer\'s stamp and the connector\'s split agree on a line discounted to within a fraction of a penny of its price', () => {
  for (const [q, u, d] of [[1, 10, 9.999], [1, 10, 9.996], [3, 3.3333, 9.9999], [1, 10, 10], [2, 0.004, 0.004], [1, 5, 4.99]] as const) {
    const line = { description: 'x', accountCode: '200', quantity: q, unitAmount: u, discountAmount: d, taxType: 'OUTPUT2' }
    assert.equal(couponLineTakesDiscountShape(line), lineTakesDiscountShape(line), `${q} x ${u} - ${d}`)
  }
  assert.equal(couponLineTakesDiscountShape({ quantity: 1, unitAmount: 10, discountAmount: 9.999 }), false, 'rounds to a free line')
})

function stampedClient(rows: Array<{ id: string; type: string; status: string; referenceId: string; stamped: boolean }>) {
  return {
    accountingSyncLog: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) => {
        return rows.find((r) => r.type === where.type && r.referenceId === where.referenceId && r.stamped) ?? null
      },
    },
  }
}

test('UPDATE GUARD: an update of a new-shape invoice is refused, whatever state the update row itself is in; netted and other orders proceed', async () => {
  const rows = [
    { id: 'c1', type: 'SALES_INVOICE', status: 'SYNCED', referenceId: 'so-1', stamped: true },
    { id: 'u1', type: 'SALES_INVOICE_UPDATE', status: 'PROCESSING', referenceId: 'so-1', stamped: false },
    { id: 'c2', type: 'SALES_INVOICE', status: 'SYNCED', referenceId: 'so-2', stamped: false },
  ]
  const client = stampedClient(rows)
  assert.match((await couponShapeUpdateGuard(client, 'so-1', 'INV-1')) ?? '', /posted with its coupon discount on the discount account/)
  assert.equal(await couponShapeUpdateGuard(client, 'so-2', 'INV-2'), null)
  assert.equal(await couponShapeUpdateGuard(client, 'so-3', 'INV-3'), null)
  // FAIL CLOSED: a stamped create still queued (nothing posted yet) also blocks; whatever its status.
  assert.equal(await orderHasCouponDiscountShapeInvoice(stampedClient([{ id: 'c', type: 'SALES_INVOICE', status: 'PENDING', referenceId: 'so-9', stamped: true }]), 'so-9'), true)
  assert.equal(await orderHasCouponDiscountShapeInvoice(stampedClient([{ id: 'c', type: 'SALES_INVOICE', status: 'CANCELLED', referenceId: 'so-9', stamped: true }]), 'so-9'), true)
})

test('REFUND GUARD fails closed: the stamped invoice row decides, so a posted record that reads as null cannot hide a new-shape order (source pin: the refund service asks the stamped rows at creation and on retry)', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync('lib/domain/sales/refund-service.ts', 'utf8')
  assert.equal((src.match(/orderHasCouponDiscountShapeInvoice\(tx,/g) ?? []).length, 2)
  assert.match(src, /quarantine: true as const \}/)
})
