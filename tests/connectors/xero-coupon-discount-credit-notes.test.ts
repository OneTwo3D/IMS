import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import type { CreditNoteData, InvoiceData } from '@/lib/connectors/types'
import type { XeroTaxRateOf } from '@/lib/connectors/xero/write-path'
import { couponRefundShare, postedCreditNoteLineNet } from '@/lib/domain/accounting/coupon-discount-shape'
import { toDecimal } from '@/lib/domain/math/decimal'

/**
 * Credit notes and updates for the coupon-discount shape. Xero is never contacted: its request bodies are captured, and an independent model of what Xero would hold (per line, to the
 * penny, honouring an explicit TaxAmount) proves the discount-shaped credit note carries exactly the total, the tax and the tax per tax type of the NETTED credit note IMS raises today, with
 * the discount (only) moved from the sales account to the discount account.
 */
const sent: Array<{ url: string; body: Record<string, unknown> }> = []
const RATES: Record<string, number> = { OUTPUT2: 20, OUTPUT: 5, ZERORATEDOUTPUT: 0 }
const rateOf: XeroTaxRateOf = (t) => (t in RATES ? RATES[t]! : null)
let ratesKnown = true
/** What the mocked Xero answers for Total / TotalTax: null = echo nothing. */
let answerTotals: { Total: number; TotalTax: number } | 'model' | null = null
// Imported AFTER the mocks below are registered (the module reads the stored tax-rate list).
const lastBodyModel = async (body: Record<string, unknown>) => (await import('@/lib/connectors/xero/coupon-totals-check')).modelSentDocumentTotals(body, rateOf)

mock.module('@/lib/base-currency', { namedExports: { getBaseCurrencyCode: async () => 'GBP', resolveBaseCurrencyCode: async () => 'GBP' } })
mock.module('@/lib/connectors/xero/api', {
  namedExports: {
    xeroGet: async () => ({ ok: true, status: 200, data: { CreditNotes: [] } }),
    xeroPost: async (path: string, body: Record<string, unknown>) => {
      sent.push({ url: path, body })
      const m = answerTotals === 'model' ? await lastBodyModel(body) : null
      const totals = answerTotals === null ? {} : answerTotals === 'model' ? { Total: Number(m!.total), TotalTax: Number(m!.tax) } : answerTotals
      return { ok: true, status: 200, data: { CreditNotes: [{ CreditNoteID: 'cn-1', ...totals }], Invoices: [{ InvoiceID: 'inv-1', InvoiceNumber: 'INV-1', Status: 'AUTHORISED', ...totals }] } }
    },
    xeroPut: async (path: string, body: Record<string, unknown>) => { sent.push({ url: path, body }); return { ok: true, status: 200, data: { CreditNotes: [{ CreditNoteID: 'cn-1' }], Invoices: [{ InvoiceID: 'inv-1', InvoiceNumber: 'INV-1', Status: 'AUTHORISED' }] } } },
  },
})
mock.module('@/lib/connectors/xero/contacts', { namedExports: { findOrCreateContact: async () => ({ success: true, contactId: 'contact-1' }) } })
mock.module('@/lib/connectors/xero/items', { namedExports: { findOrCreateItem: async (code: string) => ({ success: true, itemId: `item-${code}`, isTracked: false }) } })
mock.module('@/lib/connectors/xero/settings', { namedExports: { getXeroSettings: async () => ({ xero_rounding_difference_account: '860' }) } })
mock.module('@/lib/connectors/xero/tax-rate-lookup', { namedExports: { loadStoredXeroRateOf: async () => (ratesKnown ? { ok: true, rateOf } : { ok: false, error: 'The stored Xero tax-rate list is empty.' }) } })

test.beforeEach(() => { sent.length = 0; ratesKnown = true; answerTotals = null })

type Wire = { Description?: string; Quantity: number; UnitAmount: number; AccountCode?: string; TaxType?: string; TaxAmount?: number; ItemCode?: string; DiscountAmount?: number }

