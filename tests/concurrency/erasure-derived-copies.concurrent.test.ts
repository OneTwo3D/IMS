import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const skip = !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1'

async function loadDb() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const { db } = await import('@/lib/db')
  return db
}

const NAME = 'Zebediah Quillfeather'
const EMAIL = `zebediah.quillfeather+${randomUUID().slice(0, 8)}@example.test`
const THIRD_PARTY = 'Hortensia Blumenthal-Okafor'
const PLACEHOLDER = 'GDPR Anonymised'
const MARKER = 'Text removed by GDPR erasure'

type Fixture = { orderId: string; customerId: string; refundId: string; other: { orderId: string; eventId: string; syncId: string }; ids: { pendingEvent: string; postedEvent: string; refundEvent: string; syncFailed: string; syncSynced: string; refundSync: string }; cleanup(): Promise<void> }

const contactDoc = (name: string, email: string | null) => ({
  kind: 'accounting-document', schemaVersion: 1, documentType: 'INVOICE', contact: { name, ...(email ? { email } : {}) }, date: '2026-11-02', currency: 'GBP', lines: [{ description: 'Widget', quantity: 1, unitAmount: 100 }],
})

async function makeOrder(db: Awaited<ReturnType<typeof loadDb>>, customerId: string | null, name: string, email: string) {
  return db.salesOrder.create({ data: { orderNumber: `DER-${randomUUID().slice(0, 8)}`, status: 'DRAFT', currency: 'GBP', customerId, customerName: name, customerEmail: email, subtotalForeign: 1, totalForeign: 1, subtotalBase: 1, totalBase: 1 } })
}

async function fixture(db: Awaited<ReturnType<typeof loadDb>>): Promise<Fixture> {
  const customer = await db.customer.create({ data: { firstName: 'Zebediah', lastName: 'Quillfeather', email: EMAIL } })
  const order = await makeOrder(db, customer.id, NAME, EMAIL)
  const refund = await db.salesOrderRefund.create({ data: { orderId: order.id, reason: 'Item arrived damaged', totalForeign: 1, totalBase: 1 } as never })
  const key = () => `derived-${randomUUID()}`
  const event = (sourceEntityType: string, sourceEntityId: string, status: string, extra: Record<string, unknown> = {}) =>
    db.accountingEvent.create({ data: { type: 'INVOICE', sourceEntityType, sourceEntityId, businessDate: new Date('2026-11-02'), status, idempotencyKey: key(), linesJson: contactDoc(NAME, EMAIL), currency: 'GBP', ...extra } as never })
  const pendingEvent = await event('SalesOrder', order.id, 'PENDING')
  const postedEvent = await event('SalesOrder', order.id, 'POSTED', { externalSystem: 'xero', externalId: `xero-${randomUUID()}` })
  const refundEvent = await event('SalesOrderRefund', refund.id, 'PENDING')
  // The superseded body kept on an event log: a third copy of the contact block, on an unposted and on a posted event.
  for (const e of [pendingEvent, postedEvent]) {
    await db.accountingEventLog.create({ data: { accountingEventId: e.id, action: 'payload_superseded', message: 'payload changed', metadata: { syncType: 'SALES_INVOICE', enqueuedLinesJson: contactDoc(NAME, EMAIL) } } })
  }
  const sync = (referenceType: string, referenceId: string, status: string, errorMessage: string | null) =>
    db.accountingSyncLog.create({ data: { connector: 'xero', type: 'SALES_INVOICE', referenceType, referenceId, status, errorMessage, payload: { contactName: NAME, contactEmail: EMAIL, reference: 'SO-1' } } as never })
  const syncFailed = await sync('SalesOrder', order.id, 'FAILED', `Invoice number already used by contact "${THIRD_PARTY}" and ${NAME} <${EMAIL}>`)
  const syncSynced = await sync('SalesOrder', order.id, 'SYNCED', `Earlier attempt named ${THIRD_PARTY}`)
  const refundSync = await sync('SalesOrderRefund', refund.id, 'FAILED', `Credit note for ${NAME}`)
  await db.notification.create({ data: { type: 'info', title: `Payment for ${NAME}`, message: `${NAME} paid`, actionUrl: `/sales/${order.id}` } })
  // Another subject, untouched by the erasure.
  const otherOrder = await makeOrder(db, null, 'Other Person', 'other@example.test')
  const otherEvent = await event('SalesOrder', otherOrder.id, 'PENDING', { linesJson: contactDoc('Other Person', 'other@example.test') })
  const otherSync = await sync('SalesOrder', otherOrder.id, 'FAILED', 'Other Person failed')
  return {
    orderId: order.id, customerId: customer.id, refundId: refund.id,
    other: { orderId: otherOrder.id, eventId: otherEvent.id, syncId: otherSync.id },
    ids: { pendingEvent: pendingEvent.id, postedEvent: postedEvent.id, refundEvent: refundEvent.id, syncFailed: syncFailed.id, syncSynced: syncSynced.id, refundSync: refundSync.id },
    async cleanup() {
      const orders = [order.id, otherOrder.id]
      await db.accountingEventLog.deleteMany({ where: { accountingEvent: { sourceEntityId: { in: [...orders, refund.id] } } } })
      await db.accountingEvent.deleteMany({ where: { sourceEntityId: { in: [...orders, refund.id] } } })
      await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: [...orders, refund.id] } } })
      await db.notification.deleteMany({ where: { actionUrl: { startsWith: `/sales/${order.id}` } } })
      await db.salesOrderRefund.deleteMany({ where: { orderId: order.id } })
      await db.activityLog.deleteMany({ where: { OR: [{ entityId: { in: [...orders, customer.id] } }] } })
      await db.salesOrder.deleteMany({ where: { id: { in: orders } } })
      await db.customer.deleteMany({ where: { id: customer.id } })
    },
  }
}

const dump = (v: unknown) => JSON.stringify(v ?? null)

