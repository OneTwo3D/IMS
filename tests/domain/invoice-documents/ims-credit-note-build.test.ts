import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { readPostedXeroCreditNote } from '@/lib/connectors/xero/posted-document-read'
import { buildCustomerDocument } from '@/lib/domain/customer-documents/model'
import { buildImsDocumentInput, netApartFromRounding, type ImsDocumentContext, type ImsDocumentOrder } from '@/lib/domain/invoice-documents/ims/build-input'
import type { PostedLedgerDocument, PostedLedgerLine } from '@/lib/domain/invoice-documents/ims/ledger-document'

/** The credit note IMS makes from the posted entry: what it prints and what it refuses. Invented data, no database, no network. */

const line = (over: Partial<PostedLedgerLine> = {}): PostedLedgerLine => ({ description: 'Widget', quantity: '1', lineAmount: '50', taxAmount: '10', taxType: 'OUTPUT2', accountCode: '200', itemCode: '', ...over })

const posted = (over: Partial<PostedLedgerDocument> = {}): PostedLedgerDocument => ({
  id: 'cn-1', number: 'CN-100', status: 'AUTHORISED', date: '2027-01-06', dueDate: null, currency: 'GBP', currencyRate: '1',
  amountsInclusive: false, subTotal: '50', totalTax: '10', total: '60', amountDue: null, reference: 'SO-100', contactName: 'Example Buyer', lines: [line()], ...over,
})

const ordered = { sku: 'W-1', description: 'Widget', customerDescription: 'Ein Widget' }
const order = (over: Partial<ImsDocumentOrder> = {}): ImsDocumentOrder => ({
  documentNumber: 'CN-100', orderNumber: 'SO-100', language: 'de', currency: 'GBP', expectedGross: '60', expectedNet: '50', customerName: 'Example Buyer',
  customerVatNumber: null, paid: false, billingAddress: { line1: '1 Example Road', city: 'Exampleton', postcode: 'EX1 1EX', country: 'GB' }, shippingAddress: null,
  lines: [ordered], scheme: null, refundLines: [{ description: 'Widget', lineKind: 'sale', orderLine: ordered }], ...over,
})

const context: ImsDocumentContext = {
  kind: 'credit-note', creditsInvoiceNumber: 'INV-100', baseCurrency: 'GBP', ratesByTaxType: new Map([['OUTPUT2', '0.2'], ['ZERORATEDOUTPUT', '0'], ['RCHARGE', '0']]), reverseChargeTaxType: 'RCHARGE',
  seller: { name: 'Example Seller Ltd', addressLines: ['2 Example Yard'], country: 'GB', vatNumber: 'GB000000000', footerLines: ['Example Seller Ltd'] },
}

const built = (doc: PostedLedgerDocument, o: ImsDocumentOrder) => {
  const result = buildImsDocumentInput(doc, o, context)
  assert.ok(result.ok, result.ok ? '' : result.reason)
  return result.input
}
const refused = (doc: PostedLedgerDocument, o: ImsDocumentOrder) => {
  const result = buildImsDocumentInput(doc, o, context)
  assert.equal(result.ok, false)
  return result.ok ? '' : result.reason
}

test('a credit note names the invoice it corrects and the order line in the customer wording', () => {
  const input = built(posted(), order())
  assert.deepEqual([input.kind, input.number, input.creditsInvoiceNumber, input.language], ['credit-note', 'CN-100', 'INV-100', 'de'])
  assert.deepEqual(input.totals, { net: '50.00', vat: '10.00', gross: '60.00' })
  assert.deepEqual([input.lines[0].kind, input.lines[0].description, input.lines[0].sku], ['item', 'Ein Widget', 'W-1'])
  assert.equal(buildCustomerDocument(input).title, 'Rechnungskorrektur')
})

test('text a person typed for the refund is never printed', () => {
  const typed = 'customer was rude'
  const input = built(
    posted({ lines: [line({ description: typed })] }),
    order({ refundLines: [{ description: typed, lineKind: 'sale', orderLine: null }] }),
  )
  assert.equal(input.lines[0].kind, 'adjustment')
  assert.doesNotMatch(JSON.stringify(buildCustomerDocument(input)), /rude/)
  // Nor a line the ledger holds that no refund line accounts for.
  assert.doesNotMatch(JSON.stringify(buildCustomerDocument(built(posted({ lines: [line({ description: 'edited: rude' })] }), order()))), /rude/)
})

test('a figure that differs from the IMS refund refuses the document, a rounding line apart', () => {
  assert.match(refused(posted(), order({ expectedGross: '61' })), /totals 60\.00 and IMS has 61\.00/)
  assert.match(refused(posted(), order({ expectedNet: '40' })), /without VAT and the IMS refund 40\.00/)
  const rounded = posted({ subTotal: '49.96', total: '59.96', lines: [line(), line({ description: 'Rounding adjustment', lineAmount: '-0.04', taxAmount: '0', taxType: 'NONE', accountCode: '860' })] })
  assert.equal(built(rounded, order({ expectedGross: '59.96' })).lines[1].kind, 'rounding')
})

