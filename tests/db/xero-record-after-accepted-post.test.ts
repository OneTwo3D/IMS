import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { config } from 'dotenv'

/**
 * XERO ACCEPTED THE DOCUMENT AND THE DATABASE DID NOT CONFIRM THE RECORD - over a real database.
 *
 * Only the Xero transport is mocked. Cases the in-memory double cannot settle:
 *   1. THE COMMIT LANDED AND THE ACKNOWLEDGEMENT WAS LOST. The record is re-driven onto a row that already carries it, which is only safe if
 *      committing it twice is harmless: row, follow-up obligation, mirrored event and the order's invoicing state.
 *   2. THE ERROR IS DETERMINISTIC (a trigger that refuses the SYNCED transition): the id is saved by itself, later runs post nothing, and the row
 *      ends FAILED saying Xero accepted the document, with no FAILED mirrored event.
 *   3. NO ID CAME BACK AND THE RECORD IS REFUSED: the row is FAILED at once, its outbox job is buried rather than left locked (a locked job is
 *      never reclaimed, so a manual retry could not run), and nothing is sent until that retry.
 *
 * GATED on RUN_DB_RETENTION_TESTS (npm run test:db).
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'
if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error('REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1: tests/db/xero-record-after-accepted-post.test.ts would have been skipped.')
}

const TODAY = new Date().toISOString().slice(0, 10)
let posts = 0
let returnNoId = false

let loaded: Awaited<ReturnType<typeof load>> | null = null
async function load() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  const journals = await import('../../lib/connectors/xero/journals.ts')
  mock.module('../../lib/connectors/xero/journals.ts', {
    namedExports: {
      ...journals,
      postPreparedManualJournal: async () => {
        posts += 1
        return { success: true, journalId: returnNoId ? undefined : `J-${posts}-${randomUUID()}`, reachedTheWire: true }
      },
    },
  })
  const [{ db }, processor, mirror, invoicing, obligation] = await Promise.all([
    import('../../lib/db/index.ts'),
    import('../../lib/connectors/xero/sync-processor.ts'),
    import('../../lib/domain/accounting/accounting-event-mirror.ts'),
    import('../../lib/domain/sales/invoicing-state.ts'),
    import('../../lib/domain/accounting/back-reference.ts'),
  ])
  // Before the first write of this file.
  await (await import('../helpers/xero-orphan-jobs.ts')).clearOrphanedXeroJobs(db)
  return { db, processor, mirror, invoicing, obligation }
}
async function deps() { return (loaded ??= await load()) }
type Deps = Awaited<ReturnType<typeof deps>>

const tagOf = () => `xra${randomUUID().slice(0, 8)}`
const journalPayload = (narration: string) => ({ date: TODAY, narration, lines: [{ description: 'Inventory', accountCode: '630', debit: 16 }, { description: 'Allocated Inventory', accountCode: '631', credit: 16 }] })

async function seed(d: Deps, referenceId: string, over: { type?: string; referenceType?: string; payload?: object } = {}) {
  const type = over.type ?? 'COGS_REVERSAL'
  const referenceType = over.referenceType ?? 'RecordAfterPostProbe'
  const payload = over.payload ?? journalPayload(referenceId)
  const row = await d.db.accountingSyncLog.create({
    data: { connector: 'xero', type, status: 'PENDING', referenceType, referenceId, payload, attemptStampingCustodyAt: new Date() },
    select: { id: true },
  } as never) as { id: string }
  await d.db.$transaction((tx) => d.mirror.mirrorAccountingSyncLogToEvent(tx, { connector: 'xero', syncLogId: row.id, type, referenceType, referenceId, payload, currency: 'GBP' } as never))
  assert.equal((await eventsOf(d, referenceId)).length, 1, 'PRECONDITION: there is a mirrored event for the record to write')
  return row
}

const syncOf = (d: Deps, id: string) => d.db.accountingSyncLog.findUniqueOrThrow({ where: { id } })
/** The status of the row's outbox job; null on the direct runner, which has none. */
const jobStatusOf = async (d: Deps, id: string) => (await d.db.integrationOutbox.findFirst({ where: { idempotencyKey: { contains: id } }, select: { status: true } }))?.status ?? null
const eventsOf = (d: Deps, referenceId: string) => d.db.accountingEvent.findMany({ where: { sourceEntityId: referenceId }, select: { status: true, externalId: true } })