test('[derived copies] the erasure scrubs events, event-log bodies, sync error text and notifications; keeps what the ledger holds; leaves others alone', { skip }, async (t) => {
  const db = await loadDb()
  const fx = await fixture(db)
  t.after(() => fx.cleanup())
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')

  // PRECONDITION: every copy really holds the name, the email and the third party's name, so "gone" cannot pass vacuously.
  assert.match(dump((await db.accountingEvent.findUniqueOrThrow({ where: { id: fx.ids.pendingEvent } })).linesJson), new RegExp(NAME))
  assert.match(dump((await db.accountingEventLog.findFirstOrThrow({ where: { accountingEventId: fx.ids.pendingEvent } })).metadata), new RegExp(EMAIL.replace(/[+.]/g, '\\$&')))
  assert.match((await db.accountingSyncLog.findUniqueOrThrow({ where: { id: fx.ids.syncFailed } })).errorMessage ?? '', new RegExp(THIRD_PARTY))
  assert.match((await db.notification.findFirstOrThrow({ where: { actionUrl: `/sales/${fx.orderId}` } })).title, new RegExp(NAME))

  const result = await eraseCustomerPersonalData(fx.customerId, { trigger: 'ON_REQUEST', userId: null })
  assert.equal(result.success, true, JSON.stringify(result))

  // UNPOSTED event: the name is the placeholder and the email is gone; the financial lines are untouched.
  const pending = await db.accountingEvent.findUniqueOrThrow({ where: { id: fx.ids.pendingEvent } })
  assert.deepEqual((pending.linesJson as { contact: unknown }).contact, { name: PLACEHOLDER })
  assert.deepEqual((pending.linesJson as { lines: unknown }).lines, contactDoc(NAME, EMAIL).lines)
  assert.equal(pending.status, 'PENDING')
  // POSTED event (it carries a document id): the name stays, the ledger holds it; the email goes.
  const posted = await db.accountingEvent.findUniqueOrThrow({ where: { id: fx.ids.postedEvent } })
  assert.deepEqual((posted.linesJson as { contact: unknown }).contact, { name: NAME })
  assert.ok(posted.externalId)
  // The refund's event is reached through the refund id.
  assert.deepEqual(((await db.accountingEvent.findUniqueOrThrow({ where: { id: fx.ids.refundEvent } })).linesJson as { contact: unknown }).contact, { name: PLACEHOLDER })
  // Event logs follow their event.
  const pendingLog = await db.accountingEventLog.findFirstOrThrow({ where: { accountingEventId: fx.ids.pendingEvent } })
  assert.deepEqual((pendingLog.metadata as { enqueuedLinesJson: { contact: unknown } }).enqueuedLinesJson.contact, { name: PLACEHOLDER })
  assert.equal((pendingLog.metadata as { syncType: string }).syncType, 'SALES_INVOICE', 'the non-personal evidence on the log survives')
  const postedLog = await db.accountingEventLog.findFirstOrThrow({ where: { accountingEventId: fx.ids.postedEvent } })
  assert.deepEqual((postedLog.metadata as { enqueuedLinesJson: { contact: unknown } }).enqueuedLinesJson.contact, { name: NAME })
  // Sync error text is the fixed marker, status and payload money fields survive, for the order and its refund.
  for (const id of [fx.ids.syncFailed, fx.ids.syncSynced, fx.ids.refundSync]) {
    const row = await db.accountingSyncLog.findUniqueOrThrow({ where: { id } })
    assert.equal(row.errorMessage, MARKER)
    assert.equal((row.payload as { reference: string }).reference, 'SO-1')
  }
  assert.equal((await db.accountingSyncLog.findUniqueOrThrow({ where: { id: fx.ids.syncFailed } })).status, 'FAILED')
  // Notifications about the order carry the fixed text.
  const note = await db.notification.findFirstOrThrow({ where: { actionUrl: `/sales/${fx.orderId}` } })
  assert.doesNotMatch(`${note.title} ${note.message}`, new RegExp(NAME))

  // NO COPY ANYWHERE holds the email or the third party's name; the subject's name survives only on the posted copies.
  const everything = dump(await db.accountingEvent.findMany({ where: { sourceEntityId: { in: [fx.orderId, fx.refundId] } } }))
    + dump(await db.accountingEventLog.findMany({ where: { accountingEvent: { sourceEntityId: { in: [fx.orderId, fx.refundId] } } } }))
    + dump(await db.accountingSyncLog.findMany({ where: { referenceId: { in: [fx.orderId, fx.refundId] } }, select: { errorMessage: true } }))
  assert.doesNotMatch(everything, new RegExp(EMAIL.replace(/[+.]/g, '\\$&')))
  assert.doesNotMatch(everything, new RegExp(THIRD_PARTY))

  // ANOTHER SUBJECT is untouched.
  const other = await db.accountingEvent.findUniqueOrThrow({ where: { id: fx.other.eventId } })
  assert.deepEqual((other.linesJson as { contact: unknown }).contact, { name: 'Other Person', email: 'other@example.test' })
  assert.equal((await db.accountingSyncLog.findUniqueOrThrow({ where: { id: fx.other.syncId } })).errorMessage, 'Other Person failed')

  // The proof counts them, and carries no value.
  const proof = await db.activityLog.findFirstOrThrow({ where: { entityType: 'CUSTOMER', entityId: fx.customerId, action: 'gdpr_erasure_recorded' } })
  const counts = (proof.metadata as { counts: { accountingEventCopiesScrubbed: number; accountingErrorsScrubbed: number } }).counts
  assert.ok(counts.accountingEventCopiesScrubbed >= 5, `events + logs counted (${counts.accountingEventCopiesScrubbed})`)
  assert.equal(counts.accountingErrorsScrubbed, 3)
  assert.doesNotMatch(dump(proof), new RegExp(THIRD_PARTY))

  // IDEMPOTENT: a second pass over the same rows changes nothing.
  const { scrubAccountingDerivedCopiesInTx } = await import('@/lib/domain/erasure/derived-copies')
  const again = await db.$transaction((tx) => scrubAccountingDerivedCopiesInTx(tx, [fx.orderId]))
  assert.deepEqual(again, { accountingEventCopiesScrubbed: 0, accountingErrorsScrubbed: 0 })
})