const r2 = (x: number): number => Math.sign(x) * Math.round(Math.abs(x) * 100 + 1e-9) / 100
/** What Xero holds for a body: per line, rounded to the penny, an explicit TaxAmount honoured. Net is ex-tax (a tax-inclusive document carves its tax out of the line). */
function xeroDocument(body: Record<string, unknown>) {
  const inclusive = body.LineAmountTypes === 'Inclusive'
  let net = 0, tax = 0
  const byAccount = new Map<string, number>(), taxByType = new Map<string, number>()
  // the line's amount as the customer sees it (what the line is on a tax-inclusive document, net plus tax on an exclusive one), by account
  const grossByAccount = new Map<string, number>()
  for (const l of body.LineItems as Wire[]) {
    const amount = r2(l.Quantity * l.UnitAmount - (l.DiscountAmount ?? 0))
    const rate = l.TaxType === undefined || l.TaxType === 'NONE' ? 0 : RATES[l.TaxType]!
    const natural = inclusive ? r2(amount - amount / (1 + rate / 100)) : r2((amount * rate) / 100)
    const lineTax = l.TaxAmount ?? natural
    const lineNet = inclusive ? r2(amount - lineTax) : amount
    net += lineNet
    tax += lineTax
    byAccount.set(l.AccountCode ?? '', r2((byAccount.get(l.AccountCode ?? '') ?? 0) + lineNet))
    grossByAccount.set(l.AccountCode ?? '', r2((grossByAccount.get(l.AccountCode ?? '') ?? 0) + lineNet + lineTax))
    taxByType.set(l.TaxType ?? '', r2((taxByType.get(l.TaxType ?? '') ?? 0) + lineTax))
  }
  return { net: r2(net), tax: r2(tax), total: r2(net + tax), byAccount, grossByAccount, taxByType }
}

type L = { description?: string; quantity: number; unitAmount: number; taxType: string; couponDiscountShare?: number; accountCode?: string; noTaxKind?: string }
const credit = (lines: L[], extra: Partial<CreditNoteData> = {}): CreditNoteData => ({
  creditNoteNumber: 'CN-1', contactName: 'C', date: '2026-12-06', currency: 'GBP',
  lines: lines.map((l, i) => ({ description: l.description ?? `Item ${i + 1}`, accountCode: '200', ...l })) as CreditNoteData['lines'],
  ...extra,
})
const shaped = (lines: L[], extra: Partial<CreditNoteData> = {}) => credit(lines, { couponDiscountToAccount: true, discountAccountCode: '220', ...extra })

async function post(data: CreditNoteData) {
  const { pushCreditNote } = await import('@/lib/connectors/xero/credit-notes')
  const result = await pushCreditNote(data, 'AUTHORISED')
  return { result, body: sent.at(-1)?.body }
}

/** The proof: the shaped credit note and the netted one hold the same net, tax, total and tax per tax type; the shares only moved from the sales account to the discount account. */
async function assertIdentical(lines: L[], extra: Partial<CreditNoteData> = {}) {
  const netted = await post(credit(lines.map(({ couponDiscountShare: _share, ...l }) => l), extra))
  const split = await post(shaped(lines, extra))
  assert.equal(netted.result.success, true)
  assert.equal(split.result.success, true, split.result.error)
  const a = xeroDocument(netted.body!), b = xeroDocument(split.body!)
  assert.equal(b.tax, a.tax, 'document tax identical')
  assert.equal(b.total, a.total, 'total with tax identical')
  assert.equal(b.net, a.net, 'net identical')
  assert.deepEqual([...b.taxByType].filter(([, v]) => v !== 0).sort(), [...a.taxByType].filter(([, v]) => v !== 0).sort(), 'tax per tax type identical')
  // The shares are on the discount account, negative like the invoice's discount line: on a tax-inclusive document the line is gross with its VAT carved out, on an exclusive one the net is the share.
  const shares = lines.reduce((sum, l) => sum + (l.couponDiscountShare ?? 0), 0)
  const inclusive = Boolean(extra.lineAmountsIncludeTax)
  assert.equal(r2((inclusive ? b.grossByAccount : b.byAccount).get('220') ?? 0), r2(inclusive ? -shares : -shares), 'the shares are on the discount account')
  if (!inclusive) assert.equal(r2((b.byAccount.get('200') ?? 0) + (b.byAccount.get('220') ?? 0)), r2(a.byAccount.get('200') ?? 0), 'goods plus discount are the netted sales')
  assert.equal(r2((b.grossByAccount.get('200') ?? 0) + (b.grossByAccount.get('220') ?? 0)), r2(a.grossByAccount.get('200') ?? 0), 'goods plus discount, with their tax, are the netted sales with its tax')
  return { netted: netted.body!, split: split.body! }
}

