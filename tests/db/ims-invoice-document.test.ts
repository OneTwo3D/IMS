import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { config } from 'dotenv'

import { Prisma } from '../../app/generated/prisma/client'
import type { PostedLedgerDocument } from '../../lib/domain/invoice-documents/ims/ledger-document'

/**
 * THE INVOICE PDF IMS MAKES ITSELF, AGAINST A REAL DATABASE (committing, with its own cleanup). Only the ledger is doubled: nothing contacts it.
 * GATED on RUN_DB_RETENTION_TESTS with the REQUIRE_DB_RETENTION_TESTS tripwire (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in tests/db/ims-invoice-document.test.ts would have been skipped. Fix the invocation (npm run test:db).')
}

const SWITCH = 'ims_invoice_pdf_enabled'
const STARTED = 'ims_invoice_pdf_started_at'
const DAY = 86_400_000

async function setup() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  process.env.INVOICE_PDF_STORAGE_DIR = mkdtempSync(path.join(os.tmpdir(), 'imsinv-'))
  const { db } = await import('../../lib/db')
  const service = await import('../../lib/domain/invoice-documents/fetch-service')
  const current = await import('../../lib/domain/invoice-documents/current-document')
  const source = await import('../../lib/domain/invoice-documents/ims/source')
  return { db, service, current, source }
}
type Setup = Awaited<ReturnType<typeof setup>>
type Deps = import('../../lib/domain/invoice-documents/fetch-service').InvoiceDocumentDeps

/** Switch on (with its start instant) or off for the duration of `run`, restoring whatever was there. */
async function withSwitch(db: Setup['db'], startedAt: Date | null, run: () => Promise<void>) {
  const keys = [SWITCH, STARTED]
  const saved = await db.setting.findMany({ where: { key: { in: keys } } })
  try {
    await db.setting.deleteMany({ where: { key: { in: keys } } })
    if (startedAt) await db.setting.createMany({ data: [{ key: SWITCH, value: 'true' }, { key: STARTED, value: startedAt.toISOString() }] })
    await run()
  } finally {
    await db.setting.deleteMany({ where: { key: { in: keys } } })
    for (const row of saved) await db.setting.create({ data: { key: row.key, value: row.value } })
  }
}

/** An order IMS posted to the ledger just now. */
async function seed(db: Setup['db']) {
  const suffix = randomUUID().slice(0, 8)
  const ledgerId = randomUUID()
  const number = `INV-${suffix}`
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `IMSDOC-${suffix}`,
      invoiceNumber: number,
      accountingInvoiceId: ledgerId,
      customerName: 'Example Buyer',
      billingAddress: { line1: '1 Example Road', city: 'Exampleton', postcode: 'EX1 1EX', country: 'GB' },
      status: 'SHIPPED',
      currency: 'GBP',
      fxRateToBase: new Prisma.Decimal('1'),
      subtotalForeign: new Prisma.Decimal('100'),
      taxForeign: new Prisma.Decimal('20'),
      totalForeign: new Prisma.Decimal('120'),
      subtotalBase: new Prisma.Decimal('100'),
      taxBase: new Prisma.Decimal('20'),
      totalBase: new Prisma.Decimal('120'),
    },
    select: { id: true },
  })
  await db.accountingSyncLog.create({
    data: { connector: 'xero', type: 'SALES_INVOICE', status: 'SYNCED', referenceType: 'SalesOrder', referenceId: order.id, externalTransactionId: ledgerId, syncedAt: new Date() },
  })
  return { orderId: order.id, ledgerId, number }
}

function entry(seeded: Awaited<ReturnType<typeof seed>>, over: Partial<PostedLedgerDocument> = {}): PostedLedgerDocument {
  return {
    id: seeded.ledgerId, number: seeded.number, status: 'AUTHORISED', date: '2027-01-05', dueDate: '2027-02-04', currency: 'GBP', currencyRate: '1',
    amountsInclusive: false, subTotal: '100', totalTax: '20', total: '120', amountDue: '120', reference: null, contactName: 'Example Buyer',
    lines: [{ description: 'Widget', quantity: '1', lineAmount: '100', taxAmount: '20', taxType: 'OUTPUT2', accountCode: '200', itemCode: '' }],
    ...over,
  }
}

