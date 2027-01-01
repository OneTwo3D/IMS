import assert from 'node:assert/strict'
import test from 'node:test'
import PDFDocument from 'pdfkit'

import { buildCustomerDocument } from '@/lib/domain/customer-documents/model'
import { DOCUMENT_CELL_PADDING, DOCUMENT_COLUMNS, renderCustomerDocumentPdf } from '@/lib/domain/customer-documents/render'
import { VAT_WORDING, VAT_WORDING_APPROVED } from '@/lib/domain/customer-documents/vat-wording'
import { SHOP_LANGUAGES, formatMoneyIn } from '@/lib/domain/shop-emails/locale'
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

test('a long amount with its currency code stays on one line in the table and in the totals', async () => {
  const doc = new PDFDocument()
  assert.ok(registerUnicodeFonts(doc))
  for (const language of SHOP_LANGUAGES) {
    for (const currency of ['EUR', 'NOK']) {
      const amount = formatMoneyIn('-99999.99', currency, language, { euroAsCode: true })
      doc.font('Helvetica').fontSize(8)
      // Unit price, net, VAT, total.
      for (const column of [2, 4, 5, 6]) assert.deepEqual(breakCellLines(doc, amount, DOCUMENT_COLUMNS[column].width - 2 * DOCUMENT_CELL_PADDING), [amount], `${language} ${amount} in column ${column}`)
      doc.font('Helvetica-Bold').fontSize(10)
      const total = formatMoneyIn('-9999999.99', currency, language, { euroAsCode: true })
      assert.ok(doc.widthOfString(total) <= 100, `${language} total ${total}`)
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

test('DDP prints the import VAT as a line of its own, not as VAT, labelled in both languages; the label takes in the duty only where no duty line stands beside it', () => {
  const labels = {
    'invoice-eu-ddp': ['Import VAT, paid for you', "TVA à l'importation, payée pour vous\nImport VAT, paid for you"],
    'credit-note-eu-ddp': ['Import VAT and duty, paid for you', "TVA à l'importation et droits de douane, payés pour vous\nImport VAT and duty, paid for you"],
  } as const
  for (const [name, [en, fr]] of Object.entries(labels) as [keyof typeof labels, readonly [string, string]][]) {
    const english = buildCustomerDocument(sampleDocument(name, 'en'))
    const charge = english.rows.at(-1)!
    assert.deepEqual([charge[0], charge[3]], [en, '-'], name)
    assert.equal(charge[5], 'EUR\u00a00.00')
    for (const row of english.rows.slice(0, -1)) if (row[3] !== '-') assert.deepEqual([row[3], row[5]], ['0%', 'EUR\u00a00.00'], name)
    assert.equal(buildCustomerDocument(sampleDocument(name, 'fr')).rows.at(-1)![0], fr)
  }
  assert.deepEqual(buildCustomerDocument(sampleDocument('invoice-eu-ddp', 'en')).rows.filter((row) => row[3] === '-').map((row) => row[0]), ['Import duty', 'Import VAT, paid for you'])
})

test('with an import charge the totals add up as read: goods and delivery, VAT on them, the charge, the total', () => {
  const read = (input: Parameters<typeof buildCustomerDocument>[0]) => buildCustomerDocument(input).totals.map((entry) => [entry.label, entry.value])
  const invoice = sampleDocument('invoice-eu-ddp', 'en')
  assert.deepEqual(read(invoice), [
    ['Goods and delivery excl. VAT', 'EUR\u00a01,214.00'], ['VAT 0% on EUR\u00a01,214.00', 'EUR\u00a00.00'], ['Import VAT and duty, paid for you', 'EUR\u00a0275.30'], ['Total', 'EUR\u00a01,489.30'],
  ])
  assert.deepEqual(read(sampleDocument('credit-note-eu-ddp', 'en')), [
    ['Goods excl. VAT', 'EUR\u00a01,190.00'], ['VAT 0% on EUR\u00a01,190.00', 'EUR\u00a00.00'], ['Import VAT and duty, paid for you', 'EUR\u00a0238.00'], ['Total credit', 'EUR\u00a01,428.00'],
  ])
  const german = read(sampleDocument('invoice-eu-ddp', 'de'))
  assert.deepEqual([german[0][0], german[2][0]], ['Waren und Versand ohne MwSt.\nGoods and delivery excl. VAT', 'Einfuhrumsatzsteuer und Zoll, für dich bezahlt\nImport VAT and duty, paid for you'])
  // Without a charge the totals are as ever.
  assert.deepEqual(read(sampleDocument('invoice-export', 'en')).map(([label]) => label), ['Total excl. VAT', 'VAT 0% on $94.00', 'Total VAT', 'Total'])
})

test('a credit note says nothing about a delivery still to come, and does not thank for an order', () => {
  const expected = {
    'eu-ddp': 'The goods were sold delivered duty paid (DDP).',
    'eu-ioss': 'VAT was charged at the time of sale and is declared under the Import One-Stop Shop (IOSS).',
    'no-voec': 'Norwegian VAT was charged at the time of sale under the VOEC scheme (VAT On E-Commerce).',
  } as const
  for (const [vatCase, sentence] of Object.entries(expected) as [keyof typeof expected, string][]) {
    const credit = { ...sampleDocument('credit-note-eu-ioss', 'en'), vatCase }
    assert.deepEqual(buildCustomerDocument(credit).notices, [{ local: sentence, english: null }])
    for (const language of SHOP_LANGUAGES) {
      assert.deepEqual(buildCustomerDocument({ ...credit, language }).notices, [{ local: VAT_WORDING[vatCase].creditNote![language], english: language === 'en' ? null : sentence }])
      // The invoice keeps the whole sentence.
      const invoice = { ...sampleDocument('invoice-eu-ioss', language), vatCase }
      assert.equal(buildCustomerDocument(invoice).notices[0]!.local, VAT_WORDING[vatCase].text[language])
      assert.notEqual(VAT_WORDING[vatCase].text[language], VAT_WORDING[vatCase].creditNote![language])
    }
  }
  assert.equal(buildCustomerDocument(sampleDocument('credit-note-part', 'en')).closing, null)
  assert.equal(buildCustomerDocument(sampleDocument('invoice-uk', 'en')).closing, 'Thank you for your order.')
})

test('the goods value in euro is shown on an IOSS invoice not in euro only, with English beneath', () => {
  const input = sampleDocument('invoice-eu-ioss-gbp', 'de')
  assert.deepEqual(buildCustomerDocument(input).information.map((entry) => entry.label), ['Warenwert ohne MwSt. in Euro\nGoods value excl. VAT in euro'])
  assert.deepEqual(buildCustomerDocument(sampleDocument('invoice-eu-ioss-gbp', 'en')).information, [{ label: 'Goods value excl. VAT in euro', value: 'EUR\u00a057.21' }])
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

const FEE_NAMES = {
  duty_flat: { en: 'EU import duty', de: 'EU-Einfuhrzoll', fr: "Droits de douane de l'UE", es: 'Derechos de importación de la UE' },
  uhf: { en: 'EU customs fee', de: 'EU-Zollgebühr', fr: "Frais de douane de l'UE", es: 'Tasa aduanera de la UE' },
  duty_fee: { en: 'Import duty', de: 'Einfuhrzoll', fr: 'Droits de douane', es: 'Derechos de importación' },
} as const

test('a landed-cost fee is named after its kind in the order\'s language with English beneath, on invoices and credit notes', () => {
  for (const name of ['invoice-uk', 'invoice-eu-ddp', 'credit-note-part', 'credit-note-eu-ddp'] as const) {
    for (const language of SHOP_LANGUAGES) {
      const input = sampleDocument(name, language)
      for (const [feeKind, names] of Object.entries(FEE_NAMES) as [keyof typeof FEE_NAMES, Record<string, string>][]) {
        for (const kind of ['item', 'import-fee'] as const) {
          const lines = input.lines.map((line, i) => (i === 0 ? { ...line, kind, feeKind, description: 'Shop fee text', sku: null } : line))
          const model = buildCustomerDocument({ ...input, lines })
          assert.equal(model.rows[0]![0], language === 'en' ? names.en : `${names[language]}\n${names.en}`, `${name} ${language} ${feeKind}`)
          // Only the name differs: every figure is the one printed for the shop's text.
          const plain = buildCustomerDocument({ ...input, lines: lines.map((line) => ({ ...line, feeKind: undefined })) })
          assert.equal(plain.rows[0]![0], 'Shop fee text')
          assert.deepEqual(model.rows.map((row) => row.slice(1)), plain.rows.map((row) => row.slice(1)))
          assert.deepEqual(model.totals, plain.totals)
        }
      }
      const unknown = input.lines.map((line, i) => (i === 0 ? { ...line, feeKind: 'new_kind' as never, description: 'Shop fee text', sku: null } : line))
      assert.equal(buildCustomerDocument({ ...input, lines: unknown }).rows[0]![0], 'Shop fee text')
    }
  }
})

test('the total beside the import charges is called goods only when it holds goods, delivery and discounts alone', () => {
  const general = {
    en: 'Total before import charges',
    de: 'Summe vor Einfuhrabgaben\nTotal before import charges',
    fr: "Total avant frais d'importation\nTotal before import charges",
    es: 'Total antes de los gastos de importación\nTotal before import charges',
  } as const
  for (const name of ['invoice-eu-ddp', 'credit-note-eu-ddp'] as const) {
    for (const language of SHOP_LANGUAGES) {
      const input = sampleDocument(name, language)
      const today = buildCustomerDocument(input).totals
      const other = [
        input.lines.map((line, i) => (i === 0 ? { ...line, notGoods: true } : line)),
        input.lines.map((line, i) => (i === 0 ? { ...line, kind: 'rounding' as const } : line)),
        input.lines.map((line, i) => (i === 0 ? { ...line, kind: 'adjustment' as const } : line)),
      ]
      for (const lines of other) {
        const totals = buildCustomerDocument({ ...input, lines }).totals
        assert.equal(totals[0]!.label, general[language], `${name} ${language}`)
        assert.deepEqual(totals.map((entry) => entry.value), today.map((entry) => entry.value))
      }
      // A discount on the goods changes nothing.
      const discounted = input.lines.map((line, i) => (i === 0 ? { ...line, kind: 'discount' as const } : line))
      assert.equal(buildCustomerDocument({ ...input, lines: discounted }).totals[0]!.label, today[0]!.label)
    }
  }
})