test('[derived copies] a writer AFTER the erasure is held by the triggers; a row inserted while the erasure was uncommitted is cleared by the reconcile', { skip }, async (t) => {
  const db = await loadDb()
  const fx = await fixture(db)
  t.after(() => fx.cleanup())
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const { reconcileDerivedCopies } = await import('@/lib/domain/erasure/derived-copies')
  assert.equal((await eraseCustomerPersonalData(fx.customerId, { trigger: 'ON_REQUEST', userId: null })).success, true)

  // An event written for the erased order: scrubbed on insert (unposted: placeholder; a posted one keeps the name).
  const late = await db.accountingEvent.create({ data: { type: 'INVOICE', sourceEntityType: 'SalesOrder', sourceEntityId: fx.orderId, businessDate: new Date('2026-11-03'), status: 'PENDING', idempotencyKey: `derived-${randomUUID()}`, linesJson: contactDoc(NAME, EMAIL), currency: 'GBP' } as never })
  assert.deepEqual((late.linesJson as { contact: unknown }).contact, { name: PLACEHOLDER })
  // Its status moving to POSTED later cannot bring the real name or the email back: a replaced name stays replaced.
  const posted = await db.accountingEvent.update({ where: { id: late.id }, data: { status: 'POSTED', externalSystem: 'xero', externalId: `xero-${randomUUID()}`, linesJson: contactDoc(NAME, EMAIL) } as never })
  assert.deepEqual((posted.linesJson as { contact: unknown }).contact, { name: PLACEHOLDER }, 'a replaced name stays replaced, and the email never returns')
  // An event log with a superseded body, a new error text on a sync row, a new notification.
  const log = await db.accountingEventLog.create({ data: { accountingEventId: fx.ids.pendingEvent, action: 'payload_superseded', metadata: { enqueuedLinesJson: contactDoc(NAME, EMAIL) } } })
  assert.deepEqual((log.metadata as { enqueuedLinesJson: { contact: unknown } }).enqueuedLinesJson.contact, { name: PLACEHOLDER })
  const sync = await db.accountingSyncLog.update({ where: { id: fx.ids.syncFailed }, data: { errorMessage: `retry failed for ${THIRD_PARTY}` } })
  assert.equal(sync.errorMessage, MARKER)
  const created = await db.notification.create({ data: { type: 'info', title: `Refund for ${NAME}`, message: `${NAME} refunded`, actionUrl: `/sales/${fx.orderId}/refunds` } })
  assert.doesNotMatch(`${created.title} ${created.message}`, new RegExp(NAME))
  // CONTROL: the same writes for an order that is NOT erased are untouched (the guard is not vacuous).
  const live = await db.accountingEvent.update({ where: { id: fx.other.eventId }, data: { linesJson: contactDoc('Other Person', 'other@example.test') } })
  assert.equal((live.linesJson as { contact: { email: string } }).contact.email, 'other@example.test')
  const liveSync = await db.accountingSyncLog.update({ where: { id: fx.other.syncId }, data: { errorMessage: 'Other Person still failing' } })
  assert.equal(liveSync.errorMessage, 'Other Person still failing')
  const liveNote = await db.notification.create({ data: { type: 'info', title: 'Live', message: 'Other Person paid', actionUrl: `/sales/${fx.other.orderId}` } })
  assert.equal(liveNote.message, 'Other Person paid')
  await db.notification.delete({ where: { id: liveNote.id } })

  // THE RACE A TRIGGER CANNOT SEE: rows inserted while the erasure was still uncommitted. Simulated with the triggers off for the inserts.
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`ALTER TABLE "accounting_events" DISABLE TRIGGER accounting_events_erased_contact`
    await tx.$executeRaw`ALTER TABLE "accounting_sync_logs" DISABLE TRIGGER accounting_sync_logs_erased_error`
    await tx.$executeRaw`ALTER TABLE "notifications" DISABLE TRIGGER notifications_erased_order_text`
    await tx.$executeRaw`ALTER TABLE "accounting_event_logs" DISABLE TRIGGER accounting_event_logs_erased_contact`
    await tx.accountingEvent.create({ data: { type: 'INVOICE', sourceEntityType: 'SalesOrder', sourceEntityId: fx.orderId, businessDate: new Date('2026-11-04'), status: 'PENDING', idempotencyKey: `derived-${randomUUID()}`, linesJson: contactDoc(NAME, EMAIL), currency: 'GBP' } as never })
    await tx.accountingEventLog.create({ data: { accountingEventId: fx.ids.pendingEvent, action: 'payload_superseded', metadata: { enqueuedLinesJson: contactDoc(NAME, EMAIL) } } })
    await tx.accountingSyncLog.update({ where: { id: fx.ids.syncSynced }, data: { errorMessage: `straggler ${THIRD_PARTY}` } })
    await tx.notification.create({ data: { type: 'info', title: NAME, message: NAME, actionUrl: `/sales/${fx.orderId}` } })
    await tx.$executeRaw`ALTER TABLE "accounting_events" ENABLE TRIGGER accounting_events_erased_contact`
    await tx.$executeRaw`ALTER TABLE "accounting_sync_logs" ENABLE TRIGGER accounting_sync_logs_erased_error`
    await tx.$executeRaw`ALTER TABLE "notifications" ENABLE TRIGGER notifications_erased_order_text`
    await tx.$executeRaw`ALTER TABLE "accounting_event_logs" ENABLE TRIGGER accounting_event_logs_erased_contact`
  })
  const dirty = dump(await db.accountingEvent.findMany({ where: { sourceEntityId: fx.orderId } })) + dump(await db.accountingSyncLog.findMany({ where: { referenceId: fx.orderId }, select: { errorMessage: true } }))
    + dump(await db.notification.findMany({ where: { actionUrl: `/sales/${fx.orderId}` } }))
  assert.match(dirty, new RegExp(EMAIL.replace(/[+.]/g, '\\$&')), 'PRECONDITION: the stragglers really carry the identity')
  const first = await reconcileDerivedCopies(db)
  assert.ok(first.changed >= 4, `reconcile changed the stragglers (${first.changed})`)
  assert.equal(first.remaining, 0)
  const clean = dump(await db.accountingEvent.findMany({ where: { sourceEntityId: fx.orderId, status: 'PENDING' } })) + dump(await db.accountingSyncLog.findMany({ where: { referenceId: fx.orderId }, select: { errorMessage: true } }))
    + dump(await db.notification.findMany({ where: { actionUrl: `/sales/${fx.orderId}` } })) + dump(await db.accountingEventLog.findMany({ where: { accountingEventId: fx.ids.pendingEvent } }))
  assert.doesNotMatch(clean, new RegExp(EMAIL.replace(/[+.]/g, '\\$&')))
  assert.doesNotMatch(clean, new RegExp(THIRD_PARTY))
  assert.doesNotMatch(clean, new RegExp(NAME))
  const idle = await reconcileDerivedCopies(db)
  assert.equal(idle.changed, 0, 'idempotent')
  assert.equal(idle.remaining, 0)
  // CONTROL: the other subject still holds its own data after the reconcile.
  assert.equal((await db.accountingSyncLog.findUniqueOrThrow({ where: { id: fx.other.syncId } })).errorMessage, 'Other Person still failing')
})

