import assert from 'node:assert/strict'
import test from 'node:test'

import { parsePostedInvoice, readPostedXeroInvoice } from '@/lib/connectors/xero/posted-document-read'
import { buildCustomerDocument } from '@/lib/domain/customer-documents/model'
import { renderCustomerDocumentPdf } from '@/lib/domain/customer-documents/render'
import { buildImsDocumentInput, ledgerDocumentKey, recordedEuroGoods, statedTax, type ImsDocumentContext, type ImsDocumentOrder } from '@/lib/domain/invoice-documents/ims/build-input'
import type { PostedLedgerDocument, PostedLedgerLine } from '@/lib/domain/invoice-documents/ims/ledger-document'
import { imsEvidenceFingerprint, type ImsOrderEvidenceRow } from '@/lib/domain/invoice-documents/order-fingerprint'
import { sampleDocument } from '@/scripts/lib/customer-text-sample-data'

/** The PDF IMS makes from the posted entry: what it prints and what it refuses. Invented data, no database, no network. */

const line = (over: Partial<PostedLedgerLine> = {}): PostedLedgerLine => ({ description: 'Widget', quantity: '2', lineAmount: '100', taxAmount: '20', taxType: 'OUTPUT2', accountCode: '200', itemCode: 'W-1', ...over })

const posted = (over: Partial<PostedLedgerDocument> = {}): PostedLedgerDocument => ({
  id: 'inv-1', number: 'INV-100', status: 'AUTHORISED', date: '2027-01-05', dueDate: '2027-02-04', currency: 'GBP', currencyRate: '1',
  amountsInclusive: false, subTotal: '100', totalTax: '20', total: '120', amountDue: '120', reference: 'SO-100', contactName: 'Example Buyer', lines: [line()], ...over,
})

const order = (over: Partial<ImsDocumentOrder> = {}): ImsDocumentOrder => ({
  documentNumber: 'INV-100', orderNumber: 'SO-100', language: 'en', currency: 'GBP', expectedGross: '120', expectedVat: '20', customerName: 'Example Buyer',
  customerVatNumber: null, paid: false, billingAddress: { line1: '1 Example Road', city: 'Exampleton', postcode: 'EX1 1EX', country: 'GB' }, shippingAddress: null,
  lines: [{ sku: 'W-1', description: 'Widget', customerDescription: 'Ein Widget' }], scheme: null, ...over,
})

const context = (over: Partial<ImsDocumentContext> = {}): ImsDocumentContext => ({
  kind: 'invoice', baseCurrency: 'GBP', ratesByTaxType: new Map([['OUTPUT2', '0.2'], ['ZERORATEDOUTPUT', '0'], ['RCHARGE', '0']]), reverseChargeTaxType: 'RCHARGE',
  seller: { name: 'Example Seller Ltd', addressLines: ['2 Example Yard'], country: 'GB', vatNumber: 'GB000000000', footerLines: ['Example Seller Ltd'] }, ...over,
})

const built = (doc: PostedLedgerDocument, o: ImsDocumentOrder, c = context()) => {
  const result = buildImsDocumentInput(doc, o, c)
  assert.ok(result.ok, result.ok ? '' : result.reason)
  return result.input
}
const refused = (doc: PostedLedgerDocument, o: ImsDocumentOrder, c = context()) => {
  const result = buildImsDocumentInput(doc, o, c)
  assert.equal(result.ok, false)
  return result.ok ? '' : result.reason
}

test('a UK invoice states the posted figures with the customer wording of the line', () => {
  const input = built(posted(), order())
  assert.equal(input.vatCase, 'uk')
  assert.deepEqual(input.totals, { net: '100.00', vat: '20.00', gross: '120.00' })
  assert.equal(input.lines[0].description, 'Ein Widget')
  assert.equal(input.lines[0].vatRate, '0.2')
  assert.equal(input.lines[0].unitPrice, '50.00')
})

