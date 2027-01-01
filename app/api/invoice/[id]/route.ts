import { customerLineText } from '@/lib/domain/sales/line-wording'
import { NextResponse } from 'next/server'
import { isFullyPaid } from '@/lib/domain/sales/paid-state'
import { storeCreditBlock, storeCreditInvoiceDocumentRefusal } from '@/lib/domain/accounting/store-credit-invoice-refusal'
import { requireApiAuth } from '@/lib/auth/server'
import { hasPermission } from '@/lib/permissions'
import { db } from '@/lib/db'
import { formatCountryDisplay } from '@/lib/countries'
import { currentInvoiceFileSuffix, currentInvoiceIsWithdrawn, loadCurrentInvoicePdf } from '@/lib/domain/invoice-documents/current-document'
import { resolveInvoicePdfSource } from '@/lib/domain/invoice-documents/ims/source'
import { getBranding, createPdfDocument, drawHeader, drawTable, drawFooter, pdfToBuffer, type PdfTableColumn } from '@/lib/pdf'
import { orderDocumentMoney, drawTotalsRows, invoiceLineVatDetail } from '@/lib/pdf-order-money'
import { getSalesOrderReference } from '@/lib/sales-order-display'
import { invoiceDocumentIdentity } from '@/lib/pdf-order-money'
import { formatMoneyDocument } from '@/lib/utils'
import { getBaseCurrencyDisplay } from '@/lib/base-currency'
import { getDisplayTimeZone } from '@/lib/display-timezone'
import { formatDateTime } from '@/lib/format-datetime'

