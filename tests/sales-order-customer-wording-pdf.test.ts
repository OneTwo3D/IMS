import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

// The renderer is real; pdfkit is replaced by a recorder so the TEXT the document prints can be asserted (the real fonts encode glyph ids, not characters).
const printed: string[] = []
let headerTitle = ''
let template: Record<string, unknown> | null = null
const templateTypesAsked: string[] = []
const fakeDoc: Record<string, unknown> = {
  y: 100,
  currentLineHeight() { return 10 },
  font() { return fakeDoc }, fontSize() { return fakeDoc }, fillColor() { return fakeDoc },
  text(t: string) { printed.push(t); return fakeDoc },
}
mock.module('@/lib/db', {
  namedExports: {
    db: {
      currency: { findUnique: async () => null },
      organisation: { findFirst: async () => ({ timezone: 'Europe/London' }) },
      documentTemplate: { findUnique: async ({ where }: { where: { type: string } }) => { templateTypesAsked.push(where.type); return template } },
    },
  },
})

// Everything pdfkit-bound is replaced; the pure helpers the money block imports from the same module stay real. (Registered lazily: no top-level await in this CommonJS build.)
let pdfMocked = false
async function mockPdf() {
  if (pdfMocked) return
  const realPdf = await import('../lib/pdf.ts')
  mock.module('@/lib/pdf', {
    namedExports: {
      ...realPdf,
      createPdfDocument: () => ({ doc: fakeDoc, pageWidth: 495 }),
      drawHeader: async (_d: unknown, _b: unknown, o: { title: string }) => { headerTitle = o.title.toUpperCase() },
      drawTable: (_d: unknown, _c: unknown, rows: string[][]) => { printed.push(...rows.map((row) => row.join('|'))) },
      drawFooter: (_d: unknown, text: string) => { printed.push(`FOOTER:${text}`) },
      pdfToBuffer: async () => Buffer.from('%PDF-fake'),
    },
  })
  pdfMocked = true
}
const BRANDING = { companyName: 'Acme', legalName: 'Acme Ltd', vatNumber: '', companyNumber: '', address: '', phone: '', email: '', website: '', salesEmail: 'sales@acme.test', purchasesEmail: '', supportEmail: '', logoUrl: null, documentLogoUrl: null, primaryColor: '#000000', accentColor: '#111111' }
const ORDER = {
  id: 'so-1', orderNumber: 'SO-Q-1', storeCreditForeign: 0, storeCreditAssessment: null, externalOrderNumber: null, customerName: 'Buyer', customerEmail: 'b@example.test', currency: 'GBP', pricesIncludeVat: false, shoppingLinks: [],
  billingAddress: null, shippingAddress: null, subtotalForeign: 100, shippingForeign: 0, shippingService: null, taxForeign: 20, taxRateName: 'VAT', taxRatePercent: 0.2, totalForeign: 120, totalBase: 120,
  taxBase: 20, discountAmount: 0, invoiceNumber: null, invoicedAt: null, paidAt: null, expectedDelivery: null, notes: null, createdAt: new Date('2026-11-18T10:00:00.000Z'),
  quoteValidUntil: new Date('2026-12-31T00:00:00.000Z'),
  lines: [{ description: 'Widget', customerDescription: 'Bauteil', sku: 'W-1', wclcFeeKind: null, qty: 2, unitPriceForeign: 50, discountAmount: 0, totalForeign: 100, taxForeign: 20, taxRate: { rate: 0.2 } }],
}
function reset(tpl: Record<string, unknown> | null) { printed.length = 0; headerTitle = ''; template = tpl; templateTypesAsked.length = 0 }

test('the order document and the quote print the customer\'s own wording of a line, not the staff text', async () => {
  await mockPdf()
  const { renderSalesOrderPdf } = await import('../lib/sales-order-pdf.ts')
  for (const variant of ['order', 'quote'] as const) {
    reset(null)
    await renderSalesOrderPdf(ORDER, BRANDING, { variant })
    assert.ok(printed.some((t) => t.includes('Bauteil')), `${variant}: ${JSON.stringify(printed)}`)
    assert.ok(!printed.some((t) => t.includes('Widget')), variant)
  }
})