/** The ledger's PDF must never be asked for: any lookup or download fails the test. */
function imsDeps(read: () => PostedLedgerDocument, rate = '0.2'): Deps {
  const never = async (): Promise<never> => { throw new Error('the ledger PDF route must not be used for an IMS invoice') }
  return {
    lookupInvoiceClaims: never,
    lookupCreditNoteClaims: never,
    downloadPdf: never,
    now: () => new Date(),
    readPostedInvoice: async () => ({ ok: true, document: read() }),
    readLedgerTaxRates: async () => ({ ok: true, rates: new Map([['OUTPUT2', rate]]) }),
  }
}

async function cleanup(db: Setup['db'], orderId: string) {
  await db.accountingSyncLog.deleteMany({ where: { referenceId: orderId } })
  await db.salesOrderInvoiceDocument.deleteMany({ where: { orderId } })
  await db.invoiceDocumentFetchState.deleteMany({ where: { orderId } })
  await db.salesOrder.delete({ where: { id: orderId } })
}

const versions = (db: Setup['db'], orderId: string) => db.salesOrderInvoiceDocument.findMany({ where: { orderId }, orderBy: { version: 'asc' } })
const ensure = (s: Setup, orderId: string, deps: Deps) => s.service.ensureInvoiceDocument({ orderId, kind: 'INVOICE', ignoreBackoff: true }, deps)

test('an IMS invoice is rendered from the posted entry, and a recheck never takes the ledger PDF, switch on or off', { skip }, async () => {
  const s = await setup()
  const seeded = await seed(s.db)
  try {
    await withSwitch(s.db, new Date(Date.now() - DAY), async () => {
      const first = await ensure(s, seeded.orderId, imsDeps(() => entry(seeded)))
      assert.equal(first.status, 'stored', JSON.stringify(first))
      const [row] = await versions(s.db, seeded.orderId)
      assert.deepEqual([row.source, row.version, row.documentNumber, row.externalStatus], ['IMS', 1, seeded.number, 'AUTHORISED'])
      const bytes = await s.current.loadCurrentInvoicePdf(seeded.orderId)
      assert.equal(bytes?.subarray(0, 5).toString(), '%PDF-')

      // The payment and a later change of the ledger's rate list change nothing.
      const again = await ensure(s, seeded.orderId, imsDeps(() => entry(seeded, { status: 'PAID', amountDue: '0' }), '0.25'))
      assert.equal(again.status === 'stored' && again.created, false, JSON.stringify(again))
      assert.deepEqual(await s.current.loadCurrentInvoicePdf(seeded.orderId), bytes)
    })
    await withSwitch(s.db, null, async () => {
      assert.equal(await s.source.resolveInvoicePdfSource(seeded.orderId), 'IMS')
      const off = await ensure(s, seeded.orderId, imsDeps(() => entry(seeded)))
      assert.equal(off.status, 'stored', JSON.stringify(off))
      assert.equal((await versions(s.db, seeded.orderId)).length, 1)
    })
  } finally {
    await cleanup(s.db, seeded.orderId)
  }
})

/** Stamps the seeded order as a scheme order in `currency`, and returns its posted entry: one goods line of 100 and the scheme line of 19. */
async function asSchemeOrder(db: Setup['db'], seeded: Awaited<ReturnType<typeof seed>>, regime: 'IOSS' | 'DDP') {
  await db.salesOrder.update({
    where: { id: seeded.orderId },
    data: {
      taxForeign: new Prisma.Decimal('19'), totalForeign: new Prisma.Decimal('119'), taxBase: new Prisma.Decimal('19'), totalBase: new Prisma.Decimal('119'),
      billingAddress: { line1: 'Beispielweg 1', city: 'Beispiel', postcode: '10000', country: 'DE' },
      euVatRegime: regime, euVatLineAccount: '820', euVatRegimeStampedAt: new Date(),
      euVatRegimeBasis: {
        version: 1, outcome: 'SCHEME', warnings: [],
        scheme: { thresholdCurrency: 'EUR', intrinsicValue: '100', schemePostingTaxType: 'ZERORATEDOUTPUT', pluginFx: { recorded: true, rate: '1.17', pair: 'GBP>EUR', thresholdValue: '117.00' } },
      },
    },
  })
  const goods = { description: 'Widget', quantity: '1', lineAmount: '100', taxAmount: '0', taxType: 'ZERORATEDOUTPUT', accountCode: '200', itemCode: 'W-1' }
  return entry(seeded, {
    subTotal: '119', totalTax: '0', total: '119', amountDue: '119',
    lines: [goods, { ...goods, description: `${regime} VAT collected — DE 19%`, lineAmount: '19', taxType: 'NONE', accountCode: '820', itemCode: '' }],
  })
}

