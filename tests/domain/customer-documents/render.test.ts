import assert from 'node:assert/strict'
import test from 'node:test'
import PDFDocument from 'pdfkit'

import { buildCustomerDocument } from '@/lib/domain/customer-documents/model'
import { DOCUMENT_CELL_PADDING, DOCUMENT_COLUMNS, renderCustomerDocumentPdf } from '@/lib/domain/customer-documents/render'
import { VAT_WORDING, VAT_WORDING_APPROVED } from '@/lib/domain/customer-documents/vat-wording'
import { SHOP_LANGUAGES } from '@/lib/domain/shop-emails/locale'
import { breakCellLines, registerUnicodeFonts } from '@/lib/pdf-core'
import { SAMPLE_DOCUMENT_CASES, sampleDocument } from '@/scripts/lib/customer-text-sample-data'

test('identical input gives identical bytes, whenever it is rendered', async (t) => {
  const input = sampleDocument('invoice-uk', 'de')
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2027-01-01T00:00:00Z') })
  const first = await renderCustomerDocumentPdf(input)
  t.mock.timers.setTime(new Date('2028-06-15T12:34:56Z').getTime())
  const second = await renderCustomerDocumentPdf(input)
  assert.equal(first.subarray(0, 5).toString(), '%PDF-')
  assert.ok(first.equals(second))
  assert.ok(!first.equals(await renderCustomerDocumentPdf({ ...input, number: 'INV-EXAMPLE-0043' })))
})

test('every sample renders on one page and its figures and headings fit their columns', async () => {
  const doc = new PDFDocument()
  assert.ok(registerUnicodeFonts(doc))
  assert.equal(DOCUMENT_COLUMNS.reduce((total, column) => total + column.width, 0).toFixed(2), '495.28')
  for (const language of SHOP_LANGUAGES) {
    for (const name of SAMPLE_DOCUMENT_CASES) {
      const input = sampleDocument(name, language)
      const model = buildCustomerDocument(input)
      const pdf = await renderCustomerDocumentPdf(input)
      assert.equal(pdf.toString('latin1').match(/\/Type \/Page\b/g)?.length, 1, `${language} ${name}`)
      // A heading may wrap between words, never inside one.
      doc.font('Helvetica-Bold').fontSize(7)
      model.columns.forEach((label, i) => {
        for (const word of label.toUpperCase().split(/[\s-]+/)) assert.ok(doc.widthOfString(word) <= DOCUMENT_COLUMNS[i].width - 2 * DOCUMENT_CELL_PADDING, `${language} heading word ${word}`)
      })
      doc.font('Helvetica').fontSize(8)
      for (const row of model.rows) {
        row.slice(1).forEach((value, i) => assert.equal(breakCellLines(doc, value, DOCUMENT_COLUMNS[i + 1].width - 2 * DOCUMENT_CELL_PADDING).length, 1, `${language} ${name} cell ${value}`))
      }
      doc.font('Helvetica-Bold').fontSize(10)
      for (const entry of model.totals) assert.ok(doc.widthOfString(entry.value) <= 100, `${language} ${name} total ${entry.value}`)
    }
  }
})

test('a long table runs over pages instead of off the page', async () => {
  const input = sampleDocument('credit-note-part', 'fr')
  const line = input.lines[0]
  const times = (value: string) => (Number(value) * 60).toFixed(2) // test data only
  const long = { ...input, lines: Array.from({ length: 60 }, () => line), totals: { net: times(line.net), vat: times(line.vat), gross: times(line.gross) } }
  const pdf = await renderCustomerDocumentPdf(long)
  assert.ok((pdf.toString('latin1').match(/\/Type \/Page\b/g)?.length ?? 0) >= 2)
})

test('the VAT sentence is in the order\'s language with English beneath; a UK supply carries none', () => {
  const german = buildCustomerDocument(sampleDocument('invoice-eu-ioss', 'de'))
  assert.deepEqual(german.notices, [{ local: VAT_WORDING['eu-ioss'].text.de, english: VAT_WORDING['eu-ioss'].text.en }])
  assert.deepEqual(buildCustomerDocument(sampleDocument('invoice-eu-ioss', 'en')).notices, [{ local: VAT_WORDING['eu-ioss'].text.en, english: null }])
  assert.deepEqual(buildCustomerDocument(sampleDocument('invoice-uk', 'de')).notices, [])
})

