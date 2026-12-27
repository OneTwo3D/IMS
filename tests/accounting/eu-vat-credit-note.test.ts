import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { roundMoney, toDecimal } from '../../lib/domain/math/decimal'
import {
  applyEuVatCreditNoteTreatment, easRefundRefusal, refusedCreditNoteError, refusedCreditNotePayload, EAS_REFUND_TAX_RATE_ID, noStampRefusal, refundTaxAndTotal, refundTaxOnEasRate, refundStatedTax, eas182RefundFigures, refund182HeldRefusal, wholeOrderReversalFigures, reversalNotProvenRefusal, invoiceToReverse, reversalAccountsDifference,
  type CreditNoteLineKind, type EuVatCreditNotePlan,
} from '../../lib/domain/accounting/eu-vat-credit-note'
import { storedLineKindOf, isStoredUntaxedFee } from '../../lib/domain/accounting/eu-vat-treatment'
import { findSalesDocumentTaxTypeProblems } from '../../lib/domain/accounting/sales-document-tax-types'
import type { TreatablePayload } from '../../lib/domain/accounting/eu-vat-treatment'

/**
 * THE CREDIT-NOTE TREATMENT (pure): the regime and account come from the plan (the order's stamp, never decided here), every goods and shipping line is on the snapshotted zero-rated type at net, a refunded landed-cost fee is on the fee
 * account on NONE (only the fees the refund touches are present), ONE VAT line carries the refund's own tax on the stamped account on NONE, and the document totals the refund exactly. Nothing here reads a database or Xero.
 */
const D = (v: string | number) => toDecimal(v)
const CHARGED = 'DE_CHARGED'

function payload(over: Partial<TreatablePayload> = {}): TreatablePayload {
  return {
    currency: 'EUR',
    lines: [
      { description: 'Widget', quantity: 1, unitAmount: 100, accountCode: '200', taxType: CHARGED, taxRateId: 'r1', taxRateBasis: 'sales_line' },
      { description: 'EU Customs Fee', quantity: 1, unitAmount: 20, accountCode: '200', taxType: CHARGED, taxRateId: 'r1', taxRateBasis: 'sales_line' },
      { description: 'Shipping refund', quantity: 1, unitAmount: 10, accountCode: '260', taxType: CHARGED },
    ],
    lineAmountsIncludeTax: false,
    ...over,
  }
}
function plan(over: Partial<EuVatCreditNotePlan> = {}): EuVatCreditNotePlan {
  const kinds: CreditNoteLineKind[] = ['goods', 'marked-fee', 'goods']
  return {
    regime: 'IOSS', vatAccount: '821', lineKinds: kinds, linePostingTypes: ['TAX131', 'TAX131', 'TAX131'], feeAccount: '232',
    vatAmount: '24.70', refundTotal: '154.70', vatDescription: 'IOSS VAT refunded', schemePostingTypeProblem: null, ...over,
  }
}

test('[credit note] a scheme refund: goods and shipping on the snapshotted zero-rated type, the refunded fee on 232 on NONE, ONE VAT line on the stamped account on NONE, total = refund', () => {
  const result = applyEuVatCreditNoteTreatment(payload(), plan())
  assert.equal(result.ok, true)
  if (!result.ok) return
  const lines = result.payload.lines
  assert.deepEqual(lines.map((l) => [l.description, l.accountCode, l.taxType, l.noTaxKind ?? null]), [
    ['Widget', '200', 'TAX131', null],
    ['EU Customs Fee', '232', 'NONE', 'fee-no-tax'],
    ['Shipping refund', '260', 'TAX131', null],
    ['IOSS VAT refunded', '821', 'NONE', 'eu-vat-recovery'],
  ])
  assert.equal(lines.find((l) => l.noTaxKind === 'eu-vat-recovery')?.unitAmount, 24.7)
  assert.equal(lines.some((l) => 'taxRateId' in l), false, 'the rate binding is dropped from a re-typed line')
  assert.equal(lines.reduce((sum, l) => sum.plus(D(l.unitAmount).times(l.quantity)), D(0)).toString(), '154.7', 'total equals the refund')
  assert.deepEqual(findSalesDocumentTaxTypeProblems(result.payload), [], 'every NONE line names why')
  assert.equal(result.applied.feesRecoded, 1)
})

test('[credit note] the coupon-discount shape survives the treatment: each line keeps its couponDiscountShare, the payload keeps its stamp and discount account, and the share changes neither the lines\' amounts nor the total', () => {
  const stamped = payload({ lines: payload().lines.map((l, i) => (i === 0 ? { ...l, couponDiscountShare: 12.5 } : l)), couponDiscountToAccount: true as never, _couponDiscountToAccount: true, discountAccountCode: '220' } as never)
  const plain = applyEuVatCreditNoteTreatment(payload(), plan())
  const result = applyEuVatCreditNoteTreatment(stamped, plan())
  assert.equal(result.ok && plain.ok, true)
  if (!result.ok || !plain.ok) return
  assert.equal((result.payload.lines[0] as { couponDiscountShare?: number }).couponDiscountShare, 12.5)
  assert.equal((result.payload as Record<string, unknown>)._couponDiscountToAccount, true)
  assert.equal((result.payload as Record<string, unknown>).discountAccountCode, '220')
  assert.deepEqual(result.payload.lines.map((l) => [l.description, l.accountCode, l.taxType, l.quantity, l.unitAmount]), plain.payload.lines.map((l) => [l.description, l.accountCode, l.taxType, l.quantity, l.unitAmount]))
})

test('[credit note] a PARTIAL refund carries only the fees it touches: a refund of one of two fees has one fee line, and a refund of no fee has none', () => {
  const one = applyEuVatCreditNoteTreatment(
    { ...payload(), lines: [payload().lines[1]!] },
    plan({ lineKinds: ['marked-fee'], linePostingTypes: ['TAX131'], vatAmount: '3.80', refundTotal: '23.80' }),
  )
  assert.equal(one.ok, true)
  if (one.ok) assert.deepEqual(one.payload.lines.filter((l) => l.noTaxKind === 'fee-no-tax').map((l) => l.description), ['EU Customs Fee'])
  const none = applyEuVatCreditNoteTreatment(
    { ...payload(), lines: [payload().lines[0]!] },
    plan({ lineKinds: ['goods'], linePostingTypes: ['TAX131'], vatAmount: '19.00', refundTotal: '119.00' }),
  )
  assert.equal(none.ok, true)
  if (none.ok) assert.equal(none.payload.lines.some((l) => l.noTaxKind === 'fee-no-tax'), false)
})

test('[credit note] the total must equal the refund to the cent: one cent either way refuses, and there is no rounding line', () => {
  for (const total of ['154.71', '154.69']) {
    const result = applyEuVatCreditNoteTreatment(payload(), plan({ refundTotal: total }))
    assert.equal(result.ok, false, total)
    if (!result.ok) assert.match(result.reason, /must total the refund exactly/)
  }
  const exact = applyEuVatCreditNoteTreatment(payload(), plan())
  assert.equal(exact.ok && exact.payload.lines.some((l) => l.noTaxKind === 'rounding-difference'), false)
})

