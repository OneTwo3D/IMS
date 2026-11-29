import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { loadEnv } from './po-landed-fixtures'

/**
 * o3d-pnc8p: THE TWO ACKNOWLEDGEMENTS that close refund-parity records, against a real PostgreSQL.
 *   "Settled outside IMS"  closes a parity hold (a QUARANTINED park carrying PARITY_NO_MANUAL_RECORD): creates nothing, records who and why, and is refused for
 *                          any other park. Two operators at once: exactly one closes it.
 *   "Repayment applied"    the ONLY way an open fee repayment (a refund with eas_fee_gap_foreign > 0) is cleared, as o3d-ioss-xero 0.2.6 keeps
 *                          `_o3d_ioss_fee_open`; closing the repayment's own park does NOT clear it. Two at once: exactly one.
 * Every row this file writes is back-dated and named by a random tag, so leftovers from other files (or earlier runs) cannot be confused with them.
 */
const RUN = process.env.RUN_DB_CONCURRENCY_TESTS === '1'
const SKIP = { skip: !RUN && 'set RUN_DB_CONCURRENCY_TESTS=1' } as const

const session = { user: { id: '', name: 'Ack Tester', email: 'ack@example.test', role: 'ADMIN' } }
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => session,
    requireInternalUser: async () => session,
    requireRole: async () => session,
    requireFreshPermission: async () => session,
  },
})
mock.module('next/cache', { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } })
// #1127 R1 L10: the Xero credit-note lookup the acknowledgements verify against; the real module, with the one read-only call answered here.
const liveCreditNotes = new Set(['CN-11629'])
const lookups: string[] = []
/** The Reference the found credit note carries (#1127 R2 L4: it must name the order or the refund). */
let foundReference: string | null = null
/** What the (mocked, read-only) Xero status read of the held credit note answers; null = the read fails. */
let creditNoteStatus: string | null = 'AUTHORISED'
const statusReads: string[] = []
let creditNoteType = 'ACCRECCREDIT'
let creditNoteTotal: number | null = 17.08
/** The Reference Xero now shows on the held credit note; each test sets it to name its refund. */
let creditNoteReference: string | null = null
/** Runs inside the status read: a change another writer makes after the action read the hold and before it writes. */
let afterStatusRead: (() => Promise<void>) | null = null
let lookupMocked = false
/** Registered before the actions module is first imported (the first fixture call). Not at top level: this tier compiles to CommonJS. */
async function mockLookup() {
  if (lookupMocked) return
  lookupMocked = true
  const realCreditNotes = await import('../../lib/connectors/xero/order-credit-notes.ts')
  mock.module('@/lib/connectors/xero/order-credit-notes', {
    namedExports: {
      ...realCreditNotes,
      readSalesCreditNoteStatus: async (id: string) => {
        statusReads.push(id)
        await afterStatusRead?.()
        return creditNoteStatus === null ? { ok: false, error: 'HTTP 503' } : { ok: true, status: creditNoteStatus, number: `N-${id}`, type: creditNoteType, total: creditNoteTotal, reference: creditNoteReference }
      },
      lookupSalesCreditNoteByNumber: async (number: string) => {
        lookups.push(number)
        return { ok: true, found: liveCreditNotes.has(number) ? [{ creditNoteId: `id-${number}`, status: 'AUTHORISED', reference: foundReference, total: 3 }] : [] }
      },
    },
  })
}

const LONG_AGO = new Date(Date.UTC(2001, 0, 1))

