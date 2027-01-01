/**
 * PDF helpers with no database and no settings behind them, shared by lib/pdf.ts (which re-exports them) and by the pure customer document
 * renderer (lib/domain/customer-documents/render.ts).
 */
import { existsSync } from 'fs'
import path from 'path'

/**
 * The built-in Helvetica is WinAnsi only: an em dash, "Ł", Cyrillic or Greek letters in a customer name or note are dropped or garbled.
 * Every document text call names 'Helvetica' / 'Helvetica-Bold', so those two names are re-pointed at an embedded Unicode-capable face
 * (Liberation Sans, metric-compatible with Helvetica, SIL OFL; public/fonts). It covers Latin, Latin Extended, Greek and Cyrillic; CJK
 * and emoji are not in it. If the files cannot be found the standard fonts stay in place.
 */
export const PDF_FONT_FILES = {
  regular: 'LiberationSans-Regular.ttf',
  bold: 'LiberationSans-Bold.ttf',
} as const

export function pdfFontPath(file: string): string {
  return path.resolve(process.cwd(), 'public', 'fonts', file)
}

export function registerUnicodeFonts(doc: PDFKit.PDFDocument): boolean {
  const regular = pdfFontPath(PDF_FONT_FILES.regular)
  const bold = pdfFontPath(PDF_FONT_FILES.bold)
  if (!existsSync(regular) || !existsSync(bold)) return false
  doc.registerFont('Helvetica', regular)
  doc.registerFont('Helvetica-Bold', bold)
  // PDFKit opens the built-in Helvetica in its constructor and caches it under that very name, and font() consults the cache before the
  // registry: drop the two cached entries so the next font('Helvetica') resolves to the registered face (pinned pdfkit; the test asserts it).
  const families = (doc as unknown as { _fontFamilies?: Record<string, unknown> })._fontFamilies
  if (families) {
    delete families['Helvetica']
    delete families['Helvetica-Bold']
  }
  return true
}

/**
 * Splits a single-line cell value (SKU, barcode, MPN, number...) into lines that each fit `width` points in the doc's current font.
 * Nothing is ever clipped or ellipsised: a value that is too wide breaks after the last "-", "_", "/" or "." that still fits (never at a space, which would be invisible at a line end),
 * and only when it has no such break point does it split between characters.
 */
export function breakCellLines(doc: PDFKit.PDFDocument, value: string, width: number): string[] {
  const lines: string[] = []
  for (const para of value.split(/\r?\n/)) {
    let rest = para
    if (rest === '') { lines.push(''); continue }
    while (rest.length > 0) {
      if (doc.widthOfString(rest) <= width) { lines.push(rest); break }
      // Longest prefix that fits (at least one character, so we always advance).
      let fit = 1
      while (fit < rest.length && doc.widthOfString(rest.slice(0, fit + 1)) <= width) fit++
      let cut = fit
      for (let i = fit; i >= 1; i--) {
        if (/[-_/.]/.test(rest[i - 1])) { cut = i; break }
      }
      // A break point only helps when it leaves a reasonable chunk on the line; otherwise split by character.
      if (cut < Math.min(3, fit)) cut = fit
      // No character is dropped or trimmed: the lines concatenate back to the exact value (an identifier may hold internal spaces).
      lines.push(rest.slice(0, cut))
      rest = rest.slice(cut)
    }
  }
  return lines
}