test('any figure that differs from IMS refuses the document', () => {
  assert.match(refused(posted(), order({ expectedGross: '121' })), /totals 120\.00 and IMS has 121\.00/)
  assert.match(refused(posted(), order({ expectedVat: '19' })), /states VAT of 20\.00/)
  assert.match(refused(posted(), order({ documentNumber: 'INV-101' })), /numbered INV-100/)
  assert.match(refused(posted(), order({ currency: 'EUR' })), /is in GBP/)
  assert.match(refused(posted({ subTotal: '99' }), order()), /do not add up/)
  assert.match(refused(posted({ lines: [line({ taxAmount: '19' })], totalTax: '19', total: '119' }), order({ expectedGross: '119', expectedVat: '19' })), /not the rate of its ledger tax type/)
  assert.match(refused(posted({ lines: [line({ taxType: 'UNKNOWN' })] }), order()), /is not known/)
})

const schemeDoc = (regimeLine: string) => posted({
  currency: 'EUR', currencyRate: '1.2', subTotal: '119', totalTax: '0', total: '119', amountDue: '0',
  lines: [line({ taxType: 'ZERORATEDOUTPUT', taxAmount: '0' }), line({ description: regimeLine, quantity: '1', lineAmount: '19', taxAmount: '0', taxType: 'NONE', accountCode: '820', itemCode: '' })],
})
const schemeOrder = (regime: string) => order({
  currency: 'EUR', language: 'de', expectedGross: '119', expectedVat: '19', billingAddress: { line1: 'Beispielweg 1', city: 'Beispiel', postcode: '10000', country: 'DE' },
  scheme: { regime, vatAccount: '820', postingTaxType: 'ZERORATEDOUTPUT' },
})

for (const [regime, vatCase] of [['IOSS', 'eu-ioss'], ['VOEC', 'no-voec']] as const) {
  test(`a ${regime} order prints the one scheme VAT line as the VAT of the goods`, () => {
    const input = built(schemeDoc(`${regime} VAT collected — DE 19%`), schemeOrder(regime))
    assert.equal(input.vatCase, vatCase)
    assert.equal(input.lines.length, 1)
    assert.deepEqual([input.lines[0].net, input.lines[0].vat, input.lines[0].gross, input.lines[0].vatRate], ['100.00', '19.00', '119.00', '0.19'])
    assert.deepEqual(input.totals, { net: '100.00', vat: '19.00', gross: '119.00' })
    assert.equal(input.paid, true)
  })
}

test('a scheme VAT line that names no single rate, or does not match the goods, is refused', () => {
  assert.match(refused(schemeDoc('IOSS VAT collected — DE mixed'), schemeOrder('IOSS')), /names no single rate/)
  assert.match(refused(schemeDoc('IOSS VAT collected — DE 7%'), schemeOrder('IOSS')), /is not 7% of the goods/)
})

test('reverse charge is read from the posted tax type, not from any live tax rate', () => {
  const doc = posted({ totalTax: '0', total: '100', lines: [line({ taxAmount: '0', taxType: 'RCHARGE' })] })
  const o = order({ expectedGross: '100', expectedVat: '0', customerVatNumber: 'DE000000000', billingAddress: { country: 'DE' } })
  const input = built(doc, o)
  assert.equal(input.vatCase, 'reverse-charge')
  assert.equal(input.buyer.vatNumber, 'DE000000000')
  assert.ok(buildCustomerDocument(input).notices.length > 0)
})

test('a UK sale with VAT in another currency is refused for a person, whatever rate the entry carries', () => {
  for (const currencyRate of ['1.25', null]) {
    assert.match(refused(posted({ currency: 'EUR', currencyRate }), order({ currency: 'EUR' })), /^UK sale in another currency: a person must check/)
  }
})

