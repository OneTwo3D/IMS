import { db } from '@/lib/db'
import { createPdfDocument, drawFooter, drawHeader, drawTable, getBranding, pdfToBuffer, tablePageBottom, type PdfTableColumn } from '@/lib/pdf'
import { formatCountryDisplay } from '@/lib/countries'
import { getDisplayTimeZone } from '@/lib/display-timezone'
import { supplierReturnAsks, supplierReturnWording } from '@/lib/domain/purchasing/supplier-return-list'
import { formatDateTime } from '@/lib/format-datetime'

/**
 * THE RETURNS NOTE: one paper for one supplier, to put in the parcel. It goes to the supplier, so no price, cost or rate is
 * read at all.
 */

export type ReturnsNoteData = {
  supplier: { id: string; name: string; contactName: string | null; address: string }
  returns: Array<{
    reference: string
    poReference: string
    returnedAt: Date
    outcome: 'CREDIT' | 'REPLACEMENT' | null
    reason: string | null
    notes: string | null
    carrier: string | null
    trackingNumber: string | null
    lines: Array<{ sku: string; supplierSku: string; description: string; qty: number; asked?: string | null }>
    /** What is asked, in words. Without it the outcome says it. */
    asked?: string | null
  }>
}

export async function loadReturnsNote(ids: string[]): Promise<{ ok: true; data: ReturnsNoteData } | { ok: false; status: number; error: string }> {
  const rows = await db.purchaseReturn.findMany({
    where: { id: { in: ids } },
    select: {
      id: true, reference: true, returnedAt: true, outcome: true, reason: true, notes: true, carrier: true, trackingNumber: true,
      po: {
        select: {
          reference: true,
          supplier: { select: { id: true, name: true, contactName: true, addressLine1: true, addressLine2: true, city: true, county: true, postcode: true, country: true } },
        },
      },
      lines: {
        select: {
          qtyReturned: true, poLine: { select: { productId: true, description: true, product: { select: { sku: true, name: true } } } },
          replacementValues: { select: { qtyCancelled: true, qtyReplaced: true } },
        },
        orderBy: { id: 'asc' },
      },
    },
    orderBy: [{ returnedAt: 'asc' }, { id: 'asc' }],
  })
  if (rows.length !== ids.length) return { ok: false, status: 404, error: 'Return not found' }
  if (new Set(rows.map((row) => row.po.supplier.id)).size > 1) return { ok: false, status: 400, error: 'A returns note covers one supplier only' }
  const supplier = rows[0]!.po.supplier
  const productIds = [...new Set(rows.flatMap((row) => row.lines.map((line) => line.poLine.productId)))]
  const supplierSkus = new Map(
    (await db.supplierProduct.findMany({ where: { supplierId: supplier.id, productId: { in: productIds } }, select: { productId: true, supplierSku: true } }))
      .map((row) => [row.productId, row.supplierSku ?? '']),
  )
  return {
    ok: true,
    data: {
      supplier: {
        id: supplier.id,
        name: supplier.name,
        contactName: supplier.contactName,
        address: [supplier.addressLine1, supplier.addressLine2, supplier.city, supplier.county, supplier.postcode, formatCountryDisplay(supplier.country)].filter(Boolean).join('\n'),
      },
      returns: rows.map((row) => {
        const wording = supplierReturnWording(row)
        return {
        asked: wording.asked,
        reference: row.reference ?? row.id,
        poReference: row.po.reference,
        returnedAt: row.returnedAt,
        outcome: supplierReturnAsks(row),
        reason: row.reason,
        notes: row.notes,
        carrier: row.carrier,
        trackingNumber: row.trackingNumber,
        lines: row.lines.map((line, index) => ({
          asked: wording.lines[index] ?? null,
          sku: line.poLine.product.sku,
          supplierSku: supplierSkus.get(line.poLine.productId) ?? '',
          description: line.poLine.description || line.poLine.product.name,
          qty: Number(line.qtyReturned),
        })),
        }
      }),
    },
  }
}

const COLUMNS: PdfTableColumn[] = [
  { label: 'Our SKU', width: 110 },
  { label: 'Your SKU', width: 100 },
  { label: 'Description', width: 235, wrap: true },
  { label: 'Qty', width: 50, align: 'right' },
]

export async function renderReturnsNote(data: ReturnsNoteData): Promise<Buffer> {
  const [branding, tz] = await Promise.all([getBranding(), getDisplayTimeZone()])
  const day = (date: Date) => formatDateTime(date, { day: 'numeric', month: 'long', year: 'numeric' }, tz)
  const { doc, pageWidth } = createPdfDocument({ title: `Returns note - ${data.supplier.name}` })
  await drawHeader(doc, branding, {
    title: 'Returns Note',
    reference: data.returns.length === 1 ? data.returns[0]!.reference : `${data.returns.length} returns`,
    date: day(new Date()),
    recipient: { name: data.supplier.name, contact: data.supplier.contactName, address: data.supplier.address },
  })

  for (const item of data.returns) {
    const heading = `Purchase order ${item.poReference} - return ${item.reference} (${day(item.returnedAt)})`
    const tracking = [item.carrier, item.trackingNumber].filter(Boolean).join(' ')
    const asked = item.asked ?? (item.outcome === 'REPLACEMENT' ? 'Replacement requested' : item.outcome === 'CREDIT' ? 'Credit requested' : null)
    const details = [asked, item.reason && `Reason: ${item.reason}`, item.notes && `Note: ${item.notes}`, tracking && `Tracking: ${tracking}`]
      .filter((text): text is string => Boolean(text))
    // Keep a return together with its heading: when it does not fit on the rest of the page, it starts on a new one.
    let height = 6 + 22 + item.lines.length * 20
    height += doc.font('Helvetica-Bold').fontSize(10).heightOfString(heading, { width: pageWidth })
    doc.font('Helvetica').fontSize(9)
    for (const text of details) height += doc.heightOfString(text, { width: pageWidth })
    if (doc.y > 60 && doc.y + height > tablePageBottom(doc)) doc.addPage()

    doc.font('Helvetica-Bold').fontSize(10).fillColor('#333').text(heading, 50, doc.y, { width: pageWidth })
    doc.font('Helvetica').fontSize(9)
    for (const text of details) doc.text(text, 50, doc.y, { width: pageWidth })
    doc.y += 6
    drawTable(doc, COLUMNS, item.lines.map((line) => [line.sku, line.supplierSku, line.asked ? `${line.description} (${line.asked})` : line.description, String(line.qty)]), branding, { startHere: true })
    doc.y += 10
  }

  drawFooter(doc, '', branding, { contactEmail: branding.purchasesEmail })
  return pdfToBuffer(doc)
}
