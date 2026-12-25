import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

// Doubles only: no database, no SMTP, no real mail. The drain's builder is called directly and returns the message it WOULD send.
let settingValue: string | null = null
let orderRow: Record<string, unknown> | null = null
const dbDouble = {
  setting: { findUnique: async () => (settingValue === null ? null : { value: settingValue }) },
  purchaseOrder: { findUnique: async () => orderRow },
  documentTemplate: { findUnique: async () => null },
}
mock.module('@/lib/db', { namedExports: { db: dbDouble, prisma: dbDouble } })
// A pdfkit stand-in: every call chains, `y` is a plain number.
function chainableDoc(): unknown {
  const doc: Record<string, unknown> = { y: 0 }
  return new Proxy(doc, { get: (t, k) => (k in t ? t[k as string] : () => proxy), set: (t, k, v) => { t[k as string] = v; return true } }) as unknown
}
const proxy: unknown = chainableDoc()
mock.module('@/lib/pdf', {
  namedExports: {
    getBranding: async () => ({}),
    createPdfDocument: () => ({ doc: chainableDoc() }),
    drawHeader: async () => undefined,
    drawTable: () => undefined,
    drawFooter: () => undefined,
    pdfToBuffer: async () => Buffer.from('%PDF-rfq'),
  },
})
mock.module('@/lib/display-timezone', { namedExports: { getDisplayTimeZone: async () => 'Europe/London' } })
mock.module('@/lib/email-template', { namedExports: { renderEmailHtml: async (_b: unknown, d: { bodyLines: string[] }) => d.bodyLines.join('\n') } })

const rfqRow = (over: Record<string, unknown> = {}) => ({
  reference: 'PO-1', status: 'DRAFT', currency: 'GBP', notes: null, expectedDelivery: null, createdAt: new Date('2026-12-01T00:00:00Z'), lines: [],
  supplier: { name: 'Acme', contactName: null, email: 'sales@acme.test', addressLine1: null, addressLine2: null, city: null, postcode: null, country: null },
  ...over,
})

test('buildRfqEmail refuses while the supplier-email switch is OFF', async () => {
  const { buildRfqEmail } = await import('../../lib/rfq-email.ts')
  const { EmailKindDisabledError } = await import('../../lib/email-kind-disabled.ts')
  settingValue = 'false'
  orderRow = rfqRow()
  await assert.rejects(() => buildRfqEmail('po-1'), (e: unknown) => e instanceof EmailKindDisabledError)
})

test('buildRfqEmail returns the message with the RFQ PDF attached', async () => {
  const { buildRfqEmail } = await import('../../lib/rfq-email.ts')
  settingValue = 'true'
  orderRow = rfqRow()
  const mail = await buildRfqEmail('po-1')
  assert.equal(mail.to, 'sales@acme.test')
  assert.equal(mail.subject, 'Request for Quotation PO-1')
  assert.equal(mail.attachments.length, 1)
  assert.equal(mail.attachments[0].filename, 'RFQ-PO-1.pdf')
  assert.ok(Buffer.isBuffer(mail.attachments[0].content) && mail.attachments[0].content.length > 0)
})

test('buildRfqEmail refuses an order past the quotation stage, or with no supplier address', async () => {
  const { buildRfqEmail } = await import('../../lib/rfq-email.ts')
  settingValue = 'true'
  orderRow = rfqRow({ status: 'PO_SENT' })
  await assert.rejects(() => buildRfqEmail('po-1'), /quotation stage/)
  orderRow = rfqRow({ supplier: { ...(rfqRow().supplier as object), email: ' ' } })
  await assert.rejects(() => buildRfqEmail('po-1'), /No supplier email/)
})

test('the drain routes kind RFQ on a PurchaseOrder reference to the RFQ builder', async () => {
  const { prepareQueuedEmail } = await import('../../lib/order-email.ts')
  settingValue = 'true'
  orderRow = rfqRow()
  const mail = await prepareQueuedEmail('RFQ', 'PurchaseOrder', 'po-1')
  assert.equal(mail?.attachments?.[0]?.filename, 'RFQ-PO-1.pdf')
})