test('a scheme credit note whose VAT line names no rate takes the rate stored on the refund lines, and is refused without one', () => {
  const doc = posted({
    currency: 'EUR', currencyRate: '1.2', subTotal: '59.5', totalTax: '0', total: '59.5',
    lines: [line({ taxType: 'ZERORATEDOUTPUT', taxAmount: '0' }), line({ description: 'IOSS VAT collected', lineAmount: '9.5', taxAmount: '0', taxType: 'NONE', accountCode: '821' })],
  })
  const scheme = (rate: string | null) => order({
    currency: 'EUR', expectedGross: '59.5', billingAddress: { line1: 'Beispielweg 1', city: 'Beispiel', postcode: '10000', country: 'DE' },
    scheme: { regime: 'IOSS', vatAccount: '821', postingTaxType: 'ZERORATEDOUTPUT', rate },
  })
  const input = built(doc, scheme('0.19'))
  assert.equal(input.vatCase, 'eu-ioss')
  assert.deepEqual([input.lines.length, input.lines[0].net, input.lines[0].vat, input.lines[0].vatRate], [1, '50.00', '9.50', '0.19'])
  assert.match(refused(doc, scheme(null)), /names no single rate/)
})

test('a DDP credit note prints the import VAT and duty as its own line, and compares the refund without it', () => {
  const doc = posted({
    currency: 'EUR', subTotal: '59.5', totalTax: '0', total: '59.5',
    lines: [line({ taxType: 'ZERORATEDOUTPUT', taxAmount: '0' }), line({ description: 'DDP VAT collected — DE 19%', lineAmount: '9.5', taxAmount: '0', taxType: 'NONE', accountCode: '822' })],
  })
  const input = built(doc, order({
    currency: 'EUR', expectedGross: '59.5', expectedNet: '50', billingAddress: { line1: 'Beispielweg 1', city: 'Beispiel', postcode: '10000', country: 'DE' },
    scheme: { regime: 'DDP', vatAccount: '822', postingTaxType: 'ZERORATEDOUTPUT' },
  }))
  assert.deepEqual(input.lines.map((l) => [l.kind, l.net, l.vat, l.vatRate]), [['item', '50.00', '0.00', '0'], ['import-charges', '9.50', '0.00', null]])
  assert.deepEqual(input.totals, { net: '59.50', vat: '0.00', gross: '59.50' })
  assert.equal(netApartFromRounding(input.lines).toFixed(2), '50.00')
})

test('a refunded import duty on a DDP credit note counts with the import charges', () => {
  const doc = posted({
    currency: 'EUR', subTotal: '64.5', totalTax: '0', total: '64.5',
    lines: [line({ taxType: 'ZERORATEDOUTPUT', taxAmount: '0' }), line({ description: 'EU Import Duty', quantity: '1', lineAmount: '5', taxAmount: '0', taxType: 'NONE', accountCode: '232', itemCode: '' }), line({ description: 'DDP VAT collected — DE 19%', lineAmount: '9.5', taxAmount: '0', taxType: 'NONE', accountCode: '822' })],
  })
  const o = order({
    currency: 'EUR', expectedGross: '64.5', expectedNet: '55', billingAddress: { line1: 'Beispielweg 1', city: 'Beispiel', postcode: '10000', country: 'DE' },
    scheme: { regime: 'DDP', vatAccount: '822', postingTaxType: 'ZERORATEDOUTPUT' },
  })
  const fee = { description: 'EU Import Duty', lineKind: null, orderLine: { sku: null, description: 'EU Import Duty', customerDescription: null, wclcFeeKind: 'duty_fee' } }
  const input = built(doc, { ...o, refundLines: [...(o.refundLines ?? []), fee] })
  assert.deepEqual(input.lines.slice(1).map((l) => [l.kind, l.net]), [['import-fee', '5.00'], ['import-charges', '9.50']])
})

test('a reverse-charged credit note says so', () => {
  const doc = posted({ totalTax: '0', total: '50', lines: [line({ taxAmount: '0', taxType: 'RCHARGE' })] })
  const input = built(doc, order({ expectedGross: '50', customerVatNumber: 'DE000000000', billingAddress: { country: 'DE' } }))
  assert.equal(input.vatCase, 'reverse-charge')
  assert.match(buildCustomerDocument(input).notices[0]!.local, /Steuerschuldnerschaft/)
})