async function fixtures(t: { after: (fn: () => Promise<void>) => void }) {
  loadEnv()
  await mockLookup()
  const { db } = await import('@/lib/db')
  const { PARITY_NO_MANUAL_RECORD } = await import('@/lib/domain/sales/refund-cn-parity')
  const tag = `ack${randomUUID().slice(0, 8)}`
  const user = await db.user.create({ data: { email: `${tag}@example.test`, name: 'Ack Tester', passwordHash: 'x' }, select: { id: true } })
  session.user.id = user.id
  const order = await db.salesOrder.create({
    data: { orderNumber: tag, status: 'PROCESSING', currency: 'EUR', fxRateToBase: 1, subtotalForeign: 20.86, totalForeign: 20.86, subtotalBase: 20.86, totalBase: 20.86, taxForeign: 3.10, taxBase: 3.10, createdAt: LONG_AGO } as never,
    select: { id: true },
  })
  const park = (externalId: string, message: string) => db.shoppingSyncLog.create({
    data: { connector: 'woocommerce', direction: 'FROM_CONNECTOR', entityType: 'SalesOrder', entityId: order.id, recordKind: 'WC_REFUND_PARK', status: 'QUARANTINED', externalId, errorMessage: message, createdAt: LONG_AGO } as never,
    select: { id: true },
  })
  const parityExternalId = `${Date.now()}1`
  const parityHold = await park(parityExternalId, `WooCommerce refund 166130 refunds no goods.${PARITY_NO_MANUAL_RECORD}`)
  const ordinary = await park(`${Date.now()}2`, 'This refund is monetary-only and the VAT basis could not be determined.')
  const refund = await db.salesOrderRefund.create({
    data: { orderId: order.id, totalForeign: 17.08, totalBase: 17.08, creditNoteNumber: `CN-${tag}`, externalRefundId: Math.floor(Math.random() * 1_000_000_000) + 1, easFeeGapForeign: 3, storefrontAmountForeign: 17.86, createdAt: LONG_AGO } as never,
    select: { id: true },
  })
  t.after(async () => {
    await db.activityLog.deleteMany({ where: { OR: [{ entityId: order.id }, { userId: user.id }] } })
    await db.shoppingSyncLog.deleteMany({ where: { entityId: order.id } })
    await db.salesOrderRefund.deleteMany({ where: { orderId: order.id } })
    await db.salesOrder.deleteMany({ where: { id: order.id } })
    await db.user.deleteMany({ where: { id: user.id } })
  })
  return { db, order, parityHold, parityExternalId, ordinary, refund }
}