async function cleanup(d: Deps, prefix: string) {
  const rows = await d.db.accountingSyncLog.findMany({ where: { referenceId: { startsWith: prefix } }, select: { id: true } })
  for (const row of rows) await d.db.integrationOutbox.deleteMany({ where: { idempotencyKey: { contains: row.id } } })
  await d.db.accountingEvent.deleteMany({ where: { sourceEntityId: { startsWith: prefix } } })
  await d.db.accountingSyncLog.deleteMany({ where: { referenceId: { startsWith: prefix } } })
}

/** The next `times` transactions that record a document COMMIT, and then look to the caller as if the connection dropped. */
function loseAcknowledgement(d: Deps, times: number): { lost: () => number; restore: () => void } {
  const client = d.db as unknown as { $transaction: (...args: unknown[]) => Promise<unknown> }
  const real = client.$transaction.bind(client)
  let lost = 0
  client.$transaction = async (...args: unknown[]) => {
    const result = await real(...args)
    if (lost < times && (result as { recorded?: boolean } | null)?.recorded === true) {
      lost += 1
      throw new Error('Connection terminated unexpectedly')
    }
    return result
  }
  return { lost: () => lost, restore: () => { client.$transaction = real } }
}

function useRunner(t: { after: (fn: () => Promise<void>) => void }, outbox: string, d: Deps, tag: string) {
  const saved = process.env.XERO_ACCOUNTING_OUTBOX_ENABLED
  process.env.XERO_ACCOUNTING_OUTBOX_ENABLED = outbox
  t.after(async () => {
    if (saved === undefined) delete process.env.XERO_ACCOUNTING_OUTBOX_ENABLED; else process.env.XERO_ACCOUNTING_OUTBOX_ENABLED = saved
    await cleanup(d, tag)
  })
}