test('[derived copies] the name rule: a no-write SUPERSEDED event gets the placeholder (event and copied log body), a posted-then-superseded one keeps the name; SQL and mirroredPostStanding agree', { skip }, async (t) => {
  const db = await loadDb()
  const fx = await fixture(db)
  t.after(() => fx.cleanup())
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const { eventKeepsContactName } = await import('@/lib/domain/erasure/derived-copies')
  const mk = (status: string, extra: Record<string, unknown> = {}) =>
    db.accountingEvent.create({ data: { type: 'INVOICE', sourceEntityType: 'SalesOrder', sourceEntityId: fx.orderId, businessDate: new Date('2026-11-02'), status, idempotencyKey: `derived-${randomUUID()}`, linesJson: contactDoc(NAME, EMAIL), currency: 'GBP', ...extra } as never })
  const matrix: Array<{ label: string; status: string; extra: Record<string, unknown> }> = [
    { label: 'pending', status: 'PENDING', extra: {} },
    { label: 'void', status: 'VOID', extra: {} },
    { label: 'failed', status: 'FAILED', extra: {} },
    { label: 'superseded no write (yield path)', status: 'SUPERSEDED', extra: {} },
    { label: 'posted confirmed', status: 'POSTED', extra: { postBasis: 'CONNECTOR' } },
    { label: 'posted asserted', status: 'POSTED', extra: { postBasis: 'OPERATOR_ASSERTION' } },
    { label: 'posted unrecorded', status: 'POSTED', extra: {} },
    { label: 'posted then superseded (document id)', status: 'SUPERSEDED', extra: { externalSystem: 'xero', externalId: `xero-${randomUUID()}` } },
    { label: 'superseded with revision stamp', status: 'SUPERSEDED', extra: { externalRevisionAt: new Date('2026-11-02T10:00:00Z') } },
    { label: 'superseded with post basis', status: 'SUPERSEDED', extra: { postBasis: 'CONNECTOR' } },
    { label: 'unstamped live write later superseded by document-id takeover', status: 'SUPERSEDED', extra: { revisionOrderBasis: 'live_write_unstamped' } },
    { label: 'backfill repair of a recorded write, superseded', status: 'SUPERSEDED', extra: { revisionOrderBasis: 'historical_backfill_repair' } },
    { label: 'pending with an unrelated basis string', status: 'PENDING', extra: { revisionOrderBasis: 'something_else' } },
  ]
  const rows = [] as Array<{ label: string; id: string }>
  for (const m of matrix) {
    const e = await mk(m.status, m.extra)
    await db.accountingEventLog.create({ data: { accountingEventId: e.id, action: 'payload_superseded', metadata: { enqueuedLinesJson: contactDoc(NAME, EMAIL) } } })
    rows.push({ label: m.label, id: e.id })
  }
  assert.equal((await eraseCustomerPersonalData(fx.customerId, { trigger: 'ON_REQUEST', userId: null })).success, true)
  for (const r of rows) {
    const e = await db.accountingEvent.findUniqueOrThrow({ where: { id: r.id } })
    const log = await db.accountingEventLog.findFirstOrThrow({ where: { accountingEventId: r.id } })
    const keeps = eventKeepsContactName({ status: e.status, postBasis: e.postBasis, externalId: e.externalId, externalRevisionAt: e.externalRevisionAt, revisionOrderBasis: e.revisionOrderBasis })
    const expected = { name: keeps ? NAME : PLACEHOLDER }
    assert.deepEqual((e.linesJson as { contact: unknown }).contact, expected, `${r.label}: event`)
    assert.deepEqual((log.metadata as { enqueuedLinesJson: { contact: unknown } }).enqueuedLinesJson.contact, expected, `${r.label}: log body`)
    // THE TWO RULES AGREE: the SQL function answers what the TypeScript statement answers, for the same row.
    const sql = await db.$queryRaw<Array<{ k: boolean }>>`SELECT gdpr_event_keeps_contact_name(e) AS k FROM "accounting_events" e WHERE e."id" = ${r.id}`
    assert.equal(sql[0]!.k, keeps, `${r.label}: SQL and TypeScript agree`)
  }
  const byLabel = (l: string) => rows.find((r) => r.label === l)!.id
  const keptNames = new Map<string, boolean>()
  for (const r of rows) keptNames.set(r.label, ((await db.accountingEvent.findUniqueOrThrow({ where: { id: r.id } })).linesJson as { contact: { name: string } }).contact.name === NAME)
  assert.equal(keptNames.get('superseded no write (yield path)'), false)
  assert.equal(keptNames.get('posted then superseded (document id)'), true)
  assert.equal(keptNames.get('posted confirmed'), true)
  assert.equal(keptNames.get('unstamped live write later superseded by document-id takeover'), true)
  assert.equal(keptNames.get('backfill repair of a recorded write, superseded'), true)
  assert.equal(keptNames.get('pending with an unrelated basis string'), false)
  assert.equal(keptNames.get('pending'), false)
  assert.ok(byLabel('void'))
  assert.doesNotMatch(dump(await db.accountingEvent.findMany({ where: { sourceEntityId: fx.orderId } })), new RegExp(EMAIL.replace(/[+.]/g, '\\$&')))
})

const TRIGGERS: Array<[string, string]> = [
  ['accounting_events', 'accounting_events_erased_contact'], ['accounting_sync_logs', 'accounting_sync_logs_erased_error'],
  ['notifications', 'notifications_erased_order_text'], ['accounting_event_logs', 'accounting_event_logs_erased_contact'],
]
async function withTriggersOff<T>(db: Awaited<ReturnType<typeof loadDb>>, run: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<T>): Promise<T> {
  return db.$transaction(async (tx) => {
    for (const [table, trigger] of TRIGGERS) await tx.$executeRawUnsafe(`ALTER TABLE "${table}" DISABLE TRIGGER ${trigger}`)
    const out = await run(tx)
    for (const [table, trigger] of TRIGGERS) await tx.$executeRawUnsafe(`ALTER TABLE "${table}" ENABLE TRIGGER ${trigger}`)
    return out
  }, { timeout: 120_000, maxWait: 30_000 })
}

test('[derived copies] the reconcile is driven by the erased subject, not by row age: an OLD row written across the erasure commit is cleaned', { skip }, async (t) => {
  const db = await loadDb()
  const fx = await fixture(db)
  t.after(() => fx.cleanup())
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const { reconcileDerivedCopies } = await import('@/lib/domain/erasure/derived-copies')
  const old = new Date(Date.now() - 10 * 24 * 3600 * 1000)
  // The fixture rows are ten days old.
  await db.accountingEvent.updateMany({ where: { sourceEntityId: { in: [fx.orderId, fx.refundId] } }, data: { createdAt: old } })
  await db.accountingEventLog.updateMany({ where: { accountingEvent: { sourceEntityId: fx.orderId } }, data: { createdAt: old } })
  await db.accountingSyncLog.updateMany({ where: { referenceId: { in: [fx.orderId, fx.refundId] } }, data: { createdAt: old } })
  const oldNote = await db.notification.create({ data: { type: 'info', title: 'x', message: 'x', actionUrl: `/sales/${fx.orderId}`, createdAt: old } })
  assert.equal((await eraseCustomerPersonalData(fx.customerId, { trigger: 'ON_REQUEST', userId: null })).success, true)
  // A writer whose trigger snapshot saw the order live updates the OLD rows as the erasure commits: the identity is back, and the row is older than any window.
  await withTriggersOff(db, async (tx) => {
    await tx.accountingEvent.update({ where: { id: fx.ids.pendingEvent }, data: { linesJson: contactDoc(NAME, EMAIL) } })
    await tx.accountingEventLog.updateMany({ where: { accountingEventId: fx.ids.pendingEvent }, data: { metadata: { enqueuedLinesJson: contactDoc(NAME, EMAIL) } } })
    await tx.accountingSyncLog.update({ where: { id: fx.ids.syncFailed }, data: { errorMessage: `late ${THIRD_PARTY}` } })
    await tx.notification.update({ where: { id: oldNote.id }, data: { title: NAME, message: NAME } })
  })
  assert.match(dump(await db.accountingEvent.findUniqueOrThrow({ where: { id: fx.ids.pendingEvent } })), new RegExp(EMAIL.replace(/[+.]/g, '\\$&')), 'PRECONDITION: the old row carries the identity again')
  const result = await reconcileDerivedCopies(db)
  assert.ok(result.changed >= 4, `the old rows were revisited (${result.changed})`)
  assert.equal(result.remaining, 0)
  const clean = dump(await db.accountingEvent.findUniqueOrThrow({ where: { id: fx.ids.pendingEvent } })) + dump(await db.accountingEventLog.findMany({ where: { accountingEventId: fx.ids.pendingEvent } }))
    + dump(await db.accountingSyncLog.findUniqueOrThrow({ where: { id: fx.ids.syncFailed } })) + dump(await db.notification.findUniqueOrThrow({ where: { id: oldNote.id } }))
  assert.doesNotMatch(clean, new RegExp(EMAIL.replace(/[+.]/g, '\\$&')))
  assert.doesNotMatch(clean, new RegExp(THIRD_PARTY))
  assert.doesNotMatch(clean, new RegExp(NAME))
  // CONTROL: another subject's old row is not touched.
  assert.equal((await db.accountingSyncLog.findUniqueOrThrow({ where: { id: fx.other.syncId } })).errorMessage, 'Other Person failed')
})