test('[credit note] a refund with no tax carries no VAT line; a negative tax or an unreadable figure refuses', () => {
  const zero = applyEuVatCreditNoteTreatment({ ...payload(), lines: [payload().lines[0]!] }, plan({ lineKinds: ['goods'], linePostingTypes: ['TAX131'], vatAmount: '0', refundTotal: '100' }))
  assert.equal(zero.ok && zero.applied.vatLine, false)
  assert.equal(applyEuVatCreditNoteTreatment(payload(), plan({ vatAmount: '-1' })).ok, false)
  assert.equal(applyEuVatCreditNoteTreatment(payload(), plan({ vatAmount: 'x' })).ok, false)
  assert.equal(applyEuVatCreditNoteTreatment(payload(), plan({ refundTotal: '' })).ok, false)
})

test('[credit note] fails closed: a missing or mixed posting type, an unproven type, a missing fee account, a tax-inclusive note, a stray line on the VAT account, misaligned lines', () => {
  const missing = applyEuVatCreditNoteTreatment(payload(), plan({ linePostingTypes: ['TAX131', null, 'TAX131'] }))
  assert.equal(missing.ok, false)
  if (!missing.ok) assert.match(missing.reason, /has no scheme posting type snapshot/)
  const mixed = applyEuVatCreditNoteTreatment(payload(), plan({ linePostingTypes: ['TAX131', 'TAX131', 'TAX999'] }))
  assert.equal(mixed.ok, false)
  if (!mixed.ok) assert.match(mixed.reason, /more than one scheme posting type/)
  const unproven = applyEuVatCreditNoteTreatment(payload(), plan({ schemePostingTypeProblem: 'the scheme posting type TAX131 is 19% in Xero, not zero-rated' }))
  assert.equal(unproven.ok, false)
  if (!unproven.ok) assert.match(unproven.reason, /not zero-rated/)
  assert.equal(applyEuVatCreditNoteTreatment(payload(), plan({ feeAccount: null })).ok, false)
  assert.equal(applyEuVatCreditNoteTreatment(payload({ lineAmountsIncludeTax: true }), plan()).ok, false)
  assert.equal(applyEuVatCreditNoteTreatment(payload(), plan({ vatAccount: '260' })).ok, false, 'shipping already sits on 260')
  assert.equal(applyEuVatCreditNoteTreatment(payload(), plan({ lineKinds: ['goods'] })).ok, false)
  assert.equal(applyEuVatCreditNoteTreatment({ ...payload(), lines: [] }, plan({ lineKinds: [], linePostingTypes: [] })).ok, false)
})

test('[credit note] DDP: the fee account is the VAT account (232), so the fee line sits beside the one VAT line', () => {
  const result = applyEuVatCreditNoteTreatment(payload(), plan({ regime: 'DDP', vatAccount: '232', vatDescription: 'DDP import VAT refunded' }))
  assert.equal(result.ok, true)
  if (result.ok) assert.equal(result.payload.lines.filter((l) => l.accountCode === '232').length, 2)
})

test('[credit note] the VAT line and total come from the refund: a stated gross gives the tax, and a figure far from the lines\' own rates is not posted', () => {
  const ok = refundTaxAndTotal({ net: D('130'), pricedTax: D('24.70'), rawGross: D('154.70'), statedGross: D('154.70'), currency: 'EUR', toleranceMinorUnits: 4 })
  assert.deepEqual(ok, { ok: true, vatAmount: '24.7', refundTotal: '154.7' })
  const rounding = refundTaxAndTotal({ net: D('130'), pricedTax: D('24.70'), rawGross: D('154.70'), statedGross: D('154.71'), currency: 'EUR', toleranceMinorUnits: 4 })
  assert.equal(rounding.ok && rounding.vatAmount, '24.71')
  const far = refundTaxAndTotal({ net: D('130'), pricedTax: D('24.70'), rawGross: D('154.70'), statedGross: D('157'), currency: 'EUR', toleranceMinorUnits: 4 })
  assert.equal(far.ok, false)
  if (!far.ok) assert.match(far.reason, /more than rounding explains/)
  assert.equal(refundTaxAndTotal({ net: D('130'), pricedTax: D('24.70'), rawGross: D('154.70'), statedGross: D('120'), currency: 'EUR', toleranceMinorUnits: 4 }).ok, false)
  const manual = refundTaxAndTotal({ net: D('130'), pricedTax: D('24.7'), rawGross: D('154.7'), statedGross: null, currency: 'EUR', toleranceMinorUnits: 4 })
  assert.deepEqual(manual, { ok: true, vatAmount: '24.7', refundTotal: '154.7' })
})

test('[credit note] rate 182: refund tax carried on it is detected on items, shipping and fees (an unreadable 182 figure counts), and others are ignored', () => {
  assert.equal(EAS_REFUND_TAX_RATE_ID, 182)
  assert.equal(refundTaxOnEasRate({ line_items: [{ taxes: [{ id: 244, total: '-5.00' }] }] }), null)
  assert.equal(refundTaxOnEasRate({ line_items: [{ taxes: [{ id: 182, total: '0.00' }] }] }), null, 'zero tax on 182 is nothing carried')
  assert.equal(refundTaxOnEasRate({ line_items: [{ taxes: [{ id: 182, total: '-3.10' }, { id: 244, total: '-1' }] }], shipping_lines: [{ taxes: [{ id: 182, total: '-0.90' }] }] }), '4')
  assert.equal(refundTaxOnEasRate({ fee_lines: [{ taxes: [{ id: 182, total: '-1.00' }] }] }), '1')
  assert.notEqual(refundTaxOnEasRate({ line_items: [{ taxes: [{ id: 182, total: 'abc' }] }] }), null)
  assert.equal(refundTaxOnEasRate({}), null)
})

test('[credit note] operator wording: each refusal names what happened, that nothing was sent, and what to do', () => {
  assert.match(easRefundRefusal(77, '4'), /rate 182[\s\S]*Nothing was sent to Xero[\s\S]*record it manually/)
  assert.match(noStampRefusal('CN-1'), /NOTHING WAS SENT\. Credit note CN-1[\s\S]*no recorded VAT regime[\s\S]*This row is refused and is never sent\. Check Xero for credit note CN-1 first[\s\S]*post the credit note by hand in Xero on the same VAT account[\s\S]*settle action on \/sync/)
})

