import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { WAITING_REFUND_JOURNAL_UNSETTLED as UNSETTLED } from '@/lib/domain/sales/waiting-refund-text'
import { openShopRefundRig, shopRefundScenario, type ShopRefundScenario } from './shop-refund-fixtures'

/**
 * DATA RETENTION DOES NOT HIDE AN UNPROVEN ATTEMPT. The real retention job over old sync rows, then the real Retry Accounting and the real
 * enqueue: emptying a payload removes the personal data and keeps what says which posting the row was; a row emptied before that asks for a
 * check instead of being posted past. Real Postgres. Gated behind RUN_DB_CONCURRENCY_TESTS=1.
 */

const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'

const session = { user: { id: '00000000-0000-4000-8000-0000000000c7', role: 'ADMIN' } }
const permitted = async () => session
mock.module('next/cache', { namedExports: { revalidatePath: () => undefined, revalidateTag: () => undefined } })
mock.module('@/lib/auth/server', { namedExports: { requirePermission: permitted, requireInternalUser: permitted, requireRole: permitted, requireFreshPermission: permitted } })
mock.module('@/lib/auth', { namedExports: { auth: async () => session } })

test.after(async () => {
  if (skip) return
  const { db } = await import('@/lib/db')
  await db.$disconnect()
})

const actions = () => import('@/app/actions/sales')

async function withOrder(body: (s: ShopRefundScenario) => Promise<void>) {
  const s = await shopRefundScenario(await openShopRefundRig(), {})
  const db = s.db
  let zeroRateId: string | undefined
  try {
    await db.user.upsert({ where: { id: session.user.id }, create: { id: session.user.id, email: 'refund-retention@example.invalid', name: 'retention', passwordHash: 'x' }, update: {} })
    const zero = await db.taxRate.create({ data: { name: `zero ${s.orderId}`, rate: 0, accountingTaxType: 'ZERORATEDOUTPUT' }, select: { id: true } })
    zeroRateId = zero.id
    await db.salesOrderLine.updateMany({ where: { orderId: s.orderId }, data: { taxRateId: zero.id } })
    await db.accountingSyncLog.deleteMany({ where: { type: 'ALLOCATION_REVERSAL' } })
    await body(s)
  } finally {
    const refunds = await db.salesOrderRefund.findMany({ where: { orderId: s.orderId }, select: { id: true } })
    await db.accountingPostingRefusal.deleteMany({ where: { referenceId: { in: [s.orderId, ...refunds.map((r) => r.id)] } } })
    await db.integrationOutbox.deleteMany({ where: { payloadJson: { path: ['orderId'], equals: s.orderId } } })
    await db.accountingSyncLog.deleteMany({ where: { type: 'ALLOCATION_REVERSAL' } })
    await db.setting.deleteMany({ where: { key: { in: ['waiting_refund_retry_cursor', 'refund_delete_enabled'] } } })
    await s.clean()
    if (zeroRateId) await db.taxRate.delete({ where: { id: zeroRateId } })
    await db.user.deleteMany({ where: { id: session.user.id } })
  }
}

/** Every journal but the credit note posts. */
const postJournals = (s: ShopRefundScenario) => s.db.accountingSyncLog.updateMany({ where: { status: 'PENDING', type: { not: 'CREDIT_NOTE' } }, data: { status: 'SYNCED' } })

async function createRefund(s: ShopRefundScenario, qty: number) {
  return (await actions()).createRefund(s.orderId, [{ lineId: s.lineId, productId: s.productId, description: 'sh', qty, totalBase: qty * 10, totalForeign: qty * 10 }], 'Customer refund', undefined, undefined)
}
const retry = async (refundId: string) => (await actions()).retryRefundAccounting(refundId)

/** A refund of 2 after the nightly batch: its journals posted, or still on their way (the refund then waits). */
async function refundOfTwo(s: ShopRefundScenario, options: { journals: 'posted' | 'pending' }) {
  const run = await s.rig.runDailyBatchSync()
  assert.deepEqual(run.errors, [])
  if (options.journals === 'posted') await postJournals(s)
  const result = await createRefund(s, 2)
  assert.equal(result.success, true, result.error)
  const refund = await s.db.salesOrderRefund.findFirstOrThrow({ where: { orderId: s.orderId }, select: { id: true } })
  // Waiting, the first hand-off has not happened yet: the first retry queues the credit note.
  if (options.journals === 'pending' && (await creditNotes(s, refund.id)).length === 0) await retry(refund.id)
  assert.equal((await creditNotes(s, refund.id)).length, 1, 'the credit note was queued once')
  return refund.id
}

