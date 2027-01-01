import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test, { mock } from 'node:test'

import { storeCreditInvoiceDocumentRefusal } from '@/lib/domain/accounting/store-credit-invoice-refusal'

/**
 * Store credit must never reach a CUSTOMER-FACING INVOICE total.
 *
 * The local invoice renderers print `SalesOrder.totalForeign` (what WooCommerce charged AFTER the credit) as the
 * invoice Total. An invoice for a credit order would therefore go to the customer reduced by the credit. So the
 * invoice documents (invoice email in either flavour, queued or manual, and the on-the-fly invoice download) are
 * REFUSED for an order with credit or held for review, and the order documents that show a total (order
 * confirmation, sales-order PDF) show the credit as its own line so their figures add up.
 *
 * This census lists EVERY place that renders or sends a customer document, found by scanning the tree, and fails
 * when a new one appears that nobody classified.
 */

function grepFiles(pattern: string): string[] {
  try {
    return execFileSync('grep', ['-rlE', pattern, 'app', 'lib', '--include=*.ts', '--include=*.tsx'], { encoding: 'utf8' })
      .split('\n').filter(Boolean).sort()
  } catch { return [] }
}
const read = (f: string) => readFileSync(f, 'utf8')
function precondition(name: string, facts: Record<string, unknown>): void {
  // eslint-disable-next-line no-console
  console.log(`PRECONDITION ${name}: ${JSON.stringify(facts)}`)
}

type Verdict = { guarded: string | null; exempt: string | null }
const GUARDED = (needle: string): Verdict => ({ guarded: needle, exempt: null })
const EXEMPT = (reason: string): Verdict => ({ guarded: null, exempt: reason })

test('CENSUS 1: every file that RENDERS a PDF document is classified', () => {
  const table: Record<string, Verdict> = {
    'lib/order-email.ts': GUARDED('assertNoStoreCreditInvoiceDocument(so)'),
    'app/api/invoice/[id]/route.ts': GUARDED('storeCreditInvoiceDocumentRefusal(creditBlock)'),
    'lib/sales-order-pdf.ts': GUARDED('orderDocumentMoney(so)'), // the ONE sales order / quote renderer (the download route, the order confirmation attachment and the quote email all call it)
    'lib/pdf.ts': EXEMPT('the createPdfDocument definition; renders nothing itself'),
    'lib/domain/customer-documents/render.ts': EXEMPT('draws a document from figures it is given; reads no order and nothing calls it yet (the wiring must apply the refusal)'),
    'app/api/packing-slip/[id]/route.ts': EXEMPT('packing slip: lines and quantities, no money totals'),
    'app/api/packing-slips/route.ts': EXEMPT('batch packing slips (several orders in one PDF, same renderer): lines and quantities, no money totals'),
    'app/api/preview/document/route.ts': EXEMPT('template preview with sample data, not an order'),
    'app/api/manufacturing-order/[id]/route.ts': EXEMPT('manufacturing order: no customer, no sales order'),
    'app/api/credit-note/[id]/route.ts': EXEMPT('credit note for a recorded refund: prints the refund lines and its credit, not an order total'),
    'lib/purchase-rfq-pdf.ts': EXEMPT('request for quotation to a supplier (shared by the route and the email): no sales order'),
    'lib/purchase-order-pdf.ts': EXEMPT('purchase order to a supplier (shared by the route, the email and the preview): no customer, no sales order'),
    'lib/purchasing/supplier-returns-note.ts': EXEMPT('returns note to a supplier: SKUs and quantities, no prices, no customer, no sales order'),
  }
  const found = grepFiles('createPdfDocument\\(|new PDFDocument\\(')
  const guarded = Object.values(table).filter((v) => v.guarded).length
  precondition('pdf renderers', { found: found.length, guarded, exempt: found.length - guarded })
  assert.ok(found.length >= 6, 'precondition: the scan found the renderers')
  assert.deepEqual(found, Object.keys(table).sort(), 'an unclassified document renderer (or a classified one is gone)')
  for (const [file, v] of Object.entries(table)) {
    if (v.guarded) assert.ok(read(file).includes(v.guarded), `${file} must carry ${v.guarded}`)
    else assert.ok(v.exempt!.length > 15, `${file} needs a real reason`)
  }
})