test('a DDP invoice prints goods at 0% and the scheme line as import VAT and duty, compared with the order tax', () => {
  const input = built(schemeDoc('DDP VAT collected — DE 19%'), schemeOrder('DDP'))
  assert.equal(input.vatCase, 'eu-ddp')
  assert.deepEqual(input.lines.map((l) => [l.kind, l.net, l.vat, l.gross, l.vatRate]), [['item', '100.00', '0.00', '100.00', '0'], ['import-charges', '19.00', '0.00', '19.00', null]])
  assert.deepEqual(input.totals, { net: '119.00', vat: '0.00', gross: '119.00' })
  assert.equal(statedTax(input).toFixed(2), '19.00')
  assert.match(refused(schemeDoc('DDP VAT collected — DE 19%'), { ...schemeOrder('DDP'), expectedVat: '18' }), /states VAT of 19\.00 and IMS has 18\.00/)
  assert.match(refused(schemeDoc('DDP VAT collected — DE 19%'), { ...schemeOrder('DDP'), expectedGross: '118' }), /totals 119\.00 and IMS has 118\.00/)
  // Several rates, and an amount that is no single percentage of the goods, are the same charge.
  for (const text of ['DDP VAT collected — DE mixed', 'DDP VAT collected — DE 7%']) assert.equal(built(schemeDoc(text), schemeOrder('DDP')).lines[1].net, '19.00')
  // VAT stated on a line of the entry contradicts the scheme.
  const taxed = posted({ currency: 'EUR', subTotal: '100', totalTax: '20', total: '120', lines: [line()] })
  assert.match(refused(taxed, { ...schemeOrder('DDP'), expectedGross: '120', expectedVat: '20' }), /states VAT on its lines/)
})

test('a DDP order with import duty and a customs fee adds them to the import charges, not to the goods', () => {
  const fee = (description: string, lineAmount: string) => line({ description, quantity: '1', lineAmount, taxAmount: '0', taxType: 'NONE', accountCode: '232', itemCode: '' })
  const base = schemeDoc('DDP VAT collected — DE 19%')
  const doc = { ...base, subTotal: '127', total: '127', lines: [...base.lines, fee('EU Import Duty', '5'), fee('EU Customs Fee', '3')] }
  const withFees = (mark: string | null) => {
    const o = { ...schemeOrder('DDP'), language: 'en', expectedGross: '127' }
    return { ...o, lines: [...o.lines, ...['EU Import Duty', 'EU Customs Fee'].map((description) => ({ sku: null, description, customerDescription: null, wclcFeeKind: mark }))] }
  }
  const input = built(doc, withFees('duty_fee'))
  assert.deepEqual(input.lines.map((l) => [l.kind, l.net]), [['item', '100.00'], ['import-charges', '19.00'], ['import-fee', '5.00'], ['import-fee', '3.00']])
  assert.equal(statedTax(input).toFixed(2), '19.00', 'the order tax is still compared with the VAT alone')
  const printed = buildCustomerDocument(input)
  assert.deepEqual(printed.rows.slice(1).map((r) => r[0]), ['Import VAT, paid for you', 'Import duty', 'Import duty'])
  const figures = new Map(printed.totals.map((t) => [t.label, t.value.replace(/[^0-9.,]/g, '')]))
  assert.equal(figures.get('Import VAT and duty, paid for you'), '27.00')
  assert.match([...figures].find(([label]) => label.startsWith('Goods'))![1], /^100\.00$/)
  // A fee without the mark is not taken for one by its name.
  assert.deepEqual(built(doc, withFees(null)).lines.slice(2).map((l) => l.kind), ['item', 'item'])
})

const euroBasis = (over: Record<string, unknown> = {}, fx: Record<string, unknown> = {}) => ({
  version: 1, outcome: 'SCHEME',
  scheme: { thresholdCurrency: 'EUR', intrinsicValue: '100', fx: { rate: '9', sameCurrency: false }, pluginFx: { recorded: true, rate: '1.17', pair: 'GBP>EUR', thresholdValue: '117.00', ...fx }, ...over },
})

