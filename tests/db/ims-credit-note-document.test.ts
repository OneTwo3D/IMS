import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { mock } from 'node:test'
import { inflateSync } from 'node:zlib'
import { config } from 'dotenv'

import { Prisma } from '../../app/generated/prisma/client'
import type { PostedLedgerDocument } from '../../lib/domain/invoice-documents/ims/ledger-document'

/**
 * THE CREDIT NOTE PDF IMS MAKES ITSELF, AGAINST A REAL DATABASE (committing, with its own cleanup). Only the ledger and the staff session are
 * doubled: nothing contacts the ledger and nothing is mailed. GATED on RUN_DB_RETENTION_TESTS with the REQUIRE_DB_RETENTION_TESTS tripwire.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/ims-credit-note-document.test.ts would have been skipped. Fix the invocation (npm run test:db).')
}

if (!skip) mock.module('@/lib/auth/server', { namedExports: { requireApiAuth: async () => ({ user: { id: 'staff', role: 'ADMIN' } }) } })

const DAY = 86_400_000

async function setup() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  process.env.INVOICE_PDF_STORAGE_DIR = mkdtempSync(path.join(os.tmpdir(), 'imscn-'))
  const { db } = await import('../../lib/db')
  const service = await import('../../lib/domain/invoice-documents/fetch-service')
  const current = await import('../../lib/domain/invoice-documents/current-document')
  const source = await import('../../lib/domain/invoice-documents/ims/source')
  const after = await import('../../lib/domain/invoice-documents/ims/after-posting')
  const sweep = await import('../../lib/domain/invoice-documents/sweep')
  return { db, service, current, source, after, sweep }
}
type Setup = Awaited<ReturnType<typeof setup>>
type Deps = import('../../lib/domain/invoice-documents/fetch-service').InvoiceDocumentDeps

async function withSettings(db: Setup['db'], values: Record<string, string>, keys: string[], run: () => Promise<void>) {
  const saved = await db.setting.findMany({ where: { key: { in: keys } } })
  try {
    await db.setting.deleteMany({ where: { key: { in: keys } } })
    if (Object.keys(values).length > 0) await db.setting.createMany({ data: Object.entries(values).map(([key, value]) => ({ key, value })) })
    await run()
  } finally {
    await db.setting.deleteMany({ where: { key: { in: keys } } })
    for (const row of saved) await db.setting.create({ data: { key: row.key, value: row.value } })
  }
}
const withSwitch = (db: Setup['db'], startedAt: Date | null, run: () => Promise<void>) => withSettings(
  db,
  startedAt ? { ims_credit_note_pdf_enabled: 'true', ims_credit_note_pdf_started_at: startedAt.toISOString() } : {},
  ['ims_credit_note_pdf_enabled', 'ims_credit_note_pdf_started_at'],
  run,
)
const on = () => new Date(Date.now() - DAY)

/** An order with its invoice number and one refund of half its goods, its credit note posted just now unless `posted` is false. */
async function seed(db: Setup['db'], over: { posted?: boolean; payload?: Record<string, unknown>; reason?: string | null } = {}) {
  const suffix = randomUUID().slice(0, 8)
  const ledgerId = randomUUID()
  const number = `CN-${suffix}`
  const posted = over.posted ?? true
  const money = (value: string) => new Prisma.Decimal(value)
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `IMSCN-${suffix}`, invoiceNumber: `INV-${suffix}`, customerName: 'Example Buyer', customerEmail: 'buyer@example.test', status: 'SHIPPED',
      billingAddress: { line1: '1 Example Road', city: 'Exampleton', postcode: 'EX1 1EX', country: 'GB' }, language: 'de',
      currency: 'GBP', fxRateToBase: money('1'), subtotalForeign: money('100'), taxForeign: money('20'), totalForeign: money('120'),
      subtotalBase: money('100'), taxBase: money('20'), totalBase: money('120'),
      lines: { create: [{ sku: 'W-1', description: 'Widget', customerDescription: 'Ein Widget', qty: money('2'), unitPriceForeign: money('50'), unitPriceBase: money('50'), totalForeign: money('100'), totalBase: money('100'), taxForeign: money('20') }] },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  const refund = await db.salesOrderRefund.create({
    data: {
      orderId: order.id, creditNoteNumber: number, totalForeign: money('50'), totalBase: money('50'), totalsBasis: 'NET',
      reason: over.reason ?? null, ...(posted ? { accountingCreditNoteId: ledgerId, accountingCreditNoteConnector: 'xero' } : {}),
      lines: { create: [{ salesOrderLineId: order.lines[0]!.id, description: 'Widget', qty: money('1'), unitPriceForeign: money('50'), unitPriceBase: money('50'), totalForeign: money('50'), totalBase: money('50') }] },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  await db.accountingSyncLog.create({
    data: {
      connector: 'xero', type: 'CREDIT_NOTE', referenceType: 'SalesOrderRefund', referenceId: refund.id,
      ...(posted ? { status: 'SYNCED', externalTransactionId: ledgerId, syncedAt: new Date() } : { status: 'FAILED' }),
      payload: { creditNoteNumber: number, lineAmountsIncludeTax: false, lines: [{ refundLineId: refund.lines[0]!.id, description: 'Widget', quantity: 1, unitAmount: 50, taxType: 'OUTPUT2', taxRatePosted: 0.2, accountCode: '200' }], ...over.payload },
    },
  })
  return { orderId: order.id, refundId: refund.id, ledgerId, number }
}
type Seeded = Awaited<ReturnType<typeof seed>>

function entry(seeded: Seeded, over: Partial<PostedLedgerDocument> = {}): PostedLedgerDocument {
  return {
    id: seeded.ledgerId, number: seeded.number, status: 'AUTHORISED', date: '2027-01-06', dueDate: null, currency: 'GBP', currencyRate: '1',
    amountsInclusive: false, subTotal: '50', totalTax: '10', total: '60', amountDue: null, reference: null, contactName: 'Example Buyer',
    lines: [{ description: 'Widget', quantity: '1', lineAmount: '50', taxAmount: '10', taxType: 'OUTPUT2', accountCode: '200', itemCode: '' }],
    ...over,
  }
}

/** The ledger's PDF must never be asked for: a download fails the test. */
function imsDeps(read: () => PostedLedgerDocument): Deps {
  const never = async (): Promise<never> => { throw new Error('the ledger PDF route must not be used for an IMS credit note') }
  return {
    lookupInvoiceClaims: never,
    lookupCreditNoteClaims: async () => ({ ok: true, claims: [] }),
    downloadPdf: never,
    now: () => new Date(),
    readPostedCreditNote: async () => ({ ok: true, document: read() }),
    readLedgerTaxRates: async () => ({ ok: true, rates: new Map([['OUTPUT2', '0.2']]) }),
  }
}

async function cleanup(db: Setup['db'], seeded: Seeded) {
  await db.accountingSyncLog.deleteMany({ where: { referenceId: seeded.refundId } })
  await db.salesOrderInvoiceDocument.deleteMany({ where: { orderId: seeded.orderId } })
  await db.invoiceDocumentFetchState.deleteMany({ where: { orderId: seeded.orderId } })
  await db.emailOutbox.deleteMany({ where: { referenceId: seeded.orderId } })
  await db.salesOrderRefundLine.deleteMany({ where: { refundId: seeded.refundId } })
  await db.salesOrderRefund.deleteMany({ where: { orderId: seeded.orderId } })
  await db.salesOrderLine.deleteMany({ where: { orderId: seeded.orderId } })
  await db.salesOrder.delete({ where: { id: seeded.orderId } })
}

const versions = (db: Setup['db'], orderId: string) => db.salesOrderInvoiceDocument.findMany({ where: { orderId }, orderBy: { version: 'asc' } })
const ensure = (s: Setup, seeded: Seeded, deps: Deps) => s.service.ensureInvoiceDocument({ orderId: seeded.orderId, kind: 'CREDIT_NOTE', refundId: seeded.refundId, ignoreBackoff: true }, deps)
const candidate = async (s: Setup, seeded: Seeded) => (await s.sweep.selectInvoiceDocumentCandidates(new Date('2999-01-01'), new Date(Date.now() + 40 * DAY), 200, false))
  .some((c) => c.refundId === seeded.refundId)

/** The staff route's PDF: its title, and what is drawn on its pages. */
async function staffPdf(refundId: string) {
  const { GET } = await import('../../app/api/credit-note/[id]/route')
  const response = await GET(new Request('http://localhost/api/credit-note/x'), { params: Promise.resolve({ id: refundId }) })
  assert.equal(response.status, 200)
  const bytes = Buffer.from(await response.arrayBuffer())
  const raw = bytes.toString('latin1')
  let drawn = ''
  for (const match of raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    try { drawn += inflateSync(Buffer.from(match[1]!, 'latin1')).toString('latin1') } catch { /* an uncompressed stream (the logo) */ }
  }
  return { bytes, draft: raw.includes('Draft Credit Note'), drawn }
}

test('a posted credit note is rendered from the entry in the order language, versioned, and withdrawn when voided', { skip }, async () => {
  const s = await setup()
  const seeded = await seed(s.db)
  try {
    await withSwitch(s.db, on(), async () => {
      await s.after.makeImsCreditNoteAfterPosting(seeded.refundId, async () => imsDeps(() => entry(seeded)))
      const [row] = await versions(s.db, seeded.orderId)
      assert.deepEqual([row.source, row.kind, row.refundId, row.version, row.language, row.documentNumber], ['IMS', 'CREDIT_NOTE', seeded.refundId, 1, 'de', seeded.number])
      const bytes = await s.current.loadCurrentCreditNotePdf(seeded.orderId, seeded.refundId)
      assert.equal(bytes?.subarray(0, 5).toString(), '%PDF-')
      assert.deepEqual((await staffPdf(seeded.refundId)).bytes, bytes, 'staff get the stored document')

      // Rechecked although the ledger-PDF setting for credit notes is off.
      assert.equal(await candidate(s, seeded), true)
      await s.db.salesOrder.update({ where: { id: seeded.orderId }, data: { language: 'fr' } })
      assert.equal(await s.current.loadCurrentCreditNotePdf(seeded.orderId, seeded.refundId), null)
      assert.equal((await ensure(s, seeded, imsDeps(() => entry(seeded)))).status, 'stored')
      assert.equal(await s.current.currentCreditNoteFileSuffix(seeded.refundId), '-v2')

      await ensure(s, seeded, imsDeps(() => entry(seeded, { status: 'VOIDED' })))
      assert.equal(await s.current.loadCurrentCreditNotePdf(seeded.orderId, seeded.refundId), null)
    })
  } finally {
    await cleanup(s.db, seeded)
  }
})

test('the credit note of the whole order is made as a part one is', { skip }, async () => {
  const s = await setup()
  const seeded = await seed(s.db, { payload: {} })
  try {
    await s.db.salesOrderRefund.update({ where: { id: seeded.refundId }, data: { totalForeign: new Prisma.Decimal('100'), totalBase: new Prisma.Decimal('100') } })
    const log = await s.db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: seeded.refundId } })
    const payload = log.payload as { lines: Array<Record<string, unknown>> }
    await s.db.accountingSyncLog.update({ where: { id: log.id }, data: { payload: { ...payload, lines: [{ ...payload.lines[0], quantity: 2 }] } as Prisma.InputJsonValue } })
    await withSwitch(s.db, on(), async () => {
      const full = entry(seeded, { subTotal: '100', totalTax: '20', total: '120', lines: [{ ...entry(seeded).lines[0]!, quantity: '2', lineAmount: '100', taxAmount: '20' }] })
      const outcome = await ensure(s, seeded, imsDeps(() => full))
      assert.equal(outcome.status, 'stored', JSON.stringify(outcome))
    })
  } finally {
    await cleanup(s.db, seeded)
  }
})

