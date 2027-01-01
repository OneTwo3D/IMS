import assert from 'node:assert/strict'
import test from 'node:test'

import { parsePostedInvoice, readPostedXeroInvoice } from '@/lib/connectors/xero/posted-document-read'
import { buildCustomerDocument } from '@/lib/domain/customer-documents/model'
import { renderCustomerDocumentPdf } from '@/lib/domain/customer-documents/render'
import { buildImsDocumentInput, ledgerDocumentKey, type ImsDocumentContext, type ImsDocumentOrder } from '@/lib/domain/invoice-documents/ims/build-input'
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

for (const [regime, vatCase] of [['IOSS', 'eu-ioss'], ['VOEC', 'no-voec'], ['DDP', 'eu-ddp']] as const) {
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

test('UK VAT in another currency is stated in pounds at the posted rate, and refused without one', () => {
  assert.deepEqual(built(posted({ currency: 'EUR', currencyRate: '1.25' }), order({ currency: 'EUR' })).sterling, { rate: '1.25', net: '80.00', vat: '16.00' })
  assert.match(refused(posted({ currency: 'EUR', currencyRate: null }), order({ currency: 'EUR' })), /pounds/)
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