test('[pnc8p] "Settled outside IMS" closes a parity hold, creates nothing, records who and why; refused for any other park and without a reason; two at once close it once', SKIP, async (t) => {
  const f = await fixtures(t)
  const actions = await import('@/app/actions/sync-exceptions')
  const { SETTLED_OUTSIDE_IMS_NOTE_PREFIX } = await import('@/lib/domain/sales/refund-cn-parity')

  assert.equal((await actions.acknowledgeRefundParkSettledOutsideIms(f.parityHold.id, '   ', 'CN-11629')).success, false, 'a reason is required')
  assert.equal((await actions.acknowledgeRefundParkSettledOutsideIms(f.parityHold.id, 'done', '')).success, false, 'a credit note number is required')
  const unknown = await actions.acknowledgeRefundParkSettledOutsideIms(f.parityHold.id, 'done', 'CN-99999')
  assert.equal(unknown.success, false, 'a credit note Xero does not hold is refused')
  assert.match(String(unknown.error), /Xero holds no live sales credit note numbered CN-99999/)
  assert.deepEqual(lookups, ['CN-99999'], 'checked in Xero')
  assert.equal((await f.db.shoppingSyncLog.findUniqueOrThrow({ where: { id: f.parityHold.id } })).status, 'QUARANTINED', 'nothing changed')
  const other = await actions.acknowledgeRefundParkSettledOutsideIms(f.ordinary.id, 'done in Xero', 'CN-11629')
  assert.equal(other.success, false)
  assert.match(String(other.error), /Only a refund held by the storefront refund parity checks/)
  assert.equal((await f.db.shoppingSyncLog.findUniqueOrThrow({ where: { id: f.ordinary.id } })).status, 'QUARANTINED', 'the ordinary park is untouched')

  // #1127 R2 L4: a live credit note that names neither the order nor this refund is refused.
  foundReference = 'someone else 170000'
  const foreign = await actions.acknowledgeRefundParkSettledOutsideIms(f.parityHold.id, 'done', 'CN-11629')
  assert.equal(foreign.success, false)
  assert.match(String(foreign.error), /names neither this order nor refund/)
  foundReference = f.parityExternalId
  // #1127 R2 MED-6: "no credit note needed" is only for the VAT-only hold.
  const noCn = await actions.acknowledgeRefundParkSettledOutsideIms(f.parityHold.id, 'done', null, { noCreditNoteNeeded: true })
  assert.equal(noCn.success, false)
  assert.match(String(noCn.error), /Only a VAT-only refund can be closed without naming a credit note/)
  const refundsBefore = await f.db.salesOrderRefund.count({ where: { orderId: f.order.id } })
  const [a, b] = await Promise.all([
    actions.acknowledgeRefundParkSettledOutsideIms(f.parityHold.id, 'CN-11629 raised in Xero by the accountant', 'CN-11629'),
    actions.acknowledgeRefundParkSettledOutsideIms(f.parityHold.id, 'CN-11629 raised in Xero by the accountant', 'CN-11629'),
  ])
  assert.equal([a, b].filter((r) => r.success).length, 1, `exactly one closes it: ${JSON.stringify([a, b])}`)
  const closed = await f.db.shoppingSyncLog.findUniqueOrThrow({ where: { id: f.parityHold.id } })
  assert.equal(closed.status, 'SYNCED')
  assert.ok(closed.errorMessage?.startsWith(SETTLED_OUTSIDE_IMS_NOTE_PREFIX))
  assert.match(closed.errorMessage ?? '', /Ack Tester: CN-11629 raised in Xero by the accountant \(settled with Xero credit note CN-11629\)/)
  assert.match(closed.errorMessage ?? '', /The hold it closed: WooCommerce refund 166130 refunds no goods/)
  assert.equal(await f.db.salesOrderRefund.count({ where: { orderId: f.order.id } }), refundsBefore, 'nothing was created')
  const logs = await f.db.activityLog.findMany({ where: { entityId: f.order.id, action: 'refund_park_settled_outside_ims' }, select: { userId: true, metadata: true } })
  assert.equal(logs.length, 1)
  assert.equal(logs[0]!.userId, session.user.id)
  assert.equal((logs[0]!.metadata as { reason?: string }).reason, 'CN-11629 raised in Xero by the accountant')
  // It no longer blocks the order: it is not an active park.
  const { activeRefundParkWhere } = await import('@/lib/domain/sales/refund-park-recovery')
  assert.equal(await f.db.shoppingSyncLog.count({ where: { ...activeRefundParkWhere(), id: f.parityHold.id } }), 0)
  // The open fee repayment on the earlier refund is a record of its own: closing the repayment's park did NOT clear it.
  assert.equal((await f.db.salesOrderRefund.findUniqueOrThrow({ where: { id: f.refund.id } })).feeRepaymentAppliedAt, null)
})

test('[pnc8p case 8] "Repayment applied" is the only way an open fee repayment is cleared: it records who, when and what; a second (or concurrent) acknowledgement changes nothing', SKIP, async (t) => {
  const f = await fixtures(t)
  const actions = await import('@/app/actions/sync-exceptions')
  assert.equal((await actions.acknowledgeFeeRepaymentApplied(f.refund.id, '')).success, false)
  const [a, b] = await Promise.all([
    actions.acknowledgeFeeRepaymentApplied(f.refund.id, '3.00 repayment applied to the credit note in Xero'),
    actions.acknowledgeFeeRepaymentApplied(f.refund.id, '3.00 repayment applied to the credit note in Xero'),
  ])
  assert.equal([a, b].filter((r) => r.success).length, 1, `exactly one: ${JSON.stringify([a, b])}`)
  const row = await f.db.salesOrderRefund.findUniqueOrThrow({ where: { id: f.refund.id } })
  assert.ok(row.feeRepaymentAppliedAt)
  assert.equal(row.feeRepaymentAppliedBy, session.user.id)
  assert.equal(row.feeRepaymentAppliedNote, 'Ack Tester: 3.00 repayment applied to the credit note in Xero')
  assert.equal(Number(row.easFeeGapForeign), 3, 'the fee-gap figures stay as recorded')
  assert.equal(await f.db.activityLog.count({ where: { entityId: f.order.id, action: 'refund_fee_repayment_applied' } }), 1)
  const again = await actions.acknowledgeFeeRepaymentApplied(f.refund.id, 'again')
  assert.equal(again.success, false)
  assert.match(String(again.error), /no longer open/)
})

