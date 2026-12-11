import assert from 'node:assert/strict'
import test from 'node:test'
import { createPdfDocument, drawTable, drawFooter, pdfToBuffer, type PdfTableColumn } from '../lib/pdf.ts'

const BRANDING = { accentColor: '#336699', email: '' } as unknown as Parameters<typeof drawFooter>[2]
const FOOTER = 'Acme Ltd, registered in England 01234567, VAT GB123456789'

async function build(rowCount: number, customFooter: string | null) {
  const { doc } = createPdfDocument({ title: 'T' })
  // Record which page each text call lands on.
  const printed: { page: number; text: string }[] = []
  const origText = doc.text.bind(doc) as (...a: unknown[]) => unknown
  ;(doc as unknown as { text: (...a: unknown[]) => unknown }).text = (...args: unknown[]) => {
    if (typeof args[0] === 'string') printed.push({ page: doc.bufferedPageRange().start + (doc as unknown as { _pageBuffer: unknown[] })._pageBuffer.indexOf(doc.page), text: args[0] })
    return origText(...args)
  }
  const cols: PdfTableColumn[] = [{ label: 'Item', width: 400 }, { label: 'Qty', width: 95, align: 'right' }]
  drawTable(doc, cols, Array.from({ length: rowCount }, (_, i) => [`Item ${i}`, '1']), BRANDING)
  drawFooter(doc, 'Thank you for your business.', BRANDING, { customFooter })
  const pages = doc.bufferedPageRange().count
  await pdfToBuffer(doc)
  return { pages, printed }
}

test('custom footer is printed on every page of a multi-page document', async () => {
  const { pages, printed } = await build(120, FOOTER)
  assert.ok(pages >= 3, `expected a multi-page document, got ${pages}`)
  const footerPages = printed.filter((p) => p.text === FOOTER).map((p) => p.page).sort((a, b) => a - b)
  assert.deepEqual(footerPages, Array.from({ length: pages }, (_, i) => i), 'footer on each page exactly once')
  assert.equal(printed.filter((p) => p.text === 'Thank you for your business.').length, 1, 'thank-you note still printed once')
})

test('no custom footer: nothing stamped and no extra pages', async () => {
  const a = await build(5, null)
  assert.equal(a.pages, 1)
  assert.equal(a.printed.filter((p) => p.text === FOOTER).length, 0)
})

// Row tops on the first page the table fills (a long table starts on a fresh page) (text is drawn at row top + 6).
function firstPageRowTops(customFooter: string | null): number[] {
  const { doc } = createPdfDocument({ title: 'T', customFooter })
  const tops: number[] = []
  let pageAdds = 0
  doc.on('pageAdded', () => { pageAdds++ })
  const origText = doc.text.bind(doc) as (...a: unknown[]) => unknown
  ;(doc as unknown as { text: (...a: unknown[]) => unknown }).text = (...args: unknown[]) => {
    if (typeof args[0] === 'string' && args[0].startsWith('Item ') && pageAdds === 1) tops.push(Number(args[2]) - 6)
    return origText(...args)
  }
  const cols: PdfTableColumn[] = [{ label: 'Item', width: 400 }, { label: 'Qty', width: 95 }]
  drawTable(doc, cols, Array.from({ length: 120 }, (_, i) => [`Item ${i}`, '1']), BRANDING)
  return tops
}

test('no custom footer: table paginates exactly as before (rows run to y=780)', () => {
  const tops = firstPageRowTops(null)
  const last = tops[tops.length - 1]
  assert.ok(last + 20 <= 780 && last + 40 > 780, `last first-page row top ${last} must be the last that fits under 780`)
})

test('custom footer: rows stop just above the measured footer block', () => {
  const tops = firstPageRowTops(FOOTER)
  const last = tops[tops.length - 1]
  const footerTop = 842 - 50 - 9 // one 7pt line is about 9pt high
  assert.ok(last + 20 <= footerTop - 10, `row ends at ${last + 20}, must clear footer top ${footerTop}`)
  assert.ok(last + 40 > footerTop - 10 - 12, 'a short footer does not waste a large gap')
})