test('a later attempt that failed does not decide what the posted credit note is compared with', { skip }, async () => {
  const s = await setup()
  const seeded = await seed(s.db)
  try {
    await s.db.accountingSyncLog.create({
      data: {
        connector: 'xero', type: 'CREDIT_NOTE', referenceType: 'SalesOrderRefund', referenceId: seeded.refundId, status: 'FAILED', createdAt: new Date(Date.now() + 1000),
        payload: { creditNoteNumber: seeded.number, lineAmountsIncludeTax: false, lines: [{ description: 'Widget', quantity: 1, unitAmount: 45, taxType: 'OUTPUT2', taxRatePosted: 0.2, accountCode: '200' }] },
      },
    })
    await withSwitch(s.db, on(), async () => {
      const outcome = await ensure(s, seeded, imsDeps(() => entry(seeded)))
      assert.equal(outcome.status, 'stored', JSON.stringify(outcome))
    })
  } finally {
    await cleanup(s.db, seeded)
  }
})

test('figures that differ from the IMS refund store nothing and warn once', { skip }, async () => {
  const s = await setup()
  const seeded = await seed(s.db)
  try {
    await withSwitch(s.db, on(), async () => {
      const wrong = imsDeps(() => entry(seeded, { subTotal: '55', totalTax: '11', total: '66', lines: [{ ...entry(seeded).lines[0]!, lineAmount: '55', taxAmount: '11' }] }))
      assert.equal((await ensure(s, seeded, wrong)).status, 'needs-attention')
      assert.equal((await versions(s.db, seeded.orderId)).length, 0)
      assert.equal(await s.db.activityLog.count({ where: { entityId: seeded.orderId, action: 'invoice_document_needs_attention' } }), 1)
    })
  } finally {
    await cleanup(s.db, seeded)
  }
})