test('[#1127 R1 M6] "Not a duplicate" records the operator\'s acknowledgement on the refund and releases that one credit note from the hold; it changes nothing else and is audited', SKIP, async (t) => {
  const f = await fixtures(t)
  const actions = await import('@/app/actions/sync-exceptions')
  await f.db.salesOrderRefund.update({ where: { id: f.refund.id }, data: { creditNoteDuplicateHold: [{ creditNoteId: 'cn-a', creditNoteNumber: 'CN-11001', status: 'PAID', total: 17.86, date: '2026-11-10' }, { creditNoteId: 'cn-b', creditNoteNumber: 'CN-11002', status: 'AUTHORISED', total: 17.86, date: null }] } })
  assert.equal((await actions.acknowledgeCreditNoteNotDuplicate(f.refund.id, 'cn-a', '')).success, false, 'a reason is required')
  assert.equal((await actions.acknowledgeCreditNoteNotDuplicate(f.refund.id, 'cn-zzz', 'x')).success, false, 'only a held credit note')
  const ok = await actions.acknowledgeCreditNoteNotDuplicate(f.refund.id, 'CN-A'.toLowerCase(), 'CN-11001 is refund 158690\'s, raised by Xeroom')
  assert.equal(ok.success, true, JSON.stringify(ok))
  const row = await f.db.salesOrderRefund.findUniqueOrThrow({ where: { id: f.refund.id }, select: { creditNoteDuplicateHold: true, creditNoteNotDuplicate: true } })
  assert.deepEqual((row.creditNoteDuplicateHold as Array<{ creditNoteId: string }>).map((cn) => cn.creditNoteId), ['cn-b'], 'the other one stays held')
  const acks = row.creditNoteNotDuplicate as Array<{ creditNoteId: string; by: string; reason: string }>
  assert.deepEqual(acks.map((a) => [a.creditNoteId, a.by, a.reason]), [['cn-a', 'Ack Tester', 'CN-11001 is refund 158690\'s, raised by Xeroom']])
  assert.equal(await f.db.activityLog.count({ where: { entityId: f.order.id, action: 'credit_note_not_duplicate_acknowledged' } }), 1)
  assert.equal((await actions.acknowledgeCreditNoteNotDuplicate(f.refund.id, 'cn-b', 'also not')).success, true)
  assert.equal((await f.db.salesOrderRefund.findUniqueOrThrow({ where: { id: f.refund.id }, select: { creditNoteDuplicateHold: true } })).creditNoteDuplicateHold, null, 'the hold is cleared with its last credit note')
})

test('[#1127 R2 MED-6] the VAT-only hold closes with "no credit note needed", its reason recorded, and no Xero lookup', SKIP, async (t) => {
  const f = await fixtures(t)
  const actions = await import('@/app/actions/sync-exceptions')
  const { vatOnlyRefundHold } = await import('@/lib/domain/sales/refund-cn-parity')
  const vat = await f.db.shoppingSyncLog.create({
    data: { connector: 'woocommerce', direction: 'FROM_CONNECTOR', entityType: 'SalesOrder', entityId: f.order.id, recordKind: 'WC_REFUND_PARK', status: 'QUARANTINED', externalId: `${Date.now()}9`, errorMessage: vatOnlyRefundHold({ refundId: 159049, amount: '29.67', currency: 'EUR' }), createdAt: new Date(Date.UTC(2001, 0, 1)) } as never,
    select: { id: true },
  })
  const before = lookups.length
  const ok = await actions.acknowledgeRefundParkSettledOutsideIms(vat.id, 'invoice 141.30 is zero-rated in Xero', null, { noCreditNoteNeeded: true })
  assert.equal(ok.success, true, JSON.stringify(ok))
  assert.equal(lookups.length, before, 'no credit note to look up')
  const closed = await f.db.shoppingSyncLog.findUniqueOrThrow({ where: { id: vat.id } })
  assert.equal(closed.status, 'SYNCED')
  assert.match(closed.errorMessage ?? '', /no credit note needed: invoice 141\.30 is zero-rated in Xero/)
})

// ---------------------------------------------------------------------------------------------------------------------------------------------
// #1127 follow-ups L2/L3: "It is this refund's" (confirmCreditNoteIsThisRefunds)
// ---------------------------------------------------------------------------------------------------------------------------------------------