test('the euro value of the goods is only what the shop recorded at the sale, never a conversion', () => {
  assert.deepEqual(recordedEuroGoods(euroBasis(), 'GBP'), { eur: '117.00', goods: '100' })
  // IMS's own rate (scheme.fx) is not the shop's record.
  assert.equal(recordedEuroGoods(euroBasis({ pluginFx: { recorded: false, note: 'not recorded by the plugin' } }), 'GBP'), null)
  assert.equal(recordedEuroGoods(euroBasis(), 'USD'), null, 'the recorded pair is another currency')
  assert.equal(recordedEuroGoods(euroBasis({}, { pair: 'EUR>GBP' }), 'GBP'), null, 'the other direction')
  assert.equal(recordedEuroGoods(euroBasis({}, { pair: 'EUR>EUR' }), 'EUR'), null, 'an order in euro')
  assert.equal(recordedEuroGoods(euroBasis({ thresholdCurrency: 'NOK' }), 'GBP'), null)
  assert.equal(recordedEuroGoods(euroBasis({}, { thresholdValue: 'x' }), 'GBP'), null)
  assert.equal(recordedEuroGoods(null, 'GBP'), null)
})

test('a recorded value that covers only some of the goods is never printed beside all of them', () => {
  // 150 of goods, one line of 50 with no gift-card flag: the shop converted 100 only, which the regime check accepts.
  assert.equal(recordedEuroGoods(euroBasis({ intrinsicValue: '150' }), 'GBP'), null)
  // The ordinary case, with the rounding the regime check allows, and no further.
  assert.deepEqual(recordedEuroGoods(euroBasis({ intrinsicValue: '150' }, { thresholdValue: '175.50' }), 'GBP'), { eur: '175.50', goods: '150' })
  assert.deepEqual(recordedEuroGoods(euroBasis({}, { thresholdValue: '117.02' }), 'GBP'), { eur: '117.02', goods: '100' })
  assert.equal(recordedEuroGoods(euroBasis({}, { thresholdValue: '117.03' }), 'GBP'), null)
  assert.equal(recordedEuroGoods(euroBasis({}, { rate: undefined }), 'GBP'), null)
})

test('an IOSS invoice not in euro carries the recorded euro value, while the entry still states those goods', () => {
  const doc = (goodsNet: string, fee = false) => {
    const net = Number(goodsNet) // test data only
    const lines = [line({ taxType: 'ZERORATEDOUTPUT', taxAmount: '0', lineAmount: goodsNet }),
      ...(fee ? [line({ description: 'EU Customs Fee', quantity: '1', lineAmount: '2', taxAmount: '0', taxType: 'ZERORATEDOUTPUT', itemCode: '' })] : [])]
    const taxed = net + (fee ? 2 : 0)
    const vat = (taxed * 0.19).toFixed(2)
    const total = (taxed + Number(vat)).toFixed(2)
    return {
      doc: posted({ currency: 'GBP', subTotal: total, totalTax: '0', total, lines: [...lines, line({ description: 'IOSS VAT collected — DE 19%', quantity: '1', lineAmount: vat, taxAmount: '0', taxType: 'NONE', accountCode: '820', itemCode: '' })] }),
      order: { ...schemeOrder('IOSS'), currency: 'GBP', expectedGross: total, expectedVat: vat, scheme: { ...schemeOrder('IOSS').scheme!, euroGoods: recordedEuroGoods(euroBasis(), 'GBP') } },
    }
  }
  const same = doc('100')
  assert.equal(built(same.doc, same.order).goodsValueEur, '117.00')
  const withFee = doc('100', true)
  assert.equal(built(withFee.doc, withFee.order).goodsValueEur, '117.00', 'a fee is not goods')
  const amended = doc('90')
  assert.equal(built(amended.doc, amended.order).goodsValueEur, undefined)
  assert.equal(built(same.doc, same.order, context({ kind: 'credit-note', creditsInvoiceNumber: 'INV-1' })).goodsValueEur, undefined)
  assert.equal(built(same.doc, { ...same.order, scheme: { ...same.order.scheme, euroGoods: null } }).goodsValueEur, undefined)
})