const frozenInput = async (db: Setup['db'], orderId: string) => ((await versions(db, orderId))[0]!.facts as { input: import('../../lib/domain/customer-documents/model').CustomerDocumentInput }).input

test('a DDP invoice is still the same document on a recheck, and an IOSS one keeps the euro value of the goods from the regime stamp', { skip }, async () => {
  const s = await setup()
  for (const regime of ['DDP', 'IOSS'] as const) {
    const seeded = await seed(s.db)
    try {
      await withSwitch(s.db, new Date(Date.now() - DAY), async () => {
        const posted = await asSchemeOrder(s.db, seeded, regime)
        const first = await ensure(s, seeded.orderId, imsDeps(() => posted))
        assert.equal(first.status, 'stored', JSON.stringify(first))
        const input = await frozenInput(s.db, seeded.orderId)
        if (regime === 'DDP') {
          assert.deepEqual(input.lines.map((l) => l.kind), ['item', 'import-charges'])
          assert.deepEqual(input.totals, { net: '119.00', vat: '0.00', gross: '119.00' })
        } else {
          assert.equal(input.goodsValueEur, '117.00')
        }
        // The stored version is compared with the order again: its VAT and import charges together are the order's tax.
        const again = await ensure(s, seeded.orderId, imsDeps(() => posted))
        assert.equal(again.status, 'stored', `${regime} ${JSON.stringify(again)}`)
        assert.equal(again.status === 'stored' && again.created, false, regime)
        await s.db.salesOrder.update({ where: { id: seeded.orderId }, data: { taxForeign: new Prisma.Decimal('18') } })
        assert.equal((await ensure(s, seeded.orderId, imsDeps(() => posted))).status, 'needs-attention')
      })
    } finally {
      await cleanup(s.db, seeded.orderId)
    }
  }
})

test('figures that differ from IMS store nothing and raise one warning', { skip }, async () => {
  const s = await setup()
  const seeded = await seed(s.db)
  try {
    await withSwitch(s.db, new Date(Date.now() - DAY), async () => {
      const wrong = imsDeps(() => entry(seeded, { total: '126', totalTax: '26', lines: [{ ...entry(seeded).lines[0], taxAmount: '26' }] }))
      assert.equal((await ensure(s, seeded.orderId, wrong)).status, 'needs-attention')
      const { makeImsInvoiceDocument } = await import('../../lib/domain/invoice-documents/ims/after-posting')
      const followUp = await makeImsInvoiceDocument(seeded.orderId, wrong)
      assert.equal(followUp.success, false)
      assert.equal((await versions(s.db, seeded.orderId)).length, 0)
      assert.equal(await s.current.loadCurrentInvoicePdf(seeded.orderId), null)
      assert.equal(await s.db.activityLog.count({ where: { entityId: seeded.orderId, action: 'invoice_document_needs_attention' } }), 1)
      assert.deepEqual(await makeImsInvoiceDocument(seeded.orderId, imsDeps(() => entry(seeded))), { success: true })
    })
  } finally {
    await cleanup(s.db, seeded.orderId)
  }
})