async function heldRefund(f: Awaited<ReturnType<typeof fixtures>>, type: 'CREDIT_NOTE' | 'CREDIT_NOTE_ALLOCATION', held: string[] = ['held-cn']) {
  const row = await f.db.accountingSyncLog.create({
    data: { connector: 'xero', type, status: 'FAILED', referenceType: 'SalesOrderRefund', referenceId: f.refund.id, payload: {}, attemptRevision: 1, retryCount: 1, errorMessage: 'held as a possible duplicate' },
    select: { id: true },
  })
  const named = await f.db.salesOrderRefund.findUniqueOrThrow({ where: { id: f.refund.id }, select: { externalRefundId: true } })
  creditNoteReference = String(named.externalRefundId); creditNoteType = 'ACCRECCREDIT'; creditNoteTotal = 17.08
  await f.db.salesOrderRefund.update({
    where: { id: f.refund.id },
    data: { creditNoteDuplicateHold: held.map((id) => ({ creditNoteId: id, creditNoteNumber: `N-${id}`, status: 'AUTHORISED', total: 17.08, date: '2026-11-20', rowId: row.id })) },
  })
  return row
}

test('[#1127 follow-up L2/L3] "It is this refund\'s" on a held CREATE: Xero is read now, the row is settled, the refund takes the credit note, the hold is cleared from a FRESH read, and the why is recorded with what the operator saw', SKIP, async (t) => {
  const f = await fixtures(t)
  const actions = await import('@/app/actions/sync-exceptions')
  creditNoteStatus = 'AUTHORISED'; statusReads.length = 0
  const row = await heldRefund(f, 'CREDIT_NOTE', ['held-cn', 'other-cn'])
  assert.equal((await actions.confirmCreditNoteIsThisRefunds(f.refund.id, 'held-cn', '  ')).success, false, 'a why is required')
  assert.equal((await actions.confirmCreditNoteIsThisRefunds(f.refund.id, 'held-cn', 'x'.repeat(501))).success, false, 'and bounded')
  const done = await actions.confirmCreditNoteIsThisRefunds(f.refund.id, 'held-cn', 'CN raised by hand for this refund, confirmed with the accountant')
  assert.equal(done.success, true, JSON.stringify(done))
  assert.deepEqual(statusReads, ['held-cn'], 'the held credit note\'s status was read from Xero once')
  const settled = await f.db.accountingSyncLog.findUniqueOrThrow({ where: { id: row.id } })
  assert.equal(settled.status, 'SYNCED')
  assert.equal(settled.externalTransactionId, 'held-cn')
  const refund = await f.db.salesOrderRefund.findUniqueOrThrow({ where: { id: f.refund.id }, select: { accountingCreditNoteId: true, accountingCreditNoteConnector: true, creditNoteDuplicateHold: true } })
  assert.equal(refund.accountingCreditNoteId, 'held-cn', 'L3: the refund holds the credit note it was settled with')
  assert.equal(refund.accountingCreditNoteConnector, 'xero')
  assert.deepEqual((refund.creditNoteDuplicateHold as Array<{ creditNoteId: string }>).map((c) => c.creditNoteId), ['other-cn'], 'only the confirmed one leaves the hold')
  const logs = await f.db.activityLog.findMany({ where: { entityId: f.order.id, action: 'credit_note_confirmed_this_refunds' }, select: { userId: true, metadata: true } })
  assert.equal(logs.length, 1, 'L2: the POSTED path records the why')
  assert.equal(logs[0]!.userId, session.user.id)
  const meta = logs[0]!.metadata as { reason: string; seen: { status: string; total: number }; rowStatusRead: string; attemptRevisionRead: number; xeroStatusNow: string }
  assert.equal(meta.reason, 'CN raised by hand for this refund, confirmed with the accountant')
  assert.deepEqual([meta.seen.status, meta.seen.total, meta.rowStatusRead, meta.attemptRevisionRead, meta.xeroStatusNow], ['AUTHORISED', 17.08, 'FAILED', 1, 'AUTHORISED'])
})