test('a credit note the ledger refused is no customer document: nothing is stored, and staff see a draft without the typed reason', { skip }, async () => {
  const s = await setup()
  // A total no Rounding line can reach: the writer posts nothing, and the payload route prints the total of the lines.
  const seeded = await seed(s.db, { posted: false, payload: { orderTotal: 99 } })
  try {
    await withSwitch(s.db, on(), async () => {
      const outcome = await ensure(s, seeded, imsDeps(() => { throw new Error('nothing was posted, so nothing is read') }))
      assert.equal(outcome.status, 'waiting', JSON.stringify(outcome))
      assert.equal((await versions(s.db, seeded.orderId)).length, 0)
      assert.equal(await s.current.loadCurrentCreditNotePdf(seeded.orderId, seeded.refundId), null)

      const plain = await staffPdf(seeded.refundId)
      assert.equal(plain.draft, true)
      await s.db.salesOrderRefund.update({ where: { id: seeded.refundId }, data: { reason: 'STAFF TYPED REASON' } })
      assert.equal((await staffPdf(seeded.refundId)).drawn, plain.drawn, 'the typed reason is not printed')
    })
  } finally {
    await cleanup(s.db, seeded)
  }
})

test('with the switch off, and for a credit note posted before the start, nothing changes', { skip }, async () => {
  const s = await setup()
  const seeded = await seed(s.db)
  try {
    for (const startedAt of [null, new Date(Date.now() + DAY)]) {
      await withSwitch(s.db, startedAt, async () => {
        assert.equal(await s.source.resolveCreditNotePdfSource(seeded.orderId, seeded.refundId), 'LEDGER')
        await s.after.makeImsCreditNoteAfterPosting(seeded.refundId, async () => { throw new Error('the ledger is not asked') })
        const plain = await staffPdf(seeded.refundId)
        assert.equal(plain.draft, false)
        await s.db.salesOrderRefund.update({ where: { id: seeded.refundId }, data: { reason: 'STAFF TYPED REASON' } })
        assert.notEqual((await staffPdf(seeded.refundId)).drawn, plain.drawn, 'the route prints the reason as before')
        await s.db.salesOrderRefund.update({ where: { id: seeded.refundId }, data: { reason: null } })
        assert.equal(await s.db.invoiceDocumentFetchState.count({ where: { orderId: seeded.orderId } }), 0)
        assert.equal(await candidate(s, seeded), false)
      })
    }
  } finally {
    await cleanup(s.db, seeded)
  }
})

