/**
 * THE EU VAT TREATMENT OF A STAMPED ORDER THAT DID NOT COME FROM WOOCOMMERCE (lib/domain/sales/stamped-order-treatment.ts): the route is read from the
 * order's stored stamp and basis, never decided again, and the lines are built by the same applyEuVatTreatment the WooCommerce import uses. Pure.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deliveryCountry, stampedInvoiceIsBuiltAsItStands, treatmentSetupProblem, treatStampedOrderInvoice, type StampedOrderTreatmentArgs } from '@/lib/domain/sales/stamped-order-treatment'
import { EU_VAT_TREATMENT_PAYLOAD_KEY, predictedUntaxedTotal } from '@/lib/domain/accounting/eu-vat-treatment'
import type { StoredEuVatRegimeBasis, StampedRegime } from '@/lib/domain/accounting/eu-vat-regime-stamp'
import type { TreatablePayload } from '@/lib/domain/accounting/eu-vat-treatment'
import { retiredTaxCodesInPayload } from '@/lib/tax/retired-tax-code-guard'
import { taxRateBindings } from '@/lib/tax/tax-code-fields'
import { buildSalesInvoicePayload } from '@/lib/connectors/xero/invoices'

const ACCOUNTS = { ioss: '820', ddp: '821', fee: '232', rounding: '860' }
const POLICY = { mode: 'decide', cutIn: 'unset', ioss: '820', ddp: '821', fee: '232', rounding: '860', baseCurrency: 'GBP' }
const AT = new Date('2026-12-01T00:00:00Z')

function schemeBasis(vatTotal: string, extra: Partial<StoredEuVatRegimeBasis> = {}): StoredEuVatRegimeBasis {
  return {
    version: 1, outcome: 'SCHEME', warnings: [],
    scheme: { source: 'ims', destination: 'DE', thresholdCurrency: 'EUR', threshold: '150', intrinsicValue: '25.00', convertedValue: '29.00', fx: null, pluginFx: { recorded: false, note: 'not recorded by the plugin' }, vatTotal, wooRateIds: [], imsRateIds: ['r19'], schemePostingTaxType: 'ZERORATEDOUTPUT' },
    ...extra,
  }
}
const skip = (vatExemptB2b: boolean): StoredEuVatRegimeBasis => ({ version: 1, outcome: 'SKIP', skipReason: vatExemptB2b ? 'vat_exempt_b2b' : 'no_scheme_vat', vatExemptB2b, warnings: [] })
const stamp = (regime: StampedRegime['regime'], vatAccount: string | null): StampedRegime => ({ regime, vatAccount, stampedAt: AT, schemePostingTaxType: regime ? 'ZERORATEDOUTPUT' : null })

const goodsLine = { giftCard: false, productId: 'p1', taxRateId: 'r19', taxForeign: '3.8000', wclcFeeKind: null }
const goods = { itemCode: 'SKU1', description: 'Widget', quantity: 2, unitAmount: 10, accountCode: '200', taxType: 'OUTPUT2', taxRateId: 'r19', taxRateBasis: 'sales_line' }

/** Goods 20.00, shipping 5.00, order discount 1.00, VAT 4.56 collected: total 28.56. */
type TestLine = { description: string; quantity: number; unitAmount: number; accountCode: string; taxType: string; taxRateId?: string; noTaxKind?: string }
type TestPayload = TreatablePayload & Record<string, unknown> & Partial<Record<typeof EU_VAT_TREATMENT_PAYLOAD_KEY, Record<string, unknown>>> & { lines: TestLine[] }

function args(over: Partial<StampedOrderTreatmentArgs<TestPayload>> = {}): StampedOrderTreatmentArgs<TestPayload> {
  return {
    payload: {
      invoiceNumber: 'INV-1', contactName: 'A', currency: 'EUR', date: '2026-12-01', lines: [{ ...goods }],
      shippingAmount: 5, shippingAccountCode: '260', shippingTaxType: 'OUTPUT2', shippingTaxRateId: 'r19', shippingTaxRateBasis: 'plain',
      discountAmount: 1, discountAccountCode: '210', discountTaxType: 'OUTPUT2', discountTaxRateId: 'r19', discountTaxRateBasis: 'plain',
      lineAmountsIncludeTax: false,
    },
    stamp: stamp('IOSS', '820'), basis: schemeBasis('4.56'),
    lines: [goodsLine], accounts: ACCOUNTS, orderTotal: '28.56', orderTax: '4.5600', orderRatePercent: '0.19',
    schemePostingTypeProblem: null, regimePolicy: POLICY, connector: 'xero', headerRateId: 'r19', destination: 'DE', soldTo: 'DE', erased: false, delivered: false, ...over,
  } as StampedOrderTreatmentArgs<TestPayload>
}