test('CENSUS 2: every place a STORED invoice PDF is served is the accounting system\'s own document (exempt), and every email kind is classified', () => {
  const loaders = grepFiles('(loadInvoicePdf|loadCurrentInvoicePdf)\\(')
  precondition('stored PDF servers', { files: loaders })
  assert.deepEqual(loaders, [
    'app/api/invoice/[id]/route.ts', 'app/api/invoices/[id]/route.ts', 'app/api/shopping/[connector]/invoice-pdf/route.ts',
    // The two publish-side files only PROBE whether the customer could be served the document (the reader is asked, the bytes are
    // discarded) before telling the storefront to show the download button; they serve nothing.
    'lib/connectors/woocommerce/sync/invoice-document-jobs.ts', 'lib/connectors/woocommerce/sync/invoice-document.ts',
    'lib/domain/invoice-documents/current-document.ts', 'lib/invoice-pdf.ts', 'lib/order-email.ts',
  ].sort(), 'a new place serves a stored invoice PDF: classify it')
  // A stored CREDIT NOTE states one refund's credit, never an order total, so the store-credit rule for invoices does not apply to the
  // ledger's own document. One IMS MAKES ITSELF is not the ledger's, and is kept from a credit or review order twice over: none is
  // rendered for such an order (ims/prepare.ts refuses before anything is drawn), and a stored one is withheld by the one reader as soon
  // as the order's store credit or its assessment changes (both are in the fingerprint the reader compares). Proved against a database in
  // tests/db/ims-credit-note-document.test.ts. It is read by the customer credit note route, attached to the refund e-mail
  // (lib/order-email.ts) and shown to staff (app/api/credit-note/[id]), all through that reader and only for a paid refund.
  const creditNoteReaders = grepFiles('(loadCurrentCreditNotePdf|loadCreditNotePdf)\\(')
  precondition('stored credit note servers', { files: creditNoteReaders })
  assert.deepEqual(creditNoteReaders, ['app/api/credit-note/[id]/route.ts', 'app/api/shopping/[connector]/credit-note-pdf/route.ts', 'lib/domain/invoice-documents/current-document.ts', 'lib/order-email.ts'].sort(), 'a new place serves a stored credit note PDF: classify it')
  const prepare = read('lib/domain/invoice-documents/ims/prepare.ts')
  const refusal = prepare.indexOf('if (storeCreditBlock(order)) return')
  assert.ok(refusal > 0 && refusal < prepare.indexOf('renderCustomerDocumentPdf(input'), 'IMS renders no document for a credit or review order')
  assert.ok(read('lib/domain/invoice-documents/current-document.ts').includes("if (await orderChangedSince(orderId, current, refund.creditNoteNumber ?? ''))"), 'the reader withholds a note once the order has moved on')
  const fingerprint = read('lib/domain/invoice-documents/order-fingerprint.ts')
  assert.ok(fingerprint.includes('String(order.storeCreditForeign)') && fingerprint.includes('order.storeCreditAssessment ?? null'), 'store credit is part of what a stored document is judged against')
  // Stored PDFs are written only by the Xero INVOICE_PDF follow-up (saveInvoicePdf), which never runs for a credit order.
  assert.ok(read('lib/connectors/xero/sync-processor.ts').includes('saveInvoicePdf'))

  const kinds = new Map<string, Verdict>([
    ['SALES_ORDER_CONFIRMATION', EXEMPT('order confirmation: shows the credit as its own line, so it adds up (census 1)')],
    ['INVOICE', GUARDED('getInvoiceQueueData(orderId)')],
    ['ACCOUNTING_INVOICE', GUARDED('getAccountingInvoiceQueueData(orderId)')],
    ['SALES_QUOTE', EXEMPT('quotation (a draft with a flag): an offer, not an invoice; the sales order renderer shows any credit as its own line (census 1), and the email only goes while the quote switch is on')],
  ])
  const queued = [...new Set(
    [...read('app/actions/email.ts').matchAll(/kind: '([A-Z_]+)'/g), ...read('app/actions/sales-quotes.ts').matchAll(/kind: '([A-Z_]+)'/g), ...read('lib/accounting-email.ts').matchAll(/kind: '([A-Z_]+)'/g)].map((m) => m[1]),
  )].sort()
  precondition('queued email kinds', { queued, dispatch: 'SHIPMENT_DISPATCHED (lib/dispatch-email.ts)' })
  assert.deepEqual(queued, [...kinds.keys()].sort())
  const prepared = [...read('lib/order-email.ts').matchAll(/kind === '([A-Z_]+)'/g)].map((m) => m[1]).sort()
  assert.deepEqual(prepared, ['ACCOUNTING_INVOICE', 'INVOICE', 'SALES_ORDER_CONFIRMATION', 'SALES_QUOTE', 'SHIPMENT_DISPATCHED'], 'a new outbox kind is prepared: classify it')
  assert.ok(read('lib/order-email.ts').slice(read('lib/order-email.ts').indexOf('async function buildDispatchEmail')).includes('itemLines'), 'the dispatch email lists items and tracking only')
  assert.doesNotMatch(read('lib/order-email.ts').slice(read('lib/order-email.ts').indexOf('async function buildDispatchEmail'), read('lib/order-email.ts').indexOf('export async function getSalesOrderConfirmationQueueData')), /totalForeign/, 'SHIPMENT_DISPATCHED shows no total')
  const email = read('app/actions/email.ts')
  const sendInvoice = email.slice(email.indexOf('export async function sendInvoiceEmail'))
  assert.ok(sendInvoice.indexOf('getInvoiceQueueData(orderId)') > 0 && sendInvoice.indexOf('getInvoiceQueueData(orderId)') < sendInvoice.indexOf('queueEmail('), 'the manual invoice send consults the guarded data function BEFORE it queues')
  const acct = read('lib/accounting-email.ts')
  assert.ok(acct.indexOf('getAccountingInvoiceQueueData(orderId)') < acct.indexOf('queueEmail('))
})

