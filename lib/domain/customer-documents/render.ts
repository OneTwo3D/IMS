/**
 * THE PDF OF A CUSTOMER INVOICE OR CREDIT NOTE, in the look of the other IMS documents (lib/pdf.ts). Pure: data in, bytes out, and the same
 * input gives the same bytes (the file's creation date is the date of issue, not the clock).
 *
 * NOT WIRED to any route or email. Whoever wires it reads an order, so it must refuse the orders no invoice may be shown for
 * (lib/domain/accounting/store-credit-invoice-refusal.ts) before it builds the input.
 */
import PDFDocument from 'pdfkit'
import { breakCellLines, registerUnicodeFonts } from '@/lib/pdf-core'
import { buildCustomerDocument, type CustomerDocumentInput, type CustomerDocumentModel } from './model'

export type DocumentLook = {
  /** PNG or JPEG bytes of the wide document logo; the seller's name is printed where there is none. */
  logo?: Buffer | null
  primaryColor?: string
  accentColor?: string
}

const LEFT = 50
const WIDTH = 495.28
const RIGHT = LEFT + WIDTH
const BOTTOM = 842 - 50

/** Widths in points; they add up to the page's text width. */
export const DOCUMENT_COLUMNS: readonly { width: number; align: 'left' | 'right' }[] = [
  { width: 135.28, align: 'left' },
  { width: 36, align: 'right' },
  { width: 74, align: 'right' },
  { width: 42, align: 'right' },
  { width: 70, align: 'right' },
  { width: 66, align: 'right' },
  { width: 72, align: 'right' },
]
export const DOCUMENT_CELL_PADDING = 4
const PAD = DOCUMENT_CELL_PADDING

const HEX = /^#[0-9a-fA-F]{6}$/

function tint(hex: string): string {
  const channel = (at: number) => Math.round(parseInt(hex.slice(at, at + 2), 16) * 0.15 + 255 * 0.85).toString(16).padStart(2, '0')
  return `#${channel(1)}${channel(3)}${channel(5)}`
}

export function renderCustomerDocumentPdf(input: CustomerDocumentInput, look: DocumentLook = {}): Promise<Buffer> {
  const model = buildCustomerDocument(input)
  const primary = HEX.test(look.primaryColor ?? '') ? (look.primaryColor as string) : '#1a1a2e'
  const accent = HEX.test(look.accentColor ?? '') ? (look.accentColor as string) : '#0f4c81'
  const doc = new PDFDocument({
    size: 'A4',
    margins: { top: 50, bottom: 50, left: 50, right: 50 },
    info: { Title: `${model.title} ${model.number}`, CreationDate: new Date(`${model.issueDate}T00:00:00Z`) },
    lang: model.language,
    bufferPages: true,
  })
  // Without the embedded face, names and the euro sign print wrong: refuse rather than fall back.
  if (!registerUnicodeFonts(doc)) throw new Error('The document fonts are missing (public/fonts)')

  const done = new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    doc.on('data', (chunk: Buffer) => chunks.push(chunk))
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)
  })
  draw(doc, model, look.logo ?? null, primary, accent)
  doc.end()
  return done
}