test('the posted credit note is read as data, and only a sales credit note', async () => {
  const row = { CreditNoteID: 'cn-1', CreditNoteNumber: 'CN-100', Type: 'ACCRECCREDIT', Status: 'PAID', DateString: '2027-01-06T00:00:00', CurrencyCode: 'GBP', SubTotal: 50, TotalTax: 10, Total: 60, LineAmountTypes: 'Exclusive', LineItems: [{ Description: 'Widget', Quantity: 1, LineAmount: 50, TaxAmount: 10, TaxType: 'OUTPUT2', AccountCode: '200' }] }
  const paths: string[] = []
  const get = (type: string) => async <T,>(path: string) => { paths.push(path); return { ok: true, status: 200, data: { CreditNotes: [{ ...row, Type: type }] } as T, tenantId: 't' } }
  const read = await readPostedXeroCreditNote('cn-1', { get: get('ACCRECCREDIT') })
  assert.ok(read.ok, read.ok ? '' : read.error)
  assert.deepEqual([read.document.id, read.document.number, read.document.total], ['cn-1', 'CN-100', '60'])
  assert.deepEqual(paths, ['CreditNotes/cn-1'])
  assert.equal((await readPostedXeroCreditNote('cn-1', { get: get('ACCPAYCREDIT') })).ok, false)
})

// A source pin: the follow-up pass that calls it is not reachable from a unit test.
test('the follow-ups of a posted credit note make its PDF', () => {
  const source = readFileSync('lib/connectors/xero/sync-processor.ts', 'utf8')
  const branch = source.slice(source.indexOf("  if (type === 'CREDIT_NOTE') {\n    // THE CREDIT NOTE IMS MAKES"), source.indexOf("  if (type === 'INVOICE_PDF' && referenceType"))
  assert.match(branch, /await makeImsCreditNoteAfterPosting\(referenceId,/)
})

test('a product whose name begins with "Rounding" is a product, and only the writer\'s own untaxed line is rounding', () => {
  const tool = { sku: 'R-1', description: 'Rounding Tool', customerDescription: null }
  const named = order({ lines: [tool], refundLines: [{ description: 'Rounding Tool', lineKind: 'sale', orderLine: tool }] })
  const input = built(posted({ lines: [line({ description: 'Rounding Tool' })] }), named)
  assert.deepEqual([input.lines[0].kind, input.lines[0].description], ['item', 'Rounding Tool'])

  // A line no refund line accounts for, taxed or on another account, is not the writer's.
  const rounded = (over: Parameters<typeof line>[0]) => posted({ subTotal: '49.96', total: '59.96', lines: [line(), line({ description: 'Rounding adjustment', lineAmount: '-0.04', taxAmount: '0', taxType: 'NONE', accountCode: '860', ...over })] })
  const kindWith = (over: Parameters<typeof line>[0]) => {
    const result = buildImsDocumentInput(rounded(over), order({ expectedGross: '59.96', expectedNet: null }), { ...context, roundingAccounts: new Set(['860']) })
    assert.ok(result.ok, result.ok ? '' : result.reason)
    return result.input.lines[1].kind
  }
  assert.equal(kindWith({}), 'rounding')
  assert.equal(kindWith({ description: 'Rounding adjustment reversed' }), 'rounding')
  assert.equal(kindWith({ accountCode: '200' }), 'adjustment')
  assert.equal(kindWith({ description: 'Rounding Tool' }), 'adjustment')

  // The invoice's lines are judged the same way.
  const invoice = buildImsDocumentInput(
    posted({ lines: [line({ description: 'Rounding Tool' })] }),
    order({ lines: [tool], refundLines: undefined, expectedNet: null }),
    { ...context, kind: 'invoice', creditsInvoiceNumber: undefined },
  )
  assert.ok(invoice.ok, invoice.ok ? '' : invoice.reason)
  assert.equal(invoice.input.lines[0].kind, 'item')
})

test('a credit note names a refunded fee after its order line\'s kind, and keeps what it printed where no order line is linked', () => {
  const fee = (wclcFeeKind: string | null) => ({ sku: null, description: 'Shop fee wording', customerDescription: null, wclcFeeKind, productId: null, externalLineItemId: null })
  const doc = posted({ lines: [line({ description: 'Goodwill: Shop fee wording', itemCode: '' })] })
  const refunded = (orderLine: ReturnType<typeof fee> | null) => built(doc, order({ refundLines: [{ description: 'Goodwill: Shop fee wording', lineKind: 'sale', orderLine }] }))
  for (const kind of ['duty_flat', 'uhf', 'duty_fee'] as const) {
    const input = refunded(fee(kind))
    assert.equal(input.lines[0]!.feeKind, kind)
    assert.equal(input.lines[0]!.notGoods, true)
    assert.deepEqual(input.totals, refunded(fee(null)).totals)
  }
  assert.deepEqual([refunded(fee(null)).lines[0]!.feeKind, refunded(fee(null)).lines[0]!.description], [undefined, 'Shop fee wording'])
  assert.deepEqual([refunded(null).lines[0]!.kind, refunded(null).lines[0]!.feeKind], ['adjustment', undefined])
})