test('UK VAT in another currency makes no document, and no document states VAT in pounds', () => {
  const euro = { ...sampleDocument('invoice-uk', 'en'), currency: 'EUR' }
  assert.throws(() => buildCustomerDocument(euro), /^Error: UK sale in another currency: a person must check/)
  // The same supply in pounds, and a zero-rated one in another currency, are made.
  assert.ok(buildCustomerDocument(sampleDocument('invoice-uk', 'en')))
  assert.ok(buildCustomerDocument(sampleDocument('invoice-export', 'en')))
  for (const name of SAMPLE_DOCUMENT_CASES) {
    const model = buildCustomerDocument(sampleDocument(name, 'en'))
    assert.doesNotMatch(JSON.stringify([model.totals, model.information]), /sterling|Exchange rate/i, name)
  }
})

test('the VAT sentences are approved', () => {
  assert.equal(VAT_WORDING_APPROVED, true)
})

test('DDP prints the import VAT and duty as a line of its own, not as VAT, labelled in both languages', () => {
  for (const name of ['invoice-eu-ddp', 'credit-note-eu-ddp'] as const) {
    const english = buildCustomerDocument(sampleDocument(name, 'en'))
    const charge = english.rows.at(-1)!
    assert.deepEqual([charge[0], charge[3]], ['Import VAT and duty, paid for you', '-'], name)
    assert.equal(charge[5], '€0.00')
    for (const row of english.rows.slice(0, -1)) assert.deepEqual([row[3], row[5]], ['0%', '€0.00'], name)
    assert.equal(english.totals.find((entry) => entry.label === 'Total VAT')!.value, '€0.00')
    assert.equal(buildCustomerDocument(sampleDocument(name, 'fr')).rows.at(-1)![0], "TVA à l'importation et droits de douane, payés pour vous\nImport VAT and duty, paid for you")
  }
})

test('the goods value in euro is shown on an IOSS invoice not in euro only, with English beneath', () => {
  const input = sampleDocument('invoice-eu-ioss-gbp', 'de')
  assert.deepEqual(buildCustomerDocument(input).information.map((entry) => entry.label), ['Warenwert ohne MwSt. in Euro\nGoods value excl. VAT in euro'])
  assert.deepEqual(buildCustomerDocument(sampleDocument('invoice-eu-ioss-gbp', 'en')).information, [{ label: 'Goods value excl. VAT in euro', value: '€57.21' }])
  assert.deepEqual(buildCustomerDocument({ ...input, goodsValueEur: null }).information, [])
  assert.deepEqual(buildCustomerDocument({ ...input, currency: 'EUR' }).information, [])
  assert.deepEqual(buildCustomerDocument({ ...input, kind: 'credit-note', creditsInvoiceNumber: 'INV-1' }).information, [])
  assert.deepEqual(buildCustomerDocument({ ...input, vatCase: 'export' }).information, [])
})

test('no IOSS or VOEC registration number is printed, whatever the caller passes', () => {
  for (const name of ['invoice-eu-ioss', 'invoice-norway-voec'] as const) {
    const input = { ...sampleDocument(name, 'en'), schemeNumber: 'SCHEME-NUMBER-1' }
    assert.doesNotMatch(JSON.stringify(buildCustomerDocument(input)), /SCHEME-NUMBER-1|IOSS number|VOEC number/)
  }
})

test('figures that do not add up, or a credit note naming no invoice, are refused', () => {
  const input = sampleDocument('invoice-uk', 'en')
  assert.throws(() => buildCustomerDocument({ ...input, totals: { ...input.totals, vat: '0.01' } }), /add up/)
  assert.throws(() => buildCustomerDocument({ ...input, totals: { ...input.totals, gross: '0.01' } }), /add up/)
  assert.throws(() => buildCustomerDocument({ ...input, lines: [] }), /at least one line/)
  assert.throws(() => buildCustomerDocument({ ...sampleDocument('credit-note-part', 'en'), creditsInvoiceNumber: ' ' }), /invoice it corrects/)
})