test('SHAPE ON: the goods line is at full price on 200 and the share is its own negative line on the discount account at the same tax type; total and tax unchanged', async () => {
  const { split } = await assertIdentical([{ quantity: 2, unitAmount: 45, taxType: 'OUTPUT2', couponDiscountShare: 10 }])
  const items = split.LineItems as Wire[]
  assert.equal(items.length, 2)
  assert.deepEqual([items[0]!.Quantity, items[0]!.UnitAmount, items[0]!.AccountCode, items[0]!.TaxType], [2, 50, '200', 'OUTPUT2'])
  assert.deepEqual([items[1]!.Quantity, items[1]!.UnitAmount, items[1]!.AccountCode, items[1]!.TaxType], [1, -10, '220', 'OUTPUT2'])
  assert.equal(items[1]!.TaxAmount, -2, 'explicit tax: tax of the netted 90.00 (18.00) less tax of the goods 100.00 (20.00)')
})

test('the explicit tax is the netted line\'s tax less the goods line\'s tax, whatever the rounding', async () => {
  const { split } = await assertIdentical([{ quantity: 1, unitAmount: 0.05, taxType: 'OUTPUT2', couponDiscountShare: 0.05 }])
  const items = split.LineItems as Wire[]
  assert.equal(items[1]!.TaxAmount, -0.01, 'netted 0.05 -> 0.01 tax; goods 0.10 -> 0.02 tax: the pair is -0.01')
})

test('PARTIAL, FULL and MULTIPLE refunds, VAT-exclusive: every one equals its netted credit note; the shares of refunds that sum to the line sum to its discount', async () => {
  // 3 x 33.33 = 99.99, discount 10.01 (net 89.98), refunded a unit at a time
  const line = { quantity: 3, unitAmount: 33.33, discountAmount: 10.01 }
  let before = toDecimal(0)
  let shareSum = 0
  for (let i = 0; i < 3; i++) {
    const unitNet = 29.9933
    const net = postedCreditNoteLineNet({ quantity: 1, unitAmount: unitNet })
    const share = couponRefundShare({ ...line, refundedBefore: before, refunding: net }).toNumber()
    before = before.add(net)
    shareSum = r2(shareSum + share)
    await assertIdentical([{ quantity: 1, unitAmount: unitNet, taxType: 'OUTPUT2', couponDiscountShare: share }])
  }
  assert.equal(shareSum, 10.01)
})

test('rounding pennies and a sweep: many prices, discounts, quantities and rates, exclusive and inclusive, all identical to the netted credit note', async () => {
  let seed = 4242
  const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
  const types = ['OUTPUT2', 'OUTPUT', 'ZERORATEDOUTPUT']
  let refused = 0
  for (let i = 0; i < 400; i++) {
    const quantity = [1, 1, 2, 3, 7, 12][Math.floor(rand() * 6)]!
    const netUnit = r2(0.01 + rand() * 90)
    const share = r2(0.01 + rand() * 30)
    const inclusive = rand() < 0.4
    const lines: L[] = [{ quantity, unitAmount: netUnit, taxType: types[Math.floor(rand() * 3)]!, couponDiscountShare: share }]
    if (rand() < 0.5) lines.push({ quantity: 1, unitAmount: r2(1 + rand() * 40), taxType: types[Math.floor(rand() * 3)]!, couponDiscountShare: r2(rand() * 9) })
    try {
      await assertIdentical(lines, { lineAmountsIncludeTax: inclusive })
    } catch (error) {
      // the ONLY acceptable failure is the exact-price refusal; everything else is a real difference
      if (!/cannot be priced at/.test(String(error instanceof Error ? error.message : error))) throw new Error(`${JSON.stringify(lines)} inclusive=${inclusive}: ${String(error)}`)
      refused++
    }
  }
  assert.ok(refused < 40, `the exact-price refusal stays rare (${refused} of 400)`)
})

test('MIXED RATES in one credit note: each line takes the tax type of its own order line', async () => {
  const { split } = await assertIdentical([
    { quantity: 1, unitAmount: 80, taxType: 'OUTPUT2', couponDiscountShare: 20 },
    { quantity: 2, unitAmount: 12.5, taxType: 'OUTPUT', couponDiscountShare: 5 },
    { quantity: 1, unitAmount: 30, taxType: 'ZERORATEDOUTPUT', couponDiscountShare: 6 },
    { quantity: 1, unitAmount: 15, taxType: 'OUTPUT2' },
  ])
  const items = split.LineItems as Wire[]
  assert.equal(items.length, 4 + 3)
  assert.deepEqual(items.slice(4).map((l) => [l.TaxType, l.AccountCode, l.UnitAmount]), [['OUTPUT2', '220', -20], ['OUTPUT', '220', -5], ['ZERORATEDOUTPUT', '220', -6]])
})