test('the sweep takes up a credit note that was not made when it was posted', { skip }, async () => {
  const s = await setup()
  const seeded = await seed(s.db)
  try {
    await withSwitch(s.db, on(), async () => {
      assert.equal(await candidate(s, seeded), true, 'posted, and nothing has looked at it')
      const failing = { ...imsDeps(() => entry(seeded)), readPostedCreditNote: async () => ({ ok: false as const, error: 'unreachable' }) }
      assert.equal((await ensure(s, seeded, failing)).status, 'failed')
      assert.equal(await candidate(s, seeded), true, 'marked and due')
    })
  } finally {
    await cleanup(s.db, seeded)
  }
})

test('after an erasure the issued credit note is kept; none is made for a customer erased before it', { skip }, async () => {
  const s = await setup()
  const issued = await seed(s.db)
  const never = await seed(s.db)
  const erase = (orderId: string) => s.db.salesOrder.update({ where: { id: orderId }, data: { customerName: '[erased]', billingAddress: Prisma.JsonNull, erasedAt: new Date() } })
  try {
    await withSwitch(s.db, on(), async () => {
      assert.equal((await ensure(s, issued, imsDeps(() => entry(issued)))).status, 'stored')
      const bytes = await s.current.loadCurrentCreditNotePdf(issued.orderId, issued.refundId)
      await erase(issued.orderId)
      assert.deepEqual(await s.current.loadCurrentCreditNotePdf(issued.orderId, issued.refundId), bytes)
      const again = await ensure(s, issued, imsDeps(() => entry(issued)))
      assert.equal(again.status === 'stored' && again.created, false, JSON.stringify(again))

      await erase(never.orderId)
      const outcome = await ensure(s, never, imsDeps(() => { throw new Error('nothing is read for a refusal') }))
      assert.equal(outcome.status, 'not-applicable', JSON.stringify(outcome))
      assert.equal((await versions(s.db, never.orderId)).length, 0)
    })
  } finally {
    await cleanup(s.db, issued)
    await cleanup(s.db, never)
  }
})