test('a language change or an amended entry makes a new numbered version, and a voided entry withdraws it', { skip }, async () => {
  const s = await setup()
  const seeded = await seed(s.db)
  try {
    await withSwitch(s.db, new Date(Date.now() - DAY), async () => {
      assert.equal((await ensure(s, seeded.orderId, imsDeps(() => entry(seeded)))).status, 'stored')
      assert.equal(await s.current.currentInvoiceFileSuffix(seeded.orderId), '')
      await s.db.salesOrder.update({ where: { id: seeded.orderId }, data: { language: 'de' } })
      assert.equal(await s.current.loadCurrentInvoicePdf(seeded.orderId), null, 'the English document no longer states the order')
      // The rate list has changed since: the frozen tax facts are kept.
      const german = await ensure(s, seeded.orderId, imsDeps(() => entry(seeded), '0.25'))
      assert.equal(german.status, 'stored', JSON.stringify(german))
      assert.equal(await s.current.currentInvoiceFileSuffix(seeded.orderId), '-v2')

      const amended = entry(seeded, { lines: [{ ...entry(seeded).lines[0], description: 'Widget, revised' }] })
      assert.equal((await ensure(s, seeded.orderId, imsDeps(() => amended))).status, 'stored')
      const rows = await versions(s.db, seeded.orderId)
      assert.deepEqual(rows.map((r) => [r.version, r.language, r.supersededAt === null]), [[1, null, false], [2, 'de', false], [3, 'de', true]])

      await ensure(s, seeded.orderId, imsDeps(() => entry(seeded, { status: 'VOIDED' })))
      assert.equal(await s.current.loadCurrentInvoicePdf(seeded.orderId), null)
      assert.ok((await versions(s.db, seeded.orderId))[2].withdrawnAt)
    })
  } finally {
    await cleanup(s.db, seeded.orderId)
  }
})

test('with the switch off, and for an invoice posted before the start, the ledger still makes the PDF', { skip }, async () => {
  const s = await setup()
  const seeded = await seed(s.db)
  try {
    await withSwitch(s.db, null, async () => {
      assert.equal(await s.source.resolveInvoicePdfSource(seeded.orderId), 'LEDGER')
      assert.equal(await s.db.invoiceDocumentFetchState.count({ where: { orderId: seeded.orderId } }), 0)
    })
    await withSwitch(s.db, new Date(Date.now() + DAY), async () => {
      assert.equal(await s.source.resolveInvoicePdfSource(seeded.orderId), 'LEDGER')
      assert.equal(await s.db.invoiceDocumentFetchState.count({ where: { orderId: seeded.orderId } }), 0)
    })
  } finally {
    await cleanup(s.db, seeded.orderId)
  }
})

// ── Erased customers ─────────────────────────────────────────────────────────────

/** What the erasure does to the order (lib/domain/erasure/erase-personal-data.ts). It does not touch the stored documents. */
const erase = (db: Setup['db'], orderId: string) => db.salesOrder.update({
  where: { id: orderId },
  data: { customerName: '[erased]', billingAddress: Prisma.JsonNull, shippingAddress: Prisma.JsonNull, customerVatNumber: null, erasedAt: new Date() },
})

