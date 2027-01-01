import assert from 'node:assert/strict'
import test from 'node:test'
import PDFDocument from 'pdfkit'

import { buildCustomerDocument } from '@/lib/domain/customer-documents/model'
import { DOCUMENT_CELL_PADDING, DOCUMENT_COLUMNS, renderCustomerDocumentPdf } from '@/lib/domain/customer-documents/render'
import { VAT_WORDING } from '@/lib/domain/customer-documents/vat-wording'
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

test('UK VAT in another currency is also stated in pounds; without the figures no document is made', () => {
  const input = sampleDocument('invoice-foreign-currency', 'en')
  assert.deepEqual(buildCustomerDocument(input).sterling.map((entry) => entry.value), ['', '£56.79', '£11.36'])
  assert.throws(() => buildCustomerDocument({ ...input, sterling: null }), /pounds sterling/)
})

test('figures that do not add up, or a credit note naming no invoice, are refused', () => {
  const input = sampleDocument('invoice-uk', 'en')
  assert.throws(() => buildCustomerDocument({ ...input, totals: { ...input.totals, vat: '0.01' } }), /add up/)
  assert.throws(() => buildCustomerDocument({ ...input, totals: { ...input.totals, gross: '0.01' } }), /add up/)
  assert.throws(() => buildCustomerDocument({ ...input, lines: [] }), /at least one line/)
  assert.throws(() => buildCustomerDocument({ ...sampleDocument('credit-note-part', 'en'), creditsInvoiceNumber: ' ' }), /invoice it corrects/)
})