test('VAT-INCLUSIVE credit note: the discount line is gross with the VAT carved out, like the goods line', async () => {
  await assertIdentical([{ quantity: 1, unitAmount: 96, taxType: 'OUTPUT2', couponDiscountShare: 24 }], { lineAmountsIncludeTax: true })
})

test('a full-reversal credit note carrying the order total keeps its Rounding line and still equals the netted one', async () => {
  const lines: L[] = [
    { quantity: 1, unitAmount: 0.025, taxType: 'OUTPUT2', couponDiscountShare: 0.01 },
    { quantity: 1, unitAmount: 0.025, taxType: 'OUTPUT2' },
  ]
  const { netted, split } = await assertIdentical(lines, { orderTotal: 0.06 })
  assert.equal((netted.LineItems as Wire[]).at(-1)!.Description, 'Rounding adjustment')
  assert.equal((split.LineItems as Wire[]).at(-1)!.Description, 'Rounding adjustment')
})

test('the order of the lines is kept: the first N items are the IMS lines with their quantities, the discount lines follow, then rounding', async () => {
  const { split } = await assertIdentical([
    { quantity: 3, unitAmount: 9.9967, taxType: 'OUTPUT2', couponDiscountShare: 2 },
    { quantity: 1, unitAmount: 5, taxType: 'OUTPUT2' },
  ])
  const items = split.LineItems as Wire[]
  assert.deepEqual(items.slice(0, 2).map((l) => l.Quantity), [3, 1])
  assert.match(items[2]!.Description ?? '', /^Coupon discount: Item 1$/)
})

// An EU scheme (IOSS / VOEC / DDP) credit note: the treatment has retyped every goods line onto the scheme's zero-rated type and added its VAT line on NONE. The split is then at that zero-rated type with no tax, and the
// document is the netted scheme credit note's: same total, same tax per tax type (nothing on the scheme type, the refund's VAT on the VAT line).
test('SCHEME CREDIT NOTE (IOSS): goods and share on the zero-rated scheme type, the VAT line untouched; total, tax and tax per tax type equal the netted scheme credit note, foreign currency included', async () => {
  for (const currency of ['GBP', 'EUR']) {
    const { split, netted } = await assertIdentical([
      { quantity: 2, unitAmount: 45, taxType: 'ZERORATEDOUTPUT', couponDiscountShare: 10 },
      { quantity: 1, unitAmount: 12.5, taxType: 'ZERORATEDOUTPUT' },
      { description: 'IOSS VAT refunded', quantity: 1, unitAmount: 19.5, taxType: 'NONE', accountCode: '820', noTaxKind: 'eu-vat-recovery' },
    ], { currency, ...(currency === 'EUR' ? { currencyRateToBase: 0.85 } : {}) })
    const items = split.LineItems as Wire[]
    assert.equal(items.length, (netted.LineItems as Wire[]).length + 1)
    assert.deepEqual([items.at(-1)!.TaxType, items.at(-1)!.AccountCode, items.at(-1)!.UnitAmount, items.at(-1)!.TaxAmount], ['ZERORATEDOUTPUT', '220', -10, 0])
    assert.equal(xeroDocument(split).taxByType.get('NONE') ?? 0, 0)
  }
})

test('SWITCH OFF / UNSTAMPED: byte-identical to the netted credit note, whatever a line carries (the share is ignored without the stamp)', async () => {
  const lines: L[] = [{ quantity: 2, unitAmount: 45, taxType: 'OUTPUT2' }, { quantity: 1, unitAmount: 12.34, taxType: 'OUTPUT' }]
  const base = await post(credit(lines))
  const withShareNoStamp = await post(credit(lines.map((l) => ({ ...l, couponDiscountShare: 5 }))))
  assert.equal(JSON.stringify(withShareNoStamp.body), JSON.stringify(base.body))
  // and a stamped note whose lines hand back nothing is that same note too
  const stampedNoShares = await post(shaped(lines))
  assert.equal(JSON.stringify(stampedNoShares.body), JSON.stringify(base.body))
  assert.equal((base.body!.LineItems as Wire[]).length, 2)
})