type Death = 'FAILED' | 'CANCELLED without proof' | 'recorded as not posted'
const DEATH: Record<Death, Record<string, unknown>> = {
  'FAILED': { status: 'FAILED', attemptRevision: 1, errorMessage: 'socket hang up' },
  'CANCELLED without proof': { status: 'CANCELLED', attemptRevision: 1 },
  'recorded as not posted': { status: 'CANCELLED', attemptRevision: 1, settlementBasis: 'OPERATOR_ASSERTION' },
}
/** The credit note dies, and (the hand-off having been lost after staging) the refund is still marked for retry. */
async function kill(s: ShopRefundScenario, refundId: string, death: Death) {
  await s.db.accountingSyncLog.updateMany({ where: { type: 'CREDIT_NOTE', referenceId: refundId }, data: DEATH[death] as never })
  await s.db.salesOrderRefund.update({ where: { id: refundId }, data: { accountingRetryRequired: true } })
}

const creditNotes = (s: ShopRefundScenario, refundId: string) => s.db.accountingSyncLog.findMany({ where: { type: 'CREDIT_NOTE', referenceId: refundId }, select: { id: true, status: true, attemptRevision: true } })
const inbox = (s: ShopRefundScenario, refundId: string) => s.db.accountingPostingRefusal.findMany({ where: { referenceId: refundId } })
const refundState = (s: ShopRefundScenario, refundId: string) => s.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { accountingRetryRequired: true, accountingWarning: true } })

async function openRow(s: ShopRefundScenario, refundId: string) {
  const rows = await inbox(s, refundId)
  assert.equal(rows.length, 1, 'one inbox row for the posting')
  assert.deepEqual({ type: rows[0]!.type, kind: rows[0]!.kind, resolvedAt: rows[0]!.resolvedAt, reason: rows[0]!.reason }, { type: 'CREDIT_NOTE', kind: 'refund_credit_note', resolvedAt: null, reason: 'refund_credit_note_prior_attempt' })
  return rows[0]!
}

async function takeAndMark(rowId: string) {
  const x = await import('@/app/actions/sync-exceptions')
  const taken = await x.claimAccountingPostingRefusalForHandPostingAction(rowId)
  assert.equal(taken.success, true, JSON.stringify(taken))
  const marked = await x.markAccountingPostingRefusalHandledAction(rowId, 'CN-1 found in Xero')
  assert.equal(marked.success, true, JSON.stringify(marked))
}

/** The refund is settled, no second credit note exists, and a further refund of the order is accepted. */
async function assertSettled(s: ShopRefundScenario, refundId: string, resolution: 'handled_manually' | 'queued') {
  const done = await retry(refundId)
  assert.equal(done.success, true, done.error)
  assert.equal((await refundState(s, refundId)).accountingRetryRequired, false)
  assert.equal((await creditNotes(s, refundId)).length, 1, 'never a second credit note')
  assert.deepEqual((await inbox(s, refundId)).map((row) => row.resolution), [resolution])
  await postJournals(s)
  const further = await createRefund(s, 1)
  assert.equal(further.success, true, further.error)
  assert.equal(further.warning, undefined)
}

async function assertRefused(s: ShopRefundScenario, refundId: string) {
  const first = await retry(refundId)
  assert.equal(first.success, false)
  assert.match(first.error ?? '', /CREDIT NOTE NOT SENT/)
  const row = await openRow(s, refundId)
  const again = await retry(refundId)
  assert.equal(again.success, false)
  assert.equal((await openRow(s, refundId)).id, row.id, 'the same row on a repeat')
  assert.equal((await creditNotes(s, refundId)).length, 1, 'nothing was queued')
  assert.equal((await refundState(s, refundId)).accountingWarning, again.error)
  return { row, error: again.error! }
}

/** Old enough for the default six month window, then the real retention job. */
async function ageAndRunRetention(s: ShopRefundScenario, referenceId: string) {
  await s.db.accountingSyncLog.updateMany({ where: { referenceId }, data: { createdAt: new Date(Date.now() - 250 * 86_400_000) } })
  const { purgeExpiredData } = await import('@/lib/data-retention')
  await purgeExpiredData()
}
const rowsOf = (s: ShopRefundScenario, referenceId: string, type?: string) => s.db.accountingSyncLog.findMany({ where: { referenceId, ...(type ? { type: type as never } : {}) }, orderBy: { createdAt: 'asc' } })
/** What a row looks like when it was emptied before the evidence fields were kept. */
const emptyAsBefore = (s: ShopRefundScenario, id: string) => s.db.accountingSyncLog.update({ where: { id }, data: { payload: {} } })