test('[credit note] this module reads no database and no clock (pure)', () => {
  const src = readFileSync('lib/domain/accounting/eu-vat-credit-note.ts', 'utf8')
  assert.doesNotMatch(src, /from '@\/lib\/db'|new Date\(|Date\.now\(|prisma/i)
})

test('[credit note] rounding boundaries (table): the credit note totals the refund\'s own gross to the cent, whatever the per-line rounding; EUR 0.03 at 20% is 0.03, never 0.04', () => {
  const rows: Array<{ rawNet: string; rate: string; stated: string | null; total: string; vat: string }> = [
    { rawNet: '0.025', rate: '0.2', stated: null, total: '0.03', vat: '0' },
    { rawNet: '0.025', rate: '0.2', stated: '0.03', total: '0.03', vat: '0' },
    { rawNet: '0.05', rate: '0.2', stated: '0.06', total: '0.06', vat: '0.01' },
    { rawNet: '33.333', rate: '0.19', stated: null, total: '39.67', vat: '6.34' },
    { rawNet: '33.333', rate: '0.19', stated: '39.67', total: '39.67', vat: '6.34' },
    { rawNet: '10.005', rate: '0.19', stated: null, total: '11.91', vat: '1.9' },
    { rawNet: '100', rate: '0.19', stated: '119.00', total: '119', vat: '19' },
  ]
  for (const row of rows) {
    const raw = D(row.rawNet)
    const net = roundMoney(raw, 'EUR')
    const figures = refundTaxAndTotal({ net, pricedTax: raw.times(row.rate), rawGross: raw.times(D(1).plus(row.rate)), statedGross: row.stated === null ? null : D(row.stated), currency: 'EUR', toleranceMinorUnits: 2 })
    assert.equal(figures.ok, true, JSON.stringify(row))
    if (!figures.ok) continue
    assert.deepEqual([figures.refundTotal, figures.vatAmount], [row.total, row.vat], JSON.stringify(row))
    // The finished document: the line at its rounded net plus the VAT line is exactly the total.
    const result = applyEuVatCreditNoteTreatment(
      { currency: 'EUR', lines: [{ description: 'W', quantity: 1, unitAmount: raw.toNumber(), accountCode: '200', taxType: CHARGED }], lineAmountsIncludeTax: false },
      plan({ lineKinds: ['goods'], linePostingTypes: ['TAX131'], vatAmount: figures.vatAmount, refundTotal: figures.refundTotal }),
    )
    assert.equal(result.ok, true, JSON.stringify(row))
  }
})

// MUTATION-DRIVEN CASES: each pins one decision of the builder that no other case reaches.
test('[credit note] the builder: alignment, blanks, trims and the exact shape of each line it writes', () => {
  const refused = (pl: TreatablePayload, pn: EuVatCreditNotePlan, pattern: RegExp) => { const r = applyEuVatCreditNoteTreatment(pl, pn); assert.equal(r.ok, false); if (!r.ok) assert.match(r.reason, pattern) }
  // Each aligned list is checked on its own.
  refused(payload(), plan({ lineKinds: ['goods', 'goods'] }), /do not line up/)
  refused(payload(), plan({ linePostingTypes: ['TAX131', 'TAX131'] }), /do not line up/)
  refused(payload({ lines: [] }), plan({ lineKinds: [], linePostingTypes: [], vatAmount: '0', refundTotal: '0' }), /no lines/)
  // A blank VAT account is refused, even if only spaces.
  refused(payload(), plan({ vatAccount: '  ' }), /names no account/)
  // The posting type is trimmed; a padded and a plain copy are ONE type.
  const padded = applyEuVatCreditNoteTreatment(payload(), plan({ linePostingTypes: [' TAX131 ', 'TAX131', ' TAX131'] }))
  assert.equal(padded.ok, true)
  if (padded.ok) { assert.deepEqual(padded.payload.lines.filter((l) => l.noTaxKind === undefined).map((l) => l.taxType), ['TAX131', 'TAX131']); assert.equal(padded.applied.schemePostingTaxType, 'TAX131'); assert.equal(padded.applied.regime, 'IOSS') }
  // No fee on the refund: no fee account is needed.
  const noFee = applyEuVatCreditNoteTreatment(payload({ lines: [payload().lines[0]!, payload().lines[2]!] }), plan({ lineKinds: ['goods', 'goods'], linePostingTypes: ['TAX131', 'TAX131'], feeAccount: null, vatAmount: '22.00', refundTotal: '132.00' }))
  assert.equal(noFee.ok, true)
  if (noFee.ok) assert.equal(noFee.applied.feesRecoded, 0)
  // The fee line: padded account trimmed, marked as a fee, binding dropped; the VAT line account trimmed too; no line keeps a binding.
  const shaped = applyEuVatCreditNoteTreatment(payload(), plan({ feeAccount: ' 232 ', vatAccount: ' 821 ' }))
  assert.equal(shaped.ok, true)
  if (shaped.ok) {
    const fee = shaped.payload.lines.find((l) => l.noTaxKind === 'fee-no-tax')!
    assert.equal(fee.accountCode, '232'); assert.equal((fee as { euFeeMarked?: boolean }).euFeeMarked, true)
    assert.equal(shaped.payload.lines.find((l) => l.noTaxKind === 'eu-vat-recovery')!.accountCode, '821')
    for (const l of shaped.payload.lines) { assert.equal('taxRateId' in l, false); assert.equal('taxRateBasis' in l, false) }
  }
  // Tax: negative refused, unrounded figure rounded onto the line, a padded VAT-account line already present refused.
  refused(payload(), plan({ vatAmount: '-1' }), /negative/)
  const rounded = applyEuVatCreditNoteTreatment(payload(), plan({ vatAmount: '24.704' }))
  assert.equal(rounded.ok, true)
  if (rounded.ok) assert.equal(rounded.payload.lines.find((l) => l.noTaxKind === 'eu-vat-recovery')!.unitAmount, 24.7)
  refused(payload({ lines: [{ ...payload().lines[0]!, accountCode: ' 821 ' }, payload().lines[1]!, payload().lines[2]!] }), plan(), /already posted to the VAT account/)
  // The refund total: unreadable refused (not thrown), a line amount that cannot be read refused (not thrown), the target rounded before comparing.
  refused(payload(), plan({ refundTotal: 'abc' }), /refund amount cannot be read/)
  refused(payload({ lines: [{ ...payload().lines[0]!, unitAmount: Number.NaN }, payload().lines[1]!, payload().lines[2]!] }), plan(), /line amount cannot be read/)
  assert.equal(applyEuVatCreditNoteTreatment(payload(), plan({ refundTotal: '154.704' })).ok, true)
})

test('[credit note] the refund figures at their boundaries: negative tax, rounding of the stated gross, the tolerance edge, its floor and its sign, and a currency with no minor unit', () => {
  const f = (over: Partial<Parameters<typeof refundTaxAndTotal>[0]>) => refundTaxAndTotal({ net: D('130'), pricedTax: D('24.70'), rawGross: D('154.70'), statedGross: D('154.70'), currency: 'EUR', toleranceMinorUnits: 4, ...over })
  // No stated gross: a recorded total below the lines' net refuses.
  assert.equal(f({ statedGross: null, rawGross: D('100') }).ok, false)
  // A stated gross is rounded before it is used.
  assert.deepEqual(f({ statedGross: D('154.704') }), { ok: true, vatAmount: '24.7', refundTotal: '154.7' })
  // A stated gross below the net refuses, even where the lines' own rate gives no tax (so the tolerance alone would accept it).
  assert.equal(f({ pricedTax: D('0'), statedGross: D('129.99') }).ok, false)
  // The tolerance: exactly 4 minor units is accepted, 5 is not; a tolerance of 0 still allows 1; the difference is judged in either direction.
  assert.equal(f({ statedGross: D('154.74') }).ok, true)
  assert.equal(f({ statedGross: D('154.75') }).ok, false)
  assert.equal(f({ statedGross: D('154.71'), toleranceMinorUnits: 0 }).ok, true)
  assert.equal(f({ statedGross: D('154.72'), toleranceMinorUnits: 0 }).ok, false)
  assert.equal(f({ statedGross: D('154.20') }).ok, false, 'tax below the lines\' own: refused')
  // A currency with no minor unit: the tolerance is whole units.
  assert.equal(f({ currency: 'JPY', net: D('1000'), pricedTax: D('200'), rawGross: D('1200'), statedGross: D('1201'), toleranceMinorUnits: 1 }).ok, true)
  assert.equal(f({ currency: 'JPY', net: D('1000'), pricedTax: D('200'), rawGross: D('1200'), statedGross: D('1202'), toleranceMinorUnits: 1 }).ok, false)
})

test('[credit note] the refused-row record carries the credit note\'s identity, and a marker with no usable reason still refuses', () => {
  const rec = refusedCreditNotePayload({ creditNoteNumber: 'CN-9', currency: 'EUR', currencyRateToBase: 1.25, reference: 'REF', date: '2026-11-13', refundId: 'r1', orderId: 'o1', lines: [{ quantity: 2, unitAmount: 5 }], reason: 'why' })
  assert.deepEqual(rec, { creditNoteNumber: 'CN-9', currency: 'EUR', currencyRateToBase: 1.25, reference: 'REF', date: '2026-11-13', lines: [], _euVatCreditNoteRefused: { reason: 'why', refundId: 'r1', orderId: 'o1', netAmount: '10' } })
  assert.equal(refusedCreditNoteError(rec), 'why')
  // A base-currency order passes no rate, and the record has no rate key at all.
  assert.equal('currencyRateToBase' in refusedCreditNotePayload({ creditNoteNumber: 'CN-9', currency: 'GBP', currencyRateToBase: undefined, reference: 'REF', date: '2026-11-13', refundId: 'r1', orderId: 'o1', lines: [], reason: 'why' }), false)
  assert.match(refusedCreditNoteError({ _euVatCreditNoteRefused: { reason: '' } }) ?? '', /refused when it was built and is never sent/)
  assert.match(refusedCreditNoteError({ _euVatCreditNoteRefused: { reason: 5 } }) ?? '', /refused when it was built and is never sent/)
  assert.match(refusedCreditNoteError({ _euVatCreditNoteRefused: {} }) ?? '', /never sent/)
  assert.equal(refusedCreditNoteError({}), null)
})

test('[credit note] rate 182 figures: an unreadable one counts as 1, a number is read, a padded string is trimmed, an item with no taxes is skipped', () => {
  assert.equal(refundTaxOnEasRate({ line_items: [{ taxes: [{ id: 182, total: 'abc' }] }] }), '1')
  assert.equal(refundTaxOnEasRate({ line_items: [{ taxes: [{ id: 182, total: -3.1 }] }] }), '3.1')
  assert.equal(refundTaxOnEasRate({ line_items: [{ taxes: [{ id: 182, total: ' -3.10 ' }] }] }), '3.1')
  assert.equal(refundTaxOnEasRate({ line_items: [{ taxes: null }, { }], shipping_lines: [{ taxes: [{ id: 182, total: '-1' }] }] }), '1')
})

// ---- rate 182: post-and-hold (the figures and the wording; the hold itself is tested against a real database in tests/concurrency/refund-eas182-hold.concurrent.test.ts) ----
test('[credit note 182] the stated tax sums ALL rate ids (182 included) on items, shipping and fees, and an unreadable figure is flagged, not summed', () => {
  assert.deepEqual(refundStatedTax({ line_items: [{ taxes: [{ id: 182, total: '-3.10' }, { id: 244, total: '-1.00' }] }], shipping_lines: [{ taxes: [{ id: 182, total: -0.9 }] }], fee_lines: [{ taxes: [{ id: 5, total: ' -0.5 ' }] }] }), { total: '5.5', unreadable: false })
  assert.deepEqual(refundStatedTax({}), { total: '0', unreadable: false })
  assert.equal(refundStatedTax({ line_items: [{ taxes: [{ id: 182, total: 'abc' }] }] }).unreadable, true)
  assert.equal(refundStatedTax({ line_items: [{ taxes: [{ id: 182 }] }] }).unreadable, true, 'a missing figure is unreadable')
})

const figures182 = (over: Partial<Parameters<typeof eas182RefundFigures>[0]> = {}) => eas182RefundFigures({ net: D('100'), statedGross: D('119'), statedTax: D('19'), orderTax: D('25.46'), priorRefundedTax: D('0'), currency: 'GBP', toleranceMinorUnits: 2, orderAllowanceMinorUnits: 3, ...over })

test('[credit note 182] figures: the VAT is gross less net, confirmed against the stated tax and held to the order\'s VAT not already refunded', () => {
  assert.deepEqual(figures182(), { ok: true, vatAmount: '19', refundTotal: '119' })
  // The EAS plugin re-priced the tax: the lines' own rate (19%) is NOT consulted, only the stated figures.
  assert.deepEqual(figures182({ statedGross: D('125'), statedTax: D('25') }), { ok: true, vatAmount: '25', refundTotal: '125' })
  // Within the rounding allowance of the stated tax (2 minor units): accepted. Beyond: refused.
  assert.equal(figures182({ statedTax: D('19.02') }).ok, true)
  const total = figures182({ statedTax: D('19.03') })
  assert.equal(total.ok, false)
  assert.match(!total.ok ? total.reason : '', /tax it states across its tax rates is 19.03; that is more than rounding explains/)
  // Gross below net.
  assert.equal(figures182({ statedGross: D('99') }).ok, false)
})

test('[credit note 182] bound: on the AGGREGATE with one fixed order allowance; nothing positive once the VAT is all refunded', () => {
  assert.equal(figures182({ statedGross: D('125.46'), statedTax: D('25.46') }).ok, true, 'all of the order\'s VAT')
  assert.equal(figures182({ priorRefundedTax: D('6.46') }).ok, true, '19.00 left, 19 asked')
  assert.equal(figures182({ priorRefundedTax: D('6.48') }).ok, true, 'within the order\'s 3-minor-unit allowance')
  const over = figures182({ priorRefundedTax: D('6.50') })
  assert.equal(over.ok, false)
  assert.match(!over.ok ? over.reason : '', /more than the order's collected VAT not already refunded \(18.96 GBP of 25.46\)/)
  const spent = figures182({ priorRefundedTax: D('30') })
  assert.match(!spent.ok ? spent.reason : '', /\(0 GBP\)/, 'nothing left reads as zero')
  const unknown = figures182({ priorRefundedTax: null })
  assert.match(!unknown.ok ? unknown.reason : '', /earlier refund on this order cannot be established/)
  // The allowance is not granted again per refund: once the VAT is exactly used up, a run of one-cent refunds all refuse.
  let prior = D('25.46')
  for (let i = 0; i < 5; i++) {
    const tiny = figures182({ net: D('1'), statedGross: D('1.01'), statedTax: D('0.01'), priorRefundedTax: prior })
    assert.equal(tiny.ok, false, `refund ${i + 1} after exhaustion refuses`)
  }
  // Below exhaustion the overshoot is bounded once for the order: 25.45 refunded, a 0.02 refund passes (25.47 <= 25.46 + 0.03); the VAT is then used up, so the next one refuses.
  prior = D('25.45')
  assert.equal(figures182({ net: D('1'), statedGross: D('1.02'), statedTax: D('0.02'), priorRefundedTax: prior }).ok, true)
  assert.equal(figures182({ net: D('1'), statedGross: D('1.02'), statedTax: D('0.02'), priorRefundedTax: prior.plus(D('0.02')) }).ok, false, 'used up')
})

test('[credit note 182] the held wording names the account, the amounts, the place among the first N, and the way out (check Xero, then settle on /sync)', () => {
  const text = refund182HeldRefusal({ creditNoteNumber: 'CN-0001', heldNumber: 3, threshold: 10, vatAccount: '821', vatAmount: '19', refundTotal: '119', currency: 'EUR' })
  assert.match(text, /NOTHING WAS SENT/)
  assert.match(text, /rate 182[\s\S]*account \(821\)[\s\S]*first 10[\s\S]*number 3/)
  assert.match(text, /total 119 EUR, of which 19 is VAT|119 EUR, of which 19 is VAT/)
  assert.match(text, /Check Xero for credit note CN-0001 first[\s\S]*settle action on \/sync/)
})

test('[credit note 182] a refund that states LESS than its net refuses; the VAT booked is gross less net (not the stated tax); exactly the order bound passes', () => {
  const less = figures182({ statedGross: D('99.99'), statedTax: D('0') })
  assert.equal(less.ok, false)
  assert.match(!less.ok ? less.reason : '', /less than the 100 its lines net to/)
  assert.deepEqual(figures182({ statedGross: D('119'), statedTax: D('19.02') }), { ok: true, vatAmount: '19', refundTotal: '119' }, 'the VAT is gross less net; the stated tax only confirms it')
  // 19 + 6.49 = 25.49 = 25.46 + the 3-minor-unit allowance: on the bound passes.
  assert.equal(figures182({ priorRefundedTax: D('6.49') }).ok, true)
  assert.equal(figures182({ priorRefundedTax: D('6.50') }).ok, false)
})

// ---- o3d-k26m.13: a whole-order reversal is derived from the invoice payload and must equal it, rounding line included ----
const MARK = { applied: true, route: 'scheme' }
function invoice(over: Record<string, unknown> = {}, extra: Array<Record<string, unknown>> = []): Record<string, unknown> {
  return {
    currency: 'EUR', lineAmountsIncludeTax: false, _euVatTreatment: MARK,
    lines: [
      { description: 'Widget', quantity: 1, unitAmount: 100, accountCode: '200', taxType: 'TAX131' },
      { description: 'Shipping', quantity: 1, unitAmount: 10, accountCode: '260', taxType: 'TAX131' },
      { description: 'IOSS VAT collected', quantity: 1, unitAmount: 21.99, accountCode: '821', taxType: 'NONE', noTaxKind: 'eu-vat-recovery' },
      ...extra,
    ],
    ...over,
  }
}
const ROUNDING = { description: 'Rounding adjustment', quantity: 1, unitAmount: -0.01, accountCode: '860', taxType: 'NONE', noTaxKind: 'rounding-difference' }

test('[reversal] an invoice with a rounding line: the reversal target and the rounding reversal come from the invoice, and the credit note totals the invoice', () => {
  const figures = wholeOrderReversalFigures({ invoice: invoice({}, [ROUNDING]), currency: 'EUR', net: D(110) })
  assert.deepEqual(figures, { ok: true, vatAmount: '21.99', refundTotal: '131.98', rounding: { amount: '-0.01', accountCode: '860' } })
  if (!figures.ok) return
  const note = applyEuVatCreditNoteTreatment(
    { currency: 'EUR', lines: [{ description: 'Widget', quantity: 1, unitAmount: 100, accountCode: '200', taxType: CHARGED }, { description: 'Shipping', quantity: 1, unitAmount: 10, accountCode: '260', taxType: CHARGED }], lineAmountsIncludeTax: false } as TreatablePayload,
    plan({ lineKinds: ['goods', 'goods'], linePostingTypes: ['TAX131', 'TAX131'], vatAmount: figures.vatAmount, refundTotal: figures.refundTotal, roundingReversal: figures.rounding }),
  )
  assert.equal(note.ok, true, note.ok ? '' : note.reason)
  if (!note.ok) return
  const rounding = note.payload.lines.filter((l) => l.noTaxKind === 'rounding-difference')
  assert.deepEqual(rounding.map((l) => [l.accountCode, l.taxType, l.unitAmount]), [['860', 'NONE', -0.01]], 'the invoice\'s rounding line is reversed on its own account, same signed amount')
  assert.equal(note.payload.lines.reduce((sum, l) => sum.plus(D(l.unitAmount).times(l.quantity)), D(0)).toString(), '131.98')
  assert.deepEqual(findSalesDocumentTaxTypeProblems(note.payload), [])
})

test('[reversal] without a rounding line there is no rounding reversal; the old target (net + order tax) is no longer what decides it', () => {
  assert.deepEqual(wholeOrderReversalFigures({ invoice: invoice({ lines: (invoice().lines as unknown[]).slice(0, 3) }), currency: 'EUR', net: D(110) }), { ok: true, vatAmount: '21.99', refundTotal: '131.99', rounding: null })
})

test('[reversal] REFUSES when equality cannot be proven: lines that differ from the invoice, no invoice, no marker, another currency, two rounding lines, an unreadable rounding line', () => {
  const refuses = (input: Parameters<typeof wholeOrderReversalFigures>[0], pattern: RegExp) => {
    const result = wholeOrderReversalFigures(input)
    assert.equal(result.ok, false)
    if (!result.ok) assert.match(result.reason, pattern)
  }
  refuses({ invoice: invoice({}, [ROUNDING]), currency: 'EUR', net: D(109.99) }, /is not the invoice's total/)
  refuses({ invoice: invoice({}, [ROUNDING]), currency: 'EUR', net: D(110.01) }, /is not the invoice's total/)
  refuses({ invoice: null, currency: 'EUR', net: D(110) }, /no invoice/)
  refuses({ invoice: invoice({ _euVatTreatment: undefined }), currency: 'EUR', net: D(110) }, /marker/)
  refuses({ invoice: invoice(), currency: 'GBP', net: D(110) }, /EUR but the credit note is in GBP/)
  refuses({ invoice: invoice({}, [ROUNDING, ROUNDING]), currency: 'EUR', net: D(110) }, /2 rounding lines/)
  refuses({ invoice: invoice({}, [{ ...ROUNDING, unitAmount: 'x' }]), currency: 'EUR', net: D(110) }, /rounding line cannot be read/)
  assert.match(reversalNotProvenRefusal('CN-1', 'why'), /NOTHING WAS SENT/)
})

test('[reversal] the builder refuses a rounding reversal that names no account or an unreadable amount, and a zero amount adds no line', () => {
  const base = { lineKinds: ['goods', 'goods'] as CreditNoteLineKind[], linePostingTypes: ['TAX131', 'TAX131'], vatAmount: '21.99', refundTotal: '131.99' }
  const note = { currency: 'EUR', lines: [{ description: 'Widget', quantity: 1, unitAmount: 100, accountCode: '200', taxType: CHARGED }, { description: 'Shipping', quantity: 1, unitAmount: 10, accountCode: '260', taxType: CHARGED }], lineAmountsIncludeTax: false } as TreatablePayload
  assert.equal(applyEuVatCreditNoteTreatment(note, plan({ ...base, roundingReversal: { amount: '-0.01', accountCode: ' ' } })).ok, false)
  assert.equal(applyEuVatCreditNoteTreatment(note, plan({ ...base, roundingReversal: { amount: 'x', accountCode: '860' } })).ok, false)
  const zero = applyEuVatCreditNoteTreatment(note, plan({ ...base, roundingReversal: { amount: '0', accountCode: '860' } }))
  assert.equal(zero.ok && zero.payload.lines.some((l) => l.noTaxKind === 'rounding-difference'), false)
})

// ---- o3d-k26m.13 (Codex R1): the reversal uses the invoice version CONFIRMED in Xero ----
const row = (createdAt: string, over: Record<string, unknown>) => ({ createdAt: new Date(createdAt), payload: { v: createdAt }, status: 'SYNCED', externalTransactionId: 'INV-1', abandonedBeforeRemoteCall: null, settlementBasis: null, ...over })

test('[reversal] a confirmed UPDATE is the version reversed; an older confirmed one is not', () => {
  const picked = invoiceToReverse([row('2026-11-01', {}), row('2026-11-02', { payload: { v: 'update' } })])
  assert.deepEqual(picked, { ok: true, payload: { v: 'update' } })
})

test('[reversal] a newer PENDING update, a newer FAILED (unresolved) update, an in-flight one, an operator-typed one and a shadow all REFUSE rather than fall back to the older confirmed invoice', () => {
  const confirmed = row('2026-11-01', {})
  const cases: Array<Record<string, unknown>> = [
    { status: 'PENDING', externalTransactionId: null },
    { status: 'PROCESSING', externalTransactionId: null },
    { status: 'FAILED', externalTransactionId: null },
    { status: 'SYNCED', externalTransactionId: 'INV-2', settlementBasis: 'OPERATOR_ASSERTION' },
    { status: 'CANCELLED', externalTransactionId: null, settlementBasis: 'HELD_SHADOW' },
    { status: 'CANCELLED', externalTransactionId: null },
  ]
  for (const over of cases) {
    const picked = invoiceToReverse([confirmed, row('2026-11-02', over)])
    assert.equal(picked.ok, false, JSON.stringify(over))
    if (!picked.ok) assert.match(picked.reason, /not confirmed as posted/)
  }
})

test('[reversal] a newer update PROVEN never sent (cancelled before any call) is skipped; no rows at all is "no invoice"', () => {
  const never = row('2026-11-02', { status: 'CANCELLED', externalTransactionId: null, abandonedBeforeRemoteCall: true })
  assert.deepEqual(invoiceToReverse([row('2026-11-01', {}), never]), { ok: true, payload: { v: '2026-11-01' } })
  assert.deepEqual(invoiceToReverse([]), { ok: true, payload: null })
})

// ---- o3d-k26m.13 (Codex R2): the reversal books through the invoice's accounts, not the settings in force now ----
const CN_LINES = [
  { description: 'Widget', quantity: 1, unitAmount: 100, accountCode: '200', taxType: 'TAX131' },
  { description: 'Shipping', quantity: 1, unitAmount: 10, accountCode: '260', taxType: 'TAX131' },
  { description: 'IOSS VAT refunded', quantity: 1, unitAmount: 21.99, accountCode: '821', taxType: 'NONE', noTaxKind: 'eu-vat-recovery' },
]
test('[reversal accounts] an identical mapping passes (VAT and rounding lines excluded; separate invoice shipping and discount amounts count as the lines they post as)', () => {
  assert.equal(reversalAccountsDifference(invoice({}, [ROUNDING]), CN_LINES, 'EUR'), null)
  const split = invoice({ shippingAmount: 10, shippingAccountCode: '260', shippingTaxType: 'TAX131', lines: [
    { description: 'Widget', quantity: 1, unitAmount: 100, accountCode: '200', taxType: 'TAX131' },
    { description: 'IOSS VAT collected', quantity: 1, unitAmount: 21.99, accountCode: '821', taxType: 'NONE', noTaxKind: 'eu-vat-recovery' },
  ] })
  assert.equal(reversalAccountsDifference(split, CN_LINES, 'EUR'), null)
})

test('[reversal accounts] equal totals but a different REVENUE account, SHIPPING account or tax type refuse, naming the first differing account', () => {
  const revenue = reversalAccountsDifference(invoice(), CN_LINES.map((l) => (l.accountCode === '200' ? { ...l, accountCode: '201' } : l)), 'EUR')
  assert.match(revenue ?? '', /account 200 on tax type TAX131: the invoice booked 100 EUR and the credit note would book 0 EUR/)
  const shipping = reversalAccountsDifference(invoice(), CN_LINES.map((l) => (l.accountCode === '260' ? { ...l, accountCode: '261' } : l)), 'EUR')
  assert.match(shipping ?? '', /account 260 on tax type TAX131/)
  const type = reversalAccountsDifference(invoice(), CN_LINES.map((l) => (l.accountCode === '200' ? { ...l, taxType: 'TAX999' } : l)), 'EUR')
  assert.match(type ?? '', /account 200 on tax type TAX131/)
  assert.match(reversalAccountsDifference(invoice({ shippingAmount: 10, shippingAccountCode: '260', shippingTaxType: 'TAX131', lines: (invoice().lines as unknown[]).filter((l) => (l as { accountCode: string }).accountCode !== '260') }), CN_LINES.map((l) => (l.accountCode === '260' ? { ...l, accountCode: '261' } : l)), 'EUR') ?? '', /account 260/)
})

// ---- o3d-k26m.13 (Codex R4): an unmarked, untaxed fee keeps NONE / fee-no-tax on a partial refund, as on the invoice ----
test('[credit note] the stored-line classification is the invoice\'s: marked fee first, then an untaxed fee (no product, no rate, no tax), else goods', () => {
  assert.equal(storedLineKindOf({ wclcFeeKind: 'uhf', productId: null, taxRateId: null, taxForeign: 0 }), 'marked-fee')
  assert.equal(storedLineKindOf({ wclcFeeKind: null, productId: null, taxRateId: null, taxForeign: '0.0000' }), 'untaxed-fee')
  assert.equal(storedLineKindOf({ wclcFeeKind: null, productId: null, taxRateId: 'r1', taxForeign: 1 }), 'goods')
  assert.equal(storedLineKindOf({ wclcFeeKind: null, productId: 'p1', taxRateId: null, taxForeign: 0 }), 'goods')
  assert.equal(isStoredUntaxedFee({ productId: null, taxRateId: null, taxForeign: 0.01 }), false)
})

test('[credit note] a partial refund of an unmarked UNTAXED fee stays on NONE / fee-no-tax on its own account; a marked fee and goods are unchanged', () => {
  const note = applyEuVatCreditNoteTreatment(
    payload({ lines: [
      { description: 'Widget', quantity: 1, unitAmount: 100, accountCode: '200', taxType: CHARGED, taxRateId: 'r1', taxRateBasis: 'sales_line' },
      { description: 'EU Customs Fee', quantity: 1, unitAmount: 20, accountCode: '200', taxType: CHARGED },
      { description: 'Plain fee', quantity: 1, unitAmount: 5, accountCode: '200', taxType: CHARGED, taxRateId: 'r1' },
    ] }),
    plan({ lineKinds: ['goods', 'marked-fee', 'untaxed-fee'], linePostingTypes: ['TAX131', 'TAX131', 'TAX131'], vatAmount: '0', refundTotal: '125' }),
  )
  assert.equal(note.ok, true, note.ok ? '' : note.reason)
  if (!note.ok) return
  assert.deepEqual(note.payload.lines.map((l) => [l.description, l.accountCode, l.taxType, l.noTaxKind ?? null]), [
    ['Widget', '200', 'TAX131', null],
    ['EU Customs Fee', '232', 'NONE', 'fee-no-tax'],
    ['Plain fee', '200', 'NONE', 'fee-no-tax'],
  ])
  assert.equal('taxRateId' in note.payload.lines[2]!, false, 'the rate binding is dropped')
  assert.deepEqual(findSalesDocumentTaxTypeProblems(note.payload), [])
})

test('[credit note] an untaxed fee is not part of the scheme posting type: its blank snapshot does not refuse beside goods, and a fee-only refund still needs a type for the marker', () => {
  const beside = applyEuVatCreditNoteTreatment(
    payload({ lines: [payload().lines[0]!, { description: 'Plain fee', quantity: 1, unitAmount: 5, accountCode: '200', taxType: CHARGED }] }),
    plan({ lineKinds: ['goods', 'untaxed-fee'], linePostingTypes: ['TAX131', null], vatAmount: '0', refundTotal: '105' }),
  )
  assert.equal(beside.ok && beside.applied.schemePostingTaxType, 'TAX131')
  const alone = applyEuVatCreditNoteTreatment(
    payload({ lines: [{ description: 'Plain fee', quantity: 1, unitAmount: 5, accountCode: '200', taxType: CHARGED }] }),
    plan({ lineKinds: ['untaxed-fee'], linePostingTypes: [null], vatAmount: '0', refundTotal: '5' }),
  )
  assert.equal(alone.ok, false)
})

test('[credit note, o3d-k26m.17 rule 1/5] the EAS fee-gap credit (166128 shape): stated gross = the ITEM total, so the ONE VAT line carries goods AND fee VAT off 821 on NONE; goods and shipping stay on the zero-rated type, never a tax override', () => {
  // goods 14.64 net + 3.22 VAT, shipping 0, the wclc fee 2.44 net + 0.56 VAT (fee VAT from 1 Nov): items 20.86, the storefront paid 17.86.
  const fx = payload({ lines: [
    { description: 'Widget', quantity: 1, unitAmount: 14.64, accountCode: '200', taxType: CHARGED, taxRateId: 'r1', taxRateBasis: 'sales_line' },
    { description: 'EU Import Duty', quantity: 1, unitAmount: 2.44, accountCode: '200', taxType: CHARGED, taxRateId: 'r1', taxRateBasis: 'sales_line' },
  ] })
  const figures = refundTaxAndTotal({ net: D('17.08'), pricedTax: D('3.78'), rawGross: D('20.86'), statedGross: D('20.86'), currency: 'EUR', toleranceMinorUnits: 2 })
  assert.equal(figures.ok, true)
  if (!figures.ok) return
  assert.equal(figures.vatAmount, '3.78', 'goods VAT 3.22 + fee VAT 0.56')
  const result = applyEuVatCreditNoteTreatment(fx, plan({ lineKinds: ['goods', 'marked-fee'], linePostingTypes: ['TAX131', 'TAX131'], vatAmount: figures.vatAmount, refundTotal: figures.refundTotal }))
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.deepEqual(result.payload.lines.map((l) => [l.description, l.accountCode, l.taxType, l.unitAmount]), [
    ['Widget', '200', 'TAX131', 14.64],
    ['EU Import Duty', '232', 'NONE', 2.44],
    ['IOSS VAT refunded', '821', 'NONE', 3.78],
  ])
  assert.equal(result.payload.lines.some((l) => 'taxAmount' in l || 'TaxAmount' in l), false, 'no tax-amount override on any line')
  // Held to the storefront AMOUNT instead (17.86) it would not total: that is why the gap is credited at the item total, not refused for ever.
  const atAmount = applyEuVatCreditNoteTreatment(fx, plan({ lineKinds: ['goods', 'marked-fee'], linePostingTypes: ['TAX131', 'TAX131'], vatAmount: '3.78', refundTotal: '17.86' }))
  assert.equal(atAmount.ok, false)
})

test('[credit note, o3d-k26m.17 LOW-10] DDP fee gap: the fee account IS the VAT account (232), so the fee line sits beside the ONE VAT line carrying goods and fee VAT', () => {
  const fx = payload({ lines: [
    { description: 'Widget', quantity: 1, unitAmount: 14.64, accountCode: '200', taxType: CHARGED, taxRateId: 'r1', taxRateBasis: 'sales_line' },
    { description: 'EU Import Duty', quantity: 1, unitAmount: 2.44, accountCode: '200', taxType: CHARGED, taxRateId: 'r1', taxRateBasis: 'sales_line' },
  ] })
  const result = applyEuVatCreditNoteTreatment(fx, plan({ regime: 'DDP', vatAccount: '232', feeAccount: '232', vatDescription: 'DDP import VAT refunded', lineKinds: ['goods', 'marked-fee'], linePostingTypes: ['TAX131', 'TAX131'], vatAmount: '3.78', refundTotal: '20.86' }))
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.deepEqual(result.payload.lines.map((l) => [l.accountCode, l.taxType, l.unitAmount, l.noTaxKind ?? null]), [
    ['200', 'TAX131', 14.64, null],
    ['232', 'NONE', 2.44, 'fee-no-tax'],
    ['232', 'NONE', 3.78, 'eu-vat-recovery'],
  ])
})

test('[credit note, o3d-k26m.17 rule 4] a refund with NO product line (shipping and a fee only, 166326 / 172767 shape) is treated like any other: shipping on the zero rate, fee on 232, VAT off 821', () => {
  const fx = payload({ lines: [
    { description: 'Shipping refund', quantity: 1, unitAmount: 14.06, accountCode: '260', taxType: CHARGED },
    { description: 'EU Import Duty', quantity: 1, unitAmount: 3, accountCode: '200', taxType: CHARGED, taxRateId: 'r1', taxRateBasis: 'sales_line' },
  ] })
  const result = applyEuVatCreditNoteTreatment(fx, plan({ lineKinds: ['goods', 'marked-fee'], linePostingTypes: ['TAX131', 'TAX131'], vatAmount: '3.24', refundTotal: '20.30' }))
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.deepEqual(result.payload.lines.map((l) => [l.description, l.accountCode, l.taxType]), [
    ['Shipping refund', '260', 'TAX131'],
    ['EU Import Duty', '232', 'NONE'],
    ['IOSS VAT refunded', '821', 'NONE'],
  ])
})

test('[credit note] the treatment re-freezes taxRatePosted at the rate the line now POSTS on: 0 on the zero-rated scheme type and on NONE fee lines, whatever the plain payload froze', () => {
  const frozen = payload({ lines: payload().lines.map((l) => ({ ...l, taxRatePosted: 0.19 })) })
  const result = applyEuVatCreditNoteTreatment(frozen, plan())
  assert.equal(result.ok, true)
  if (!result.ok) return
  const goodsAndFees = result.payload.lines.filter((l) => l.noTaxKind !== 'eu-vat-recovery')
  assert.deepEqual(goodsAndFees.map((l) => l.taxRatePosted), [0, 0, 0])
})

test('[credit note] a gift card is on No VAT on its own account, and names no part of the one scheme type', () => {
  const card = { description: 'Gift card', quantity: 1, unitAmount: 25, accountCode: '200', taxType: 'NONE', taxRateId: 'r0', taxRateBasis: 'sales_line' }
  const both = applyEuVatCreditNoteTreatment(payload({ lines: [payload().lines[0]!, card] }), plan({ lineKinds: ['goods', 'gift-card'], linePostingTypes: ['TAX131', null], vatAmount: '19.00', refundTotal: '144.00' }))
  assert.equal(both.ok, true, JSON.stringify(both))
  if (!both.ok) return
  assert.deepEqual(both.payload.lines[1], { description: 'Gift card', quantity: 1, unitAmount: 25, accountCode: '200', taxType: 'NONE', noTaxKind: 'gift-card-no-tax', taxRatePosted: 0 })
  assert.equal(both.applied.schemePostingTaxType, 'TAX131')
  // Cards alone name no scheme type, whatever their snapshot says, and still post.
  const alone = applyEuVatCreditNoteTreatment(payload({ lines: [card] }), plan({ lineKinds: ['gift-card'], linePostingTypes: ['TAX131'], vatAmount: '0', refundTotal: '25.00' }))
  assert.equal(alone.ok, true, JSON.stringify(alone))
  if (!alone.ok) return
  assert.equal(alone.applied.schemePostingTaxType, null)
  assert.deepEqual(alone.payload.lines.map((l) => [l.taxType, l.noTaxKind]), [['NONE', 'gift-card-no-tax']])
})

test('[credit note] beside a gift card, goods and a marked fee still need their posting type', () => {
  const card = { description: 'Gift card', quantity: 1, unitAmount: 25, accountCode: '200', taxType: 'NONE' }
  for (const [kind, type] of [['goods', null], ['goods', ' '], ['marked-fee', null]] as const) {
    const result = applyEuVatCreditNoteTreatment(payload({ lines: [payload().lines[0]!, card] }), plan({ lineKinds: [kind, 'gift-card'], linePostingTypes: [type, 'TAX131'], vatAmount: '0', refundTotal: '150.00' }))
    assert.equal(result.ok, false, `${kind} ${String(type)}`)
    if (!result.ok) assert.match(result.reason, /no scheme posting type snapshot/)
  }
})

test('[credit note] an untaxed fee beside a gift card: both on No VAT, no line is on a scheme type, so none is asked of the fee\'s snapshot and none is named', () => {
  const card = { description: 'Gift card', quantity: 1, unitAmount: 25, accountCode: '200', taxType: 'NONE' }
  const fee = { description: 'Packing', quantity: 1, unitAmount: 5, accountCode: '200', taxType: 'NONE' }
  const input = payload({ lines: [fee, card] })
  for (const snapshot of ['TAX131', null]) {
    const result = applyEuVatCreditNoteTreatment(input, plan({ lineKinds: ['untaxed-fee', 'gift-card'], linePostingTypes: [snapshot, null], vatAmount: '0', refundTotal: '30.00' }))
    assert.equal(result.ok, true, JSON.stringify(result))
    if (!result.ok) return
    assert.equal(result.applied.schemePostingTaxType, null)
    assert.deepEqual(result.payload.lines.map((l) => [l.taxType, l.noTaxKind]), [['NONE', 'fee-no-tax'], ['NONE', 'gift-card-no-tax']])
  }
  // A penny of VAT would need a VAT line, which a document with nothing on a scheme type cannot carry.
  assert.equal(applyEuVatCreditNoteTreatment(input, plan({ lineKinds: ['untaxed-fee', 'gift-card'], linePostingTypes: [null, null], vatAmount: '0.01', refundTotal: '30.01' })).ok, false)
})

test('[credit note] gift cards only: a VAT or rounding line refuses', () => {
  const card = { description: 'Gift card', quantity: 1, unitAmount: 25, accountCode: '200', taxType: 'NONE' }
  for (const extra of [{ vatAmount: '1.00', refundTotal: '26.00' }, { vatAmount: '0.01', refundTotal: '25.01' }, { vatAmount: '0', refundTotal: '25.01', roundingReversal: { amount: '0.01', accountCode: '860' } }]) {
    const result = applyEuVatCreditNoteTreatment(payload({ lines: [card] }), plan({ lineKinds: ['gift-card'], linePostingTypes: [null], ...extra }))
    assert.equal(result.ok, false)
    if (!result.ok) assert.match(result.reason, /gift cards (and untaxed fees )?only/)
  }
})