test('[#1127 follow-up L2] the hold update reads FRESH: a hold entry added while the settlement ran survives the confirmation', SKIP, async (t) => {
  const f = await fixtures(t)
  const actions = await import('@/app/actions/sync-exceptions')
  creditNoteStatus = 'AUTHORISED'
  const row = await heldRefund(f, 'CREDIT_NOTE_ALLOCATION', ['held-cn'])
  // an entry for a second credit note arrives after the action read the hold and before it writes (the duplicate check re-recording the hold)
  const { db } = f
  afterStatusRead = async () => {
    afterStatusRead = null
    await db.salesOrderRefund.update({ where: { id: f.refund.id }, data: { creditNoteDuplicateHold: [
      { creditNoteId: 'held-cn', creditNoteNumber: 'N-held-cn', status: 'AUTHORISED', total: 17.08, date: null, rowId: row.id },
      { creditNoteId: 'late-cn', creditNoteNumber: 'N-late', status: 'AUTHORISED', total: 1, date: null, rowId: row.id },
    ] } })
  }
  t.after(() => { afterStatusRead = null })
  const done = await actions.confirmCreditNoteIsThisRefunds(f.refund.id, 'held-cn', 'raised by hand')
  assert.equal(done.success, true, JSON.stringify(done))
  const refund = await db.salesOrderRefund.findUniqueOrThrow({ where: { id: f.refund.id }, select: { accountingCreditNoteId: true, creditNoteDuplicateHold: true } })
  assert.deepEqual((refund.creditNoteDuplicateHold as Array<{ creditNoteId: string }>).map((c) => c.creditNoteId), ['late-cn'], 'the stale pre-settlement copy did not overwrite the fresh hold')
  assert.equal(refund.accountingCreditNoteId, null, 'an allocation hold does not give the refund a credit note id (IMS has its own)')
  assert.equal((await db.accountingSyncLog.findUniqueOrThrow({ where: { id: row.id } })).status, 'CANCELLED')
})

test('[#1127 follow-up L3] a held credit note that Xero now shows VOIDED, or cannot be read, settles NOTHING', SKIP, async (t) => {
  const f = await fixtures(t)
  const actions = await import('@/app/actions/sync-exceptions')
  const row = await heldRefund(f, 'CREDIT_NOTE')
  creditNoteStatus = 'VOIDED'
  const voided = await actions.confirmCreditNoteIsThisRefunds(f.refund.id, 'held-cn', 'raised by hand')
  assert.equal(voided.success, false)
  assert.match(String(voided.error), /VOIDED in Xero, so it does not credit this refund/)
  creditNoteStatus = null
  const unread = await actions.confirmCreditNoteIsThisRefunds(f.refund.id, 'held-cn', 'raised by hand')
  assert.equal(unread.success, false)
  assert.match(String(unread.error), /could not read credit note/)
  creditNoteStatus = 'AUTHORISED'
  assert.equal((await f.db.accountingSyncLog.findUniqueOrThrow({ where: { id: row.id } })).status, 'FAILED', 'the row is untouched')
  const refund = await f.db.salesOrderRefund.findUniqueOrThrow({ where: { id: f.refund.id }, select: { accountingCreditNoteId: true } })
  assert.equal(refund.accountingCreditNoteId, null)
  assert.equal(await f.db.activityLog.count({ where: { entityId: f.order.id, action: 'credit_note_confirmed_this_refunds' } }), 0)
})

