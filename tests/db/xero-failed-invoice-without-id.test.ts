import '../helpers/xero-attested.ts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * A SALES INVOICE ENTRY THAT IS FAILED AND HOLDS NO LEDGER ID - what the order then reads as, and that no second invoice follows.
 *
 * The entry is produced by the real runner: Xero accepts the invoice, returns no id, and the database refuses the record. The document
 * therefore EXISTS in Xero while IMS holds a FAILED row with no id. Only the Xero transport is mocked.
 *
 *   - `SalesOrder.invoicingState` reads NOT_INVOICED (it is a display column: list filter, order page badge, CSV export);
 *   - the same invoice cannot be queued again, and an import that owed the invoice does not queue another;
 *   - a manual retry asks Xero who holds the number first and sends nothing while a document does;
 *   - with no document under the number (a rejected post leaves the same row shape) the retry posts, and the order reads invoiced.
 *
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/xero-failed-invoice-without-id.test.ts would have been skipped.')
}

const TODAY = new Date().toISOString().slice(0, 10)
const SETTINGS = [['plugin_xero_enabled', 'true'], ['xero_sync_enabled', 'true']] as const

let posts = 0
let returnedId: string | undefined
let ledgerHolds: string | null = null

async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const [invoices, claim] = await Promise.all([
    import('../../lib/connectors/xero/invoices.ts'),
    import('../../lib/connectors/xero/invoice-number-claim.ts'),
  ])
  mock.module('../../lib/connectors/xero/invoices.ts', {
    namedExports: {
      ...invoices,
      pushSalesInvoice: async (data: { invoiceNumber: string }) => {
        posts += 1
        return { success: true, invoiceId: returnedId, invoiceNumber: data.invoiceNumber }
      },
    },
  })
  mock.module('../../lib/connectors/xero/invoice-number-claim.ts', {
    namedExports: {
      ...claim,
      lookupXeroInvoiceNumberClaim: async (invoiceNumber: string) => ({
        ok: true,
        tenantId: '4f7f0c6e-1111-4222-8333-944455556666',
        claims: ledgerHolds === null ? [] : [{ invoiceId: ledgerHolds, invoiceNumber, status: 'AUTHORISED', contactName: 'Probe' }],
      }),
    },
  })
  const [{ db }, processor, accounting, obligation, invoicing] = await Promise.all([
    import('../../lib/db/index.ts'),
    import('../../lib/connectors/xero/sync-processor.ts'),
    import('../../lib/accounting.ts'),
    import('../../lib/connectors/woocommerce/sync/held-order-invoice-obligation.ts'),
    import('../../lib/domain/sales/invoicing-state.ts'),
  ])
  // Before the first write of this file.
  await (await import('../helpers/xero-orphan-jobs.ts')).clearOrphanedXeroJobs(db)
  return { db, processor, accounting, obligation, invoicing }
}