const PERSONAL = /contactName|contactEmail|@|Refund line|description/

test('a cancelled, unproven credit note: retention empties its personal data, keeps its key, and Retry Accounting queues no second one', { skip }, async () => {
  await withOrder(async (s) => {
    const refundId = await refundOfTwo(s, { journals: 'posted' })
    await kill(s, refundId, 'CANCELLED without proof')
    const [before] = await rowsOf(s, refundId, 'CREDIT_NOTE')
    assert.match(JSON.stringify(before!.payload), /contactName/, 'the queued payload held personal data')
    await ageAndRunRetention(s, refundId)
    const [after] = await rowsOf(s, refundId, 'CREDIT_NOTE')
    assert.ok(after!.backReferenceEvidenceCompactedAt, 'the row was emptied')
    assert.equal((after!.payload as Record<string, unknown>)._idempotencyKey, `sales-order-refund:${refundId}:credit-note`)
    assert.doesNotMatch(JSON.stringify(after!.payload), PERSONAL)
    const { row } = await assertRefused(s, refundId)
    await takeAndMark(row.id)
    await assertSettled(s, refundId, 'handled_manually')
  })
})

test('a cancelled credit note emptied before the key was kept: Retry Accounting asks for a check, and queues nothing', { skip }, async () => {
  await withOrder(async (s) => {
    const refundId = await refundOfTwo(s, { journals: 'posted' })
    await kill(s, refundId, 'CANCELLED without proof')
    await ageAndRunRetention(s, refundId)
    const [row] = await rowsOf(s, refundId, 'CREDIT_NOTE')
    await emptyAsBefore(s, row!.id)
    const refused = await assertRefused(s, refundId)
    await takeAndMark(refused.row.id)
    await assertSettled(s, refundId, 'handled_manually')
  })
})

test('a credit note an operator recorded as posted, emptied before the key was kept: Retry Accounting finishes without a second one', { skip }, async () => {
  await withOrder(async (s) => {
    const refundId = await refundOfTwo(s, { journals: 'posted' })
    await s.db.accountingSyncLog.updateMany({ where: { type: 'CREDIT_NOTE', referenceId: refundId }, data: { status: 'SYNCED', settlementBasis: 'OPERATOR_ASSERTION', externalTransactionId: `xero-cn-${refundId}` } })
    await s.db.salesOrderRefund.update({ where: { id: refundId }, data: { accountingRetryRequired: true } })
    await ageAndRunRetention(s, refundId)
    const [row] = await rowsOf(s, refundId, 'CREDIT_NOTE')
    assert.ok(row!.backReferenceEvidenceCompactedAt, 'the row was emptied')
    await emptyAsBefore(s, row!.id)
    const done = await retry(refundId)
    assert.equal(done.success, true, done.error)
    assert.equal((await rowsOf(s, refundId, 'CREDIT_NOTE')).length, 1, 'never a second credit note')
  })
})

test('a cancelled credit note proven never sent is still deleted by retention, as before', { skip }, async () => {
  await withOrder(async (s) => {
    const refundId = await refundOfTwo(s, { journals: 'posted' })
    await s.db.accountingSyncLog.updateMany({ where: { type: 'CREDIT_NOTE', referenceId: refundId }, data: { status: 'CANCELLED', abandonedBeforeRemoteCall: true } })
    await ageAndRunRetention(s, refundId)
    assert.equal((await rowsOf(s, refundId, 'CREDIT_NOTE')).length, 0)
  })
})

const LINES = [{ accountCode: '500', debit: 10, description: 'Jane Person' }, { accountCode: '630', credit: 10, description: 'Jane Person' }]
const DOCUMENT = { contactName: 'Jane Person', contactEmail: 'jane@example.invalid', date: '2026-01-10', currency: 'GBP', lines: [{ description: 'Refund line', quantity: 1, unitAmount: 10, accountCode: '200' }] }
const JOURNAL = { date: '2026-01-10', reference: 'r', narration: 'n', lines: LINES }
const CASES: Array<{ type: string; referenceType: string; payload: Record<string, unknown> }> = [
  { type: 'SALES_INVOICE', referenceType: 'SalesOrder', payload: { ...DOCUMENT, invoiceNumber: 'INV-RET', _euVatTreatment: { applied: true, route: 'scheme' } } },
  { type: 'PURCHASE_INVOICE', referenceType: 'PurchaseInvoice', payload: { ...DOCUMENT, invoiceNumber: 'BILL-RET' } },
  { type: 'PURCHASE_CREDIT_NOTE', referenceType: 'SupplierCreditNote', payload: { ...DOCUMENT, creditNoteNumber: 'SCN-RET' } },
  { type: 'COGS_REVERSAL', referenceType: 'SalesOrderRefund', payload: JOURNAL },
  { type: 'UNEARNED_REV_REVERSAL', referenceType: 'SalesOrderRefund', payload: JOURNAL },
  { type: 'STOCK_RECEIPT', referenceType: 'PurchaseOrder', payload: JOURNAL },
]