function treated(result: ReturnType<typeof treatStampedOrderInvoice>): TestPayload {
  assert.equal(result.kind, 'treated', JSON.stringify(result))
  return (result as unknown as { payload: TestPayload }).payload
}
function refused(result: ReturnType<typeof treatStampedOrderInvoice>): { reason: string; missing?: string } {
  assert.equal(result.kind, 'refused', JSON.stringify(result))
  return result as { reason: string; missing?: string }
}
const vatLineOf = (payload: TestPayload) => payload.lines.filter((l) => l.noTaxKind === 'eu-vat-recovery')

test('an order with no stamp is untouched', () => {
  const a = args({ stamp: null, basis: null })
  const before = JSON.stringify(a.payload)
  assert.deepEqual(treatStampedOrderInvoice(a), { kind: 'untouched' })
  assert.equal(JSON.stringify(a.payload), before)
})

test('an order stamped as outside the scheme with no fee is untouched, whatever its payload says', () => {
  assert.deepEqual(treatStampedOrderInvoice(args({ stamp: stamp(null, null), basis: skip(false), schemePostingTypeProblem: null })), { kind: 'untouched' })
  assert.deepEqual(treatStampedOrderInvoice(args({ stamp: stamp(null, null), basis: skip(false), accounts: { ioss: null, ddp: null, fee: null, rounding: null } })), { kind: 'untouched' })
})

test('an IOSS order: goods, shipping and discount on the zero-rated type, one VAT line, the order total', () => {
  const payload = treated(treatStampedOrderInvoice(args()))
  assert.equal(payload.lines[0].taxType, 'ZERORATEDOUTPUT')
  assert.equal(payload.lines[0].accountCode, '200')
  assert.equal(payload.shippingTaxType, 'ZERORATEDOUTPUT')
  assert.equal(payload.discountTaxType, 'ZERORATEDOUTPUT')
  for (const key of ['taxRateId', 'taxRateBasis']) assert.equal(key in payload.lines[0], false)
  for (const key of ['shippingTaxRateId', 'shippingTaxRateBasis', 'discountTaxRateId', 'discountTaxRateBasis']) assert.equal(key in payload, false)
  assert.deepEqual(vatLineOf(payload), [{ description: 'IOSS VAT collected — DE 19%', quantity: 1, unitAmount: 4.56, accountCode: '820', taxType: 'NONE', noTaxKind: 'eu-vat-recovery' }])
  assert.equal(predictedUntaxedTotal(payload)!.toFixed(2), '28.56')
})

test('the VAT line names no percentage when the taxed lines do not share one rate', () => {
  const payload = treated(treatStampedOrderInvoice(args({
    payload: { currency: 'EUR', lines: [{ ...goods, quantity: 1 }, { ...goods, description: 'Book', quantity: 1, taxRateId: 'r7' }] },
    lines: [{ ...goodsLine, taxForeign: '1.90' }, { ...goodsLine, productId: 'p2', taxRateId: 'r7', taxForeign: '0.70' }],
    basis: schemeBasis('2.60'), orderTax: '2.60', orderTotal: '22.60',
  })))
  assert.equal(vatLineOf(payload)[0].description, 'IOSS VAT collected — DE')
})