test('an amendment changes the entry key and a payment does not', () => {
  const key = ledgerDocumentKey(posted())
  assert.equal(ledgerDocumentKey(posted({ status: 'PAID', amountDue: '0' })), key)
  assert.notEqual(ledgerDocumentKey(posted({ lines: [line({ description: 'Other' })] })), key)
})

test('the document fingerprint includes the language and the addresses', () => {
  const row = {
    invoiceNumber: 'INV-100', orderNumber: 'SO-100', externalOrderNumber: null, customerName: 'Example Buyer', currency: 'GBP', totalForeign: 120,
    storeCreditForeign: 0, storeCreditAssessment: null, status: 'SHIPPED', taxForeign: 20, language: 'en', customerVatNumber: null,
    billingAddress: { country: 'GB', line1: 'a' }, shippingAddress: null,
  } as unknown as ImsOrderEvidenceRow
  const base = imsEvidenceFingerprint(row, null)
  assert.equal(imsEvidenceFingerprint({ ...row, billingAddress: { line1: 'a', country: 'GB' } } as ImsOrderEvidenceRow, null), base, 'key order is not a change')
  assert.notEqual(imsEvidenceFingerprint({ ...row, language: 'de' } as ImsOrderEvidenceRow, null), base)
  assert.notEqual(imsEvidenceFingerprint({ ...row, billingAddress: { country: 'GB', line1: 'b' } } as ImsOrderEvidenceRow, null), base)
})

test('a line whose net and VAT do not make its total is refused even when the columns add up', () => {
  const input = sampleDocument('invoice-uk', 'en')
  const [a, b, ...rest] = input.lines
  assert.ok(b, 'the sample has two lines')
  const shift = (value: string, by: number) => (Number(value) + by).toFixed(2)
  assert.throws(() => buildCustomerDocument({ ...input, lines: [{ ...a, gross: shift(a.gross, 1) }, { ...b, gross: shift(b.gross, -1) }, ...rest] }), /do not add up to its total/)
})

test('a description too long for one page is refused, not split from its figures', async () => {
  const input = sampleDocument('invoice-uk', 'en')
  const [first, ...rest] = input.lines
  await assert.rejects(async () => renderCustomerDocumentPdf({ ...input, lines: [{ ...first, description: 'very long wording '.repeat(2000) }, ...rest] }), /too long to fit on one page/)
})

const xeroRow = {
  Type: 'ACCREC', InvoiceID: 'ABC-1', InvoiceNumber: 'INV-100', Status: 'AUTHORISED', CurrencyCode: 'GBP', CurrencyRate: 1, DateString: '2027-01-05T00:00:00',
  DueDateString: '2027-02-04T00:00:00', SubTotal: 100, TotalTax: 20, Total: 120, AmountDue: 120, LineAmountTypes: 'Exclusive', Contact: { Name: 'Example Buyer' },
  LineItems: [{ Description: 'Widget', Quantity: 2, LineAmount: 100, TaxAmount: 20, TaxType: 'OUTPUT2', AccountCode: '200', ItemCode: 'W-1' }],
}