test('[#1127 R1 MED-1/MED-2] the confirmation refuses before settling: a credit note another refund already holds, a draft or non-sales one, a changed total, one that no longer names the order or refund', SKIP, async (t) => {
  const f = await fixtures(t)
  const actions = await import('@/app/actions/sync-exceptions')
  const row = await heldRefund(f, 'CREDIT_NOTE')
  const untouched = async () => {
    assert.equal((await f.db.accountingSyncLog.findUniqueOrThrow({ where: { id: row.id } })).status, 'FAILED', 'the row is untouched')
    assert.equal((await f.db.salesOrderRefund.findUniqueOrThrow({ where: { id: f.refund.id }, select: { accountingCreditNoteId: true } })).accountingCreditNoteId, null)
    assert.equal(await f.db.activityLog.count({ where: { entityId: f.order.id, action: 'credit_note_confirmed_this_refunds' } }), 0)
  }
  creditNoteStatus = 'DRAFT'
  assert.match(String((await actions.confirmCreditNoteIsThisRefunds(f.refund.id, 'held-cn', 'by hand')).error), /DRAFT in Xero/)
  creditNoteStatus = 'AUTHORISED'; creditNoteType = 'ACCPAYCREDIT'
  assert.match(String((await actions.confirmCreditNoteIsThisRefunds(f.refund.id, 'held-cn', 'by hand')).error), /not a sales credit note/)
  creditNoteType = 'ACCRECCREDIT'; creditNoteTotal = 12
  assert.match(String((await actions.confirmCreditNoteIsThisRefunds(f.refund.id, 'held-cn', 'by hand')).error), /now totals 12/)
  creditNoteTotal = 17.08; creditNoteReference = 'someone else 170000'
  assert.match(String((await actions.confirmCreditNoteIsThisRefunds(f.refund.id, 'held-cn', 'by hand')).error), /names neither this order nor any of its refunds/)
  creditNoteReference = (await f.db.salesOrderRefund.findUniqueOrThrow({ where: { id: f.refund.id }, select: { externalRefundId: true } })).externalRefundId!.toString()
  // another refund of the order already holds that credit note id
  const other = await f.db.salesOrderRefund.create({
    data: { orderId: f.order.id, totalForeign: 1, totalBase: 1, creditNoteNumber: `CN-other-${randomUUID().slice(0, 6)}`, externalRefundId: Math.floor(Math.random() * 100_000_000) + 1_500_000_000, accountingCreditNoteId: 'held-cn' },
    select: { id: true },
  })
  const clash = await actions.confirmCreditNoteIsThisRefunds(f.refund.id, 'held-cn', 'by hand')
  assert.equal(clash.success, false)
  assert.match(String(clash.error), /already recorded as another refund's credit note/)
  await untouched()
  await f.db.salesOrderRefund.delete({ where: { id: other.id } })
})

test('[#1127 R2 MED-2] a holder that appears after the check, before the adoption: the row stays settled, the audit is written, and the answer is a FAILURE with the instruction', SKIP, async (t) => {
  const f = await fixtures(t)
  const actions = await import('@/app/actions/sync-exceptions')
  creditNoteStatus = 'AUTHORISED'
  const row = await heldRefund(f, 'CREDIT_NOTE')
  const realFind = f.db.salesOrderRefund.findFirst.bind(f.db.salesOrderRefund)
  let made: string | null = null
  ;(f.db.salesOrderRefund as { findFirst: unknown }).findFirst = async (args: { where?: { accountingCreditNoteId?: string } }) => {
    const result = await (realFind as (a: unknown) => Promise<unknown>)(args)
    if (args?.where?.accountingCreditNoteId === 'held-cn' && made === null) {
      const other = await f.db.salesOrderRefund.create({ data: { orderId: f.order.id, totalForeign: 1, totalBase: 1, creditNoteNumber: `CN-race-${randomUUID().slice(0, 6)}`, externalRefundId: Math.floor(Math.random() * 100_000_000) + 1_800_000_000, accountingCreditNoteId: 'held-cn' }, select: { id: true } })
      made = other.id
    }
    return result
  }
  t.after(() => { (f.db.salesOrderRefund as { findFirst: unknown }).findFirst = realFind })
  const done = await actions.confirmCreditNoteIsThisRefunds(f.refund.id, 'held-cn', 'by hand')
  assert.equal(done.success, false)
  assert.match(String(done.error), /did NOT take it/)
  assert.equal((await f.db.accountingSyncLog.findUniqueOrThrow({ where: { id: row.id } })).status, 'SYNCED')
  assert.equal((await f.db.salesOrderRefund.findUniqueOrThrow({ where: { id: f.refund.id }, select: { accountingCreditNoteId: true } })).accountingCreditNoteId, null)
  const logs = await f.db.activityLog.findMany({ where: { entityId: f.order.id, action: 'credit_note_confirmed_this_refunds' }, select: { metadata: true } })
  assert.equal(logs.length, 1)
  assert.equal((logs[0]!.metadata as { adoptRefusedAnotherRefundHolds: boolean }).adoptRefusedAnotherRefundHolds, true)
  if (made) await f.db.salesOrderRefund.delete({ where: { id: made } })
})