test('taxable duty_flat and uhf fee lines go to the fee account on No VAT', () => {
  const fee = (description: string) => ({ description, quantity: 1, unitAmount: 3, accountCode: '200', taxType: 'OUTPUT2', taxRateId: 'r19', taxRateBasis: 'sales_line' })
  const payload = treated(treatStampedOrderInvoice(args({
    payload: { currency: 'EUR', lines: [{ ...goods }, fee('Duty'), fee('Handling')], lineAmountsIncludeTax: false },
    stamp: stamp('DDP', '821'), basis: schemeBasis('4.94'), orderTax: '4.94', orderTotal: '30.94',
    lines: [goodsLine, { productId: null, taxRateId: 'r19', taxForeign: '0.57', wclcFeeKind: 'duty_flat', giftCard: false }, { productId: null, taxRateId: 'r19', taxForeign: '0.57', wclcFeeKind: 'uhf', giftCard: false }],
  })))
  assert.deepEqual(payload.lines.slice(1, 3).map((l) => [l.accountCode, l.taxType, l.noTaxKind]), [['232', 'NONE', 'fee-no-tax'], ['232', 'NONE', 'fee-no-tax']])
  assert.equal(vatLineOf(payload)[0].description, 'DDP import VAT collected — DE 19%')
  assert.equal(vatLineOf(payload)[0].accountCode, '821')
  assert.equal(predictedUntaxedTotal(payload)!.toFixed(2), '30.94')
})

test('parts 0.01 off the order total get one Rounding adjustment line on the rounding account', () => {
  const payload = treated(treatStampedOrderInvoice(args({ orderTotal: '28.57' })))
  const rounding = payload.lines.filter((l) => l.noTaxKind === 'rounding-difference')
  assert.deepEqual(rounding.map((l) => [l.description, l.unitAmount, l.accountCode, l.taxType]), [['Rounding adjustment', 0.01, '860', 'NONE']])
  assert.equal(payload[EU_VAT_TREATMENT_PAYLOAD_KEY]!.roundingAdjustment, '0.01')
})

test('a VOEC order and a DDP order take their own stamped account and label', () => {
  const voec = treated(treatStampedOrderInvoice(args({ stamp: stamp('VOEC', '820') })))
  assert.equal(vatLineOf(voec)[0].description, 'VOEC VAT collected — DE 19%')
  assert.equal(vatLineOf(voec)[0].accountCode, '820')
  const ddp = treated(treatStampedOrderInvoice(args({ stamp: stamp('DDP', '821') })))
  assert.equal(vatLineOf(ddp)[0].description, 'DDP import VAT collected — DE 19%')
  assert.equal(vatLineOf(ddp)[0].accountCode, '821')
})

test('an EU business order posts every line on the zero-rated business type with no VAT line', () => {
  const payload = treated(treatStampedOrderInvoice(args({ stamp: stamp(null, null), basis: skip(true), orderTax: '0', orderTotal: '24.00', lines: [{ ...goodsLine, taxForeign: '0' }] })))
  assert.equal(payload.lines[0].taxType, 'ZERORATEDOUTPUT')
  assert.equal(payload.shippingTaxType, 'ZERORATEDOUTPUT')
  assert.equal(payload.discountTaxType, 'ZERORATEDOUTPUT')
  assert.equal(vatLineOf(payload).length, 0)
  assert.equal(payload.lines.length, 1)
  assert.equal(payload[EU_VAT_TREATMENT_PAYLOAD_KEY]!.route, 'b2b_zero_rate')
})

test('an EU business order whose tax is no longer zero was edited after the stamp and is refused', () => {
  assert.match(refused(treatStampedOrderInvoice(args({ stamp: stamp(null, null), basis: skip(true), orderTax: '1.00' }))).reason, /changed since/)
})

test('a missing IOSS, DDP or fee account refuses, naming the setting', () => {
  const ioss = refused(treatStampedOrderInvoice(args({ accounts: { ...ACCOUNTS, ioss: null } })))
  assert.equal(ioss.missing, 'ioss')
  assert.match(ioss.reason, /EU IOSS\/VOEC VAT collected/)
  const ddp = refused(treatStampedOrderInvoice(args({ stamp: stamp('DDP', '821'), accounts: { ...ACCOUNTS, ddp: ' ' } })))
  assert.equal(ddp.missing, 'ddp')
  assert.match(ddp.reason, /EU DDP charges collected/)
  const fee = refused(treatStampedOrderInvoice(args({
    accounts: { ...ACCOUNTS, fee: null }, lines: [goodsLine, { productId: null, taxRateId: null, taxForeign: '0', wclcFeeKind: 'duty_flat', giftCard: false }],
    payload: { currency: 'EUR', lines: [{ ...goods }, { description: 'Duty', quantity: 1, unitAmount: 3, accountCode: '200', taxType: 'NONE', noTaxKind: 'fee-no-tax' }] },
  })))
  assert.equal(fee.missing, 'fee')
  assert.match(fee.reason, /EU landed-cost fees/)
})