test('the on-the-fly invoice download refuses AFTER the stored accounting PDF branch and BEFORE it renders', () => {
  const route = read('app/api/invoice/[id]/route.ts')
  const stored = route.indexOf('if (so.invoicePdfPath)')
  const refuse = route.indexOf('storeCreditBlock(so)')
  const render = route.indexOf('createPdfDocument(')
  precondition('invoice route order', { stored, refuse, render })
  assert.ok(stored > 0 && refuse > stored && render > refuse)
  assert.match(route, /if \(creditBlock\) \{\s*return NextResponse\.json\(\{ error: storeCreditInvoiceDocumentRefusal\(creditBlock\) \}, \{ status: 409 \}\)/, 'the refusal is unconditional on the block and returns 409')
})

test('the order documents show the credit beside the Total, so their figures add up', () => {
  // Every order document (the two routes and both email attachments) prints its totals through ONE helper (lib/pdf-order-money.ts), which hands
  // the order's credit to the shared totals block.
  const helper = read('lib/pdf-order-money.ts')
  assert.ok(helper.includes('storeCreditForeign: n(so.storeCreditForeign)'), 'the shared helper hands the order credit to the view')
  assert.ok(helper.includes('documentTotalsRows(view'), 'the shared helper prints the shared totals block')
  for (const file of ['lib/order-email.ts', 'lib/sales-order-pdf.ts', 'app/api/invoice/[id]/route.ts']) {
    const src = read(file)
    assert.ok(src.includes('orderDocumentMoney(so)') && src.includes('drawTotalsRows('), `${file} prints the shared totals block`)
  }
  const block = read('lib/domain/sales/sales-order-money-view.ts')
  const row = block.indexOf("label: 'Store credit'")
  const total = block.indexOf("label: 'Total'", row)
  precondition('credit row totals block', { row, total })
  assert.ok(row > 0 && total > row, 'a Store credit row precedes the Total row')
  assert.match(block, /if \(view\.storeCredit > 0\) rows\.push\(\{ label: 'Store credit'/, 'the row is drawn whenever the order has credit')
})

// ---------------------------------------------------------------------------------------------------
// Behaviour: the guarded data functions and the outbox preparation step.
// ---------------------------------------------------------------------------------------------------

const state: { row: Record<string, unknown> | null } = { row: null }
mock.module('@/lib/db', { namedExports: { db: { salesOrder: { findUnique: async () => state.row } } } })

const base = { id: 'o1', invoiceNumber: 'INV-1', customerEmail: 'a@b.c', invoicePdfPath: '/x.pdf', orderNumber: 'SO-1', externalOrderNumber: '1' }

test('queue data and the outbox PREPARATION refuse a credit / review / unassessed-credit / unreadable order, with the single-sourced text', async () => {
  const { getInvoiceQueueData, getAccountingInvoiceQueueData, prepareQueuedEmail } = await import('@/lib/order-email')
  const cases: Array<[string, Record<string, unknown>, boolean]> = [
    ['credit', { storeCreditForeign: '12.0000', storeCreditAssessment: 'ASSESSED' }, true],
    ['review, credit 0', { storeCreditForeign: '0.0000', storeCreditAssessment: 'REVIEW_REQUIRED' }, true],
    ['credit, not assessed', { storeCreditForeign: '12.0000', storeCreditAssessment: null }, true],
    ['unreadable credit', { storeCreditForeign: 'garbage', storeCreditAssessment: 'ASSESSED' }, true],
    ['no credit (control)', { storeCreditForeign: '0.0000', storeCreditAssessment: 'ASSESSED' }, false],
  ]
  const rows: string[] = []
  for (const [name, over, refused] of cases) {
    state.row = { ...base, ...over }
    for (const [label, fn] of [['getInvoiceQueueData', () => getInvoiceQueueData('o1')], ['getAccountingInvoiceQueueData', () => getAccountingInvoiceQueueData('o1')]] as const) {
      let error: string | null = null
      try { await fn() } catch (e) { error = (e as Error).message }
      rows.push(`${name} / ${label}: ${error ? 'refused' : 'ok'}`)
      assert.equal(error !== null, refused, `${name} / ${label}`)
      if (refused) assert.match(error!, /^NOTHING WAS GENERATED OR SENT\./)
    }
    for (const kind of ['INVOICE', 'ACCOUNTING_INVOICE']) {
      if (!refused) continue
      // Prepared at SEND time: a row queued before the order was held, or retried later, is refused as well.
      await assert.rejects(() => prepareQueuedEmail(kind, 'SalesOrder', 'o1'), /^Error: NOTHING WAS GENERATED OR SENT\./, `${name} / outbox ${kind}`)
    }
  }
  // eslint-disable-next-line no-console
  console.log(`PRECONDITION customer document matrix:\n  ${rows.join('\n  ')}`)
  assert.ok(storeCreditInvoiceDocumentRefusal('CREDIT').includes('order confirmation is unaffected'))
  assert.match(storeCreditInvoiceDocumentRefusal('REVIEW'), /held for store-credit review/)
})