test('an order with store credit gets no IMS credit note, and a stored one is withheld once the order is held for review', { skip }, async () => {
  const s = await setup()
  const credit = await seed(s.db)
  const held = await seed(s.db)
  try {
    await s.db.salesOrder.update({ where: { id: credit.orderId }, data: { storeCreditForeign: new Prisma.Decimal('12'), storeCreditAssessment: 'ASSESSED' } })
    await withSwitch(s.db, on(), async () => {
      const refused = await ensure(s, credit, imsDeps(() => entry(credit)))
      assert.equal(refused.status, 'needs-attention', JSON.stringify(refused))
      assert.equal((await versions(s.db, credit.orderId)).length, 0)

      assert.equal((await ensure(s, held, imsDeps(() => entry(held)))).status, 'stored')
      const stored = await s.current.loadCurrentCreditNotePdf(held.orderId, held.refundId)
      assert.ok(stored)
      await s.db.salesOrder.update({ where: { id: held.orderId }, data: { storeCreditAssessment: 'REVIEW_REQUIRED' } })
      assert.equal(await s.current.loadCurrentCreditNotePdf(held.orderId, held.refundId), null, 'the customer is not given it')
      assert.equal((await staffPdf(held.refundId)).draft, true)
      assert.equal((await ensure(s, held, imsDeps(() => entry(held)))).status, 'needs-attention')
      const [row] = await versions(s.db, held.orderId)
      assert.notEqual(row.withdrawnAt, null)
    })
  } finally {
    await cleanup(s.db, credit)
    await cleanup(s.db, held)
  }
})

test('the sweep selects by when the credit note was posted, not when the refund was made', { skip }, async () => {
  const s = await setup()
  const after = await seed(s.db)
  const before = await seed(s.db)
  try {
    for (const seeded of [after, before]) {
      await s.db.salesOrderRefund.update({ where: { id: seeded.refundId }, data: { createdAt: new Date(Date.now() - 5 * DAY) } })
    }
    await s.db.accountingSyncLog.updateMany({ where: { referenceId: before.refundId }, data: { syncedAt: new Date(Date.now() - 2 * DAY) } })
    await withSwitch(s.db, on(), async () => {
      assert.equal(await candidate(s, after), true, 'made before the start, posted after it')
      assert.equal(await candidate(s, before), false, 'posted before the start')
    })
  } finally {
    await cleanup(s.db, after)
    await cleanup(s.db, before)
  }
})

test('a corrected invoice number is on the credit note when it is rendered again', { skip }, async () => {
  const s = await setup()
  const seeded = await seed(s.db)
  try {
    await withSwitch(s.db, on(), async () => {
      assert.equal((await ensure(s, seeded, imsDeps(() => entry(seeded)))).status, 'stored')
      const corrected = `INV-C-${randomUUID().slice(0, 8)}`
      await s.db.salesOrder.update({ where: { id: seeded.orderId }, data: { invoiceNumber: corrected } })
      assert.equal((await ensure(s, seeded, imsDeps(() => entry(seeded)))).status, 'stored')
      const rows = await versions(s.db, seeded.orderId)
      assert.equal(rows.length, 2)
      assert.equal((rows[1]!.facts as { input: { creditsInvoiceNumber: string } }).input.creditsInvoiceNumber, corrected)
    })
  } finally {
    await cleanup(s.db, seeded)
  }
})

test('a failure straight after posting is written on the order and does not throw', { skip }, async () => {
  const s = await setup()
  const seeded = await seed(s.db)
  try {
    await withSwitch(s.db, on(), async () => {
      await s.after.makeImsCreditNoteAfterPosting(seeded.refundId, async () => { throw new Error('no connection') })
      assert.equal(await s.db.activityLog.count({ where: { entityId: seeded.orderId, action: 'credit_note_pdf_not_made', level: 'WARNING' } }), 1)
    })
  } finally {
    await cleanup(s.db, seeded)
  }
})