for (const outbox of ['true', 'false']) {
  test(`COMMIT ACKNOWLEDGED LATE, outbox runner ${outbox}: the re-drive records the same document once and posts once`, { skip }, async (t) => {
    const d = await deps()
    const tag = tagOf()
    useRunner(t, outbox, d, tag)
    posts = 0
    const row = await seed(d, `${tag}-ack`)
    const ack = loseAcknowledgement(d, 1)
    try {
      await d.processor.processPendingXeroSync()
    } finally {
      ack.restore()
    }
    assert.equal(ack.lost(), 1, 'PRECONDITION: a committed record really was reported as failed')
    assert.equal(posts, 1)
    const sync = await syncOf(d, row.id)
    assert.equal(sync.status, 'SYNCED', String(sync.errorMessage))
    assert.ok(sync.externalTransactionId?.startsWith('J-1-'))
    assert.equal(sync.retryCount, 0)
    assert.equal(sync.backReferenceFollowUpsPendingAt, null, 'the obligation the second commit claimed is released')
    assert.deepEqual(await eventsOf(d, `${tag}-ack`), [{ status: 'POSTED', externalId: sync.externalTransactionId }])

    await d.processor.processPendingXeroSync()
    assert.equal(posts, 1)
  })

  test(`ACKNOWLEDGEMENT LOST EVERY TIME, outbox runner ${outbox}: the row stays SYNCED with its id and nothing is sent again`, { skip }, async (t) => {
    const d = await deps()
    const tag = tagOf()
    useRunner(t, outbox, d, tag)
    posts = 0
    const row = await seed(d, `${tag}-ackall`)
    const ack = loseAcknowledgement(d, 3)
    try {
      await d.processor.processPendingXeroSync()
    } finally {
      ack.restore()
    }
    assert.equal(ack.lost(), 3)
    const sync = await syncOf(d, row.id)
    assert.equal(sync.status, 'SYNCED')
    assert.equal(sync.retryCount, 0)
    assert.ok(sync.externalTransactionId?.startsWith('J-1-'))
    await d.processor.processPendingXeroSync()
    assert.equal(posts, 1)
    assert.deepEqual((await eventsOf(d, `${tag}-ackall`)).map((e) => e.status), ['POSTED'])
    assert.equal(await jobStatusOf(d, row.id), outbox === 'true' ? 'SUCCEEDED' : null, 'the job is not left locked: a locked accounting.post job is never reclaimed')
  })

  test(`NO ID AND ACKNOWLEDGEMENT LOST EVERY TIME, outbox runner ${outbox}: the row stays SYNCED, its job is done and nothing is sent again`, { skip }, async (t) => {
    const d = await deps()
    const tag = tagOf()
    useRunner(t, outbox, d, tag)
    t.after(async () => { returnNoId = false })
    posts = 0
    returnNoId = true
    const row = await seed(d, `${tag}-noidack`)
    const ack = loseAcknowledgement(d, 3)
    try {
      await d.processor.processPendingXeroSync()
    } finally {
      ack.restore()
    }
    assert.equal(ack.lost(), 3)
    const sync = await syncOf(d, row.id)
    assert.equal(sync.status, 'SYNCED', String(sync.errorMessage))
    assert.equal(sync.externalTransactionId, null)
    assert.equal(await jobStatusOf(d, row.id), outbox === 'true' ? 'SUCCEEDED' : null, 'the committed record finishes the job')
    await d.processor.processPendingXeroSync()
    assert.equal(posts, 1)
  })

  test(`DETERMINISTIC ERROR, outbox runner ${outbox}: the id is saved, nothing is posted again, and the row ends FAILED saying Xero holds it`, { skip }, async (t) => {
    const d = await deps()
    const tag = tagOf()
    const fn = `refuse_synced_${tag}`
    useRunner(t, outbox, d, tag)
    t.after(async () => {
      await d.db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${fn} ON accounting_sync_logs`)
      await d.db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${fn}()`)
    })
    await d.db.$executeRawUnsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by test constraint' USING ERRCODE = 'check_violation'; END $$`)
    await d.db.$executeRawUnsafe(`CREATE TRIGGER ${fn} BEFORE UPDATE ON accounting_sync_logs FOR EACH ROW WHEN (NEW.status = 'SYNCED' AND NEW."referenceId" LIKE '${tag}%') EXECUTE FUNCTION ${fn}()`)
    posts = 0
    const row = await seed(d, `${tag}-det`)

    await d.processor.processPendingXeroSync()
    const first = await syncOf(d, row.id)
    assert.equal(posts, 1)
    assert.equal(first.status, 'PENDING', String(first.errorMessage))
    assert.ok(first.externalTransactionId?.startsWith('J-1-'), 'the id is saved although the record was refused')
    assert.match(String(first.errorMessage), /the database transaction failed: .*refused by test constraint/)
    assert.equal(await jobStatusOf(d, row.id), outbox === 'true' ? 'RETRYABLE_FAILED' : null, 'handed back, so a later drain can finish the row')

    for (let drain = 0; drain < 7; drain += 1) {
      await d.db.integrationOutbox.updateMany({ where: { idempotencyKey: { contains: row.id } }, data: { nextAttemptAt: new Date(Date.now() - 1000) } })
      await d.processor.processPendingXeroSync()
    }
    const last = await syncOf(d, row.id)
    assert.equal(posts, 1, 'no run after the first posts anything')
    assert.equal(last.status, 'FAILED')
    assert.equal(last.retryCount, 5)
    assert.equal(last.externalTransactionId, first.externalTransactionId)
    assert.ok(String(last.errorMessage).startsWith(`Xero accepted this document (id ${first.externalTransactionId}).`), String(last.errorMessage))
    assert.deepEqual((await eventsOf(d, `${tag}-det`)).filter((e) => e.status === 'FAILED'), [])
    assert.equal(await jobStatusOf(d, row.id), outbox === 'true' ? 'PERMANENT_FAILED' : null)
  })
}

for (const outbox of ['true', 'false']) {
  test(`NO ID AND NO RECORD, outbox runner ${outbox}: FAILED at once, nothing sent again, and a manual retry can run`, { skip }, async (t) => {
    const d = await deps()
    const tag = tagOf()
    const fn = `refuse_synced_${tag}`
    useRunner(t, outbox, d, tag)
    const drop = () => d.db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${fn} ON accounting_sync_logs`)
    t.after(async () => {
      returnNoId = false
      await drop()
      await d.db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${fn}()`)
    })
    await d.db.$executeRawUnsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by test constraint' USING ERRCODE = 'check_violation'; END $$`)
    await d.db.$executeRawUnsafe(`CREATE TRIGGER ${fn} BEFORE UPDATE ON accounting_sync_logs FOR EACH ROW WHEN (NEW.status = 'SYNCED' AND NEW."referenceId" LIKE '${tag}%') EXECUTE FUNCTION ${fn}()`)
    posts = 0
    returnNoId = true
    const row = await seed(d, `${tag}-noid`)
    const drain = async () => {
      await d.db.integrationOutbox.updateMany({ where: { idempotencyKey: { contains: row.id } }, data: { nextAttemptAt: new Date(Date.now() - 1000) } })
      await d.processor.processPendingXeroSync()
    }

    await drain()
    const first = await syncOf(d, row.id)
    assert.equal(posts, 1)
    assert.equal(first.status, 'FAILED', String(first.errorMessage))
    assert.equal(first.retryCount, 5)
    assert.equal(first.processingStartedAt, null)
    assert.match(String(first.errorMessage), /returned no id[\s\S]*refused by test constraint[\s\S]*CHECK XERO/)
    assert.equal(await jobStatusOf(d, row.id), outbox === 'true' ? 'PERMANENT_FAILED' : null)

    await drop()
    await drain()
    await drain()
    assert.equal(posts, 1, 'nothing sends it again by itself')
    assert.deepEqual((await eventsOf(d, `${tag}-noid`)).filter((e) => e.status === 'FAILED'), [])

    // What retryFailedXeroSync writes, once the operator has checked Xero.
    await d.db.accountingSyncLog.update({ where: { id: row.id }, data: { status: 'PENDING', retryCount: 0, errorMessage: null, processingStartedAt: null } })
    returnNoId = false
    await drain()
    assert.equal(posts, 2, 'the retried row is claimed and sent')
    assert.equal((await syncOf(d, row.id)).status, 'SYNCED')
    assert.equal(await jobStatusOf(d, row.id), outbox === 'true' ? 'SUCCEEDED' : null)
  })
}