async function enqueue(c: { type: string; referenceType: string; payload: Record<string, unknown> }, referenceId: string) {
  const { queueAccountingSync } = await import('@/lib/accounting')
  return queueAccountingSync({ type: c.type as never, referenceType: c.referenceType, referenceId, idempotencyKey: `${c.type}:${referenceId}`, payload: c.payload, chartConnector: 'xero', documentConnector: 'xero' })
}

for (const c of CASES) {
  for (const emptied of ['by this retention', 'before the key was kept'] as const) {
    test(`${c.type}: a cancelled, unproven row emptied ${emptied} is not queued again`, { skip }, async () => {
      await withOrder(async (s) => {
        const referenceId = `ret-${c.type}-${s.orderId}`
        try {
          if (c.referenceType === 'SalesOrder') await s.db.salesOrder.findUniqueOrThrow({ where: { id: s.orderId } })
          const id = c.referenceType === 'SalesOrder' ? s.orderId : referenceId
          const first = await enqueue(c, id)
          assert.equal((await rowsOf(s, id, c.type)).length, 1, `queued once: ${JSON.stringify(first)}`)
          await s.db.accountingSyncLog.updateMany({ where: { referenceId: id, type: c.type as never }, data: { status: 'CANCELLED', attemptRevision: 1 } })
          await ageAndRunRetention(s, id)
          const [row] = await rowsOf(s, id, c.type)
          assert.ok(row!.backReferenceEvidenceCompactedAt, 'the row was emptied')
          assert.doesNotMatch(JSON.stringify(row!.payload), /Jane|jane@|Refund line|contact/)
          assert.equal((row!.payload as Record<string, unknown>)._idempotencyKey, `${c.type}:${id}`)
          if (c.payload._euVatTreatment) assert.deepEqual((row!.payload as Record<string, unknown>)._euVatTreatment, c.payload._euVatTreatment)
          if (emptied === 'before the key was kept') await emptyAsBefore(s, row!.id)
          await enqueue(c, id)
          assert.equal((await rowsOf(s, id, c.type)).length, 1, 'nothing was queued')
        } finally {
          await s.db.accountingSyncLog.deleteMany({ where: { referenceId } })
          await s.db.accountingPostingRefusal.deleteMany({ where: { referenceId } })
        }
      })
    })
  }
}

test('an unidentifiable old row stops neither a restating update, nor another posting of a record that has many', { skip }, async () => {
  await withOrder(async (s) => {
    const receipts = CASES.find((c) => c.type === 'STOCK_RECEIPT')!
    const update = { type: 'SALES_INVOICE_UPDATE', referenceType: 'SalesOrder', payload: { ...DOCUMENT, invoiceNumber: 'INV-RET', accountingInvoiceId: 'xero-inv-1' } }
    const referenceId = `ret-many-${s.orderId}`
    try {
      for (const [c, id, data] of [
        [update, s.orderId, { status: 'CANCELLED' as const, attemptRevision: 1 }],
        [receipts, referenceId, { status: 'SYNCED' as const, externalTransactionId: 'xero-mj-1', settlementBasis: 'OPERATOR_ASSERTION' }],
      ] as const) {
        await enqueue(c, id)
        await s.db.accountingSyncLog.updateMany({ where: { referenceId: id, type: c.type as never }, data })
        await ageAndRunRetention(s, id)
        const [row] = await rowsOf(s, id, c.type)
        assert.ok(row!.backReferenceEvidenceCompactedAt, 'the row was emptied')
        await emptyAsBefore(s, row!.id)
        const { queueAccountingSync } = await import('@/lib/accounting')
        await queueAccountingSync({ type: c.type as never, referenceType: c.referenceType, referenceId: id, idempotencyKey: `${c.type}:${id}:next`, payload: c.payload, chartConnector: 'xero', documentConnector: 'xero' })
        assert.equal((await rowsOf(s, id, c.type)).length, 2, `${c.type}: the next posting is queued`)
      }
    } finally {
      await s.db.accountingSyncLog.deleteMany({ where: { referenceId } })
    }
  })
})