test('[derived copies] more dirty event logs and notifications than one batch are drained; a run that hits its cap REPORTS what is left', { skip }, async (t) => {
  const db = await loadDb()
  const fx = await fixture(db)
  t.after(() => fx.cleanup())
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const { reconcileDerivedCopies } = await import('@/lib/domain/erasure/derived-copies')
  assert.equal((await eraseCustomerPersonalData(fx.customerId, { trigger: 'ON_REQUEST', userId: null })).success, true)
  const N = 620
  await withTriggersOff(db, async (tx) => {
    await tx.$executeRaw`
      INSERT INTO "accounting_event_logs" ("id", "accountingEventId", "action", "metadata", "createdAt")
      SELECT 'dl-' || ${fx.orderId} || '-' || g, ${fx.ids.pendingEvent}, 'payload_superseded', ${JSON.stringify({ enqueuedLinesJson: contactDoc(NAME, EMAIL) })}::jsonb, now()
        FROM generate_series(1, ${N}) g`
    await tx.$executeRaw`
      INSERT INTO "notifications" ("id", "type", "title", "message", "actionUrl", "createdAt")
      SELECT 'dn-' || ${fx.orderId} || '-' || g, 'info', ${NAME}, ${NAME}, ${`/sales/${fx.orderId}`}, now() FROM generate_series(1, ${N}) g`
    await tx.$executeRaw`
      INSERT INTO "accounting_events" ("id", "type", "sourceEntityType", "sourceEntityId", "businessDate", "status", "idempotencyKey", "linesJson", "currency", "createdAt", "updatedAt")
      SELECT 'de-' || ${fx.orderId} || '-' || g, 'INVOICE', 'SalesOrder', ${fx.orderId}, now(), 'PENDING', 'bulk-' || ${fx.orderId} || '-' || g, ${JSON.stringify(contactDoc(NAME, EMAIL))}::jsonb, 'GBP', now(), now()
        FROM generate_series(1, ${N}) g`
    await tx.$executeRaw`
      INSERT INTO "accounting_sync_logs" ("id", "connector", "type", "referenceType", "referenceId", "status", "errorMessage", "createdAt")
      SELECT 'ds-' || ${fx.orderId} || '-' || g, 'xero', 'SALES_INVOICE', 'SalesOrder', ${fx.orderId}, 'FAILED', ${`echo ${NAME}`}, now() FROM generate_series(1, ${N}) g`
  })
  // A capped run (one round, 500 per statement) leaves rows and SAYS so; EACH store is capped on its own.
  const capped = await reconcileDerivedCopies(db, 500, 1)
  assert.ok(capped.remaining >= 4 * (N - 500), `the cap leaves rows behind in every store and reports them (${capped.remaining})`)
  assert.ok(await db.notification.count({ where: { actionUrl: `/sales/${fx.orderId}`, title: NAME } }) >= N - 500, 'notifications are capped per statement')
  assert.ok(await db.accountingEvent.count({ where: { id: { startsWith: `de-${fx.orderId}` }, linesJson: { path: ['contact', 'name'], equals: NAME } } }) >= N - 500, 'events are capped per statement')
  assert.ok(await db.accountingSyncLog.count({ where: { id: { startsWith: `ds-${fx.orderId}` }, errorMessage: { contains: NAME } } }) >= N - 500, 'sync rows are capped per statement')
  assert.ok(await db.accountingEventLog.count({ where: { id: { startsWith: `dl-${fx.orderId}` }, metadata: { path: ['enqueuedLinesJson', 'contact', 'name'], equals: NAME } } }) >= N - 500, 'event logs are capped per statement')
  // A full run drains them in rounds.
  const full = await reconcileDerivedCopies(db)
  assert.equal(full.remaining, 0)
  assert.ok(full.rounds >= 1)
  const left = await db.accountingEventLog.count({ where: { accountingEventId: fx.ids.pendingEvent, id: { startsWith: 'dl-' } } })
  assert.equal(left, N, 'the rows are scrubbed in place, not deleted')
  assert.equal(await db.notification.count({ where: { actionUrl: `/sales/${fx.orderId}`, title: NAME } }), 0)
  assert.equal(await db.accountingEventLog.count({ where: { accountingEventId: fx.ids.pendingEvent, metadata: { path: ['enqueuedLinesJson', 'contact', 'name'], equals: NAME } } }), 0)
})

test('[derived copies] an event-log MESSAGE that echoes a name (a final failure) is the marker after the erasure, on a later write, on an update, and through the reconcile', { skip }, async (t) => {
  const db = await loadDb()
  const fx = await fixture(db)
  t.after(() => fx.cleanup())
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const { reconcileDerivedCopies } = await import('@/lib/domain/erasure/derived-copies')
  const echo = `Xero rejected the contact ${NAME} <${EMAIL}> (existing contact ${THIRD_PARTY})`
  const before = await db.accountingEventLog.create({ data: { accountingEventId: fx.ids.pendingEvent, action: 'failed_from_sync_log', message: echo, metadata: { syncType: 'SALES_INVOICE' } } })
  assert.match(before.message ?? '', new RegExp(THIRD_PARTY))
  assert.equal((await eraseCustomerPersonalData(fx.customerId, { trigger: 'ON_REQUEST', userId: null })).success, true)
  const after = await db.accountingEventLog.findUniqueOrThrow({ where: { id: before.id } })
  assert.equal(after.message, MARKER)
  assert.equal(after.action, 'failed_from_sync_log', 'the action, which says what happened, survives')
  assert.equal((after.metadata as { syncType: string }).syncType, 'SALES_INVOICE')
  // A later write (the mirror writing a final failure after the erasure) and an update are held by the trigger.
  const later = await db.accountingEventLog.create({ data: { accountingEventId: fx.ids.pendingEvent, action: 'failed_from_sync_log', message: echo } })
  assert.equal(later.message, MARKER)
  const updated = await db.accountingEventLog.update({ where: { id: later.id }, data: { message: echo } })
  assert.equal(updated.message, MARKER)
  // CONTROL: a log of another subject keeps its message.
  const live = await db.accountingEventLog.create({ data: { accountingEventId: fx.other.eventId, action: 'failed_from_sync_log', message: 'Other Person rejected' } })
  assert.equal(live.message, 'Other Person rejected')
  // The reconcile revisits it when the writer's snapshot saw the order live (triggers off).
  await withTriggersOff(db, (tx) => tx.accountingEventLog.update({ where: { id: later.id }, data: { message: echo } }))
  assert.equal((await db.accountingEventLog.findUniqueOrThrow({ where: { id: later.id } })).message, echo, 'PRECONDITION: the straggler carries the echo')
  const result = await reconcileDerivedCopies(db)
  assert.equal(result.remaining, 0)
  assert.equal((await db.accountingEventLog.findUniqueOrThrow({ where: { id: later.id } })).message, MARKER)
  assert.equal((await db.accountingEventLog.findUniqueOrThrow({ where: { id: live.id } })).message, 'Other Person rejected')
})