test('an account setting that no longer matches the stamped account refuses', () => {
  assert.match(refused(treatStampedOrderInvoice(args({ accounts: { ...ACCOUNTS, ioss: '999' } }))).reason, /820.*999|999.*820/)
})

test('a missing rounding account refuses only when a rounding line is needed, naming the setting', () => {
  treated(treatStampedOrderInvoice(args({ accounts: { ...ACCOUNTS, rounding: null } })))
  const r = refused(treatStampedOrderInvoice(args({ accounts: { ...ACCOUNTS, rounding: null }, orderTotal: '28.57' })))
  assert.equal(r.missing, 'rounding')
  assert.match(r.reason, /Rounding Difference/)
})

test('a treated document that does not total the order refuses', () => {
  const r = refused(treatStampedOrderInvoice(args({ orderTotal: '40.00' })))
  assert.match(r.reason, /more than rounding explains/)
  assert.equal(r.missing, undefined)
})

test('the treated payload carries the treatment marker with the policy in force', () => {
  const payload = treated(treatStampedOrderInvoice(args()))
  assert.deepEqual(payload[EU_VAT_TREATMENT_PAYLOAD_KEY], {
    applied: true, route: 'scheme', regime: 'IOSS', orderTotal: '28.56', schemePostingTaxType: 'ZERORATEDOUTPUT', vatAccount: '820', feesRecoded: 0, roundingAdjustment: null, regimePolicy: POLICY,
  })
})

test('an unreadable or contradicting basis refuses', () => {
  const bad: Array<[StampedRegime, unknown]> = [
    [stamp('IOSS', '820'), null],
    [stamp('IOSS', '820'), { ...schemeBasis('4.56'), version: 2 }],
    [stamp('IOSS', '820'), { version: 1, outcome: 'SCHEME', warnings: [] }],
    [stamp('IOSS', '820'), skip(false)],
    [stamp(null, null), schemeBasis('4.56')],
    [stamp(null, null), { version: 1, outcome: 'SKIP', warnings: [] }],
    [stamp(null, null), { version: 1, outcome: 'OTHER', warnings: [] }],
  ]
  for (const [s, basis] of bad) assert.match(refused(treatStampedOrderInvoice(args({ stamp: s, basis: basis as StoredEuVatRegimeBasis | null }))).reason, /stamp/)
})

test('an order whose tax total no longer equals the collected VAT was edited after the stamp and is refused', () => {
  assert.match(refused(treatStampedOrderInvoice(args({ orderTax: '4.00' }))).reason, /changed since/)
})

test('a scheme posting type the stored list cannot prove refuses, and so does a tax-inclusive document', () => {
  assert.match(refused(treatStampedOrderInvoice(args({ schemePostingTypeProblem: 'the scheme posting type ZERORATEDOUTPUT is ARCHIVED in Xero, not ACTIVE' }))).reason, /ARCHIVED/)
  assert.match(refused(treatStampedOrderInvoice(args({ payload: { ...args().payload, lineAmountsIncludeTax: true } }))).reason, /tax-inclusive/)
})

test('a marked fee on an order outside the scheme goes to the fee account; one that carries VAT refuses', () => {
  const payload = { currency: 'GBP', lines: [{ ...goods, quantity: 1 }, { description: 'Handling', quantity: 1, unitAmount: 3, accountCode: '200', taxType: 'NONE', noTaxKind: 'fee-no-tax' }] }
  const lines = [{ ...goodsLine, taxForeign: '2.00' }, { productId: null, taxRateId: null, taxForeign: '0', wclcFeeKind: 'uhf', giftCard: false }]
  const base = { stamp: stamp(null, null), basis: skip(false), payload, lines, orderTotal: '15.00', orderTax: '2.00' }
  const out = treated(treatStampedOrderInvoice(args(base)))
  assert.deepEqual(out.lines[0], payload.lines[0])
  assert.deepEqual([out.lines[1].accountCode, out.lines[1].taxType], ['232', 'NONE'])
  assert.equal(out[EU_VAT_TREATMENT_PAYLOAD_KEY]!.route, 'none')
  assert.equal(out[EU_VAT_TREATMENT_PAYLOAD_KEY]!.feesRecoded, 1)
  assert.match(refused(treatStampedOrderInvoice(args({ ...base, lines: [lines[0]!, { ...lines[1]!, taxForeign: '0.60' }] }))).reason, /carries VAT/)
})