test('a FAILED sales invoice entry with no ledger id: the order reads NOT_INVOICED, and no second invoice is queued or sent', { skip }, async (t) => {
  const d = await load()
  const tag = `xfn${randomUUID().slice(0, 8)}`
  const fn = `refuse_synced_${tag}`
  const savedOutbox = process.env.XERO_ACCOUNTING_OUTBOX_ENABLED
  process.env.XERO_ACCOUNTING_OUTBOX_ENABLED = 'true'
  const savedSettings = await d.db.setting.findMany({ where: { key: { in: SETTINGS.map(([key]) => key) } } })
  for (const [key, value] of SETTINGS) await d.db.setting.upsert({ where: { key }, create: { key, value }, update: { value } })
  const order = await d.db.salesOrder.create({
    data: {
      orderNumber: tag, currency: 'GBP', subtotalForeign: '10', totalForeign: '10', subtotalBase: '10', totalBase: '10',
      salesInvoiceOwedAt: new Date(),
      lines: { create: [{ sku: tag, description: 'Widget', qty: '1', unitPriceForeign: '10', unitPriceBase: '10', totalForeign: '10', totalBase: '10' }] },
    } as never,
    select: { id: true },
  })
  const dropTrigger = () => d.db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${fn} ON accounting_sync_logs`)
  t.after(async () => {
    await dropTrigger()
    await d.db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${fn}()`)
    const rows = await d.db.accountingSyncLog.findMany({ where: { referenceId: order.id }, select: { id: true } })
    for (const row of rows) await d.db.integrationOutbox.deleteMany({ where: { idempotencyKey: { contains: row.id } } })
    await d.db.accountingEvent.deleteMany({ where: { sourceEntityId: order.id } })
    await d.db.accountingSyncLog.deleteMany({ where: { referenceId: order.id } })
    await d.db.salesOrderLine.deleteMany({ where: { orderId: order.id } })
    await d.db.salesOrder.delete({ where: { id: order.id } })
    for (const [key] of SETTINGS) {
      const prior = savedSettings.find((row) => row.key === key)
      if (prior) await d.db.setting.update({ where: { key }, data: { value: prior.value } })
      else await d.db.setting.deleteMany({ where: { key } })
    }
    if (savedOutbox === undefined) delete process.env.XERO_ACCOUNTING_OUTBOX_ENABLED; else process.env.XERO_ACCOUNTING_OUTBOX_ENABLED = savedOutbox
  })

  const enqueue = () => d.accounting.queueAccountingSync({
    type: 'SALES_INVOICE', referenceType: 'SalesOrder', referenceId: order.id, chartConnector: 'xero', idempotencyKey: `sales-invoice:${order.id}`,
    payload: { date: TODAY, currency: 'GBP', invoiceNumber: tag, contactName: 'Probe', lines: [{ description: 'Widget', quantity: 1, unitAmount: 10, accountCode: '200', taxType: 'OUTPUT2' }] },
  })
  const rows = () => d.db.accountingSyncLog.findMany({ where: { referenceId: order.id, type: 'SALES_INVOICE' } })
  const orderNow = () => d.db.salesOrder.findUniqueOrThrow({ where: { id: order.id }, select: { invoicingState: true, accountingInvoiceId: true, salesInvoiceOwedAt: true } })
  const drain = async (rowId: string) => {
    await d.db.integrationOutbox.updateMany({ where: { idempotencyKey: { contains: rowId } }, data: { nextAttemptAt: new Date(Date.now() - 1000) } })
    await d.processor.processPendingXeroSync()
  }
  // What retryFailedXeroSync writes: the reset, then the recompute that counts the revived entry again.
  const retry = async (rowId: string) => {
    await d.db.accountingSyncLog.update({ where: { id: rowId }, data: { status: 'PENDING', retryCount: 0, errorMessage: null, processingStartedAt: null } })
    await d.invoicing.recomputeInvoicingStateForSyncLogs(d.db as never, { id: rowId })
  }

  assert.equal((await enqueue()).queued, true)
  const [queued] = await rows()
  assert.equal((await orderNow()).invoicingState, 'FULLY_INVOICED', 'PRECONDITION: a queued invoice counts')

  await d.db.$executeRawUnsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by test constraint' USING ERRCODE = 'check_violation'; END $$`)
  await d.db.$executeRawUnsafe(`CREATE TRIGGER ${fn} BEFORE UPDATE ON accounting_sync_logs FOR EACH ROW WHEN (NEW.status = 'SYNCED' AND NEW."referenceId" = '${order.id}') EXECUTE FUNCTION ${fn}()`)
  returnedId = undefined
  await drain(queued!.id)
  await dropTrigger()

  const [failed] = await rows()
  assert.equal(posts, 1)
  assert.equal(failed!.status, 'FAILED', String(failed!.errorMessage))
  assert.equal(failed!.externalTransactionId, null)
  assert.deepEqual(await orderNow().then((o) => [o.invoicingState, o.accountingInvoiceId]), ['NOT_INVOICED', null])

  const again = await enqueue()
  assert.deepEqual([again.queued, again.reason], [false, 'refused'])
  assert.equal((await rows()).length, 1, 'no second entry')
  assert.equal(await d.obligation.heldOrderInvoiceObligation(d.db as never, { orderId: order.id }), 'met', 'the FAILED entry stands for the invoice')
  assert.equal((await orderNow()).salesInvoiceOwedAt, null)

  ledgerHolds = 'INV-ALREADY-THERE'
  await retry(failed!.id)
  assert.equal((await orderNow()).invoicingState, 'FULLY_INVOICED', 'a retried entry counts again')
  await drain(failed!.id)
  const [refused] = await rows()
  assert.equal(posts, 1, 'the retry sent nothing: Xero already holds the number')
  assert.match(String(refused!.errorMessage), /ALREADY HOLDS that number/)
  assert.equal(refused!.externalTransactionId, null)

  ledgerHolds = null
  returnedId = `INV-${tag}`
  await retry(failed!.id)
  await drain(failed!.id)
  assert.equal(posts, 2)
  assert.equal((await rows())[0]!.status, 'SYNCED')
  assert.deepEqual(await orderNow().then((o) => [o.invoicingState, o.accountingInvoiceId]), ['FULLY_INVOICED', `INV-${tag}`])
})