test('[derived copies] an incomplete scrub FAILS CLOSED: the whole erasure rolls back and the order is not marked erased', { skip }, async (t) => {
  const db = await loadDb()
  const fx = await fixture(db)
  t.after(() => fx.cleanup())
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  // A trigger that runs after the guard and puts the old body back (a stand-in for any writer that undoes the scrub), so the erasure's UPDATEs change nothing
  // and its re-check (built on the real rule) finds the rows still dirty.
  await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION zz_revert_scrub() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW."linesJson" := OLD."linesJson"; RETURN NEW; END $$`)
  await db.$executeRawUnsafe(`CREATE TRIGGER zz_revert_scrub BEFORE UPDATE ON "accounting_events" FOR EACH ROW EXECUTE FUNCTION zz_revert_scrub()`)
  try {
    const result = await eraseCustomerPersonalData(fx.customerId, { trigger: 'ON_REQUEST', userId: null })
    assert.equal(result.success, false, 'the erasure reports failure')
  } finally {
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS zz_revert_scrub ON "accounting_events"`)
    await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS zz_revert_scrub()`)
  }
  assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })).erasedAt, null, 'rolled back: the order is not erased')
  assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })).customerName, NAME)
  assert.equal((await db.customer.findUniqueOrThrow({ where: { id: fx.customerId } })).gdprAnonymisedAt, null)
  // And with the real function the erasure then succeeds (the failure was the injected one).
  assert.equal((await eraseCustomerPersonalData(fx.customerId, { trigger: 'ON_REQUEST', userId: null })).success, true)
})

test('[derived copies] "remaining" counts every store: one dirty row in each is reported on its own', { skip }, async (t) => {
  const db = await loadDb()
  const fx = await fixture(db)
  t.after(() => fx.cleanup())
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const { reconcileDerivedCopies } = await import('@/lib/domain/erasure/derived-copies')
  assert.equal((await eraseCustomerPersonalData(fx.customerId, { trigger: 'ON_REQUEST', userId: null })).success, true)
  const log = await db.accountingEventLog.findFirstOrThrow({ where: { accountingEventId: fx.ids.pendingEvent } })
  const note = await db.notification.findFirstOrThrow({ where: { actionUrl: `/sales/${fx.orderId}` } })
  const dirtyOne: Array<[string, (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<unknown>]> = [
    ['event', (tx) => tx.accountingEvent.update({ where: { id: fx.ids.pendingEvent }, data: { linesJson: contactDoc(NAME, EMAIL) } })],
    ['event log body', (tx) => tx.accountingEventLog.update({ where: { id: log.id }, data: { metadata: { enqueuedLinesJson: contactDoc(NAME, EMAIL) } } })],
    ['event log message', (tx) => tx.accountingEventLog.update({ where: { id: log.id }, data: { message: `echo ${NAME}` } })],
    ['sync error', (tx) => tx.accountingSyncLog.update({ where: { id: fx.ids.syncFailed }, data: { errorMessage: `echo ${NAME}` } })],
    ['notification', (tx) => tx.notification.update({ where: { id: note.id }, data: { message: NAME } })],
  ]
  for (const [label, dirty] of dirtyOne) {
    await withTriggersOff(db, dirty)
    // Zero rounds: nothing is drained, only counted.
    const counted = await reconcileDerivedCopies(db, 500, 0)
    assert.equal(counted.remaining, 1, `${label}: counted`)
    assert.equal(counted.changed, 0)
    const drained = await reconcileDerivedCopies(db)
    assert.equal(drained.remaining, 0, `${label}: drained`)
    assert.ok(drained.changed >= 1)
  }
})

test('[derived copies] refund-keyed rows: later writers are held, and the reconcile reaches them', { skip }, async (t) => {
  const db = await loadDb()
  const fx = await fixture(db)
  t.after(() => fx.cleanup())
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const { reconcileDerivedCopies } = await import('@/lib/domain/erasure/derived-copies')
  assert.equal((await eraseCustomerPersonalData(fx.customerId, { trigger: 'ON_REQUEST', userId: null })).success, true)
  // Triggers: a refund's event and sync row written after the erasure.
  const ev = await db.accountingEvent.create({ data: { type: 'CREDIT_NOTE', sourceEntityType: 'SalesOrderRefund', sourceEntityId: fx.refundId, businessDate: new Date('2026-11-03'), status: 'PENDING', idempotencyKey: `derived-${randomUUID()}`, linesJson: contactDoc(NAME, EMAIL), currency: 'GBP' } as never })
  assert.deepEqual((ev.linesJson as { contact: unknown }).contact, { name: PLACEHOLDER })
  const sync = await db.accountingSyncLog.update({ where: { id: fx.ids.refundSync }, data: { errorMessage: `late ${NAME}` } })
  assert.equal(sync.errorMessage, MARKER)
  // Reconcile: the same rows written with the triggers off.
  await withTriggersOff(db, async (tx) => {
    await tx.accountingEvent.update({ where: { id: fx.ids.refundEvent }, data: { linesJson: contactDoc(NAME, EMAIL) } })
    await tx.accountingSyncLog.update({ where: { id: fx.ids.refundSync }, data: { errorMessage: `late ${NAME}` } })
  })
  const r = await reconcileDerivedCopies(db)
  assert.equal(r.remaining, 0)
  assert.ok(r.changed >= 2)
  assert.deepEqual(((await db.accountingEvent.findUniqueOrThrow({ where: { id: fx.ids.refundEvent } })).linesJson as { contact: unknown }).contact, { name: PLACEHOLDER })
  assert.equal((await db.accountingSyncLog.findUniqueOrThrow({ where: { id: fx.ids.refundSync } })).errorMessage, MARKER)
})

test('[derived copies] every store has its own fail-closed re-check: a write that undoes the scrub in ANY store rolls the erasure back', { skip }, async (t) => {
  const db = await loadDb()
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const stores: Array<{ label: string; table: string; fn: string; body: string }> = [
    { label: 'event logs', table: 'accounting_event_logs', fn: 'zz_revert_logs', body: `NEW."metadata" := OLD."metadata"; NEW."message" := OLD."message";` },
    { label: 'sync rows', table: 'accounting_sync_logs', fn: 'zz_revert_sync', body: `NEW."errorMessage" := OLD."errorMessage";` },
  ]
  for (const s of stores) {
    const fx = await fixture(db)
    t.after(() => fx.cleanup())
    await db.accountingEventLog.create({ data: { accountingEventId: fx.ids.pendingEvent, action: 'failed_from_sync_log', message: `echo ${NAME}` } })
    await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION ${s.fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${s.body} RETURN NEW; END $$`)
    await db.$executeRawUnsafe(`CREATE TRIGGER ${s.fn} BEFORE UPDATE ON "${s.table}" FOR EACH ROW EXECUTE FUNCTION ${s.fn}()`)
    try {
      assert.equal((await eraseCustomerPersonalData(fx.customerId, { trigger: 'ON_REQUEST', userId: null })).success, false, `${s.label}: the erasure reports failure`)
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${s.fn} ON "${s.table}"`)
      await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${s.fn}()`)
    }
    assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: fx.orderId } })).erasedAt, null, `${s.label}: rolled back`)
  }
})

test('[derived copies] an event-log body that has no contact block is left exactly as it is (and never blocks an erasure)', { skip }, async (t) => {
  const db = await loadDb()
  const fx = await fixture(db)
  t.after(() => fx.cleanup())
  const { eraseCustomerPersonalData } = await import('@/lib/domain/erasure/erase-personal-data')
  const body = { kind: 'journal', lines: [{ account: '200', amount: 5 }] }
  const log = await db.accountingEventLog.create({ data: { accountingEventId: fx.ids.pendingEvent, action: 'payload_superseded', metadata: { enqueuedLinesJson: body } } })
  assert.equal((await eraseCustomerPersonalData(fx.customerId, { trigger: 'ON_REQUEST', userId: null })).success, true)
  assert.deepEqual((await db.accountingEventLog.findUniqueOrThrow({ where: { id: log.id } })).metadata, { enqueuedLinesJson: body })
  const later = await db.accountingEventLog.create({ data: { accountingEventId: fx.ids.pendingEvent, action: 'payload_superseded', metadata: { enqueuedLinesJson: body } } })
  assert.deepEqual(later.metadata, { enqueuedLinesJson: body })
})