function safeInvoiceFilenamePart(value: string): string {
  const safe = value.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120)
  return safe.length > 0 ? safe : 'invoice'
}

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await requireApiAuth()
  if (session instanceof NextResponse) return session
  if (!hasPermission(session.user.role, 'sales')) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  const { id } = await params
  const so = await db.salesOrder.findUnique({
    where: { id },
    include: {
      shoppingLinks: { select: { connector: true, handLinked: true } },
      lines: {
        select: {
          description: true, customerDescription: true, sku: true, qty: true, unitPriceForeign: true, discountAmount: true, totalForeign: true, taxForeign: true,
          taxRate: { select: { rate: true, reverseCharge: true } },
        },
      },
    },
  })
  if (!so) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  // Authenticated singular route; public signed downloads live in sibling /api/invoices/[id].
  // Serve connector-downloaded PDF if available.
  if (so.invoicePdfPath) {
    // Staff see a document the ledger withdrew (voided on a live order), labelled; no customer reader serves it.
    const pdfBuffer = await loadCurrentInvoicePdf(so.id, { includeWithdrawn: true })
    if (pdfBuffer) {
      const invNum = so.invoiceNumber ?? getSalesOrderReference(so)
      const withdrawn = await currentInvoiceIsWithdrawn(so.id)
      return new NextResponse(new Uint8Array(pdfBuffer), {
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `inline; filename="Invoice-${safeInvoiceFilenamePart(invNum)}${await currentInvoiceFileSuffix(so.id)}${withdrawn ? '-WITHDRAWN' : ''}.pdf"`,
          ...(withdrawn ? { 'X-Invoice-Document-Status': 'withdrawn-by-ledger' } : {}),
        },
      })
    }
  }

  // An invoice IMS makes from the posted entry is that stored document or nothing: never the rendering below.
  if (so.invoiceNumber && await resolveInvoicePdfSource(so.id) === 'IMS') {
    return NextResponse.json({ error: 'The invoice PDF for this order is not ready yet. It is made after the invoice is posted to the accounts; see the activity log if it does not appear.' }, { status: 409 })
  }

  // The invoice rendered here prints SalesOrder.totalForeign (AFTER store credit) as its Total: refused for an order with
  // store credit or one held for review. The stored PDF branch above is the accounting system's own document.
  const creditBlock = storeCreditBlock(so)
  if (creditBlock) {
    return NextResponse.json({ error: storeCreditInvoiceDocumentRefusal(creditBlock) }, { status: 409 })
  }

  const branding = await getBranding()
  const tpl = await db.documentTemplate.findUnique({
    where: { type: 'invoice' },
    select: { headerNote: true, footerNote: true, termsText: true, customFooter: true, showPaymentTerms: true, paymentTermsText: true },
  })
  const identity = invoiceDocumentIdentity(so)
  const invNum = identity.reference
  const { doc } = createPdfDocument({ title: `${identity.title} ${invNum}`, customFooter: tpl?.customFooter })

  const billAddr = so.billingAddress as Record<string, string> | null
  const recipientAddr = billAddr ? [billAddr.line1, billAddr.line2, billAddr.city, billAddr.postcode, formatCountryDisplay(billAddr.country)].filter(Boolean).join('\n') : ''
  const tz = await getDisplayTimeZone()
  const date = formatDateTime(so.invoicedAt ?? so.createdAt, { day: 'numeric', month: 'long', year: 'numeric' }, tz)

  await drawHeader(doc, branding, {
    title: identity.title,
    reference: invNum,
    ...(identity.orderReference ? { secondaryReference: { label: 'Order', value: identity.orderReference } } : {}),
    date,
    recipient: { name: so.customerName ?? 'Customer', address: recipientAddr, email: so.customerEmail },
  })

  if (isFullyPaid(so)) {
    doc.font('Helvetica-Bold').fontSize(10).fillColor('#16a34a').text('PAID', 50, doc.y)
    doc.fillColor('#000')
    doc.y += 8
  }

  // Header note from template
  if (tpl?.headerNote) {
    doc.font('Helvetica').fontSize(8).fillColor('#555').text(tpl.headerNote, 50, doc.y, { width: 495 })
    doc.y += 8
  }

  const currencyRow = await db.currency.findUnique({ where: { code: so.currency } })
  const sym = currencyRow?.symbol ?? (so.currency === 'GBP' ? '£' : so.currency)
  const symPos: 'PREFIX' | 'POSTFIX' = currencyRow?.symbolPosition ?? 'PREFIX'
  const money = (n: number) => formatMoneyDocument(n, sym, symPos)
  const base = await getBaseCurrencyDisplay()
  const baseMoney = (n: number) => formatMoneyDocument(n, base.symbol, base.symbolPosition)
  // Show base-currency equivalents (VAT + total) when the order is in a foreign currency.
  const showBaseEquivalent = so.currency !== base.code
  // ONE basis for every figure on the document (lib/domain/sales/sales-order-money-view.ts), labelled, and reconciling with the stored total.
  const { view, totalsRows } = orderDocumentMoney(so)
  const columns: PdfTableColumn[] = [
    { label: '#', width: 25, align: 'right' },
    { label: 'Description', width: 190, wrap: true },
    { label: 'Qty', width: 40, align: 'right' },
    { label: `Price ${view.basisLabel} (${sym})`, width: 65, align: 'right' },
    { label: 'VAT rate', width: 40, align: 'right' },
    { label: `${view.vatIsAdditional ? 'VAT' : 'incl. VAT'} (${sym})`, width: 55, align: 'right' },
    { label: `Total ${view.basisLabel} (${sym})`, width: 75, align: 'right' },
  ]

  const vatDetail = invoiceLineVatDetail(so.lines)
  const rows = so.lines.map((l, i) => [
    String(i + 1), customerLineText(l) + (l.sku ? ` (${l.sku})` : ''), String(Number(l.qty)),
    Number(l.unitPriceForeign).toFixed(2), vatDetail.rateCells[i], Number(l.taxForeign).toFixed(2), view.lines[i].total.toFixed(2),
  ])

  drawTable(doc, columns, rows, branding)

  // A wrapped description column can leave the table ending near the page bottom;
  // keep the totals block together rather than splitting it across the page break.
  if (doc.y + 90 > 780) doc.addPage()
  // Totals
  drawTotalsRows(doc, totalsRows, money, columns)
  if (vatDetail.reverseChargeNote) doc.font('Helvetica-Bold').fontSize(8).fillColor('#444').text(vatDetail.reverseChargeNote, 50, doc.y + 6, { width: 495 })
  const tableRight = 50 + columns.reduce((s, c) => s + c.width, 0)
  const vW = columns[columns.length - 1].width
  const lW = 80
  const lX = tableRight - vW - lW

  if (showBaseEquivalent) {
    // Total + VAT in the base currency on one line, e.g. "(GBP equivalent £80.73, 20% VAT £13.46)".
    const equivParts = [`${base.code} equivalent ${baseMoney(Number(so.totalBase))}`]
    if (Number(so.taxForeign) > 0) {
      const vatPct = so.taxRatePercent != null ? `${(Number(so.taxRatePercent) * 100).toFixed(0)}% ` : ''
      equivParts.push(`${vatPct}VAT ${baseMoney(Number(so.taxBase))}`)
    }
    doc.font('Helvetica').fontSize(8).fillColor('#888')
      .text(`(${equivParts.join(', ')})`, lX, doc.y + 3, { width: lW + vW, align: 'right' })
  }

  // Footer note from template
  if (tpl?.footerNote) {
    doc.y += 10
    doc.font('Helvetica').fontSize(8).fillColor('#555').text(tpl.footerNote, 50, doc.y, { width: 495 })
  }

  // Terms from template
  if (tpl?.termsText) {
    doc.y += 10
    doc.font('Helvetica-Bold').fontSize(7).fillColor('#888').text('TERMS & CONDITIONS', 50, doc.y)
    doc.font('Helvetica').fontSize(7).fillColor('#888').text(tpl.termsText, 50, doc.y + 2, { width: 495 })
  }

  // Payment terms
  if (tpl?.showPaymentTerms && tpl?.paymentTermsText) {
    doc.y += 8
    doc.font('Helvetica').fontSize(8).fillColor('#555').text(`Payment terms: ${tpl.paymentTermsText}`, 50, doc.y)
  }

  drawFooter(doc, 'Thank you for your business.', branding, { customFooter: tpl?.customFooter, contactEmail: branding.salesEmail })
  const buffer = await pdfToBuffer(doc)
  return new NextResponse(new Uint8Array(buffer), {
    headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="Invoice-${safeInvoiceFilenamePart(invNum)}.pdf"` },
  })
}
