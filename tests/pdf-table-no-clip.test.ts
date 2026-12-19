import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import PDFDocument from 'pdfkit'
import { breakCellLines, createPdfDocument, drawTable, type PdfTableColumn } from '../lib/pdf.ts'
import { LONG_SKUS, BRANDING_FIXTURE, PO_FIXTURE } from './fixtures/po-long-sku.ts'

const dbDouble = {}
mock.module('@/lib/db', { namedExports: { db: dbDouble, prisma: dbDouble } })

type Drawn = { text: string; x: number; y: number }

/** Records every text() call (string, x, y) made while `fn` runs, then calls through. */
async function recordText<T>(fn: () => Promise<T> | T): Promise<{ drawn: Drawn[]; result: T }> {
  const drawn: Drawn[] = []
  const original = PDFDocument.prototype.text
  const spy = mock.method(PDFDocument.prototype, 'text', function (this: PDFKit.PDFDocument, ...args: unknown[]) {
    if (typeof args[0] === 'string' && typeof args[1] === 'number' && typeof args[2] === 'number') drawn.push({ text: args[0], x: args[1], y: args[2] })
    return (original as (...a: unknown[]) => unknown).apply(this, args)
  })
  try {
    const result = await fn()
    return { drawn, result }
  } finally {
    spy.mock.restore()
  }
}

test('breakCellLines: every line fits, nothing is lost or ellipsised, breaks fall after - and _', () => {
  const { doc } = createPdfDocument({ title: 'T' })
  doc.font('Helvetica').fontSize(8)
  const width = 50
  for (const { sku, supplierSku } of LONG_SKUS) {
    for (const value of [sku, supplierSku]) {
      const lines = breakCellLines(doc, value, width)
      assert.equal(lines.join(''), value, `all characters of ${value} survive`)
      for (const line of lines) assert.ok(doc.widthOfString(line) <= width + 0.01, `"${line}" fits ${width}pt`)
      assert.ok(!lines.some((l) => l.includes('…') || l.endsWith('...')))
    }
  }
  assert.deepEqual(breakCellLines(doc, '64F39F2A19B65_Black_XL', 70).map((l) => l), ['64F39F2A19B65_', 'Black_XL'])
  assert.deepEqual(breakCellLines(doc, 'AV261-1-01', 200), ['AV261-1-01'])
})

test('breakCellLines keeps internal spaces: the wrapped lines rebuild the exact identifier', () => {
  const { doc } = createPdfDocument({ title: 'T' })
  doc.font('Helvetica').fontSize(8)
  for (const value of ['PART 123456789012345', 'AB  CD EF-GH 1234567890', ' lead and trail ']) {
    const lines = breakCellLines(doc, value, 40)
    assert.ok(lines.length > 1, `${value} wraps at 40pt`)
    assert.equal(lines.join(''), value, `no separator of ${JSON.stringify(value)} is dropped`)
    for (const line of lines) assert.ok(doc.widthOfString(line) <= 40.01)
  }
})

test('a single-value column grows the row for a too-wide value instead of clipping it', () => {
  const cols: PdfTableColumn[] = [{ label: 'SKU', width: 60 }, { label: 'Qty', width: 40, align: 'right' }]
  const heightFor = (sku: string) => {
    const { doc } = createPdfDocument({ title: 'T' })
    const y0 = doc.y
    drawTable(doc, cols, [[sku, '1']], BRANDING_FIXTURE)
    return doc.y - y0
  }
  assert.ok(heightFor('64F39F2A19B65_Black_XL') > heightFor('AV261'), 'long SKU makes the row taller')
})

test('PO PDF: every SKU and supplier SKU is drawn in full, inside its column', async () => {
  const { renderPurchaseOrderPdf } = await import('../lib/purchase-order-pdf.ts')
  const { poDocumentColumns, poLayoutFlags } = await import('../lib/domain/purchasing/po-document.ts')
  const cols = poDocumentColumns('£', { ...poLayoutFlags(PO_FIXTURE.lines), showCosts: true })
  const skuX = 50 + cols[0]!.width + 4
  const supX = skuX + cols[1]!.width

  const { drawn, result } = await recordText(() => renderPurchaseOrderPdf(PO_FIXTURE, BRANDING_FIXTURE, null, { timeZone: 'Europe/London' }))
  assert.ok(result.length > 1000)
  const { doc } = createPdfDocument({ title: 'T' })
  doc.font('Helvetica').fontSize(8)

  const fragments = (x: number) => drawn.filter((d) => d.x === x && d.text !== 'SKU' && d.text !== 'SUPPLIER SKU')
  const drawnSkus = fragments(skuX).map((d) => d.text).join('')
  const drawnSupplier = fragments(supX).map((d) => d.text).join('')
  assert.equal(drawnSkus, LONG_SKUS.map((s) => s.sku).join(''), 'SKU column text is complete')
  assert.equal(drawnSupplier, LONG_SKUS.map((s) => s.supplierSku).join(''), 'Supplier SKU column text is complete')
  for (const d of [...fragments(skuX), ...fragments(supX)]) {
    assert.ok(doc.widthOfString(d.text) <= cols[1]!.width - 8 + 0.01, `"${d.text}" fits its column`)
  }
  // The longest realistic SKU stays on at most two lines.
  assert.ok(fragments(skuX).filter((d) => d.text.includes('Black_XL') || d.text.startsWith('64F39')).length <= 2)
})

test('PO columns: SKU columns are wide, numeric columns narrow and right-aligned, product takes the remainder', async () => {
  const { poDocumentColumns } = await import('../lib/domain/purchasing/po-document.ts')
  const cols = poDocumentColumns('£', { showSupplierSku: true, showPurchaseUnits: false, showLineEta: true, showCosts: true })
  const by = (label: string) => cols.find((c) => c.label.startsWith(label))!
  const total = cols.reduce((s, c) => s + c.width, 0)
  assert.ok(total <= 496, `columns fit the 495pt page (${total})`)
  assert.equal(by('Product').wrap, true)
  const plain = poDocumentColumns('£', { showSupplierSku: true, showPurchaseUnits: false, showLineEta: false, showCosts: true })
  assert.ok(plain.find((c) => c.label === 'SKU')!.width >= 80 && plain.find((c) => c.label === 'Supplier SKU')!.width >= 80)
  assert.equal(plain.reduce((s, c) => s + c.width, 0), 495)
  assert.ok(plain.find((c) => c.label === 'Product')!.width >= 90)
  for (const l of ['Qty', 'Unit cost', 'Total']) {
    assert.equal(by(l).align, 'right')
    assert.ok(by(l).width <= 64)
  }
})