/** A refund linked to a credit note IMS has no record of posting: only the ledger's date says whose PDF it is. */
async function seedLinkedElsewhere(db: Setup['db']) {
  const seeded = await seed(db)
  await db.accountingSyncLog.updateMany({ where: { referenceId: seeded.refundId }, data: { status: 'FAILED', externalTransactionId: null, syncedAt: null } })
  return seeded
}
const claimDeps = (seeded: Seeded, dateString: string | undefined, read: () => PostedLedgerDocument): Deps => ({
  ...imsDeps(read),
  lookupCreditNoteClaims: async () => ({ ok: true, claims: [{ documentId: seeded.ledgerId, documentNumber: seeded.number, status: 'AUTHORISED', currencyCode: 'GBP', contactName: 'Example Buyer', ...(dateString ? { dateString } : {}) }] }),
})
const day = (offset: number) => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10)
const stateOf = (s: Setup, seeded: Seeded) => s.db.invoiceDocumentFetchState.findUnique({ where: { subjectKey: s.source.creditNoteSubjectKeyFor(seeded.orderId, seeded.refundId) }, select: { source: true, status: true } })

test('a credit note linked but not posted by IMS is undecided until its ledger date is read', { skip }, async () => {
  const s = await setup()
  const seeded = await seedLinkedElsewhere(s.db)
  const unread = () => { throw new Error('nothing is rendered before the date is known') }
  try {
    await withSwitch(s.db, on(), async () => {
      assert.equal(await s.source.resolveCreditNotePdfSource(seeded.orderId, seeded.refundId), 'UNDECIDED')
      await s.after.makeImsCreditNoteAfterPosting(seeded.refundId, async () => { throw new Error('the ledger is not asked') })
      assert.equal((await staffPdf(seeded.refundId)).draft, false)
      assert.equal(await s.current.loadCurrentCreditNotePdf(seeded.orderId, seeded.refundId), null)

      const unreachable = { ...claimDeps(seeded, day(0), unread), lookupCreditNoteClaims: async () => ({ ok: false as const, error: 'unreachable' }) }
      assert.equal((await ensure(s, seeded, unreachable)).status, 'failed')
      assert.equal((await ensure(s, seeded, claimDeps(seeded, undefined, unread))).status, 'waiting')
      assert.equal((await stateOf(s, seeded))?.source, 'LEDGER', 'nothing is marked')
      assert.equal(await candidate(s, seeded), true, 'taken up again when due')

      assert.equal((await ensure(s, seeded, claimDeps(seeded, day(0), () => entry(seeded)))).status, 'stored')
      assert.equal((await stateOf(s, seeded))?.source, 'IMS')
    })
  } finally {
    await cleanup(s.db, seeded)
  }
})

test('a linked credit note dated before the start is left to the ledger, and the sweep lets it go', { skip }, async () => {
  const s = await setup()
  const seeded = await seedLinkedElsewhere(s.db)
  try {
    await withSwitch(s.db, on(), async () => {
      assert.equal(await candidate(s, seeded), true)
      const outcome = await s.service.ensureInvoiceDocument(
        { orderId: seeded.orderId, kind: 'CREDIT_NOTE', refundId: seeded.refundId, onlyImsMade: true },
        claimDeps(seeded, day(-3), () => { throw new Error('IMS renders nothing for it') }),
      )
      assert.equal(outcome.status, 'not-applicable', JSON.stringify(outcome))
      assert.equal((await versions(s.db, seeded.orderId)).length, 0)
      assert.equal((await stateOf(s, seeded))?.source, 'LEDGER')
      assert.equal(await candidate(s, seeded), false)
    })
  } finally {
    await cleanup(s.db, seeded)
  }
})

test('the sweep asks only for an IMS document while the ledger-PDF setting for credit notes is off', { skip }, async () => {
  const s = await setup()
  const seeded = await seedLinkedElsewhere(s.db)
  try {
    await withSwitch(s.db, on(), async () => {
      const own = async (includeCreditNotes: boolean) => (await s.sweep.selectInvoiceDocumentCandidates(new Date('2999-01-01'), new Date(), 200, includeCreditNotes)).find((c) => c.refundId === seeded.refundId)
      assert.equal((await own(false))?.onlyImsMade, true)
      assert.equal((await own(true))?.onlyImsMade, undefined)
    })
  } finally {
    await cleanup(s.db, seeded)
  }
})