test('the posted entry is read with its lines, and an incomplete or foreign answer is a failure', async () => {
  assert.deepEqual(parsePostedInvoice(xeroRow)?.lines, [line()])
  assert.equal(parsePostedInvoice({ ...xeroRow, SubTotal: undefined }), null)
  assert.equal(parsePostedInvoice({ ...xeroRow, LineItems: [{ Description: 'no amount' }] }), null)
  const paths: string[] = []
  const get = <T,>(data: unknown, status = 200) => async (path: string) => { paths.push(path); return { ok: status === 200, status, data: data as T, tenantId: 't1' } }
  const ok = await readPostedXeroInvoice('abc-1', { get: get({ Invoices: [xeroRow] }) })
  assert.equal(ok.ok && ok.connection?.tenantId, 't1')
  assert.deepEqual(paths, ['Invoices/abc-1'])
  assert.equal((await readPostedXeroInvoice('other', { get: get({ Invoices: [xeroRow] }) })).ok, false)
  assert.equal((await readPostedXeroInvoice('abc-1', { get: get({ Invoices: [{ ...xeroRow, Type: 'ACCPAY' }] }) })).ok, false)
  const limited = await readPostedXeroInvoice('abc-1', { get: get({}, 429) })
  assert.equal(!limited.ok && limited.stop, true)
})

const feeLine = (description: string, over: Partial<PostedLedgerLine> = {}) => line({ description, quantity: '1', lineAmount: '5', taxAmount: '1', itemCode: '', ...over })
const feeSource = (description: string, wclcFeeKind: string | null) => ({ sku: null, description, customerDescription: null, wclcFeeKind, productId: null, externalLineItemId: null })

test('a fee line is named after the kind its order line records, in any VAT case, and its figures are untouched', () => {
  const doc = posted({ subTotal: '105', totalTax: '21', total: '126', lines: [line(), feeLine('Shop duty wording')] })
  const o = (wclcFeeKind: string | null, extra: ImsDocumentOrder['lines'] = []) => order({ language: 'de', expectedGross: '126', expectedVat: '21', lines: [...order().lines, feeSource('Shop duty wording', wclcFeeKind), ...extra] })
  for (const kind of ['duty_flat', 'uhf', 'duty_fee'] as const) {
    const input = built(doc, o(kind))
    assert.equal(input.vatCase, 'uk')
    assert.deepEqual(input.lines.map((l) => l.feeKind), [undefined, kind])
    assert.deepEqual(input.totals, built(doc, o(null)).totals)
    assert.deepEqual(input.lines.map((l) => [l.net, l.vat, l.gross]), [['100.00', '20.00', '120.00'], ['5.00', '1.00', '6.00']])
  }
  for (const input of [built(doc, o(null)), built(doc, o('new_kind')), built(doc, o('uhf', [feeSource('Shop duty wording', 'duty_fee')]))]) {
    assert.equal(input.lines[1]!.feeKind, undefined)
    assert.equal(input.lines[1]!.description, 'Shop duty wording')
  }
  assert.equal(buildCustomerDocument(built(doc, o('uhf'))).rows[1]![0], 'EU-Zollgebühr\nEU customs fee')
})

test('a gift card, another fee and a line no order line shows are not goods; goods and coupon discounts are', () => {
  const doc = (extra: PostedLedgerLine) => posted({ subTotal: '105', totalTax: '21', total: '126', lines: [line(), extra] })
  const flagged = (extra: PostedLedgerLine, lines: ImsDocumentOrder['lines']) =>
    built(doc(extra), order({ expectedGross: '126', expectedVat: '21', lines: [...order().lines, ...lines] })).lines.map((l) => l.notGoods ?? false)
  const goods = { sku: 'X-1', description: 'Thing', customerDescription: null, productId: 'p1', externalLineItemId: 7 }
  const item = feeLine('Thing', { itemCode: 'X-1' })
  assert.deepEqual(flagged(item, [goods]), [false, false])
  assert.deepEqual(flagged(item, [{ ...goods, giftCard: true }]), [false, true])
  assert.deepEqual(flagged(feeLine('Handling'), [feeSource('Handling', null)]), [false, true])
  assert.deepEqual(flagged(feeLine('Added by hand'), []), [false, true])
  assert.deepEqual(flagged(feeLine('Thing'), [{ ...goods, sku: null, productId: null }]), [false, false])
  assert.deepEqual(flagged(feeLine('Coupon discount: SAVE'), []), [false, false])
})