// ── DURABLE RECONCILE: an erased order stays a subject until a COMPLETED pass proves it clean (no time window) ──

const DAY = 24 * 3600 * 1000
type Db = Awaited<ReturnType<typeof loadDb>>
/** A root-client look-alike whose raw statements can be intercepted. */
const wrapClient = (db: Db, over: { $queryRaw: unknown; $executeRaw: unknown }) => ({ ...over, $transaction: db.$transaction.bind(db) }) as unknown as Db

/** An order with one dirty (identity-carrying) pending event, erased `ageMs` ago by a bare marker (no erasure run: the stale-snapshot writer's copy is what the reconcile must find). */
async function staleSubject(db: Db, ageMs: number, tag: string) {
  const order = await makeOrder(db, null, NAME, `${tag}.${EMAIL}`)
  const event = await db.accountingEvent.create({ data: { type: 'INVOICE', sourceEntityType: 'SalesOrder', sourceEntityId: order.id, businessDate: new Date('2026-11-02'), status: 'PENDING', idempotencyKey: `derived-${randomUUID()}`, linesJson: contactDoc(NAME, `${tag}.${EMAIL}`), currency: 'GBP' } as never })
  await db.$executeRaw`UPDATE "sales_orders" SET "erasedAt" = ${new Date(Date.now() - ageMs)}::timestamp WHERE "id" = ${order.id}`
  return {
    orderId: order.id, eventId: event.id,
    verifiedAt: async () => (await db.salesOrder.findUniqueOrThrow({ where: { id: order.id }, select: { derivedCopiesVerifiedAt: true } })).derivedCopiesVerifiedAt,
    contact: async () => dump((await db.accountingEvent.findUniqueOrThrow({ where: { id: event.id } })).linesJson),
    async cleanup() {
      await db.accountingEventLog.deleteMany({ where: { accountingEventId: event.id } })
      await db.accountingEvent.deleteMany({ where: { id: event.id } })
      await db.activityLog.deleteMany({ where: { entityId: order.id } })
      await db.salesOrder.deleteMany({ where: { id: order.id } })
    },
  }
}

test('[derived copies] a subject erased 10 days ago with a leftover copy and no prior completed pass is repaired and then stamped verified', { skip }, async (t) => {
  const db = await loadDb()
  const { reconcileDerivedCopies } = await import('@/lib/domain/erasure/derived-copies')
  const s = await staleSubject(db, 10 * DAY, 'ten')
  t.after(() => s.cleanup())
  assert.match(await s.contact(), /example\.test/, 'PRECONDITION: the copy carries the identity')
  assert.equal(await s.verifiedAt(), null)
  const r = await reconcileDerivedCopies(db)
  assert.ok(r.changed >= 1)
  assert.equal(r.remaining, 0)
  assert.doesNotMatch(await s.contact(), /example\.test/)
  assert.ok(await s.verifiedAt(), 'a completed pass stamps it')
})

test('[derived copies] a failing subject is isolated and reported, nothing is stamped for it, and the next run retries it', { skip }, async (t) => {
  const db = await loadDb()
  const { reconcileDerivedCopies } = await import('@/lib/domain/erasure/derived-copies')
  const s = await staleSubject(db, 10 * DAY, 'throw')
  t.after(() => s.cleanup())
  const failing = failingFor(db, s.orderId)
  const failedRun = await reconcileDerivedCopies(failing)
  assert.ok(failedRun.failed >= 1, 'the failure is isolated and reported, not thrown')
  assert.equal(await s.verifiedAt(), null, 'a failed pass marks nothing done')
  const retry = await reconcileDerivedCopies(db)
  assert.equal(retry.remaining, 0)
  assert.ok(retry.subjects >= 1)
  assert.doesNotMatch(await s.contact(), /example\.test/)
  assert.ok(await s.verifiedAt())
})

test('[derived copies] a pass that leaves rows behind (cap hit) stamps nothing', { skip }, async (t) => {
  const db = await loadDb()
  const { reconcileDerivedCopies } = await import('@/lib/domain/erasure/derived-copies')
  const s = await staleSubject(db, 10 * DAY, 'cap')
  t.after(() => s.cleanup())
  const capped = await reconcileDerivedCopies(db, 500, 0)
  assert.ok(capped.remaining > 0)
  assert.equal(await s.verifiedAt(), null)
  assert.equal((await reconcileDerivedCopies(db)).remaining, 0)
  assert.ok(await s.verifiedAt())
})

test('[derived copies] a verified subject is not scanned again; an erasure younger than the settle margin is repaired but not stamped yet', { skip }, async (t) => {
  const db = await loadDb()
  const { reconcileDerivedCopies } = await import('@/lib/domain/erasure/derived-copies')
  const old = await staleSubject(db, 10 * DAY, 'verified')
  const fresh = await staleSubject(db, 60_000, 'fresh')
  t.after(async () => { await old.cleanup(); await fresh.cleanup() })
  const first = await reconcileDerivedCopies(db)
  assert.equal(first.remaining, 0)
  assert.ok(await old.verifiedAt())
  assert.equal(await fresh.verifiedAt(), null, 'one minute after the erasure it is not settled')
  assert.doesNotMatch(await fresh.contact(), /example\.test/, 'but it is already repaired')
  // The verified subject gets a new dirty copy: it is out of scope, so a run leaves it alone (this is the contract: verified = done).
  await withTriggersOff(db, (tx) => tx.accountingEvent.update({ where: { id: old.eventId }, data: { linesJson: contactDoc(NAME, `verified.${EMAIL}`) } }))
  const second = await reconcileDerivedCopies(db)
  assert.match(await old.contact(), /example\.test/, 'not re-scanned')
  assert.equal(second.remaining, 0)
  // The pending (unsettled) one was re-examined.
  assert.ok(second.subjects >= 1)
  // A later erasure of the same order (customer anonymised after the stamp) makes it pending again.
  const customer = await db.customer.create({ data: { firstName: 'Late', lastName: 'Erased', email: `late.${EMAIL}` } })
  t.after(async () => { await db.customer.deleteMany({ where: { id: customer.id } }) })
  await db.$executeRaw`UPDATE "sales_orders" SET "customerId" = ${customer.id} WHERE "id" = ${old.orderId}`
  await db.$executeRaw`UPDATE "sales_orders" SET "derivedCopiesVerifiedAt" = now() - interval '5 days' WHERE "id" = ${old.orderId}`
  await db.$executeRaw`UPDATE "customers" SET "gdprAnonymisedAt" = now() - interval '2 hours' WHERE "id" = ${customer.id}`
  const third = await reconcileDerivedCopies(db)
  assert.doesNotMatch(await old.contact(), /example\.test/, 'a later erasure is a subject again')
  assert.equal(third.remaining, 0)
})