const storedFile = (storedPath: string) => path.join(process.env.INVOICE_PDF_STORAGE_DIR!, storedPath.replace(/^invoice-pdfs\//, ''))

test('after an erasure the issued invoice is kept as issued, still served, and a damaged file is rendered again from the frozen facts', { skip }, async () => {
  const s = await setup()
  const seeded = await seed(s.db)
  try {
    await withSwitch(s.db, new Date(Date.now() - DAY), async () => {
      assert.equal((await ensure(s, seeded.orderId, imsDeps(() => entry(seeded)))).status, 'stored')
      const [issued] = await versions(s.db, seeded.orderId)
      const bytes = readFileSync(storedFile(issued.storedPath))
      // Posted by another system from here on: the entry is then found by what the version recorded, not by a lookup that compares names.
      await s.db.salesOrder.update({ where: { id: seeded.orderId }, data: { accountingInvoiceId: null } })
      await erase(s.db, seeded.orderId)
      assert.deepEqual(await s.current.loadCurrentInvoicePdf(seeded.orderId), bytes, 'an erasure is not a correction of the order')

      const amended = () => entry(seeded, { lines: [{ ...entry(seeded).lines[0], description: 'Widget, revised' }] })
      const again = await ensure(s, seeded.orderId, imsDeps(amended))
      assert.equal(again.status === 'stored' && again.created, false, JSON.stringify(again))
      assert.equal((await versions(s.db, seeded.orderId)).length, 1, 'no invoice to an anonymised buyer replaces the record')

      writeFileSync(storedFile(issued.storedPath), 'damaged')
      const repaired = await ensure(s, seeded.orderId, imsDeps(amended, '0.25'))
      assert.equal(repaired.status, 'stored', JSON.stringify(repaired))
      const rows = await versions(s.db, seeded.orderId)
      assert.equal(rows.length, 1)
      assert.deepEqual(rows[0].facts, issued.facts)
      assert.deepEqual(await s.current.loadCurrentInvoicePdf(seeded.orderId), bytes)
    })
  } finally {
    await cleanup(s.db, seeded.orderId)
  }
})

test('a customer erased before the invoice was made gets none: refused once, with the reason, and not retried', { skip }, async () => {
  const s = await setup()
  const seeded = await seed(s.db)
  const customer = await s.db.customer.create({ data: { firstName: 'Example', lastName: 'Buyer', gdprAnonymisedAt: new Date() }, select: { id: true } })
  try {
    await withSwitch(s.db, new Date(Date.now() - DAY), async () => {
      await s.db.salesOrder.update({ where: { id: seeded.orderId }, data: { customerId: customer.id } })
      const { makeImsInvoiceDocument } = await import('../../lib/domain/invoice-documents/ims/after-posting')
      const noRead = { ...imsDeps(() => entry(seeded)), readPostedInvoice: async (): Promise<never> => { throw new Error('nothing is read for a refusal') } }
      const outcome = await ensure(s, seeded.orderId, noRead)
      assert.equal(outcome.status, 'not-applicable', JSON.stringify(outcome))
      assert.match(outcome.status === 'not-applicable' ? outcome.reason : '', /erased before IMS had made this invoice/)
      assert.deepEqual(await makeImsInvoiceDocument(seeded.orderId, noRead), { success: true }, 'the posting follow-up is not retried')
      const state = await s.db.invoiceDocumentFetchState.findFirstOrThrow({ where: { orderId: seeded.orderId } })
      assert.deepEqual([state.status, state.nextAttemptAt], ['DONE', null])
      assert.equal(await s.db.activityLog.count({ where: { entityId: seeded.orderId, action: 'invoice_document_needs_attention' } }), 1)
      assert.equal((await versions(s.db, seeded.orderId)).length, 0)
    })
  } finally {
    await cleanup(s.db, seeded.orderId)
    await s.db.customer.delete({ where: { id: customer.id } })
  }
})

test('an erasure that lands between reading the order and storing the document wins', { skip }, async () => {
  const s = await setup()
  const seeded = await seed(s.db)
  try {
    await withSwitch(s.db, new Date(Date.now() - DAY), async () => {
      const deps = imsDeps(() => entry(seeded))
      const readRates = deps.readLedgerTaxRates!
      // Only the mark: nothing else the document is compared by changes, so only reading the mark can stop it.
      deps.readLedgerTaxRates = async () => {
        await s.db.salesOrder.update({ where: { id: seeded.orderId }, data: { erasedAt: new Date() } })
        return readRates()
      }
      const outcome = await ensure(s, seeded.orderId, deps)
      assert.equal(outcome.status, 'failed', JSON.stringify(outcome))
      assert.equal((await versions(s.db, seeded.orderId)).length, 0)
    })
  } finally {
    await cleanup(s.db, seeded.orderId)
  }
})

test('a gift card known only from its product keeps the DDP total from being called goods', { skip }, async () => {
  const s = await setup()
  const seeded = await seed(s.db)
  const product = await s.db.product.create({ data: { sku: `W-${randomUUID().slice(0, 8)}`, name: 'Example Voucher', giftCard: true }, select: { id: true, sku: true } })
  try {
    await s.db.salesOrderLine.create({
      data: {
        orderId: seeded.orderId, productId: product.id, sku: product.sku, description: 'Widget', qty: new Prisma.Decimal('1'),
        unitPriceForeign: new Prisma.Decimal('100'), unitPriceBase: new Prisma.Decimal('100'), totalForeign: new Prisma.Decimal('100'), totalBase: new Prisma.Decimal('100'),
      },
    })
    await withSwitch(s.db, new Date(Date.now() - DAY), async () => {
      const posted = await asSchemeOrder(s.db, seeded, 'DDP')
      posted.lines[0]!.itemCode = product.sku
      const first = await ensure(s, seeded.orderId, imsDeps(() => posted))
      assert.equal(first.status, 'stored', JSON.stringify(first))
      assert.deepEqual((await frozenInput(s.db, seeded.orderId)).lines.map((l) => l.notGoods ?? false), [true, false])
    })
  } finally {
    await s.db.salesOrderLine.deleteMany({ where: { orderId: seeded.orderId } })
    await cleanup(s.db, seeded.orderId)
    await s.db.product.delete({ where: { id: product.id } })
  }
})