function draw(doc: PDFKit.PDFDocument, model: CustomerDocumentModel, logo: Buffer | null, primary: string, accent: string): void {
  const font = (bold: boolean, size: number, color: string) => doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size).fillColor(color)

  // The footer block is printed on every page; its height is what the body must keep free.
  font(false, 7, '#888888')
  const footer = model.footerLines.join('\n')
  const footerHeight = (footer ? doc.heightOfString(footer, { width: WIDTH, align: 'center' }) : 0) + 14
  const pageBottom = BOTTOM - footerHeight - 12

  let y = 50
  const room = (height: number) => {
    if (y + height > pageBottom) {
      doc.addPage()
      y = 50
    }
  }
  /** Draws wrapped text at (x, top) and returns the y below it. */
  const write = (text: string, x: number, top: number, width: number, align: 'left' | 'right' | 'center' = 'left') => {
    doc.text(text, x, top, { width, align })
    return doc.y
  }

  if (logo) {
    doc.image(logo, LEFT, y, { fit: [180, 50] })
  } else {
    font(true, 16, '#000000')
    write(model.parties[0].name, LEFT, y + 14, 220)
  }
  font(true, 20, accent)
  const titleBottom = write(model.title.toUpperCase(), LEFT + 230, y + 12, WIDTH - 230, 'right')
  y = Math.max(y + 50, titleBottom) + 10
  doc.rect(LEFT, y, WIDTH, 3).fill(primary)
  y += 15

  // Parties side by side: seller, buyer and, where it differs, the delivery address.
  const columnWidth = WIDTH / model.parties.length
  let partiesBottom = y
  model.parties.forEach((party, index) => {
    const x = LEFT + index * columnWidth
    font(false, 7, '#888888')
    let at = write(party.heading.toUpperCase(), x, y, columnWidth - 14) + 2
    font(true, 10, '#000000')
    at = write(party.name, x, at, columnWidth - 14) + 2
    font(false, 8, '#444444')
    for (const line of party.lines) at = write(line, x, at, columnWidth - 14) + 1
    partiesBottom = Math.max(partiesBottom, at)
  })
  y = partiesBottom + 14

  // Numbers and dates, right-aligned as one block; "Paid" sits to its left.
  const metaTop = y
  for (const entry of model.meta) {
    font(false, 8, '#777777')
    const labelBottom = write(entry.label, LEFT + 180, y, 190, 'right')
    font(true, 8, '#000000')
    y = Math.max(labelBottom, write(entry.value, LEFT + 378, y, WIDTH - 378, 'right')) + 2
  }
  if (model.paidLabel) {
    font(true, 12, '#15803d')
    write(model.paidLabel.toUpperCase(), LEFT, metaTop, 170)
  }
  y += 12

  const tableHeader = () => {
    font(true, 7, accent)
    const labels = model.columns.map((label) => label.toUpperCase())
    const height = Math.max(...labels.map((label, i) => doc.heightOfString(label, { width: DOCUMENT_COLUMNS[i].width - 2 * PAD }))) + 12
    doc.rect(LEFT, y, WIDTH, height).fill(tint(accent))
    font(true, 7, accent)
    let x = LEFT
    labels.forEach((label, i) => {
      const column = DOCUMENT_COLUMNS[i]
      write(label, x + PAD, y + 6, column.width - 2 * PAD, column.align)
      x += column.width
    })
    y += height
    doc.moveTo(LEFT, y).lineTo(RIGHT, y).lineWidth(0.5).strokeColor('#cccccc').stroke()
  }

  room(60)
  tableHeader()
  model.rows.forEach((row, index) => {
    font(false, 8, '#000000')
    const lineHeight = doc.currentLineHeight()
    // The description wraps at words; a figure is never cut off, it breaks inside its own column if it must.
    const figures = row.slice(1).map((value, i) => breakCellLines(doc, value, DOCUMENT_COLUMNS[i + 1].width - 2 * PAD))
    const height = Math.max(doc.heightOfString(row[0], { width: DOCUMENT_COLUMNS[0].width - 2 * PAD }), ...figures.map((lines) => lines.length * lineHeight)) + 10
    if (y + height > pageBottom) {
      doc.addPage()
      y = 50
      tableHeader()
      // A row taller than a whole page would run its description on to further pages while its figures stayed on this one: refused.
      font(false, 8, '#000000')
      if (y + height > pageBottom) throw new Error('A line of the document is too long to fit on one page')
    }
    if (index % 2 === 1) doc.rect(LEFT, y, WIDTH, height).fill('#fafafa')
    font(false, 8, '#000000')
    write(row[0], LEFT + PAD, y + 5, DOCUMENT_COLUMNS[0].width - 2 * PAD)
    let x = LEFT + DOCUMENT_COLUMNS[0].width
    figures.forEach((lines, i) => {
      const column = DOCUMENT_COLUMNS[i + 1]
      lines.forEach((line, at) => doc.text(line, x + PAD, y + 5 + at * lineHeight, { width: column.width - 2 * PAD, align: column.align, lineBreak: false }))
      x += column.width
    })
    y += height
    doc.moveTo(LEFT, y).lineTo(RIGHT, y).lineWidth(0.25).strokeColor('#eeeeee').stroke()
  })
  y += 10

  // Label and amount pairs under the table; a long label wraps, and a block is kept on one page.
  const pairs = (entries: { label: string; value: string; strong?: boolean }[]) => {
    const labelX = LEFT + 150
    const valueWidth = 100
    const labelWidth = WIDTH - 150 - valueWidth - 10
    const size = (strong?: boolean) => font(Boolean(strong), strong ? 10 : 9, strong ? '#000000' : '#555555')
    const heights = entries.map((entry) => {
      size(entry.strong)
      return doc.heightOfString(entry.label, { width: labelWidth }) + 3
    })
    room(heights.reduce((total, height) => total + height, 0))
    entries.forEach((entry, i) => {
      size(entry.strong)
      write(entry.label, labelX, y, labelWidth, 'right')
      if (entry.value) write(entry.value, RIGHT - valueWidth, y, valueWidth, 'right')
      y += heights[i]
    })
  }
  pairs(model.totals)
  if (model.information.length) {
    y += 8
    pairs(model.information)
  }

  for (const notice of model.notices) {
    font(true, 8, '#333333')
    const localHeight = doc.heightOfString(notice.local, { width: WIDTH })
    font(false, 8, '#666666')
    const englishHeight = notice.english ? doc.heightOfString(notice.english, { width: WIDTH }) + 3 : 0
    y += 14
    room(localHeight + englishHeight)
    font(true, 8, '#333333')
    y = write(notice.local, LEFT, y, WIDTH)
    if (notice.english) {
      font(false, 8, '#666666')
      y = write(notice.english, LEFT, y + 3, WIDTH)
    }
  }

  if (model.closing) {
    y += 18
    room(14)
    font(false, 8, '#888888')
    write(model.closing, LEFT, y, WIDTH, 'center')
  }

  const range = doc.bufferedPageRange()
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i)
    const margins = doc.page.margins
    const saved = margins.bottom
    margins.bottom = 0 // printing inside the bottom margin must not start a new page
    const top = BOTTOM - footerHeight
    doc.moveTo(LEFT, top - 5).lineTo(RIGHT, top - 5).lineWidth(0.25).strokeColor('#dddddd').stroke()
    font(false, 7, '#888888')
    if (footer) doc.text(footer, LEFT, top, { width: WIDTH, align: 'center' })
    doc.text(model.pageLabel(i - range.start + 1, range.count), LEFT, BOTTOM - 10, { width: WIDTH, align: 'right' })
    margins.bottom = saved
  }
}