test('[derived copies] the subject batch is respected, oldest erasure first; the backlog drains over several runs', { skip }, async (t) => {
  const db = await loadDb()
  const { reconcileDerivedCopies } = await import('@/lib/domain/erasure/derived-copies')
  // Older than any other erased order in the scratch database, so these come first.
  const subjects = [] as Awaited<ReturnType<typeof staleSubject>>[]
  for (let i = 0; i < 5; i++) subjects.push(await staleSubject(db, 4000 * DAY - i * DAY, `batch${i}`)) // i=0 is the oldest
  t.after(async () => { for (const s of subjects) await s.cleanup() })
  const r1 = await reconcileDerivedCopies(db, 500, 20, 2)
  assert.equal(r1.subjects, 2)
  assert.equal(r1.verified, 2)
  assert.ok(await subjects[0]!.verifiedAt() && await subjects[1]!.verifiedAt(), 'the two oldest')
  assert.equal(await subjects[2]!.verifiedAt(), null)
  assert.match(await subjects[4]!.contact(), /example\.test/, 'the newest is untouched by run 1')
  assert.ok(r1.pending >= 3)
  const r2 = await reconcileDerivedCopies(db, 500, 20, 2)
  assert.equal(r2.subjects, 2)
  assert.ok(await subjects[2]!.verifiedAt() && await subjects[3]!.verifiedAt())
  const r3 = await reconcileDerivedCopies(db, 500, 20, 2)
  assert.ok(await subjects[4]!.verifiedAt())
  assert.equal(r3.remaining, 0)
  assert.doesNotMatch(await subjects[4]!.contact(), /example\.test/)
})

/** A client that throws for every statement that names `badId` and not `goodId` (the pick-wide attempt stamp names both and so passes). */
function failingFor(db: Db, badId: string) {
  const guard = (a: unknown[]) => { const j = JSON.stringify(a); if (j.includes(badId) && !j.includes('sales_orders')) throw new Error('boom for one subject') }
  return wrapClient(db, {
    $queryRaw: (...a: unknown[]) => { guard(a); return (db.$queryRaw as (...x: unknown[]) => unknown)(...a) },
    $executeRaw: (...a: unknown[]) => { guard(a); return (db.$executeRaw as (...x: unknown[]) => unknown)(...a) },
  })
}

test('[derived copies] one subject that always fails does not block the others, and does not pin the head of the queue', { skip }, async (t) => {
  const db = await loadDb()
  const { reconcileDerivedCopies } = await import('@/lib/domain/erasure/derived-copies')
  const bad = await staleSubject(db, 4100 * DAY, 'bad')
  const good1 = await staleSubject(db, 4099 * DAY, 'good1')
  const good2 = await staleSubject(db, 4098 * DAY, 'good2')
  t.after(async () => { await bad.cleanup(); await good1.cleanup(); await good2.cleanup() })
  const client = failingFor(db, bad.orderId)
  const r1 = await reconcileDerivedCopies(client, 500, 20, 2) // picks bad (oldest) and good1
  assert.equal(r1.failed, 1)
  assert.ok(await good1.verifiedAt(), 'the clean subject beside the failing one is stamped')
  assert.equal(await bad.verifiedAt(), null)
  const r2 = await reconcileDerivedCopies(client, 500, 20, 2) // bad was attempted last, so the NEWER subject goes first
  assert.ok(await good2.verifiedAt(), 'a newer subject is reached although the oldest keeps failing')
  assert.ok(r2.failed >= 1)
  assert.equal(await bad.verifiedAt(), null)
  assert.match(await bad.contact(), /example\.test/, 'still pending, never falsely stamped')
})

test('[derived copies] a fresh erasure is scrubbed on every run even when the backlog is larger than the subject batch', { skip }, async (t) => {
  const db = await loadDb()
  const { reconcileDerivedCopies } = await import('@/lib/domain/erasure/derived-copies')
  const olds = [await staleSubject(db, 4200 * DAY, 'bl1'), await staleSubject(db, 4199 * DAY, 'bl2'), await staleSubject(db, 4198 * DAY, 'bl3')]
  const fresh = await staleSubject(db, 60_000, 'fresh2')
  t.after(async () => { for (const s of [...olds, fresh]) await s.cleanup() })
  const r = await reconcileDerivedCopies(db, 500, 20, 1)
  assert.doesNotMatch(await fresh.contact(), /example\.test/, 'scrubbed despite a backlog of three and a batch of one')
  assert.equal(await fresh.verifiedAt(), null, 'inside the settle margin: scrubbed, not stamped')
  assert.ok(await olds[0]!.verifiedAt())
  assert.equal(await olds[1]!.verifiedAt(), null, 'the batch of one is respected for the backlog')
  assert.ok(r.pending >= 3)
})

test('[derived copies] an anonymisation that lands between the pick and the stamp is not stamped without its settle margin', { skip }, async (t) => {
  const db = await loadDb()
  const { reconcileDerivedCopies } = await import('@/lib/domain/erasure/derived-copies')
  const s = await staleSubject(db, 10 * DAY, 'race')
  const customer = await db.customer.create({ data: { firstName: 'Race', lastName: 'Erased', email: `race.${EMAIL}` } })
  t.after(async () => { await s.cleanup(); await db.customer.deleteMany({ where: { id: customer.id } }) })
  await db.$executeRaw`UPDATE "sales_orders" SET "customerId" = ${customer.id} WHERE "id" = ${s.orderId}`
  let hooked = false
  const hook = wrapClient(db, {
    $queryRaw: (...a: unknown[]) => (db.$queryRaw as (...x: unknown[]) => unknown)(...a),
    $executeRaw: async (...a: unknown[]) => {
      if (!hooked) { hooked = true; await db.$executeRaw`UPDATE "customers" SET "gdprAnonymisedAt" = now() - interval '30 minutes' WHERE "id" = ${customer.id}` } // started just before the pass, committed after the pick
      return (db.$executeRaw as (...x: unknown[]) => unknown)(...a)
    },
  })
  const r = await reconcileDerivedCopies(hook, 500, 20, 5)
  assert.ok(hooked)
  assert.equal(r.remaining, 0)
  assert.equal(await s.verifiedAt(), null, 'not stamped: the new erasure has not settled')
  await db.$executeRaw`UPDATE "customers" SET "gdprAnonymisedAt" = now() - interval '2 hours' WHERE "id" = ${customer.id}`
  await reconcileDerivedCopies(db)
  assert.ok(await s.verifiedAt(), 'stamped once it has settled')
})

test('[derived copies] a set statement that fails falls back per subject: the bad subject is isolated, the others are scrubbed and stamped in the same run', { skip }, async (t) => {
  const db = await loadDb()
  const { reconcileDerivedCopies } = await import('@/lib/domain/erasure/derived-copies')
  const bad = await staleSubject(db, 4300 * DAY, 'sfb')
  const a = await staleSubject(db, 4299 * DAY, 'sfa')
  const b = await staleSubject(db, 4298 * DAY, 'sfc')
  t.after(async () => { await bad.cleanup(); await a.cleanup(); await b.cleanup() })
  const r = await reconcileDerivedCopies(failingFor(db, bad.orderId), 500, 20, 3)
  assert.equal(r.failed, 1)
  assert.ok(r.changed >= 2)
  assert.ok(await a.verifiedAt() && await b.verifiedAt())
  assert.doesNotMatch(await a.contact() + await b.contact(), /example\.test/)
  assert.equal(await bad.verifiedAt(), null)
})