test('COMMITTING THE RECORD TWICE is harmless: row, obligation generation, mirrored event and invoicing state', { skip }, async (t) => {
  const d = await deps()
  const tag = tagOf()
  const order = await d.db.salesOrder.create({ data: { orderNumber: tag, currency: 'GBP', subtotalForeign: '10', totalForeign: '10', subtotalBase: '10', totalBase: '10' } as never, select: { id: true } })
  t.after(async () => {
    await d.db.accountingEvent.deleteMany({ where: { sourceEntityId: order.id } })
    await d.db.accountingSyncLog.deleteMany({ where: { referenceId: order.id } })
    await d.db.salesOrder.delete({ where: { id: order.id } })
  })
  const payload = { date: TODAY, currency: 'GBP', invoiceNumber: tag, contactName: 'Probe', lines: [{ description: 'Widget', quantity: 1, unitAmount: 10, accountCode: '200' }] }
  const row = await seed(d, order.id, { type: 'SALES_INVOICE', referenceType: 'SalesOrder', payload })
  await d.db.accountingSyncLog.update({ where: { id: row.id }, data: { status: 'PROCESSING', processingStartedAt: new Date() } })
  await d.invoicing.recomputeSalesOrderInvoicingState(d.db as never, order.id)
  const stateOf = async () => (await d.db.salesOrder.findUniqueOrThrow({ where: { id: order.id }, select: { invoicingState: true } })).invoicingState
  const entry = { id: row.id, type: 'SALES_INVOICE' as const, referenceType: 'SalesOrder', referenceId: order.id }
  const externalId = `INV-${tag}`
  const record = () => d.processor.recordPostedDocumentDurably(entry, externalId, payload as never, new Date('2026-01-02T03:04:05Z'))
  const eventOf = () => d.db.accountingEvent.findMany({ where: { sourceEntityId: order.id }, select: { status: true, externalId: true, linesJson: true, externalRevisionAt: true, revisionOrderBasis: true, postBasis: true } })
  const rowOf = async () => {
    const r = await syncOf(d, row.id)
    return { status: r.status, externalTransactionId: r.externalTransactionId, retryCount: r.retryCount, errorMessage: r.errorMessage, processingStartedAt: r.processingStartedAt }
  }

  const one = await record()
  const first = { row: await rowOf(), event: await eventOf(), invoicing: await stateOf() }
  const two = await record()
  const second = { row: await rowOf(), event: await eventOf(), invoicing: await stateOf() }

  assert.deepEqual(second, first)
  assert.equal(first.row.status, 'SYNCED')
  assert.equal(first.event.length, 1)
  assert.equal(first.event[0].status, 'POSTED')
  await d.invoicing.recomputeSalesOrderInvoicingState(d.db as never, order.id)
  assert.equal(await stateOf(), first.invoicing, 'a recompute agrees with what the two commits left')
  assert.ok(one.recorded && two.recorded && one.followUpObligation && two.followUpObligation)
  assert.ok(two.followUpObligation.getTime() > one.followUpObligation.getTime(), 'the second claim is a later generation')
  // The caller holds the SECOND one, and that is the one that releases.
  await d.obligation.releaseFollowUpObligation(d.db as never, { syncLogId: row.id, connector: 'xero', generation: two.followUpObligation, recovery: { consumer: 'sweep' } })
  assert.equal((await syncOf(d, row.id)).backReferenceFollowUpsPendingAt, null)
})