test('a gift card recorded in the basis stays on No VAT on a scheme and on a business sale', () => {
  const voucher = { description: 'Gift card', quantity: 1, unitAmount: 10, accountCode: '200', taxType: 'ZERO', taxRateId: 'zero', taxRateBasis: 'sales_line' }
  const cases: Array<[StampedRegime, StoredEuVatRegimeBasis, string, string]> = [
    [stamp('IOSS', '820'), schemeBasis('4.56', { giftCardProductIds: ['gift'] }), '4.56', '38.56'],
    [stamp(null, null), { ...skip(true), giftCardProductIds: ['gift'] }, '0', '34.00'],
  ]
  for (const [s, basis, tax, total] of cases) {
    const payload = treated(treatStampedOrderInvoice(args({
      stamp: s, basis, orderTax: tax, orderTotal: total, payload: { ...args().payload, lines: [{ ...goods }, voucher] },
      lines: [{ ...goodsLine, taxForeign: tax === '0' ? '0' : '3.80' }, { productId: 'gift', taxRateId: 'zero', taxForeign: '0', wclcFeeKind: null, giftCard: true }],
    })))
    assert.deepEqual([payload.lines[1].taxType, payload.lines[1].noTaxKind, 'taxRateId' in payload.lines[1]], ['NONE', 'gift-card-no-tax', false])
  }
})