test('REFUSALS leave no trace: an unknown tax rate, a missing discount account, or a line that cannot be priced exactly post nothing', async () => {
  const a = await post(shaped([{ quantity: 1, unitAmount: 40, taxType: 'MYSTERY', couponDiscountShare: 5 }]))
  assert.equal(a.result.success, false)
  assert.equal(sent.length, 0, 'nothing reached Xero')
  assert.match(a.result.error ?? '', /rate of tax type MYSTERY is not known/)
  const b = await post(credit([{ quantity: 1, unitAmount: 40, taxType: 'OUTPUT2', couponDiscountShare: 5 }], { couponDiscountToAccount: true }))
  assert.equal(b.result.success, false)
  assert.match(b.result.error ?? '', /no discount account came with it/)
  // 101 units cannot reproduce a whole-penny gross at four places for this price
  const c = await post(shaped([{ quantity: 101, unitAmount: 0.5555, taxType: 'OUTPUT2', couponDiscountShare: 0.01 }]))
  if (!c.result.success) assert.match(c.result.error ?? '', /cannot be priced at/)
  ratesKnown = false
  const d = await post(shaped([{ quantity: 1, unitAmount: 40, taxType: 'OUTPUT2', couponDiscountShare: 5 }]))
  assert.equal(d.result.success, false)
  assert.match(d.result.error ?? '', /stored Xero tax-rate list/)
  assert.equal(sent.length, c.result.success ? 1 : 0, 'nothing but the one exactly-priced note reached Xero')
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// SALES_INVOICE_UPDATE of a new-shape invoice keeps its shape.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

test('an UPDATE of a new-shape invoice, built stamped, is rebuilt in the new shape (gross goods on 200, the coupon on 220), with the netted update\'s total and tax; unstamped it is exactly as before', async () => {
  const { updateSalesInvoice } = await import('@/lib/connectors/xero/invoices')
  const data = (shape: boolean): InvoiceData => ({
    invoiceNumber: 'INV-1', contactName: 'C', date: '2026-12-01', currency: 'GBP', discountAccountCode: '220',
    lines: [{ description: 'Widget', accountCode: '200', quantity: 2, unitAmount: 50, taxType: 'OUTPUT2', discountAmount: 10 }],
    ...(shape ? { couponDiscountToAccount: true } : {}),
  } as InvoiceData)
  assert.equal((await updateSalesInvoice('inv-1', data(false))).success, true)
  const nettedBody = sent.at(-1)!.body
  assert.equal((await updateSalesInvoice('inv-1', data(true))).success, true)
  const shapedBody = sent.at(-1)!.body
  const a = xeroDocument(nettedBody), b = xeroDocument(shapedBody)
  assert.equal(b.tax, a.tax)
  assert.equal(b.total, a.total)
  assert.equal(b.byAccount.get('220'), -10)
  assert.equal((nettedBody.LineItems as Wire[])[0]!.DiscountAmount, 10)
  assert.equal((shapedBody.LineItems as Wire[])[0]!.DiscountAmount, undefined)
  assert.equal(sent.at(-1)!.url, 'Invoices/inv-1')
})

test('an UPDATE keeps a discount an operator added by hand netted: only the coupon-attributed part of a line discount moves to the discount account; total and tax equal the netted update\'s', async () => {
  const { updateSalesInvoice } = await import('@/lib/connectors/xero/invoices')
  const data = (extra: Record<string, unknown>): InvoiceData => ({
    invoiceNumber: 'INV-1', contactName: 'C', date: '2026-12-01', currency: 'GBP', discountAccountCode: '220', couponDiscountToAccount: true,
    // 2 x 50 = 100 gross, 10 discount of which 6 is the coupon's (4 added by hand), plus a hand-discounted line the coupon never touched
    lines: [{ description: 'Widget', accountCode: '200', quantity: 2, unitAmount: 50, taxType: 'OUTPUT2', discountAmount: 10, ...extra }, { description: 'Gadget', accountCode: '200', quantity: 1, unitAmount: 30, taxType: 'OUTPUT2', discountAmount: 3, ...(extra.couponDiscountAmount === undefined ? {} : { couponDiscountAmount: 0 }) }],
  } as InvoiceData)
  const netted = (await updateSalesInvoice('inv-1', { ...data({}), couponDiscountToAccount: false })).success && sent.at(-1)!.body
  assert.ok(netted)
  assert.equal((await updateSalesInvoice('inv-1', data({ couponDiscountAmount: 6 }))).success, true)
  const body = sent.at(-1)!.body
  const items = body.LineItems as Wire[]
  assert.equal(items[0]!.DiscountAmount, 4, 'the hand discount stays netted on the goods line')
  assert.equal(items[1]!.DiscountAmount, 3, 'a line with no coupon part keeps its whole discount netted')
  assert.equal(items.length, 3, 'one discount line, for the coupon part of the first line only')
  assert.deepEqual([items[2]!.UnitAmount, items[2]!.AccountCode], [-6, '220'])
  const a = xeroDocument(netted as Record<string, unknown>), b = xeroDocument(body)
  assert.equal(b.tax, a.tax)
  assert.equal(b.total, a.total)
  assert.deepEqual([...b.taxByType].sort(), [...a.taxByType].sort())
  // A line recording no coupon part (the importer's own invoice, the whole discount the coupon's) splits all of it, as before.
  assert.equal((await updateSalesInvoice('inv-1', data({}))).success, true)
  assert.equal(((sent.at(-1)!.body.LineItems as Wire[])[0]!).DiscountAmount, undefined)
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// The post-response check: Xero's returned Total / TotalTax against the model's prediction for the document sent.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

test('POST-RESPONSE CHECK: a credit note whose returned total or VAT differs from the prediction raises the hook (nothing is reversed, the post still succeeds); a matching one, an unstamped one and a note with no totals do not', async () => {
  const { pushCreditNote } = await import('@/lib/connectors/xero/credit-notes')
  const calls: string[] = []
  const hook = async (detail: string) => { calls.push(detail) }
  const data = shaped([{ quantity: 2, unitAmount: 45, taxType: 'OUTPUT2', couponDiscountShare: 10 }])
  // matching: Xero totals what the model says (net 90 + VAT 18 = 108)
  answerTotals = 'model'
  assert.equal((await pushCreditNote(data, 'AUTHORISED', { onCouponTotalsMismatch: hook })).success, true)
  assert.deepEqual(calls, [])
  assert.equal((await lastBodyModel(sent.at(-1)!.body))!.total, '108.00')
  // a penny of VAT off
  answerTotals = { Total: 108.01, TotalTax: 18.01 }
  const r = await pushCreditNote(data, 'AUTHORISED', { onCouponTotalsMismatch: hook })
  assert.equal(r.success, true, 'the document stands; the difference is only made visible')
  assert.equal(calls.length, 1)
  assert.match(calls[0]!, /differ from the 108\.00 and 18\.00 IMS predicted/)
  // an unstamped (netted) credit note is never checked
  calls.length = 0
  await pushCreditNote(credit([{ quantity: 2, unitAmount: 45, taxType: 'OUTPUT2' }]), 'AUTHORISED', { onCouponTotalsMismatch: hook })
  assert.deepEqual(calls, [])
  // no totals in the response: nothing to compare
  answerTotals = null
  await pushCreditNote(data, 'AUTHORISED', { onCouponTotalsMismatch: hook })
  assert.deepEqual(calls, [])
})

test('POST-RESPONSE CHECK on an invoice (create and update): a new-shape invoice whose returned totals differ raises the hook', async () => {
  const { pushSalesInvoice, updateSalesInvoice } = await import('@/lib/connectors/xero/invoices')
  const calls: string[] = []
  const hook = async (detail: string) => { calls.push(detail) }
  const data = {
    invoiceNumber: 'INV-1', contactName: 'C', date: '2026-12-01', currency: 'GBP', discountAccountCode: '220', couponDiscountToAccount: true,
    lines: [{ description: 'Widget', accountCode: '200', quantity: 2, unitAmount: 50, taxType: 'OUTPUT2', discountAmount: 10 }],
  } as InvoiceData
  answerTotals = 'model'
  await pushSalesInvoice(data, 'AUTHORISED', { onCouponTotalsMismatch: hook })
  await updateSalesInvoice('inv-1', data, 'AUTHORISED', { onCouponTotalsMismatch: hook })
  assert.deepEqual(calls, [])
  answerTotals = { Total: 109, TotalTax: 19 }
  await pushSalesInvoice(data, 'AUTHORISED', { onCouponTotalsMismatch: hook })
  await updateSalesInvoice('inv-1', data, 'AUTHORISED', { onCouponTotalsMismatch: hook })
  assert.equal(calls.length, 2)
})