test('every kind of payload the queue builds: no re-typed part keeps a rate binding, and the retired-code guard accepts it', async () => {
  const posted = { postedFromRateId: 'r19', postedFromRateBasis: 'sales_line' }
  const payload = {
    currency: 'EUR', dateUnknown: true, couponDiscountToAccount: true, orderTotal: 28.56, orderTotalRequired: true,
    lines: [{ ...goods, taxType: 'TAX001', ...posted, couponDiscountAmount: 0 }],
    shippingAmount: 5, shippingAccountCode: '260', shippingTaxType: 'TAX001', shippingPostedFromRateId: 'r19', shippingPostedFromRateBasis: 'plain',
    discountAmount: 1, discountAccountCode: '210', discountTaxType: 'TAX001', discountPostedFromRateId: 'r19', discountPostedFromRateBasis: 'plain',
    discountParts: [{ amount: 0.5, taxType: 'TAX001', taxRateId: 'r19', taxRateBasis: 'sales_line' }, { amount: 0.5, taxType: 'TAX001', ...posted }],
  }
  const out = treated(treatStampedOrderInvoice(args({ payload })))
  assert.doesNotMatch(JSON.stringify(out), /[Rr]ate(Id|Basis)"/)
  assert.deepEqual(out.discountParts, [{ amount: 0.5, taxType: 'ZERORATEDOUTPUT' }, { amount: 0.5, taxType: 'ZERORATEDOUTPUT' }])
  assert.deepEqual([out.dateUnknown, out.couponDiscountToAccount, out.orderTotal, out.orderTotalRequired, out.lines[0].couponDiscountAmount], [true, true, 28.56, true, 0])
  assert.deepEqual(taxRateBindings(out), [])
  // Every code of the document a tax re-key could retire is gone: only Xero's built-in codes are left, which the guard never reads.
  const client = { $executeRaw: async () => 0, taxRate: { findMany: async () => [] }, setting: { findUnique: async () => ({ value: JSON.stringify({ TAX001: {} }) }) } }
  assert.deepEqual(await retiredTaxCodesInPayload(client, { type: 'SALES_INVOICE', payload: out }), [])
  assert.notDeepEqual(await retiredTaxCodesInPayload(client, { type: 'SALES_INVOICE', payload }), [], 'the guard does refuse the untreated document')
})

test('one rounding line: a unit price of six places is carried at the four Xero keeps, so the connector adds none of its own', () => {
  // 300 units at 0.333333 is 99.9999 (100.00 at full precision) and 99.99 at four places; the order says 100.01. Two sources of difference, one line.
  const payload = treated(treatStampedOrderInvoice(args({
    stamp: stamp(null, null), basis: skip(true), orderTax: '0', orderTotal: '100.01',
    payload: { invoiceNumber: 'INV-2', contactName: 'A', date: '2026-12-01', currency: 'GBP', orderTotal: 100.01, orderTotalRequired: true, lines: [{ ...goods, quantity: 300, unitAmount: 0.333333 }] },
    lines: [{ ...goodsLine, taxForeign: '0' }],
  })))
  assert.equal(payload.lines[0].unitAmount, 0.3333)
  const sent = buildSalesInvoicePayload(payload as unknown as Parameters<typeof buildSalesInvoicePayload>[0], 'AUTHORISED', 'contact', new Set(), 'GBP', '860', () => 0) as { LineItems: Array<{ Description: string; UnitAmount: number }> }
  assert.deepEqual(sent.LineItems.filter((l) => l.Description === 'Rounding adjustment').map((l) => l.UnitAmount), [0.02])
  assert.equal(sent.LineItems.length, 2)
  assert.equal(payload[EU_VAT_TREATMENT_PAYLOAD_KEY]!.roundingAdjustment, '0.02')
  // A large quantity loses more at four places than the treatment's own allowance for a difference: it is the price places, not a wrong document.
  const large = treated(treatStampedOrderInvoice(args({
    stamp: stamp(null, null), basis: skip(true), orderTax: '0', orderTotal: '333.33',
    payload: { currency: 'GBP', lines: [{ ...goods, quantity: 1000, unitAmount: 0.333333 }] }, lines: [{ ...goodsLine, taxForeign: '0' }],
  })))
  assert.deepEqual(large.lines.map((l) => l.unitAmount), [0.3333, 0.03])
})

test('the coupon-discount shape of a treated document is sent on the zero-rated type and needs no second rounding line', () => {
  const payload = treated(treatStampedOrderInvoice(args({
    payload: { invoiceNumber: 'INV-3', contactName: 'A', date: '2026-12-01', currency: 'GBP', couponDiscountToAccount: true, discountAccountCode: '210', orderTotal: 24, lines: [{ ...goods, quantity: 2, unitAmount: 10, discountAmount: 2, couponDiscountAmount: 2 }] },
    basis: schemeBasis('6.00'), orderTax: '6.00', orderTotal: '24.00', lines: [{ ...goodsLine, taxForeign: '6.00' }],
  })))
  const sent = buildSalesInvoicePayload(payload as unknown as Parameters<typeof buildSalesInvoicePayload>[0], 'AUTHORISED', 'contact', new Set(), 'GBP', '860', () => 0) as { LineItems: Array<{ Description: string; TaxType: string; AccountCode: string; UnitAmount: number }> }
  assert.deepEqual(sent.LineItems.map((l) => [l.AccountCode, l.TaxType]), [['200', 'ZERORATEDOUTPUT'], ['820', 'NONE'], ['210', 'ZERORATEDOUTPUT']])
})

test('the VAT line names no percentage where the header rate, which the figure is read from, is not the one the taxed lines are on', () => {
  assert.equal(vatLineOf(treated(treatStampedOrderInvoice(args({ headerRateId: 'r25', orderRatePercent: '0.25' }))))[0]!.description, 'IOSS VAT collected — DE')
  assert.equal(vatLineOf(treated(treatStampedOrderInvoice(args({ headerRateId: null }))))[0]!.description, 'IOSS VAT collected — DE')
})

test('a missing account is named where the menu shows it', () => {
  assert.match(refused(treatStampedOrderInvoice(args({ accounts: { ...ACCOUNTS, ioss: null } }))).reason, /under Integrations, Xero, Accounts/)
})

test('a connector other than Xero is refused by the treatment itself, and an order built as it stands asks nothing of it', () => {
  for (const connector of ['quickbooks', null]) {
    for (const over of [{ connector }, { connector, stamp: stamp(null, null), basis: skip(true), orderTax: '0', orderTotal: '24.00', lines: [{ ...goodsLine, taxForeign: '0' }] }]) {
      assert.equal(refused(treatStampedOrderInvoice(args(over))).missing, 'connector')
    }
    assert.deepEqual(treatStampedOrderInvoice(args({ connector, stamp: stamp(null, null), basis: skip(false) })), { kind: 'untouched' })
  }
})

test('an order is built as it stands only when it is readably outside every scheme and carries no landed-cost fee', () => {
  const outside = { stamp: stamp(null, null), basis: skip(false), lines: [goodsLine], orderTax: '3.80', destination: 'GB', soldTo: 'GB', erased: false, delivered: false }
  assert.equal(stampedInvoiceIsBuiltAsItStands(outside), true)
  assert.equal(stampedInvoiceIsBuiltAsItStands({ ...outside, basis: skip(true) }), false)
  assert.equal(stampedInvoiceIsBuiltAsItStands({ ...outside, basis: null }), false)
  assert.equal(stampedInvoiceIsBuiltAsItStands({ ...outside, stamp: stamp('IOSS', '820') }), false)
  assert.equal(stampedInvoiceIsBuiltAsItStands({ ...outside, orderTax: 'x' }), false)
  assert.equal(stampedInvoiceIsBuiltAsItStands({ ...outside, lines: [{ ...goodsLine, wclcFeeKind: 'duty_flat' }] }), false)
})

test('a marked fee that carries VAT outside a scheme is refused by the check that is asked before payment too', () => {
  const need = { connector: 'xero', scheme: null, markedFees: true, taxedFee: true, rounding: false, accounts: ACCOUNTS, postingTypeProblem: null }
  assert.equal(treatmentSetupProblem(need)?.missing, 'taxed_fee')
  assert.equal(treatmentSetupProblem({ ...need, scheme: 'DDP' }), null)
  assert.equal(treatmentSetupProblem({ ...need, taxedFee: false }), null)
  const lines = [goodsLine, { productId: null, taxRateId: 'r19', taxForeign: '0.57', wclcFeeKind: 'uhf', giftCard: false }]
  const payload = { currency: 'GBP', lines: [{ ...goods, quantity: 1 }, { description: 'Handling', quantity: 1, unitAmount: 3, accountCode: '200', taxType: 'OUTPUT2' }] }
  assert.equal(refused(treatStampedOrderInvoice(args({ stamp: stamp(null, null), basis: skip(false), lines, payload, orderTotal: '16.57', orderTax: '4.37' }))).missing, 'taxed_fee')
})

test('a gift card of a stamped order goes on No VAT, also where nothing else of the treatment applies (domestic, export)', () => {
  const card = { ...goods, description: 'Gift card', quantity: 1, unitAmount: 25 }
  const basis = { ...skip(false), giftCardProductIds: ['p-card'] }
  const over = {
    stamp: stamp(null, null), basis, lines: [goodsLine, { productId: 'p-card', taxRateId: 'r0', taxForeign: '0.0000', wclcFeeKind: null, giftCard: true }],
    payload: { currency: 'GBP', lines: [{ ...goods }, { ...card }] },
  }
  assert.equal(stampedInvoiceIsBuiltAsItStands(args(over)), true)
  const payload = treated(treatStampedOrderInvoice(args(over)))
  assert.deepEqual(payload.lines, [goods, { itemCode: 'SKU1', description: 'Gift card', quantity: 1, unitAmount: 25, accountCode: '200', taxType: 'NONE', noTaxKind: 'gift-card-no-tax' }])
  assert.equal(EU_VAT_TREATMENT_PAYLOAD_KEY in payload, false, 'no setting is read for it, so no marker')
})

/** An order of each kind, as sold to `soldTo`, with its delivery address now in `destination`. */
const untaxed = { orderTax: '0', orderTotal: '24.00', lines: [{ ...goodsLine, taxForeign: '0' }] }
const domestic = (soldTo: string, destination: string) => args({ stamp: stamp(null, null), basis: skip(false), soldTo, destination })
const exported = (soldTo: string, destination: string) => args({ ...untaxed, stamp: stamp(null, null), basis: skip(false), soldTo, destination })
const businessSale = (destination: string) => args({ ...untaxed, stamp: stamp(null, null), basis: skip(true), destination })
const schemeSale = (regime: 'IOSS' | 'VOEC' | 'DDP', sold: string, destination: string) => args({
  stamp: stamp(regime, regime === 'DDP' ? '821' : '820'),
  basis: schemeBasis('4.56', { scheme: { ...schemeBasis('4.56').scheme!, destination: sold } }), soldTo: sold, destination,
})

function moved(a: StampedOrderTreatmentArgs<TestPayload>, pattern: RegExp) {
  assert.equal(stampedInvoiceIsBuiltAsItStands(a), false)
  const reason = refused(treatStampedOrderInvoice(a)).reason
  assert.match(reason, pattern)
  assert.match(reason, /Set the delivery country back to .+, or refund the order and place a new one for the other address/)
}
const stays = (a: StampedOrderTreatmentArgs<TestPayload>) => assert.notEqual(treatStampedOrderInvoice(a).kind, 'refused', `${a.soldTo} to ${a.destination}`)

test('a scheme order cannot be moved to another country: IOSS, VOEC and DDP, Monaco being its own', () => {
  for (const [regime, sold, to] of [['IOSS', 'DE', 'FR'], ['IOSS', 'MC', 'FR'], ['IOSS', 'FR', 'MC'], ['VOEC', 'NO', 'SE'], ['DDP', 'DE', 'US'], ['DDP', 'DE', '']] as const) {
    moved(schemeSale(regime, sold, to), new RegExp(`sold under ${regime} for delivery to ${sold}, and its delivery address now names ${to || 'no recognised country'}`))
  }
  stays(schemeSale('IOSS', 'DE', 'DE'))
})

test('an EU business sale cannot be moved outside the EU-27; another EU country stays zero-rated', () => {
  for (const to of ['US', 'GB', 'NO', 'MC', 'XI', '']) moved(businessSale(to), /VAT-exempt EU business sale/)
  stays(businessSale('FR'))
  stays(businessSale('DE'))
})

test('a domestic order stays in the UK VAT area', () => {
  for (const to of ['DE', 'US', 'JE', 'NO', '']) moved(domestic('GB', to), /sold for delivery to GB/)
  stays(domestic('GB', 'IM'))
  stays(domestic('IM', 'GB'))
  stays(domestic('GB', 'GB'))
})

test('an order sold abroad without VAT cannot be moved into the UK, the EU or Norway', () => {
  for (const [sold, to] of [['US', 'GB'], ['US', 'IM'], ['US', 'DE'], ['US', 'MC'], ['US', 'NO'], ['JE', 'GB'], ['NO', 'SE'], ['DE', 'NO'], ['US', '']] as const) {
    moved(exported(sold, to), new RegExp(`sold for delivery to ${sold}`))
  }
  for (const [sold, to] of [['US', 'CH'], ['US', 'JE'], ['NO', 'US'], ['DE', 'FR'], ['DE', 'US'], ['US', 'US']] as const) stays(exported(sold, to))
})

test('an order whose sold-for country cannot be read is refused as unreadable; a scheme or business sale does not need it', () => {
  for (const soldTo of [null, '']) {
    const a = args({ stamp: stamp(null, null), basis: skip(false), soldTo, destination: 'DE' })
    assert.equal(stampedInvoiceIsBuiltAsItStands(a), false)
    assert.match(refused(treatStampedOrderInvoice(a)).reason, /the country the order was sold for cannot be read, so its invoice cannot be built or updated/)
  }
  moved(args({ soldTo: null, destination: 'FR' }), /sold under IOSS/)
  stays(args({ ...untaxed, stamp: stamp(null, null), basis: skip(true), soldTo: null, destination: 'FR' }))
})

test('a stamp or tax that cannot be read says that the order itself has to be looked at, not to refund it', () => {
  for (const [a, reason] of [
    [args({ basis: null }), /the EU VAT stamp of the order cannot be read/],
    [args({ orderTax: 'x' }), /the tax of the order cannot be read/],
    [args({ stamp: stamp(null, null), basis: skip(false), soldTo: null }), /the country the order was sold for cannot be read, so its invoice cannot be built or updated/],
  ] as const) {
    const treatment = treatStampedOrderInvoice(a)
    assert.ok(treatment.kind === 'refused' && treatment.statesWayOut, String(reason))
    assert.match(treatment.reason, reason)
    assert.match(treatment.reason, /\. Nothing on the order's screens can put this right: an administrator has to look at the stored order$/)
  }
})

test('the delivery country is the shipping address\'s, else the billing address\'s, a name read as its code', () => {
  assert.equal(deliveryCountry({ country: 'Germany' }, { country: 'FR' }), 'DE')
  assert.equal(deliveryCountry(null, { country: 'uk' }), 'GB')
  assert.equal(deliveryCountry({ country: '' }, null), '')
})
