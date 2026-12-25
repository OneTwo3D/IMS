import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified (o3d-yvn8)
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from 'dotenv'

/**
 * THE PARTIAL PAYMENT REMOVAL CREDIT NOTE'S LIFE, against a real PostgreSQL (nothing is sent anywhere).
 *
 *  1. A payment restored IN FULL (the invoice reads PAID again, restorePaidAgainOrders) withdraws the staged credit note, as the part-restored path does.
 *  2. The withdrawal is a UNIT: credit note, UNEARNED_REV_REVERSAL journal and the IMS refund go together; if the credit note is past PENDING nothing at all changes.
 *  3. A withdrawn (or deleted) removal credit note no longer blocks later refunds; a live one does, until the operator confirms the refund is not that money.
 *  4. Two removals, two restorations: the second restoration reaches the OLDER removal, never the already-withdrawn newer one.
 * Gated: `npm run test:concurrency`.
 */
const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'

async function openRig() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  const [{ Prisma }, { db }, refundService, poller, lifecycle, custody] = await Promise.all([
    import('@/app/generated/prisma/client'),
    import('@/lib/db'),
    import('@/lib/domain/sales/refund-service'),
    import('@/lib/connectors/xero/payment-poller'),
    import('@/lib/domain/accounting/removal-credit-note-lifecycle'),
    import('@/lib/domain/accounting/money-attempt-provenance'),
  ])
  return { Prisma, db, refundService, poller, lifecycle, custody: custody.stampingCustodyOnCreate }
}
type Rig = Awaited<ReturnType<typeof openRig>>

type World = { orderId: string; invoiceId: string; prefix: string; taxRateId: string; cleanup: () => Promise<void> }

/** A VAT-inclusive paid order of 120 (net 100 + 20 VAT) whose payment is 60 short in Xero's eyes after the removals below. */
async function buildWorld(rig: Rig): Promise<World> {
  const { Prisma, db } = rig
  const D = (v: string) => new Prisma.Decimal(v)
  const suffix = randomUUID().replace(/-/g, '').slice(0, 10)
  const taxRate = await db.taxRate.create({ data: { name: `WD-VAT-${suffix}`, rate: D('0.2'), accountingTaxType: 'OUTPUT2', reverseCharge: false }, select: { id: true } })
  const invoiceId = `INV-WD-${suffix}`
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `WD-${suffix}`, status: 'SHIPPED', currency: 'GBP', fxRateToBase: D('1'),
      subtotalForeign: D('100'), totalForeign: D('120'), subtotalBase: D('100'), taxBase: D('20'), totalBase: D('120'),
      pricesIncludeVat: true, taxRatePercent: D('0.2'), paidAt: new Date('2026-12-01T09:00:00Z'), accountingInvoiceId: invoiceId, accountingInvoiceConnector: 'xero',
      lines: { create: [{ description: 'wd line', qty: D('1'), unitPriceForeign: D('100'), unitPriceBase: D('100'), taxForeign: D('20'), taxBase: D('20'), totalForeign: D('120'), totalBase: D('120'), taxRateId: taxRate.id }] },
    },
    select: { id: true },
  })
  return {
    orderId: order.id, invoiceId, prefix: `WD${suffix.slice(0, 6)}-`, taxRateId: taxRate.id,
    cleanup: async () => {
      const oid = order.id
      const refundIds = (await db.salesOrderRefund.findMany({ where: { orderId: oid }, select: { id: true } })).map((r) => r.id)
      await db.accountingSyncLog.deleteMany({ where: { referenceId: { in: refundIds } } }).catch(() => {})
      await db.accountingEvent.deleteMany({ where: { sourceEntityId: { in: refundIds } } }).catch(() => {})
      await db.activityLog.deleteMany({ where: { entityId: oid } }).catch(() => {})
      await db.salesOrderRefundDeletion.deleteMany({ where: { orderId: oid } }).catch(() => {})
      await db.paymentRemovalReconciliation.deleteMany({ where: { orderId: oid } }).catch(() => {})
      await db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId: oid } } }).catch(() => {})
      await db.salesOrderRefund.deleteMany({ where: { orderId: oid } }).catch(() => {})
      await db.salesOrderLine.deleteMany({ where: { orderId: oid } }).catch(() => {})
      await db.salesOrder.delete({ where: { id: oid } }).catch(() => {})
      await db.taxRate.delete({ where: { id: taxRate.id } }).catch(() => {})
    },
  }
}

/** The shortfall on the order and its REMOVED record, then the removal credit note itself through the real refund writer, staged as the action stages it (held, never sent). */
async function removeAndCredit(rig: Rig, w: World, amount: number, olderBy = 0, shadow = false) {
  const { db, Prisma } = rig
  const order = await db.salesOrder.findUniqueOrThrow({ where: { id: w.orderId }, select: { paymentRemovedForeign: true } })
  const before = Number(order.paymentRemovedForeign ?? 0)
  const after = before + amount
  await db.salesOrder.update({ where: { id: w.orderId }, data: { paymentRemovedForeign: String(after), paymentRemovedAt: new Date() } })
  const record = await db.paymentRemovalReconciliation.create({
    data: {
      orderId: w.orderId, connector: 'xero', accountingInvoiceId: w.invoiceId, kind: 'REMOVED', amountForeign: String(amount),
      recordedPaidForeign: '120', ledgerPaidForeign: String(120 - after), documentTotalForeign: '120', shortfallBeforeForeign: String(before), shortfallAfterForeign: String(after),
      currency: 'GBP', createdAt: new Date(Date.now() - olderBy),
    },
    select: { id: true },
  })
  const net = Math.round((amount / 1.2) * 10000) / 10000
  const refund = await rig.refundService.createSalesOrderRefund(db, {
    orderId: w.orderId, lines: [{ lineId: null, productId: null, description: 'removal', qty: 0, totalBase: net, lineKind: 'sale' }],
    reason: `Payment partly removed from the ledger (removal ${record.id})`, creditNotePrefix: w.prefix, paymentRemovalRecordId: record.id,
  })
  assert.equal(refund.success, true, refund.success ? '' : `${'conflict' in refund ? refund.conflict : ''} ${refund.error}`)
  const refundId = refund.success ? refund.createdRefund.id : ''
  // Under the Xero producer hold both rows are born CANCELLED shadows (HELD_SHADOW): IMS recorded them instead of queuing them (lib/domain/accounting/sync-log-row.ts prepareShadow).
  const born = shadow ? { status: 'CANCELLED' as const, settlementBasis: 'HELD_SHADOW', abandonedBeforeRemoteCall: true, errorMessage: 'held by the producer enforcement' } : { status: 'PENDING' as const }
  await db.accountingSyncLog.create({ data: { type: 'CREDIT_NOTE', referenceType: 'SalesOrderRefund', referenceId: refundId, payload: { date: '2026-12-13' }, ...born, ...rig.custody() } })
  await db.accountingSyncLog.create({ data: { type: 'UNEARNED_REV_REVERSAL', referenceType: 'SalesOrderRefund', referenceId: refundId, payload: { date: '2026-12-13', lines: [] }, ...born, ...rig.custody() } })
  void Prisma
  return { recordId: record.id, refundId }
}

const rows = (rig: Rig, refundId: string) => rig.db.accountingSyncLog.findMany({ where: { referenceId: refundId }, select: { type: true, status: true }, orderBy: { type: 'asc' } })
const paidAgain = (w: World, paid: number) => new Map([[w.invoiceId, { InvoiceID: w.invoiceId, Type: 'ACCREC', Status: paid >= 120 ? 'PAID' : 'AUTHORISED', CurrencyCode: 'GBP', AmountPaid: paid, AmountDue: 120 - paid, AmountCredited: 0 }]])
const pollResult = () => ({ salesPaid: 0, billsPaid: 0, salesReversed: 0, billsReversed: 0, salesReversalsWithheld: 0, billReversalsWithheld: 0, withheldRechecked: 0, withheldResolved: 0, errors: [] as string[] })

test('HIGH 1+2: a payment restored IN FULL (PAID again) withdraws the removal credit note as a unit: credit note, journal and refund', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    const { refundId, recordId } = await removeAndCredit(rig, w, 30)
    const result = pollResult()
    await rig.poller.restorePaidAgainOrders(paidAgain(w, 120) as never, result as never)
    assert.deepEqual(result.errors, [])

    assert.deepEqual((await rows(rig, refundId)).map((r) => `${r.type}:${r.status}`), ['CREDIT_NOTE:CANCELLED', 'UNEARNED_REV_REVERSAL:CANCELLED'], 'nothing is left to post')
    const refund = await rig.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { deletedAt: true } })
    assert.ok(refund.deletedAt, 'the IMS refund leaves the order with the credit note')
    assert.equal((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: w.orderId }, select: { refundStatus: true, paymentRemovedForeign: true } })).refundStatus, 'NONE')
    assert.equal((await rig.db.paymentRemovalReconciliation.findUniqueOrThrow({ where: { id: recordId } })).ledgerAction, 'WITHDRAWN')
    assert.equal(await rig.db.salesOrderRefundDeletion.count({ where: { refundId } }), 1, 'the withdrawal is on record')
    assert.ok(await rig.db.activityLog.findFirst({ where: { entityId: w.orderId, action: 'payment_removal_credit_note_withdrawn' } }), 'and said so')
  } finally { await w.cleanup() }
})

test('HIGH 2: a credit note already past PENDING blocks the whole withdrawal: nothing changes, the restoration is still recorded and an ERROR is raised', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    const { refundId, recordId } = await removeAndCredit(rig, w, 30)
    await rig.db.accountingSyncLog.updateMany({ where: { referenceId: refundId, type: 'CREDIT_NOTE' }, data: { status: 'PROCESSING', processingStartedAt: new Date() } })
    const result = pollResult()
    await rig.poller.restorePaidAgainOrders(paidAgain(w, 120) as never, result as never)
    assert.deepEqual(result.errors, [])

    assert.deepEqual((await rows(rig, refundId)).map((r) => `${r.type}:${r.status}`), ['CREDIT_NOTE:PROCESSING', 'UNEARNED_REV_REVERSAL:PENDING'], 'the journal is NOT cancelled on its own: all or nothing')
    assert.equal((await rig.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { deletedAt: true } })).deletedAt, null)
    assert.equal((await rig.db.paymentRemovalReconciliation.findUniqueOrThrow({ where: { id: recordId } })).ledgerAction, 'CREDIT_NOTE')
    assert.equal(await rig.db.paymentRemovalReconciliation.count({ where: { orderId: w.orderId, kind: 'RESTORED' } }), 1, 'the restoration itself is recorded')
    assert.ok(await rig.db.activityLog.findFirst({ where: { entityId: w.orderId, action: 'payment_removal_credit_note_withdraw_blocked', level: 'ERROR' } }), 'the operator is told, loudly')
  } finally { await w.cleanup() }
})

test('HIGH 3: a live removal credit note blocks another refund until the operator confirms it is not that money; once withdrawn it blocks nothing', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    const { refundId } = await removeAndCredit(rig, w, 30)
    const lines = [{ lineId: null, productId: null, description: 'goods returned', qty: 0, totalBase: 10, lineKind: 'sale' as const }]
    const blocked = await rig.refundService.createSalesOrderRefund(rig.db, { orderId: w.orderId, lines, reason: 'later return', creditNotePrefix: w.prefix })
    assert.equal(blocked.success, false)
    assert.equal(!blocked.success && blocked.conflict, 'prior-removal-credit-note')

    // The way forward: the operator's confirmation records it; the ceiling still holds (order total less every refund).
    const confirmed = await rig.refundService.createSalesOrderRefund(rig.db, { orderId: w.orderId, lines, reason: 'later return', creditNotePrefix: w.prefix, acknowledgeRemovalCreditNote: true })
    assert.equal(confirmed.success, true, confirmed.success ? '' : confirmed.error)

    // Withdraw the removal credit note (the payment came back): the pointer is stale, and must not block anything.
    await rig.db.$transaction(async (tx) => { await rig.lifecycle.withdrawRemovalRefund(tx, w.orderId, refundId) })
    assert.deepEqual(await rig.lifecycle.liveRemovalCreditNotes(rig.db, w.orderId), [])
    const later = await rig.refundService.createSalesOrderRefund(rig.db, { orderId: w.orderId, lines, reason: 'another return', creditNotePrefix: w.prefix })
    assert.equal(later.success, true, later.success ? '' : `${later.conflict} ${later.error}`)
  } finally { await w.cleanup() }
})

test('HIGH 3: a removal credit note whose refund is deleted is not live', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    const a = await removeAndCredit(rig, w, 20, 60_000)
    assert.equal((await rig.lifecycle.liveRemovalCreditNotes(rig.db, w.orderId)).length, 1)
    await rig.db.salesOrderRefund.update({ where: { id: a.refundId }, data: { deletedAt: new Date() } })
    assert.equal((await rig.lifecycle.liveRemovalCreditNotes(rig.db, w.orderId)).length, 0, 'soft-deleted refund')
  } finally { await w.cleanup() }
})

test('HIGH r2-1: UNDER THE PRODUCER HOLD (credit note and journal born CANCELLED HELD_SHADOW) the removal is still live: it blocks a refund, and a restoration withdraws the IMS refund', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    const { refundId, recordId } = await removeAndCredit(rig, w, 30, 0, true)
    assert.equal((await rig.lifecycle.liveRemovalCreditNotes(rig.db, w.orderId)).length, 1, 'live although its rows are shadows')
    const lines = [{ lineId: null, productId: null, description: 'woo refund of the same money', qty: 0, totalBase: 25, lineKind: 'sale' as const }]
    const blocked = await rig.refundService.createSalesOrderRefund(rig.db, { orderId: w.orderId, lines, reason: 'woo', creditNotePrefix: w.prefix })
    assert.equal(!blocked.success && blocked.conflict, 'prior-removal-credit-note')

    const result = pollResult()
    await rig.poller.restorePaidAgainOrders(paidAgain(w, 120) as never, result as never)
    assert.deepEqual(result.errors, [])
    assert.ok((await rig.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { deletedAt: true } })).deletedAt, 'the IMS refund is withdrawn')
    assert.equal((await rig.db.paymentRemovalReconciliation.findUniqueOrThrow({ where: { id: recordId } })).ledgerAction, 'WITHDRAWN')
    assert.ok(await rig.db.activityLog.findFirst({ where: { entityId: w.orderId, action: 'payment_removal_credit_note_withdrawn' } }))
    assert.equal((await rig.db.accountingSyncLog.findMany({ where: { referenceId: refundId }, select: { status: true } })).every((r) => r.status === 'CANCELLED'), true)
  } finally { await w.cleanup() }
})

test('HIGH r2-2: a withdrawal that LOSES a compare-and-swap on the credit note (after the journal was retired) rolls the WHOLE unit back', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    const { refundId, recordId } = await removeAndCredit(rig, w, 30)
    const cn = await rig.db.accountingSyncLog.findFirstOrThrow({ where: { referenceId: refundId, type: 'CREDIT_NOTE' }, select: { id: true } })
    const out = await rig.db.$transaction(async (tx) => {
      // As if the Xero worker claimed the credit note after the evaluation read: its retirement matches nothing.
      const loseCas = new Proxy(tx, {
        get(target, prop, receiver) {
          if (prop === '$transaction') return undefined // a transaction client, as the delete service expects (isTx)
          if (prop === 'accountingSyncLog') {
            return new Proxy(target.accountingSyncLog, {
              get(t, p) {
                if (p === 'updateMany') return async (args: { where: { id?: string } }) => (args.where.id === cn.id ? { count: 0 } : t.updateMany(args as never))
                const v = Reflect.get(t, p)
                return typeof v === 'function' ? v.bind(t) : v
              },
            })
          }
          const v = Reflect.get(target, prop, receiver)
          return typeof v === 'function' ? v.bind(target) : v
        },
      })
      return rig.lifecycle.withdrawRemovalCreditNotesForRestoration(loseCas as never, w.orderId, 30)
    })
    assert.equal(out.blocked.length, 1, `reported as blocked: ${JSON.stringify(out)}`)
    assert.equal(out.withdrawn.length, 0)
    assert.deepEqual((await rows(rig, refundId)).map((r) => `${r.type}:${r.status}`), ['CREDIT_NOTE:PENDING', 'UNEARNED_REV_REVERSAL:PENDING'], 'the journal was NOT left retired beside a live credit note')
    assert.equal((await rig.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { deletedAt: true } })).deletedAt, null)
    assert.equal((await rig.db.paymentRemovalReconciliation.findUniqueOrThrow({ where: { id: recordId } })).ledgerAction, 'CREDIT_NOTE')
  } finally { await w.cleanup() }
})

test('HIGH r2-3: a removal that never got its credit note is resolved when its money comes back, and the same missing money can never be credited twice', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    const mk = async (amount: number, before: number) => (await rig.db.paymentRemovalReconciliation.create({
      data: { orderId: w.orderId, connector: 'xero', accountingInvoiceId: w.invoiceId, kind: 'REMOVED', amountForeign: String(amount), recordedPaidForeign: '120', ledgerPaidForeign: String(120 - before - amount), documentTotalForeign: '120', shortfallBeforeForeign: String(before), shortfallAfterForeign: String(before + amount), currency: 'GBP' },
      select: { id: true },
    })).id
    // A (30) was recorded, its credit note never raised; the money comes back (PAID again): A is resolved, never to be credited.
    await rig.db.salesOrder.update({ where: { id: w.orderId }, data: { paymentRemovedForeign: '30', paymentRemovedAt: new Date() } })
    const a = await mk(30, 0)
    const result = pollResult()
    await rig.poller.restorePaidAgainOrders(paidAgain(w, 120) as never, result as never)
    assert.deepEqual(result.errors, [])
    assert.equal((await rig.db.paymentRemovalReconciliation.findUniqueOrThrow({ where: { id: a } })).ledgerAction, 'SUPERSEDED')

    // The backstop: two uncredited removals of 30 against a shortfall of only 30 (the second one's money is not missing): exactly one credit note.
    await rig.db.salesOrder.update({ where: { id: w.orderId }, data: { paymentRemovedForeign: '30', paymentRemovedAt: new Date() } })
    const b = await mk(30, 0)
    const c = await mk(30, 0)
    const net = 25
    const line = [{ lineId: null, productId: null, description: 'removal', qty: 0, totalBase: net, lineKind: 'sale' as const }]
    const first = await rig.refundService.createSalesOrderRefund(rig.db, { orderId: w.orderId, lines: line, reason: 'removal', creditNotePrefix: w.prefix, paymentRemovalRecordId: b })
    assert.equal(first.success, true, first.success ? '' : first.error)
    const second = await rig.refundService.createSalesOrderRefund(rig.db, { orderId: w.orderId, lines: line, reason: 'removal', creditNotePrefix: w.prefix, paymentRemovalRecordId: c })
    assert.equal(second.success, false)
    assert.equal(!second.success && second.conflict, 'removal-already-credited')
    assert.equal(await rig.db.salesOrderRefund.count({ where: { orderId: w.orderId, deletedAt: null } }), 1, 'one credit note for one missing amount')
  } finally { await w.cleanup() }
})

test('MEDIUM r2: an allocated credit that is NOT IMS\'s posted note keeps the PAID-with-credit warning (and IMS\'s unsent note is not taken as the answer)', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    await removeAndCredit(rig, w, 30)
    const inv = new Map([[w.invoiceId, { InvoiceID: w.invoiceId, Type: 'ACCREC', Status: 'PAID', CurrencyCode: 'GBP', AmountPaid: 90, AmountDue: 0, AmountCredited: 30 }]])
    await rig.poller.restorePaidAgainOrders(inv as never, pollResult() as never)
    assert.ok(await rig.db.activityLog.findFirst({ where: { entityId: w.orderId, action: 'payment_removal_credit_settled' } }), 'the warning is raised')
  } finally { await w.cleanup() }
})

test('LOW r2: a cleared shortfall (appendShortfallCleared) withdraws the live removal credit note', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    const { refundId, recordId } = await removeAndCredit(rig, w, 30)
    const { appendShortfallCleared } = await import('@/lib/domain/accounting/payment-removal-reconciliation')
    await rig.db.$transaction(async (tx) => { await appendShortfallCleared(tx, w.orderId) })
    assert.ok((await rig.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { deletedAt: true } })).deletedAt)
    assert.equal((await rig.db.paymentRemovalReconciliation.findUniqueOrThrow({ where: { id: recordId } })).ledgerAction, 'WITHDRAWN')
  } finally { await w.cleanup() }
})

test('MEDIUM: two removals, two restorations: the second restoration reaches the OLDER removal, not the already-withdrawn newer one; a partial restoration withdraws and hands over', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    const older = await removeAndCredit(rig, w, 30, 120_000)
    const newer = await removeAndCredit(rig, w, 30)
    // 60 removed; 30 comes back (invoice reads AUTHORISED, 90 paid): the NEWER removal is covered.
    const first = pollResult()
    await rig.poller.reconcilePartialRemovals({ paymentStillHeld: [], partialRemoved: new Map([[w.invoiceId, {
      doc: await rig.db.salesOrder.findUniqueOrThrow({ where: { id: w.orderId } }),
      invoice: { InvoiceID: w.invoiceId }, measurement: { kind: 'RESTORED', restored: new rig.Prisma.Decimal(30), currency: 'GBP', recordedPaid: new rig.Prisma.Decimal(60), ledgerPaid: new rig.Prisma.Decimal(90), documentTotal: new rig.Prisma.Decimal(120) },
    }]]) } as never, first as never)
    assert.deepEqual(first.errors, [])
    assert.equal((await rig.db.paymentRemovalReconciliation.findUniqueOrThrow({ where: { id: newer.recordId } })).ledgerAction, 'WITHDRAWN')
    assert.equal((await rig.db.paymentRemovalReconciliation.findUniqueOrThrow({ where: { id: older.recordId } })).ledgerAction, 'CREDIT_NOTE')

    // The rest comes back (PAID): the older one is withdrawn, the withdrawn one is not counted again.
    const second = pollResult()
    await rig.poller.restorePaidAgainOrders(paidAgain(w, 120) as never, second as never)
    assert.deepEqual(second.errors, [])
    assert.equal((await rig.db.paymentRemovalReconciliation.findUniqueOrThrow({ where: { id: older.recordId } })).ledgerAction, 'WITHDRAWN')
    assert.deepEqual((await rows(rig, older.refundId)).map((r) => r.status), ['CANCELLED', 'CANCELLED'])
  } finally { await w.cleanup() }
})

test('M1: a full reversal on an order carrying a removal credit note withdraws it BEFORE the chargeback, so exactly one credit (the chargeback) results and the clear then has nothing left to withdraw', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    // The order's line carries its NET (100) so the whole-order chargeback fits the order's net total.
    await rig.db.salesOrderLine.updateMany({ where: { orderId: w.orderId }, data: { totalBase: '100', totalForeign: '100' } })
    const { refundId, recordId } = await removeAndCredit(rig, w, 30)
    const { raiseChargebackForReversedOrder } = await import('@/app/actions/sales')
    const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
    const { withdrawRemovalCreditNotesBeforeChargeback, appendShortfallCleared } = await import('@/lib/domain/accounting/payment-removal-reconciliation')

    // Asked directly while the note stands, the chargeback refuses and says why (it is not silently skipped as an ambiguous prior refund).
    const refused = await raiseChargebackForReversedOrder(w.orderId, { internalBypassToken: INTERNAL_ACTION_BYPASS })
    assert.equal(refused.raised, false)
    assert.match(refused.error ?? '', /live removal credit note/)

    const prior = await withdrawRemovalCreditNotesBeforeChargeback(w.orderId)
    assert.equal(prior.blocked, false)
    assert.deepEqual(prior.withdrawals?.withdrawn.map((x) => x.refundId), [refundId])
    assert.ok((await rig.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { deletedAt: true } })).deletedAt, 'the removal credit note is gone')
    assert.equal((await rig.db.paymentRemovalReconciliation.findUniqueOrThrow({ where: { id: recordId } })).ledgerAction, 'WITHDRAWN_FOR_CHARGEBACK', 'withdrawn FOR the chargeback: a state of its own while the reversal is pending')

    // The chargeback now sees NO prior refund: it is not skipped over one.
    const chargeback = await raiseChargebackForReversedOrder(w.orderId, { internalBypassToken: INTERNAL_ACTION_BYPASS })
    assert.doesNotMatch(chargeback.reason ?? '', /prior refunds/)
    assert.doesNotMatch(chargeback.error ?? '', /live removal credit note/)
    // (outside Next the action's final revalidatePath throws after the chargeback committed, so the DB, not the return value, is what is asserted)

    // The clear that follows finds nothing live: the withdrawal is reported once, not twice.
    await rig.db.$transaction(async (tx) => { await appendShortfallCleared(tx, w.orderId) })
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: 'payment_removal_credit_note_withdrawn' } }), 1, 'one report')
    const live = await rig.db.salesOrderRefund.findMany({ where: { orderId: w.orderId, deletedAt: null }, select: { chargeback: true } })
    assert.ok(live.every((r) => r.chargeback), 'any credit left on the order is the chargeback, never the removal note')
    assert.equal(live.length, 1, 'exactly one credit for the full amount: the chargeback')
    // The clear's own report names the order by its number, not its internal id.
    const report = await rig.db.activityLog.findFirstOrThrow({ where: { entityId: w.orderId, action: 'payment_removal_credit_note_withdrawn' } })
    assert.ok(report.description.includes('WD-'), 'the order number is the reference')
    assert.ok(!report.description.includes(w.orderId), 'not the internal id')
  } finally { await w.cleanup() }
})

test('L7: a blocked withdrawal is retried by the poller and succeeds once the credit note is retirable; the operator path alerts admins in its own transaction', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    const { refundId, recordId } = await removeAndCredit(rig, w, 30)
    await rig.db.accountingSyncLog.updateMany({ where: { referenceId: refundId, type: 'CREDIT_NOTE' }, data: { status: 'PROCESSING', processingStartedAt: new Date() } })
    const { appendShortfallCleared } = await import('@/lib/domain/accounting/payment-removal-reconciliation')
    const before = await rig.db.notification.count({ where: { title: 'A removal credit note could not be withdrawn', message: { contains: 'WD-' } } })
    await rig.db.$transaction(async (tx) => { await appendShortfallCleared(tx, w.orderId); await tx.salesOrder.update({ where: { id: w.orderId }, data: { paymentRemovedForeign: null, paymentRemovedAt: null } }) })
    assert.equal((await rig.db.paymentRemovalReconciliation.findUniqueOrThrow({ where: { id: recordId } })).ledgerAction, 'CREDIT_NOTE', 'blocked: nothing changed')
    assert.ok(await rig.db.activityLog.findFirst({ where: { entityId: w.orderId, action: 'payment_removal_credit_note_withdraw_blocked', level: 'ERROR' } }), 'ERROR activity')
    assert.ok((await rig.db.notification.count({ where: { title: 'A removal credit note could not be withdrawn', message: { contains: 'WD-' } } })) > before, 'admins alerted from the operator path itself')

    // Still blocked: the retry changes nothing (and does not throw).
    await rig.poller.retryStrandedRemovalWithdrawals()
    assert.equal((await rig.db.paymentRemovalReconciliation.findUniqueOrThrow({ where: { id: recordId } })).ledgerAction, 'CREDIT_NOTE')

    // The attempt is now provably unsent (the hold took the row back): it is retirable again, and the next poll withdraws.
    await rig.db.accountingSyncLog.updateMany({ where: { referenceId: refundId, type: 'CREDIT_NOTE' }, data: { status: 'CANCELLED', settlementBasis: 'HELD_SHADOW', abandonedBeforeRemoteCall: true, errorMessage: 'held by the producer enforcement', processingStartedAt: null } })
    await rig.poller.retryStrandedRemovalWithdrawals()
    assert.equal((await rig.db.paymentRemovalReconciliation.findUniqueOrThrow({ where: { id: recordId } })).ledgerAction, 'WITHDRAWN')
    assert.ok((await rig.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { deletedAt: true } })).deletedAt)
  } finally { await w.cleanup() }
})

test('L5: money coming back for a removal that was handed to a person, or for the remainder of a partly restored one, warns that a hand credit may now be wrong', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    // A removal the poller handed to a person (never got a credit note), then its money comes back.
    await rig.db.salesOrder.update({ where: { id: w.orderId }, data: { paymentRemovedForeign: '30', paymentRemovedAt: new Date() } })
    const manual = await rig.db.paymentRemovalReconciliation.create({
      data: { orderId: w.orderId, connector: 'xero', accountingInvoiceId: w.invoiceId, kind: 'REMOVED', amountForeign: '30', recordedPaidForeign: '120', ledgerPaidForeign: '90', documentTotalForeign: '120', shortfallBeforeForeign: '0', shortfallAfterForeign: '30', currency: 'GBP', ledgerAction: 'MANUAL_CREDIT_NOTE' },
      select: { id: true },
    })
    await rig.poller.restorePaidAgainOrders(paidAgain(w, 120) as never, pollResult() as never)
    assert.equal((await rig.db.paymentRemovalReconciliation.findUniqueOrThrow({ where: { id: manual.id } })).ledgerAction, 'SUPERSEDED')
    assert.ok(await rig.db.activityLog.findFirst({ where: { entityId: w.orderId, action: 'payment_removal_hand_credit_superseded' } }), 'the hand credit warning is raised')
  } finally { await w.cleanup() }
  const w2 = await buildWorld(rig)
  try {
    // A removal credit note, only 10 of 30 restored: the note is withdrawn and 20 is left to a person. When the rest comes back, the remainder is warned about.
    const { recordId } = await removeAndCredit(rig, w2, 30)
    const inv = new Map([[w2.invoiceId, { InvoiceID: w2.invoiceId, Type: 'ACCREC', Status: 'AUTHORISED', CurrencyCode: 'GBP', AmountPaid: 100, AmountDue: 20, AmountCredited: 0 }]])
    await rig.poller.restorePaidAgainOrders(inv as never, pollResult() as never)
    assert.equal((await rig.db.paymentRemovalReconciliation.findUniqueOrThrow({ where: { id: recordId } })).ledgerAction, 'MANUAL_CREDIT_NOTE')
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w2.orderId, action: 'payment_removal_hand_credit_superseded' } }), 0, 'nothing to warn about yet')
    assert.equal(String((await rig.db.paymentRemovalReconciliation.findUniqueOrThrow({ where: { id: recordId } })).missingForeign), '20', 'the part still missing is recorded')
    await rig.poller.restorePaidAgainOrders(paidAgain(w2, 120) as never, pollResult() as never)
    const warned = await rig.db.activityLog.findFirstOrThrow({ where: { entityId: w2.orderId, action: 'payment_removal_hand_credit_superseded' } })
    assert.match(warned.description, /20 GBP, the part still missing/, 'the REAL remainder (20), never the whole removal (30)')
    assert.doesNotMatch(warned.description, /30 GBP/)
    // Reported once: a later restoration or clear on the same order does not repeat it.
    await rig.db.salesOrder.update({ where: { id: w2.orderId }, data: { paymentRemovedForeign: '5', paymentRemovedAt: new Date() } })
    const { appendShortfallCleared } = await import('@/lib/domain/accounting/payment-removal-reconciliation')
    await rig.db.$transaction(async (tx) => { await appendShortfallCleared(tx, w2.orderId) })
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w2.orderId, action: 'payment_removal_hand_credit_superseded' } }), 1, 'not repeated')
  } finally { await w2.cleanup() }
})

test('M2/M3: a shadow credit note is reported as one IMS never sent; the PAID-with-credit warning names the live unsent note and says to withdraw it before the hold is released', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    const { refundId } = await removeAndCredit(rig, w, 30, 0, true)
    const inv = new Map([[w.invoiceId, { InvoiceID: w.invoiceId, Type: 'ACCREC', Status: 'PAID', CurrencyCode: 'GBP', AmountPaid: 90, AmountDue: 0, AmountCredited: 30 }]])
    await rig.poller.restorePaidAgainOrders(inv as never, pollResult() as never)
    const warning = await rig.db.activityLog.findFirstOrThrow({ where: { entityId: w.orderId, action: 'payment_removal_credit_settled' } })
    assert.match(warning.description, /NOT confirmed sent/)
    assert.match(warning.description, /credit note WD/); void refundId
    assert.match(warning.description, /BEFORE the outbound write hold is released/)
    assert.match(warning.description, /credited twice/)

    await rig.poller.restorePaidAgainOrders(paidAgain(w, 120) as never, pollResult() as never)
    const report = await rig.db.activityLog.findFirstOrThrow({ where: { entityId: w.orderId, action: 'payment_removal_credit_note_withdrawn' } })
    assert.match(report.description, /only ever recorded in IMS/)
    assert.doesNotMatch(report.description, /before they were sent/)
  } finally { await w.cleanup() }
})

/** A shipped, NOT yet journaled shipment: the chargeback defers ("shipped quantity not yet journaled by the daily batch"). */
async function addUnjournaledShipment(rig: Rig, w: World) {
  const wh = await rig.db.warehouse.create({ data: { code: `WH-${w.prefix}${randomUUID().slice(0, 4)}`, name: 'removal test', type: 'STANDARD' }, select: { id: true } })
  const shipment = await rig.db.shipment.create({ data: { orderId: w.orderId, warehouseId: wh.id, status: 'SHIPPED', shippedAt: new Date() }, select: { id: true } })
  return { shipmentId: shipment.id, warehouseId: wh.id, done: async () => { await rig.db.shipment.deleteMany({ where: { id: shipment.id } }); await rig.db.warehouse.deleteMany({ where: { id: wh.id } }) } }
}

/** The effects of the poller's full reversal, with the REAL chargeback step (raiseChargebackWithRemovalWithdrawal) and the poller's own paidAt clear. */
function reversalEffects(rig: Rig, w: World, spy: { cleared: number }) {
  return {
    wasHandledByRecentWcRefund: async () => false,
    raiseChargeback: (orderId: string) => rig.poller.raiseChargebackWithRemovalWithdrawal(orderId, w.prefix),
    clearPaidAt: async (orderId: string) => {
      const { appendShortfallCleared } = await import('@/lib/domain/accounting/payment-removal-reconciliation')
      await rig.db.$transaction(async (tx) => {
        await appendShortfallCleared(tx, orderId, new Date(), 'full-reversal')
        await tx.salesOrder.update({ where: { id: orderId }, data: { paidAt: null, paymentRemovedForeign: null, paymentRemovedAt: null } })
      })
      spy.cleared++
    },
    notifyNeedsAttention: async () => undefined,
    logReversalDetected: async () => undefined,
  }
}
const reversedOrder = (w: World) => ({ id: w.orderId, orderNumber: w.prefix, externalOrderNumber: null, status: 'SHIPPED', accountingInvoiceId: w.invoiceId, revenueDeferredDate: new Date('2026-12-01T00:00:00Z'), revenueDeferralBasis: null })

/** Turns the removal credit note setting ON with an old enable time, so a record left waiting for a credit note WOULD be raised by the sweep; restored by the returned function. */
async function enableRemovalCredit(rig: Rig) {
  const keys = ['xero_partial_payment_removal_credit_note_enabled', 'xero_partial_payment_removal_credit_note_enabled_at']
  const saved = await rig.db.setting.findMany({ where: { key: { in: keys } } })
  await rig.db.setting.deleteMany({ where: { key: { in: keys } } })
  await rig.db.setting.createMany({ data: [{ key: keys[0]!, value: 'true' }, { key: keys[1]!, value: '2020-01-01T00:00:00.000Z' }] })
  return async () => { await rig.db.setting.deleteMany({ where: { key: { in: keys } } }); if (saved.length > 0) await rig.db.setting.createMany({ data: saved.map((r) => ({ key: r.key, value: r.value })) }) }
}
const refundCount = (rig: Rig, w: World) => rig.db.salesOrderRefund.count({ where: { orderId: w.orderId, deletedAt: null } })
const stateOf = async (rig: Rig, recordId: string) => (await rig.db.paymentRemovalReconciliation.findUniqueOrThrow({ where: { id: recordId } })).ledgerAction

test('M2 (r1 MED1): a chargeback that is only DEFERRED (shipment not journaled) leaves the withdrawn removal in its own state: the same poll raises NO new removal credit note, nothing is created or alerted on later polls', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  const ship = await addUnjournaledShipment(rig, w)
  const restoreSetting = await enableRemovalCredit(rig)
  try {
    const { recordId } = await removeAndCredit(rig, w, 20)
    const spy = { cleared: 0 }
    const { handleDetectedReversal } = await import('@/lib/domain/accounting/reversal-handling')
    const res = await handleDetectedReversal(reversedOrder(w), {} as never, reversalEffects(rig, w, spy))
    assert.equal(res.outcome, 'chargeback-failed')
    assert.match(res.error ?? '', /not yet journaled/)
    assert.equal(spy.cleared, 0, 'paidAt held: the reversal is retried next poll')
    assert.equal(await stateOf(rig, recordId), 'WITHDRAWN_FOR_CHARGEBACK')
    assert.equal(await refundCount(rig, w), 0, 'the withdrawal stands')

    // The SAME poll's retry sweep (setting ON, enable time in the past) and the next polls raise nothing and write nothing new.
    for (let i = 0; i < 3; i++) {
      await rig.poller.retryPartialRemovalCreditNotes()
      await handleDetectedReversal(reversedOrder(w), {} as never, reversalEffects(rig, w, spy))
    }
    assert.equal(await refundCount(rig, w), 0, 'no fresh removal credit note on a fully reversed order')
    assert.equal(await stateOf(rig, recordId), 'WITHDRAWN_FOR_CHARGEBACK')
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: 'payment_removal_withdrawal_reopened' } }), 0, 'no put-back alert')
    assert.equal(await rig.db.paymentRemovalReconciliation.count({ where: { orderId: w.orderId, ledgerAction: 'MANUAL_CREDIT_NOTE' } }), 0)

    // The daily batch journals the shipment; the reversal then completes (the chargeback may succeed or be refused for a person) and the record is final.
    await rig.db.shipment.updateMany({ where: { id: ship.shipmentId }, data: { shipmentJournalDate: new Date() } })
    await rig.db.salesOrderRefund.create({ data: { orderId: w.orderId, chargeback: true, totalForeign: '120', totalBase: '120', reason: 'Payment reversed (chargeback)' } })
    const done = await handleDetectedReversal(reversedOrder(w), {} as never, reversalEffects(rig, w, spy))
    assert.equal(done.outcome, 'reversed')
    assert.equal(spy.cleared, 1)
    assert.equal(await stateOf(rig, recordId), 'WITHDRAWN', 'finalised by the completed reversal')
  } finally { await restoreSetting(); await ship.done(); await w.cleanup() }
})

test('M2 (r1 MED2): a chargeback refund that EXISTS (accounting pending retry) leaves the removal withdrawn: not put back, not handed to a person with "raise it manually"', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  const restoreSetting = await enableRemovalCredit(rig)
  try {
    const { recordId } = await removeAndCredit(rig, w, 20)
    // Poll 1: the removal is withdrawn ahead of the chargeback, and the chargeback refund is CREATED (its accounting reversal still pending / created with a staging warning).
    const { withdrawRemovalCreditNotesBeforeChargeback } = await import('@/lib/domain/accounting/payment-removal-reconciliation')
    assert.equal((await withdrawRemovalCreditNotesBeforeChargeback(w.orderId)).blocked, false)
    await rig.db.salesOrderRefund.create({ data: { orderId: w.orderId, chargeback: true, totalForeign: '120', totalBase: '120', reason: 'Payment reversed (chargeback)', accountingRetryRequired: true, accountingWarning: 'staging unfinished' } })
    const spy = { cleared: 0 }
    const { handleDetectedReversal } = await import('@/lib/domain/accounting/reversal-handling')
    const res = await handleDetectedReversal(reversedOrder(w), {} as never, reversalEffects(rig, w, spy))
    assert.equal(res.outcome, 'chargeback-failed')
    assert.match(res.error ?? '', /pending retry/)
    await rig.poller.retryPartialRemovalCreditNotes()
    assert.equal(await stateOf(rig, recordId), 'WITHDRAWN_FOR_CHARGEBACK')
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: { in: ['payment_removal_credit_note_requires_manual_handling', 'payment_removal_withdrawal_reopened'] } } }), 0, 'no "raise it manually" on an order already charged back, no put-back')
    assert.equal(await rig.db.salesOrderRefund.count({ where: { orderId: w.orderId, deletedAt: null, chargeback: false } }), 0)

    // Even where the payment now reads as held again, the existing chargeback means the record is FINALISED, never reopened.
    const doc = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: w.orderId } })
    const result = pollResult()
    await rig.poller.reconcilePartialRemovals({ paymentStillHeld: [doc], partialRemoved: new Map() } as never, result as never)
    assert.deepEqual(result.errors, [])
    assert.equal(await stateOf(rig, recordId), 'WITHDRAWN')
  } finally { await restoreSetting(); await w.cleanup() }
})

test('M2 (r1): the GENUINE gap - the chargeback fails transiently and the payment is restored in part before the next poll - puts the removal back, once, and the operator is told', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  const ship = await addUnjournaledShipment(rig, w)
  try {
    const { recordId } = await removeAndCredit(rig, w, 20)
    const spy = { cleared: 0 }
    const { handleDetectedReversal } = await import('@/lib/domain/accounting/reversal-handling')
    const res = await handleDetectedReversal(reversedOrder(w), {} as never, reversalEffects(rig, w, spy))
    assert.equal(res.outcome, 'chargeback-failed')
    assert.equal(await stateOf(rig, recordId), 'WITHDRAWN_FOR_CHARGEBACK')

    // The ledger holds the payment in part again (the invoice is not fully reversed any more): the shortfall is still recorded, no chargeback exists. The gap shows up HERE.
    const doc = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: w.orderId } })
    const before = await rig.db.notification.count({ where: { title: 'A removal withdrawn ahead of a chargeback was put back', message: { contains: 'WD-' } } })
    const result = pollResult()
    await rig.poller.reconcilePartialRemovals({ paymentStillHeld: [doc], partialRemoved: new Map() } as never, result as never)
    assert.deepEqual(result.errors, [])
    const rec = await rig.db.paymentRemovalReconciliation.findUniqueOrThrow({ where: { id: recordId } })
    assert.equal(rec.ledgerAction, 'OPERATOR_DECISION')
    assert.equal(rec.refundId, null, 'a new credit note can be raised for it (the retry sweep)')
    assert.ok((await rig.db.notification.count({ where: { title: 'A removal withdrawn ahead of a chargeback was put back', message: { contains: 'WD-' } } })) > before, 'admins alerted')
    assert.ok(await rig.db.activityLog.findFirst({ where: { entityId: w.orderId, action: 'payment_removal_withdrawal_reopened' } }))
    assert.equal(String((await rig.lifecycle.shortfallFreeForNewRemovalCredit(rig.db, w.orderId))), '20', 'the shortfall is free to credit again')

    // Idempotent: a second pass finds nothing to put back.
    const { reopenRemovalsPendingChargeback } = await import('@/lib/domain/accounting/payment-removal-reconciliation')
    assert.equal(await reopenRemovalsPendingChargeback(w.orderId, 'again'), 0)
  } finally { await ship.done(); await w.cleanup() }
})

test('M2 (r1): nothing is put back when the order no longer records a shortfall that holds the removal', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    const { recordId } = await removeAndCredit(rig, w, 20)
    const { withdrawRemovalCreditNotesBeforeChargeback, reopenRemovalsPendingChargeback } = await import('@/lib/domain/accounting/payment-removal-reconciliation')
    const prior = await withdrawRemovalCreditNotesBeforeChargeback(w.orderId)
    assert.equal(prior.blocked, false)
    assert.equal(await stateOf(rig, recordId), 'WITHDRAWN_FOR_CHARGEBACK')
    const pre = await rig.db.activityLog.findFirstOrThrow({ where: { entityId: w.orderId, action: 'payment_removal_credit_note_withdrawn' } })
    assert.doesNotMatch(pre.description, /is cleared/, 'L6: the shortfall is not cleared yet, and the report does not say so')
    await rig.db.salesOrder.update({ where: { id: w.orderId }, data: { paymentRemovedForeign: null, paymentRemovedAt: null } })
    assert.equal(await reopenRemovalsPendingChargeback(w.orderId, 'x'), 0)
    // A record the order's shortfall no longer holds is not put back, and it does not stay pending for ever either (it would block every removal credit note of the order silently): it is finalised and reported.
    assert.equal(await stateOf(rig, recordId), 'WITHDRAWN')
    assert.ok(await rig.db.activityLog.findFirst({ where: { entityId: w.orderId, action: 'payment_removal_withdrawal_released' } }))
    assert.ok(await rig.db.notification.findFirst({ where: { title: 'A removal withdrawn ahead of a chargeback was released', message: { contains: 'WD-' } } }))
    assert.equal(await rig.lifecycle.orderHasRemovalPendingChargeback(rig.db, w.orderId), false)
  } finally { await w.cleanup() }
})

test('L5 (r1): the hand-credit report is marked as made only AFTER it is persisted: a restoration that records it marks the remainder, a failed report is repeated', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    const { recordId } = await removeAndCredit(rig, w, 30)
    const inv = new Map([[w.invoiceId, { InvoiceID: w.invoiceId, Type: 'ACCREC', Status: 'AUTHORISED', CurrencyCode: 'GBP', AmountPaid: 100, AmountDue: 20, AmountCredited: 0 }]])
    await rig.poller.restorePaidAgainOrders(inv as never, pollResult() as never)
    // Restoration 2 commits the withdrawal but its report is lost (reportRemovalWithdrawals not called): the remainder must NOT be marked reported.
    const { recordPaymentRemoval } = await import('@/lib/domain/accounting/payment-removal-reconciliation')
    const out = await recordPaymentRemoval({ orderId: w.orderId, connector: 'xero', accountingInvoiceId: w.invoiceId, shortfallBefore: '20', measurement: { kind: 'RESTORED', restored: new rig.Prisma.Decimal(5), currency: 'GBP', recordedPaid: new rig.Prisma.Decimal(100), ledgerPaid: new rig.Prisma.Decimal(105), documentTotal: new rig.Prisma.Decimal(120) }, matchedPaymentIds: [] })
    assert.equal(out.outcome, 'recorded')
    assert.equal(out.outcome === 'recorded' ? out.withdrawals?.handCredits.length : -1, 1, 'the remainder is to be reported')
    assert.equal((await rig.db.paymentRemovalReconciliation.findUniqueOrThrow({ where: { id: recordId } })).handCreditReportedAt, null, 'not marked before the report exists')
    // The report is then made (the next restoration reports it again) and only then marked.
    await rig.poller.reportRemovalWithdrawals(w.orderId, w.prefix, '5', 'GBP', out.outcome === 'recorded' ? out.withdrawals : undefined)
    assert.ok(await rig.db.activityLog.findFirst({ where: { entityId: w.orderId, action: 'payment_removal_hand_credit_superseded' } }))
    assert.ok((await rig.db.paymentRemovalReconciliation.findUniqueOrThrow({ where: { id: recordId } })).handCreditReportedAt, 'marked once reported')
  } finally { await w.cleanup() }
})

test('M3 (r1): an order whose notes were all REPORTED blocked sorts after every order not yet reported, so it cannot starve a fresh stranded order', { skip }, async () => {
  const rig = await openRig()
  const old = await buildWorld(rig)
  const fresh = await buildWorld(rig)
  try {
    const stuck = await removeAndCredit(rig, old, 30, 7_200_000)
    await removeAndCredit(rig, fresh, 30, 60_000)
    for (const x of [old, fresh]) await rig.db.salesOrder.update({ where: { id: x.orderId }, data: { paymentRemovedForeign: null, paymentRemovedAt: null } })
    const mine = new Set([old.orderId, fresh.orderId])
    const order = async () => (await rig.lifecycle.strandedRemovalOrderIds(rig.db, 1000)).filter((id) => mine.has(id))
    assert.deepEqual(await order(), [old.orderId, fresh.orderId], 'oldest first while nothing is reported')
    await rig.db.activityLog.create({ data: { entityType: 'SALES_ORDER', entityId: old.orderId, action: 'payment_removal_credit_note_withdraw_blocked', tag: 'accounting', level: 'ERROR', description: `refund ${stuck.refundId}: stuck` } })
    assert.deepEqual(await order(), [fresh.orderId, old.orderId], 'the reported-blocked order is deprioritised, not dropped')
    assert.deepEqual((await rig.lifecycle.strandedRemovalOrderIds(rig.db, 1)).filter((id) => mine.has(id)).length <= 1, true)
  } finally { await old.cleanup(); await fresh.cleanup() }
})

test('L6/L4 (r1): a live note only PARTLY covered by the retry\'s excess is reported with retry wording, not as money that came back in part', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    const { recordId } = await removeAndCredit(rig, w, 30)
    // The shortfall dropped to 20: the live note (30) exceeds it by 10 and the withdrawal was never done; the retry withdraws it (10 covered, 20 still missing).
    await rig.db.salesOrder.update({ where: { id: w.orderId }, data: { paymentRemovedForeign: '20' } })
    await rig.poller.retryStrandedRemovalWithdrawals()
    assert.equal(await stateOf(rig, recordId), 'MANUAL_CREDIT_NOTE')
    const msg = await rig.db.activityLog.findFirstOrThrow({ where: { entityId: w.orderId, action: 'payment_removal_partly_restored_manual_credit' } })
    assert.match(msg.description, /retried/)
    assert.doesNotMatch(msg.description, /came back only in part/)
  } finally { await w.cleanup() }
})

test('M3: the retry sweep selects only STRANDED orders (live notes exceed the recorded shortfall), oldest first, and not ones whose notes are all sent', { skip }, async () => {
  const rig = await openRig()
  const a = await buildWorld(rig)
  const b = await buildWorld(rig)
  const c = await buildWorld(rig)
  const d = await buildWorld(rig)
  try {
    const strandedOld = await removeAndCredit(rig, a, 30, 3_600_000)
    const strandedNew = await removeAndCredit(rig, b, 30, 60_000)
    await removeAndCredit(rig, c, 30) // not stranded: the shortfall still holds it
    const sent = await removeAndCredit(rig, d, 30, 7_200_000)
    await rig.db.salesOrderRefund.update({ where: { id: sent.refundId }, data: { accountingCreditNoteId: `CN-SENT-${d.prefix}` } })
    for (const [w] of [[a], [b], [d]] as const) await rig.db.salesOrder.update({ where: { id: w.orderId }, data: { paymentRemovedForeign: null, paymentRemovedAt: null } })
    const mine = new Set([a.orderId, b.orderId, c.orderId, d.orderId])
    const all = (await rig.lifecycle.strandedRemovalOrderIds(rig.db, 1000)).filter((id) => mine.has(id))
    assert.deepEqual(all, [a.orderId, b.orderId], 'stranded only, oldest first: not the covered order, not the order whose note is already sent')
    const limited = await rig.lifecycle.strandedRemovalOrderIds(rig.db, 1)
    assert.equal(limited.length, 1, 'the batch is bounded')

    await rig.poller.retryStrandedRemovalWithdrawals()
    assert.equal((await rig.db.paymentRemovalReconciliation.findUniqueOrThrow({ where: { id: strandedOld.recordId } })).ledgerAction, 'WITHDRAWN')
    assert.equal((await rig.db.paymentRemovalReconciliation.findUniqueOrThrow({ where: { id: strandedNew.recordId } })).ledgerAction, 'WITHDRAWN')
    const retried = await rig.db.activityLog.findFirstOrThrow({ where: { entityId: a.orderId, action: 'payment_removal_credit_note_withdrawn' } })
    assert.match(retried.description, /Withdrawal retried/, 'L6: the retry says it is a retry, not that a restoration was recorded')
    assert.doesNotMatch(retried.description, /is back in the ledger/)
  } finally { await a.cleanup(); await b.cleanup(); await c.cleanup(); await d.cleanup() }
})

test('L4: a note that stays blocked is reported ONCE: the sweep does not repeat the ERROR or the admin alert', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    const { refundId } = await removeAndCredit(rig, w, 30)
    await rig.db.accountingSyncLog.updateMany({ where: { referenceId: refundId, type: 'CREDIT_NOTE' }, data: { status: 'PROCESSING', processingStartedAt: new Date() } })
    const { appendShortfallCleared } = await import('@/lib/domain/accounting/payment-removal-reconciliation')
    await rig.db.$transaction(async (tx) => { await appendShortfallCleared(tx, w.orderId); await tx.salesOrder.update({ where: { id: w.orderId }, data: { paymentRemovedForeign: null, paymentRemovedAt: null } }) })
    const blocked = () => rig.db.activityLog.count({ where: { entityId: w.orderId, action: 'payment_removal_credit_note_withdraw_blocked' } })
    assert.equal(await blocked(), 1)
    // Even a day later the sweep stays quiet (no 24h re-report).
    await rig.db.activityLog.updateMany({ where: { entityId: w.orderId, action: 'payment_removal_credit_note_withdraw_blocked' }, data: { createdAt: new Date(Date.now() - 3 * 24 * 3600 * 1000) } })
    const alerts = () => rig.db.notification.count({ where: { title: 'A removal credit note could not be withdrawn after the payment came back', message: { contains: 'WD-' } } })
    const alertsBefore = await alerts()
    await rig.poller.retryStrandedRemovalWithdrawals()
    await rig.poller.retryStrandedRemovalWithdrawals()
    assert.equal(await blocked(), 1, 'reported once')
    assert.equal(await alerts(), alertsBefore, 'no repeated admin alert')
  } finally { await w.cleanup() }
})

test('L7: on a full reversal clear the hand-credit warning says the whole order is credited once, not that money came back', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    await rig.db.salesOrder.update({ where: { id: w.orderId }, data: { paymentRemovedForeign: '30', paymentRemovedAt: new Date() } })
    await rig.db.paymentRemovalReconciliation.create({
      data: { orderId: w.orderId, connector: 'xero', accountingInvoiceId: w.invoiceId, kind: 'REMOVED', amountForeign: '30', recordedPaidForeign: '120', ledgerPaidForeign: '90', documentTotalForeign: '120', shortfallBeforeForeign: '0', shortfallAfterForeign: '30', currency: 'GBP', ledgerAction: 'MANUAL_CREDIT_NOTE' },
    })
    const { appendShortfallCleared } = await import('@/lib/domain/accounting/payment-removal-reconciliation')
    await rig.db.$transaction(async (tx) => { await appendShortfallCleared(tx, w.orderId, new Date(), 'full-reversal') })
    const warn = await rig.db.notification.findFirstOrThrow({ where: { title: 'A hand credit for a removed payment may now be wrong', message: { contains: 'WD-' } }, orderBy: { createdAt: 'desc' } })
    assert.doesNotMatch(warn.message, /Money came back/)
    assert.match(warn.message, /credited ONCE/)
  } finally { await w.cleanup() }
})

test('M1 (r1): the removal credit note is raised through the real action with each line priced from the code it posts under (smoke: the pro rata credit is created and linked)', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  const restoreSetting = await enableRemovalCredit(rig)
  try {
    await rig.db.salesOrderLine.updateMany({ where: { orderId: w.orderId }, data: { totalBase: '100', totalForeign: '100' } })
    await rig.db.salesOrder.update({ where: { id: w.orderId }, data: { paymentRemovedForeign: '30', paymentRemovedAt: new Date() } })
    const rec = await rig.db.paymentRemovalReconciliation.create({
      data: { orderId: w.orderId, connector: 'xero', accountingInvoiceId: w.invoiceId, kind: 'REMOVED', amountForeign: '30', recordedPaidForeign: '120', ledgerPaidForeign: '90', documentTotalForeign: '120', shortfallBeforeForeign: '0', shortfallAfterForeign: '30', currency: 'GBP' },
      select: { id: true },
    })
    const { raisePartialPaymentRemovalCreditNote } = await import('@/app/actions/sales')
    const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
    const out = await raisePartialPaymentRemovalCreditNote(w.orderId, rec.id, { internalBypassToken: INTERNAL_ACTION_BYPASS })
    const row = await rig.db.paymentRemovalReconciliation.findUniqueOrThrow({ where: { id: rec.id } })
    // Whatever else the rig's accounting configuration decides, the plan itself must not be what refuses it.
    assert.doesNotMatch(String(out.reason ?? ''), /gross|more than rounding/)
    assert.ok(row.ledgerAction === 'CREDIT_NOTE' || out.raised === true || out.transient === true || row.ledgerAction === 'MANUAL_CREDIT_NOTE', `unexpected outcome ${JSON.stringify(out)} ${row.ledgerAction}`)
  } finally { await restoreSetting(); await w.cleanup() }
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// ROUND 3 (pre-enable): the hold on every removal of a pending reversal, the put-back failure, the silent finalisation, proven readings only, the repeated hand-credit report, the partly covered
// put-back removal, and the gross check that cannot run.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** A removal that never got its credit note (waiting for one, as after a transient failure, the per-poll cap or an earlier put-back). */
async function removeOnly(rig: Rig, w: World, amount: number, olderBy = 0) {
  const { db } = rig
  const order = await db.salesOrder.findUniqueOrThrow({ where: { id: w.orderId }, select: { paymentRemovedForeign: true } })
  const before = Number(order.paymentRemovedForeign ?? 0)
  const after = before + amount
  await db.salesOrder.update({ where: { id: w.orderId }, data: { paymentRemovedForeign: String(after), paymentRemovedAt: new Date() } })
  const record = await db.paymentRemovalReconciliation.create({
    data: {
      orderId: w.orderId, connector: 'xero', accountingInvoiceId: w.invoiceId, kind: 'REMOVED', amountForeign: String(amount),
      recordedPaidForeign: '120', ledgerPaidForeign: String(120 - after), documentTotalForeign: '120', shortfallBeforeForeign: String(before), shortfallAfterForeign: String(after),
      currency: 'GBP', createdAt: new Date(Date.now() - olderBy),
    },
    select: { id: true },
  })
  return record.id
}

test('R3 MEDIUM: while the full reversal is pending EVERY removal of the order is held, including one that never had a note: no credit note is raised by the sweep or the action', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  const ship = await addUnjournaledShipment(rig, w)
  const restoreSetting = await enableRemovalCredit(rig)
  try {
    const noted = await removeAndCredit(rig, w, 20, 2000)
    const waiting = await removeOnly(rig, w, 10)
    const spy = { cleared: 0 }
    const { handleDetectedReversal } = await import('@/lib/domain/accounting/reversal-handling')
    const res = await handleDetectedReversal(reversedOrder(w), {} as never, reversalEffects(rig, w, spy))
    assert.equal(res.outcome, 'chargeback-failed')
    assert.equal(await stateOf(rig, noted.recordId), 'WITHDRAWN_FOR_CHARGEBACK')
    assert.equal(await stateOf(rig, waiting), 'WITHDRAWN_FOR_CHARGEBACK', 'the waiting removal is held in the pending state too')

    // The same poll's sweep and a direct call of the action raise nothing, and change nothing on the records.
    await rig.poller.retryPartialRemovalCreditNotes()
    const { raisePartialPaymentRemovalCreditNote } = await import('@/app/actions/sales')
    const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
    // A record that is back to OPERATOR_DECISION while another one of the order waits for the chargeback is refused by the action itself (a removal recorded after the withdrawal, for example).
    const late = await removeOnly(rig, w, 5)
    const refused = await raisePartialPaymentRemovalCreditNote(w.orderId, late, { internalBypassToken: INTERNAL_ACTION_BYPASS })
    assert.equal(refused.raised, false)
    assert.match(refused.reason ?? '', /full reversal is pending/)
    await rig.poller.retryPartialRemovalCreditNotes()
    assert.equal(await refundCount(rig, w), 0, 'no removal credit note on an order whose payment is fully reversed')
    assert.equal(await stateOf(rig, late), 'OPERATOR_DECISION', 'the late record is untouched (held, not resolved)')
    assert.equal(await rig.db.paymentRemovalReconciliation.count({ where: { orderId: w.orderId, ledgerAction: { in: ['MANUAL_CREDIT_NOTE', 'SUPERSEDED'] } } }), 0)

    // The reversal completes with its chargeback: the held records are final (the one that had a note WITHDRAWN, the one that never had one SUPERSEDED: nothing is left to credit it for).
    await rig.db.paymentRemovalReconciliation.delete({ where: { id: late } })
    await rig.db.shipment.updateMany({ where: { id: ship.shipmentId }, data: { shipmentJournalDate: new Date() } })
    await rig.db.salesOrderRefund.create({ data: { orderId: w.orderId, chargeback: true, totalForeign: '120', totalBase: '120', reason: 'Payment reversed (chargeback)' } })
    const done = await handleDetectedReversal(reversedOrder(w), {} as never, reversalEffects(rig, w, spy))
    assert.equal(done.outcome, 'reversed')
    assert.equal(await stateOf(rig, noted.recordId), 'WITHDRAWN')
    assert.equal(await stateOf(rig, waiting), 'SUPERSEDED')
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: 'payment_removal_withdrawn_without_chargeback' } }), 0, 'a chargeback exists: nothing to report')
  } finally { await restoreSetting(); await ship.done(); await w.cleanup() }
})

test('R3 MEDIUM: an order whose only removal never had a note is held too (the setting off leaves it an operator decision)', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    const waiting = await removeOnly(rig, w, 10)
    const { withdrawRemovalCreditNotesBeforeChargeback } = await import('@/lib/domain/accounting/payment-removal-reconciliation')
    await withdrawRemovalCreditNotesBeforeChargeback(w.orderId)
    assert.equal(await stateOf(rig, waiting), 'OPERATOR_DECISION', 'the setting is off: nothing is held, nothing changes')
    const restoreSetting = await enableRemovalCredit(rig)
    try {
      await withdrawRemovalCreditNotesBeforeChargeback(w.orderId)
      assert.equal(await stateOf(rig, waiting), 'WITHDRAWN_FOR_CHARGEBACK')
      await rig.poller.retryPartialRemovalCreditNotes()
      assert.equal(await refundCount(rig, w), 0)
    } finally { await restoreSetting() }
  } finally { await w.cleanup() }
})

test('R3 LOW 1+5: a put-back that FAILS holds the order\'s measurement for the pass (nothing is recorded past the pending record); the next pass puts it back and a partly covering restoration ends MANUAL_CREDIT_NOTE with the remainder, whole note withdrawn, admin alerted', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  const ship = await addUnjournaledShipment(rig, w)
  const restoreSetting = await enableRemovalCredit(rig) // with the setting OFF a never-credited remainder is not tracked (see the LOW 3a test)
  const trigger = `r3_fail_${randomUUID().replace(/-/g, '').slice(0, 8)}`
  try {
    const { recordId, refundId } = await removeAndCredit(rig, w, 20)
    const spy = { cleared: 0 }
    const { handleDetectedReversal } = await import('@/lib/domain/accounting/reversal-handling')
    assert.equal((await handleDetectedReversal(reversedOrder(w), {} as never, reversalEffects(rig, w, spy))).outcome, 'chargeback-failed')
    assert.equal(await stateOf(rig, recordId), 'WITHDRAWN_FOR_CHARGEBACK')

    const doc = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: w.orderId } })
    const measurement = { kind: 'RESTORED' as const, restored: new rig.Prisma.Decimal(5), currency: 'GBP', recordedPaid: new rig.Prisma.Decimal(100), ledgerPaid: new rig.Prisma.Decimal(105), documentTotal: new rig.Prisma.Decimal(120) }
    const residual = () => ({ paymentStillHeld: [doc], partialRemoved: new Map([[w.invoiceId, { doc, invoice: { InvoiceID: w.invoiceId }, measurement }]]) })

    // The put-back is made to fail (a trigger refusing that very update).
    await rig.db.$executeRawUnsafe(`CREATE FUNCTION ${trigger}() RETURNS trigger AS $$ BEGIN IF OLD.ledger_action = 'WITHDRAWN_FOR_CHARGEBACK' AND NEW.ledger_action = 'OPERATOR_DECISION' THEN RAISE EXCEPTION 'r3 forced failure'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`)
    await rig.db.$executeRawUnsafe(`CREATE TRIGGER ${trigger} BEFORE UPDATE ON payment_removal_reconciliations FOR EACH ROW EXECUTE FUNCTION ${trigger}()`)
    const failed = pollResult()
    try {
      await rig.poller.reconcilePartialRemovals(residual() as never, failed as never)
    } finally {
      await rig.db.$executeRawUnsafe(`DROP TRIGGER ${trigger} ON payment_removal_reconciliations`)
      await rig.db.$executeRawUnsafe(`DROP FUNCTION ${trigger}()`)
    }
    assert.equal(failed.errors.length, 1, 'the failure is reported')
    assert.equal(await stateOf(rig, recordId), 'WITHDRAWN_FOR_CHARGEBACK', 'still pending')
    assert.equal(String((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: w.orderId }, select: { paymentRemovedForeign: true } })).paymentRemovedForeign), '20', 'the restoration was NOT recorded past the pending record')
    assert.equal(await rig.db.paymentRemovalReconciliation.count({ where: { orderId: w.orderId, kind: 'RESTORED' } }), 0)

    // Next pass: put back, then the restoration of 5 covers only part of the 20: the whole note is already withdrawn, NO smaller note is raised, an admin alert asks for a hand credit of 15.
    const ok = pollResult()
    await rig.poller.reconcilePartialRemovals(residual() as never, ok as never)
    assert.deepEqual(ok.errors, [])
    const rec = await rig.db.paymentRemovalReconciliation.findUniqueOrThrow({ where: { id: recordId } })
    assert.equal(rec.ledgerAction, 'MANUAL_CREDIT_NOTE', 'tracked as a hand credit, not superseded')
    assert.equal(String(rec.missingForeign), '15')
    assert.equal(rec.refundId, null)
    assert.equal(await refundCount(rig, w), 0, 'no smaller note raised; the whole note stays withdrawn')
    assert.ok((await rig.db.salesOrderRefund.findUniqueOrThrow({ where: { id: refundId }, select: { deletedAt: true } })).deletedAt)
    assert.ok(await rig.db.activityLog.findFirst({ where: { entityId: w.orderId, action: 'payment_removal_partly_restored_manual_credit' } }))
    assert.ok(await rig.db.notification.findFirst({ where: { title: 'A removed payment came back only in part', message: { contains: '15' } } }), 'admin alert for the hand credit of the remainder')

    // The rest comes back later: the remainder is reported once ("a hand credit may now be wrong") and marked.
    const out = await (await import('@/lib/domain/accounting/payment-removal-reconciliation')).recordPaymentRemoval({ orderId: w.orderId, connector: 'xero', accountingInvoiceId: w.invoiceId, shortfallBefore: '15', measurement: { ...measurement, restored: new rig.Prisma.Decimal(15) }, matchedPaymentIds: [] })
    assert.equal(out.outcome, 'recorded')
    assert.deepEqual(out.outcome === 'recorded' ? out.withdrawals?.handCredits.map((h) => [h.recordId, h.state]) : null, [[recordId, 'remainder']])
  } finally { await rig.db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${trigger}() CASCADE`).catch(() => {}); await restoreSetting(); await ship.done(); await w.cleanup() }
})

test('R3 LOW 2: a removal withdrawn ahead of a chargeback that is NEVER raised (cleared outright) is reported; with a chargeback present it is not', { skip }, async () => {
  const rig = await openRig()
  const { appendShortfallCleared, withdrawRemovalCreditNotesBeforeChargeback } = await import('@/lib/domain/accounting/payment-removal-reconciliation')
  const w = await buildWorld(rig)
  const w2 = await buildWorld(rig)
  try {
    const a = await removeAndCredit(rig, w, 20)
    assert.equal((await withdrawRemovalCreditNotesBeforeChargeback(w.orderId)).blocked, false)
    assert.equal(await stateOf(rig, a.recordId), 'WITHDRAWN_FOR_CHARGEBACK')
    await rig.db.$transaction(async (tx) => { await appendShortfallCleared(tx, w.orderId) }) // Mark Unpaid / a deleted payment
    assert.equal(await stateOf(rig, a.recordId), 'WITHDRAWN')
    const report = await rig.db.activityLog.findFirstOrThrow({ where: { entityId: w.orderId, action: 'payment_removal_withdrawn_without_chargeback' } })
    assert.match(report.description, /20 GBP/)
    assert.match(report.description, /did not credit/)
    assert.match(report.description, /Credit it by hand/)
    assert.ok(await rig.db.notification.findFirst({ where: { title: 'A removal credit note was withdrawn but no chargeback credited it', message: { contains: 'WD-' } } }), 'admins alerted')

    const b = await removeAndCredit(rig, w2, 20)
    assert.equal((await withdrawRemovalCreditNotesBeforeChargeback(w2.orderId)).blocked, false)
    await rig.db.salesOrderRefund.create({ data: { orderId: w2.orderId, chargeback: true, totalForeign: '120', totalBase: '120', reason: 'Payment reversed (chargeback)' } })
    await rig.db.$transaction(async (tx) => { await appendShortfallCleared(tx, w2.orderId, new Date(), 'full-reversal') })
    assert.equal(await stateOf(rig, b.recordId), 'WITHDRAWN')
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w2.orderId, action: 'payment_removal_withdrawn_without_chargeback' } }), 0)
  } finally { await w.cleanup(); await w2.cleanup() }
})

test('R3 LOW 3: only a PROVEN reading puts a pending removal back: a stated part payment does, an unstated amount and an unregistered receipt do not', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    const { databaseLedgerFence } = await import('@/lib/connectors/xero/invoice-delta')
    const [{ now }] = await rig.db.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS now`
    const read = async (inv: Record<string, unknown>) => rig.poller.readSalesResidualVerdicts(new Map([[w.invoiceId, inv]]) as never, new Set<string>(), databaseLedgerFence(now))
    const base = { InvoiceID: w.invoiceId, Type: 'ACCREC', Status: 'AUTHORISED', CurrencyCode: 'GBP', AmountDue: 40, AmountCredited: 0 }
    assert.equal((await read({ ...base, AmountPaid: 80 })).paymentStillHeld.length, 1, 'a stated, non-zero payment proves money is held')
    assert.equal((await read({ ...base })).paymentStillHeld.length, 0, 'an unstated AmountPaid proves nothing')
    // A registration this read cannot speak for (still PENDING) leaves the verdict undecided: not proof either.
    const reg = await rig.db.accountingSyncLog.create({ data: { connector: 'xero', type: 'INVOICE_PAYMENT', status: 'PENDING', referenceType: 'SalesOrder', referenceId: w.orderId, payload: { accountingInvoiceId: w.invoiceId }, ...rig.custody() }, select: { id: true } })
    try {
      assert.equal((await read({ ...base, AmountPaid: 80 })).paymentStillHeld.length, 0, 'an undecided registration is not proof either')
    } finally { await rig.db.accountingSyncLog.delete({ where: { id: reg.id } }) }
  } finally { await w.cleanup() }
})

test('R3 LOW 4: a hand-credit report that FAILED reaches the poll result and is repeated by the next poll when no restoration will repeat it (paid-again path)', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    // A removal partly restored earlier: whole note withdrawn, 10 left to a person, never reported (handCreditReportedAt null), and the order records no shortfall any more (the invoice read PAID again).
    const { recordId } = await removeAndCredit(rig, w, 30)
    await rig.db.paymentRemovalReconciliation.update({ where: { id: recordId }, data: { ledgerAction: 'MANUAL_CREDIT_NOTE', missingForeign: '10' } })
    await rig.db.salesOrder.update({ where: { id: w.orderId }, data: { paymentRemovedForeign: null, paymentRemovedAt: null } })
    assert.equal((await rig.db.paymentRemovalReconciliation.findUniqueOrThrow({ where: { id: recordId } })).handCreditReportedAt, null)
    await rig.poller.retryPartialRemovalCreditNotes()
    assert.ok(await rig.db.activityLog.findFirst({ where: { entityId: w.orderId, action: 'payment_removal_hand_credit_superseded' } }), 'the report is made')
    assert.ok((await rig.db.paymentRemovalReconciliation.findUniqueOrThrow({ where: { id: recordId } })).handCreditReportedAt, 'marked only after it was persisted')
    const count = await rig.db.activityLog.count({ where: { entityId: w.orderId, action: 'payment_removal_hand_credit_superseded' } })
    await rig.poller.retryPartialRemovalCreditNotes()
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: 'payment_removal_hand_credit_superseded' } }), count, 'reported once')

    // A report that cannot be written is returned (the restoration paths put it on the poll result).
    const failures = await rig.poller.reportRemovalWithdrawals(w.orderId, w.prefix, '5', 'GBP', { withdrawn: [], partlyRestored: [], blocked: [], uncreditedResolved: [], handCredits: [{ recordId, amount: '10', state: 'remainder' }], leftover: new rig.Prisma.Decimal(0) })
    assert.ok(Array.isArray(failures))
  } finally { await w.cleanup() }
})

test('R3 LOW 6: a code that cannot be priced raises the credit note WITHOUT the gross check and says so; a posted code that differs from the line\'s current one is priced and the check runs', { skip }, async () => {
  const rig = await openRig()
  const restoreSetting = await enableRemovalCredit(rig)
  const worlds: World[] = []
  const syncIds: string[] = []
  try {
    const run = async (w: World) => {
      await rig.db.salesOrderLine.updateMany({ where: { orderId: w.orderId }, data: { totalBase: '100', totalForeign: '100' } })
      await rig.db.salesOrder.update({ where: { id: w.orderId }, data: { paymentRemovedForeign: '30', paymentRemovedAt: new Date() } })
      const rec = await rig.db.paymentRemovalReconciliation.create({
        data: { orderId: w.orderId, connector: 'xero', accountingInvoiceId: w.invoiceId, kind: 'REMOVED', amountForeign: '30', recordedPaidForeign: '120', ledgerPaidForeign: '90', documentTotalForeign: '120', shortfallBeforeForeign: '0', shortfallAfterForeign: '30', currency: 'GBP' },
        select: { id: true },
      })
      const { raisePartialPaymentRemovalCreditNote } = await import('@/app/actions/sales')
      const { INTERNAL_ACTION_BYPASS } = await import('@/lib/internal-action-bypass')
      await raisePartialPaymentRemovalCreditNote(w.orderId, rec.id, { internalBypassToken: INTERNAL_ACTION_BYPASS })
      return rec.id
    }
    // (a) Xeroom-posted (no record): the line's own code is mapped to TWO different rates, so it cannot be priced: the check is skipped, visibly.
    const a = await buildWorld(rig); worlds.push(a)
    const code = `R3X${randomUUID().slice(0, 6)}`
    const other = await rig.db.taxRate.create({ data: { name: `R3-OTHER-${code}`, rate: '0.05', accountingTaxType: code, reverseCharge: false }, select: { id: true } })
    await rig.db.taxRate.update({ where: { id: a.taxRateId }, data: { accountingTaxType: code } })
    try {
      await run(a)
      // The row is written only once the credit note EXISTS: it is there if and only if the removal record got a refund. (Whether the note is created or refused for this code depends on the ambient posting settings:
      // a posted-VAT fence armed by an accounting connector refuses an ambiguous code, an unarmed one creates the note. Either way the row must tell the truth.)
      const skipped = await rig.db.activityLog.findFirst({ where: { entityId: a.orderId, action: 'payment_removal_credit_note_gross_check_skipped' } })
      const linkedA = await rig.db.paymentRemovalReconciliation.findFirst({ where: { orderId: a.orderId, kind: 'REMOVED' }, select: { refundId: true } })
      if (linkedA?.refundId) {
        assert.ok(skipped, 'the note exists: the skipped gross check is visible')
        assert.match(skipped.description, new RegExp(code))
        assert.match(skipped.description, /wd line/)
        assert.match(skipped.description, new RegExp(`refund ${linkedA.refundId}`))
        assert.match(skipped.description, /was created without/)
      } else {
        assert.equal(skipped, null, 'no credit note exists: nothing says one was raised')
      }
    } finally { await rig.db.taxRate.update({ where: { id: a.taxRateId }, data: { accountingTaxType: 'OUTPUT2' } }); await rig.db.taxRate.delete({ where: { id: other.id } }) }

    // (b) A posted record exists and carries the line on a code the table no longer maps (RETIRED): priced at the rate it was posted at, the check runs, nothing is logged.
    const b = await buildWorld(rig); worlds.push(b)
    const posted = await rig.db.accountingSyncLog.create({
      data: { connector: 'xero', type: 'SALES_INVOICE', status: 'SYNCED', referenceType: 'SalesOrder', referenceId: b.orderId, externalTransactionId: b.invoiceId, syncedAt: new Date(), payload: { accountingInvoiceId: b.invoiceId, lines: [{ taxRateId: b.taxRateId, taxType: 'RETIRED2' }] } },
      select: { id: true },
    })
    syncIds.push(posted.id)
    const recB = await run(b)
    assert.equal(await rig.db.activityLog.count({ where: { entityId: b.orderId, action: 'payment_removal_credit_note_gross_check_skipped' } }), 0, 'the posted code is priced: the gross check ran')
    const refundB = (await rig.db.paymentRemovalReconciliation.findUniqueOrThrow({ where: { id: recB } })).refundId
    assert.ok(refundB, 'a credit note was raised and linked')
    const lines = await rig.db.salesOrderRefundLine.findMany({ where: { refundId: refundB! }, select: { totalBase: true } })
    assert.equal(lines.reduce((s, l) => s + Number(l.totalBase), 0), 25, 'net 25 = 30 / 1.2, the VAT-exact pro rata credit')
  } finally {
    await rig.db.accountingSyncLog.deleteMany({ where: { id: { in: syncIds } } }).catch(() => {})
    await restoreSetting(); for (const w of worlds) await w.cleanup()
  }
})


const refOf = async (rig: Rig, w: World) => (await rig.db.salesOrder.findUniqueOrThrow({ where: { id: w.orderId }, select: { orderNumber: true } })).orderNumber as string

test('r2 MED1: a full reversal that ends WITHOUT a chargeback credit note says NOT to credit by hand when a refused chargeback, a VOIDED invoice or a WooCommerce refund covers it; only an uncovered one asks for a hand credit', { skip }, async () => {
  const rig = await openRig()
  const { appendShortfallCleared, withdrawRemovalCreditNotesBeforeChargeback } = await import('@/lib/domain/accounting/payment-removal-reconciliation')
  const restoreSetting = await enableRemovalCredit(rig)
  const worlds: World[] = []
  try {
    for (const coverage of ['chargeback-refused', 'voided', 'wc-refund'] as const) {
      const w = await buildWorld(rig); worlds.push(w)
      const noted = await removeAndCredit(rig, w, 20)
      const unnoted = await removeOnly(rig, w, 10)
      assert.equal((await withdrawRemovalCreditNotesBeforeChargeback(w.orderId)).blocked, false)
      assert.equal(await stateOf(rig, unnoted), 'WITHDRAWN_FOR_CHARGEBACK')
      await rig.db.$transaction(async (tx) => { await appendShortfallCleared(tx, w.orderId, new Date(), 'full-reversal', coverage, coverage === 'wc-refund' ? 30 : undefined) })
      assert.equal(await stateOf(rig, noted.recordId), 'WITHDRAWN')
      assert.equal(await stateOf(rig, unnoted), 'SUPERSEDED')
      assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: 'payment_removal_withdrawn_without_chargeback' } }), 0, `${coverage}: no hand-credit request`)
      const info = await rig.db.activityLog.findFirstOrThrow({ where: { entityId: w.orderId, action: 'payment_removal_withdrawn_covered_by_reversal' } })
      assert.equal(info.level, 'INFO')
      assert.match(info.description, /Do NOT credit them by hand/)
      assert.doesNotMatch(info.description, /Credit it by hand/)
      assert.match(info.description, /1 removal credit note\(s\) IMS withdrew \(20 GBP\)/)
      assert.match(info.description, /1 removal\(s\) that never had a credit note \(10 GBP\)/)
      const alert = await rig.db.notification.findFirstOrThrow({ where: { title: 'A removal was withdrawn: do NOT credit it by hand', message: { contains: await refOf(rig, w) } } })
      assert.equal(alert.type, 'info')
      assert.equal(await rig.db.notification.count({ where: { title: 'A removal credit note was withdrawn but no chargeback credited it', message: { contains: await refOf(rig, w) } } }), 0)
    }
    // Nothing covers it (the ledger still holds another payment): money is genuinely still owed back, a hand credit is asked for, with the right wording for a removal that never had a note.
    const w = await buildWorld(rig); worlds.push(w)
    await removeAndCredit(rig, w, 20)
    await removeOnly(rig, w, 10)
    await withdrawRemovalCreditNotesBeforeChargeback(w.orderId)
    await rig.db.$transaction(async (tx) => { await appendShortfallCleared(tx, w.orderId, new Date(), 'full-reversal') })
    const ask = await rig.db.activityLog.findFirstOrThrow({ where: { entityId: w.orderId, action: 'payment_removal_withdrawn_without_chargeback' } })
    assert.match(ask.description, /Credit it by hand if it is still owed/)
    assert.match(ask.description, /1 removal credit note\(s\) IMS withdrew \(20 GBP\)/)
    assert.match(ask.description, /never had a credit note \(10 GBP\)/)
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: 'payment_removal_withdrawn_covered_by_reversal' } }), 0)
  } finally { await restoreSetting(); for (const w of worlds) await w.cleanup() }
})

test('r2 MED2: a restoration is not recorded past a removal that still waits for its chargeback; a record the shortfall no longer holds is released; a wait longer than the limit is alerted once', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  const ship = await addUnjournaledShipment(rig, w)
  const restoreSetting = await enableRemovalCredit(rig)
  try {
    const { withdrawRemovalCreditNotesBeforeChargeback } = await import('@/lib/domain/accounting/payment-removal-reconciliation')
    const r1 = await removeAndCredit(rig, w, 50, 2000)
    const r2 = await removeOnly(rig, w, 30)
    assert.equal((await withdrawRemovalCreditNotesBeforeChargeback(w.orderId)).blocked, false)
    assert.equal(await stateOf(rig, r1.recordId), 'WITHDRAWN_FOR_CHARGEBACK')
    assert.equal(await stateOf(rig, r2), 'WITHDRAWN_FOR_CHARGEBACK')
    const doc = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: w.orderId } })
    const restored = { kind: 'RESTORED' as const, restored: new rig.Prisma.Decimal(50), currency: 'GBP', recordedPaid: new rig.Prisma.Decimal(40), ledgerPaid: new rig.Prisma.Decimal(90), documentTotal: new rig.Prisma.Decimal(120) }
    const restoredResidual = (held: boolean) => ({ paymentStillHeld: held ? [doc] : [], partialRemoved: new Map([[w.invoiceId, { doc, invoice: { InvoiceID: w.invoiceId }, measurement: restored }]]) })

    // The reading does NOT prove the ledger holds the money (nothing reopens the records): the restoration is held, not recorded past them. The shortfall and the pending records are untouched.
    const held = pollResult()
    await rig.poller.reconcilePartialRemovals(restoredResidual(false) as never, held as never)
    assert.deepEqual(held.errors, [])
    assert.equal(await rig.db.paymentRemovalReconciliation.count({ where: { orderId: w.orderId, kind: 'RESTORED' } }), 0, 'nothing recorded past the pending records')
    assert.equal(String((await rig.db.salesOrder.findUniqueOrThrow({ where: { id: w.orderId }, select: { paymentRemovedForeign: true } })).paymentRemovedForeign), '80')
    assert.equal(await stateOf(rig, r1.recordId), 'WITHDRAWN_FOR_CHARGEBACK')

    // The wait is bounded and visible: past the limit ONE activity and ONE admin alert say so, and a later poll does not repeat them.
    await rig.db.activityLog.updateMany({ where: { entityId: w.orderId, action: { in: ['payment_removal_credit_note_withdrawn', 'payment_removal_held_for_chargeback'] } }, data: { createdAt: new Date(Date.now() - 80 * 3600 * 1000) } })
    await rig.db.paymentRemovalReconciliation.updateMany({ where: { orderId: w.orderId, kind: 'REMOVED' }, data: { createdAt: new Date(Date.now() - 90 * 3600 * 1000) } }) // the removals were recorded before their (backdated) hold
    await rig.poller.reportStalledPendingChargebacks()
    await rig.poller.reportStalledPendingChargebacks()
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: 'payment_removal_pending_chargeback_stalled' } }), 1)
    assert.equal(await rig.db.notification.count({ where: { title: 'A removal is waiting too long for its chargeback', message: { contains: await refOf(rig, w) } } }) > 0, true)
    const alertsBefore = await rig.db.notification.count({ where: { title: 'A removal is waiting too long for its chargeback', message: { contains: await refOf(rig, w) } } })
    await rig.poller.reportStalledPendingChargebacks()
    assert.equal(await rig.db.notification.count({ where: { title: 'A removal is waiting too long for its chargeback', message: { contains: await refOf(rig, w) } } }), alertsBefore)

    // The same restoration read as money held (the ledger did not list its payments but states what it holds): the records are put back first, the restoration resolves them, and nothing is left pending.
    const ok = pollResult()
    await rig.poller.reconcilePartialRemovals(restoredResidual(true) as never, ok as never)
    assert.deepEqual(ok.errors, [])
    assert.equal(await rig.lifecycle.orderHasRemovalPendingChargeback(rig.db, w.orderId), false, 'no record is stranded')
    assert.equal(await rig.db.paymentRemovalReconciliation.count({ where: { orderId: w.orderId, kind: 'RESTORED' } }), 1)
  } finally { await restoreSetting(); await ship.done(); await w.cleanup() }
})

test('r2 MED2: a pending record the shortfall cannot hold any more is released by the reopen (never left blocking the order)', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  const restoreSetting = await enableRemovalCredit(rig)
  try {
    const { withdrawRemovalCreditNotesBeforeChargeback, reopenRemovalsPendingChargeback } = await import('@/lib/domain/accounting/payment-removal-reconciliation')
    const r1 = await removeAndCredit(rig, w, 50, 2000)
    const r2 = await removeOnly(rig, w, 30)
    await withdrawRemovalCreditNotesBeforeChargeback(w.orderId)
    // A restoration was recorded past the pending records elsewhere: the shortfall is 30 and holds only the newer one.
    await rig.db.salesOrder.update({ where: { id: w.orderId }, data: { paymentRemovedForeign: '30' } })
    assert.equal(await reopenRemovalsPendingChargeback(w.orderId, 'x'), 1)
    assert.equal(await stateOf(rig, r2), 'OPERATOR_DECISION')
    assert.equal(await stateOf(rig, r1.recordId), 'WITHDRAWN', 'released, not stranded')
    assert.equal(await rig.lifecycle.orderHasRemovalPendingChargeback(rig.db, w.orderId), false)
    assert.ok(await rig.db.activityLog.findFirst({ where: { entityId: w.orderId, action: 'payment_removal_withdrawal_released' } }))
  } finally { await restoreSetting(); await w.cleanup() }
})

test('r2 LOW d: the pre-chargeback hold fails closed when the setting read fails', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    const waiting = await removeOnly(rig, w, 10)
    const { withdrawRemovalCreditNotesBeforeChargeback } = await import('@/lib/domain/accounting/payment-removal-reconciliation')
    // The settings table cannot be read for the length of the call (scratch database, tests run serially): the read throws, and the removal is still held.
    await rig.db.$executeRawUnsafe('ALTER TABLE settings RENAME TO settings_r2_away')
    try { await withdrawRemovalCreditNotesBeforeChargeback(w.orderId) } finally { await rig.db.$executeRawUnsafe('ALTER TABLE settings_r2_away RENAME TO settings') }
    assert.equal(await stateOf(rig, waiting), 'WITHDRAWN_FOR_CHARGEBACK')
  } finally { await w.cleanup() }
})

test('r2 LOW a: with the setting OFF a partly covered never-credited removal is superseded (not tracked as a hand credit) and the sweep ignores such rows', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    const waiting = await removeOnly(rig, w, 30)
    const { recordPaymentRemoval } = await import('@/lib/domain/accounting/payment-removal-reconciliation')
    const out = await recordPaymentRemoval({ orderId: w.orderId, connector: 'xero', accountingInvoiceId: w.invoiceId, shortfallBefore: '30', measurement: { kind: 'RESTORED', restored: new rig.Prisma.Decimal(10), currency: 'GBP', recordedPaid: new rig.Prisma.Decimal(90), ledgerPaid: new rig.Prisma.Decimal(100), documentTotal: new rig.Prisma.Decimal(120) }, matchedPaymentIds: [] })
    assert.equal(out.outcome, 'recorded')
    assert.equal(out.outcome === 'recorded' ? out.withdrawals?.partlyRestored.length : -1, 1, 'the partial-restoration alert still fires')
    assert.equal(await stateOf(rig, waiting), 'SUPERSEDED')
    const before = await rig.db.activityLog.count({ where: { entityId: w.orderId } })
    await rig.poller.retryPartialRemovalCreditNotes()
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: 'payment_removal_hand_credit_superseded' } }), 0)
    void before
  } finally { await w.cleanup() }
})

test('r2 LOW c: the hand-credit sweep raises ONE admin alert per order and does not repeat the half that already landed', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    const { recordId } = await removeAndCredit(rig, w, 30)
    await rig.db.paymentRemovalReconciliation.update({ where: { id: recordId }, data: { ledgerAction: 'MANUAL_CREDIT_NOTE', missingForeign: '10' } })
    await rig.db.salesOrder.update({ where: { id: w.orderId }, data: { paymentRemovedForeign: null, paymentRemovedAt: null } })
    const failures = await rig.poller.reportRemovalWithdrawals(w.orderId, await refOf(rig, w), 0, 'GBP', { withdrawn: [], partlyRestored: [], blocked: [], uncreditedResolved: [], handCredits: [{ recordId, amount: '10', state: 'remainder' }], leftover: new rig.Prisma.Decimal(0) }, 'hand-credit-retry')
    assert.deepEqual(failures, [])
    // The report is made again although the record was marked: simulate "only the mark failed" by clearing it. Neither the activity nor the alert is written a second time.
    await rig.db.paymentRemovalReconciliation.update({ where: { id: recordId }, data: { handCreditReportedAt: null } })
    await rig.poller.reportUnreportedHandCredits()
    await rig.poller.reportUnreportedHandCredits()
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: 'payment_removal_hand_credit_superseded' } }), 1)
    const alerts = await rig.db.notification.findMany({ where: { title: 'A hand credit for a removed payment may now be wrong', message: { contains: await refOf(rig, w) } }, select: { userId: true } })
    assert.equal(alerts.length, new Set(alerts.map((a) => a.userId)).size, 'one alert per recipient, none repeated')
    assert.ok((await rig.db.paymentRemovalReconciliation.findUniqueOrThrow({ where: { id: recordId } })).handCreditReportedAt)
  } finally { await w.cleanup() }
})

/** The poller's own wiring of a full reversal's clear: the REAL handler, the real chargeback step, the window query the poller uses, and the poller's own clearPaidAt (not appendShortfallCleared called with a literal). */
function wiredReversalEffects(rig: Rig, w: World, windowStart: Date) {
  return {
    wasHandledByRecentWcRefund: async (orderId: string) => (await rig.db.salesOrderRefund.findFirst({ where: { orderId, externalRefundId: { not: null }, createdAt: { gte: windowStart }, deletedAt: null }, select: { id: true } })) != null,
    raiseChargeback: (orderId: string) => rig.poller.raiseChargebackWithRemovalWithdrawal(orderId, w.prefix),
    clearPaidAt: (orderId: string, ctx: { wcHandled: boolean; invoiceVoided: boolean; chargebackManualReason?: string }) => rig.poller.clearPaidAtForDetectedReversal(orderId, ctx, windowStart),
    notifyNeedsAttention: async () => undefined,
    logReversalDetected: async () => undefined,
  }
}

/** A removal of 30 withdrawn ahead of a DEFERRED chargeback (shipment not journaled); then, in the next window, the given WooCommerce refund (gross, 0 for none) lands and the reversal completes. */
async function reversalAfterDeferredChargeback(rig: Rig, w: World, opts: { wcRefundGross?: number; invoiceVoided?: boolean }) {
  const { handleDetectedReversal } = await import('@/lib/domain/accounting/reversal-handling')
  const ship = await addUnjournaledShipment(rig, w)
  try {
    const { recordId } = await removeAndCredit(rig, w, 30)
    const windowStart = new Date()
    const first = await handleDetectedReversal(reversedOrder(w), {} as never, wiredReversalEffects(rig, w, new Date(Date.now() - 3600_000)))
    assert.equal(first.outcome, 'chargeback-failed')
    assert.equal(await stateOf(rig, recordId), 'WITHDRAWN_FOR_CHARGEBACK')
    if (opts.wcRefundGross) {
      await rig.db.salesOrderRefund.create({ data: { orderId: w.orderId, externalRefundId: 9_000_000 + Math.floor(Math.random() * 1_000_000), totalForeign: String(opts.wcRefundGross), totalBase: String(opts.wcRefundGross), reason: 'WooCommerce refund' } })
    }
    const done = await handleDetectedReversal(reversedOrder(w), { invoiceVoided: opts.invoiceVoided } as never, wiredReversalEffects(rig, w, windowStart))
    return { recordId, done }
  } finally { await ship.done() }
}

test('9at0r: a WooCommerce refund that covers the withdrawn removal in full says NOT to credit it by hand (through the real handler and clearPaidAt)', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  const restoreSetting = await enableRemovalCredit(rig)
  try {
    const { recordId, done } = await reversalAfterDeferredChargeback(rig, w, { wcRefundGross: 30 })
    assert.equal(done.outcome, 'reversed')
    assert.equal(await stateOf(rig, recordId), 'WITHDRAWN')
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: 'payment_removal_withdrawn_without_chargeback' } }), 0)
    const info = await rig.db.activityLog.findFirstOrThrow({ where: { entityId: w.orderId, action: 'payment_removal_withdrawn_covered_by_reversal' } })
    assert.match(info.description, /Do NOT credit them by hand/)
  } finally { await restoreSetting(); await w.cleanup() }
})

test('9at0r: a PARTIAL WooCommerce refund covers only its part: the uncovered remainder is alerted for a hand credit and the operator is never told not to credit', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  const restoreSetting = await enableRemovalCredit(rig)
  try {
    const { recordId, done } = await reversalAfterDeferredChargeback(rig, w, { wcRefundGross: 10 })
    assert.equal(done.outcome, 'reversed')
    assert.equal(await stateOf(rig, recordId), 'WITHDRAWN')
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: 'payment_removal_withdrawn_covered_by_reversal' } }), 0, 'no "do NOT credit" report')
    const ask = await rig.db.activityLog.findFirstOrThrow({ where: { entityId: w.orderId, action: 'payment_removal_withdrawn_without_chargeback' } })
    assert.match(ask.description, /refund\(s\) of 10 GBP/)
    assert.match(ask.description, /credit 20 GBP by hand if it is still owed/)
    assert.doesNotMatch(ask.description, /Do NOT credit/)
    const ref = await refOf(rig, w)
    assert.equal(await rig.db.notification.count({ where: { title: 'A removal was withdrawn: do NOT credit it by hand', message: { contains: ref } } }), 0)
    assert.equal(await rig.db.notification.count({ where: { title: 'A removal credit note was withdrawn but no chargeback credited it', message: { contains: ref } } }) > 0, true)
  } finally { await restoreSetting(); await w.cleanup() }
})

test('9at0r: a voided invoice still covers the removal whole (the voided coverage outranks a partial refund)', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  const restoreSetting = await enableRemovalCredit(rig)
  try {
    const { done } = await reversalAfterDeferredChargeback(rig, w, { invoiceVoided: true })
    assert.equal(done.outcome, 'reversed')
    const info = await rig.db.activityLog.findFirstOrThrow({ where: { entityId: w.orderId, action: 'payment_removal_withdrawn_covered_by_reversal' } })
    assert.match(info.description, /VOIDED/)
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: 'payment_removal_withdrawn_without_chargeback' } }), 0)
  } finally { await restoreSetting(); await w.cleanup() }
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// The removal's coverage by a WooCommerce refund, on a MIXED-RATE order (a 0% line and a 20% line)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** A paid order of 220: a zero-rated line (net 100, no VAT) and a 20% line (net 100, VAT 20). The order's average gross/net ratio is 1.1, which is right for neither line. */
async function buildMixedWorld(rig: Rig): Promise<World & { zeroLineId: string; stdLineId: string }> {
  const { Prisma, db } = rig
  const D = (v: string) => new Prisma.Decimal(v)
  const suffix = randomUUID().replace(/-/g, '').slice(0, 10)
  const std = await db.taxRate.create({ data: { name: `MX-VAT-${suffix}`, rate: D('0.2'), accountingTaxType: 'OUTPUT2', reverseCharge: false }, select: { id: true } })
  const zero = await db.taxRate.create({ data: { name: `MX-ZERO-${suffix}`, rate: D('0'), accountingTaxType: 'ZERORATEDOUTPUT', reverseCharge: false }, select: { id: true } })
  const invoiceId = `INV-MX-${suffix}`
  const order = await db.salesOrder.create({
    data: {
      orderNumber: `MX-${suffix}`, status: 'SHIPPED', currency: 'GBP', fxRateToBase: D('1'),
      subtotalForeign: D('200'), taxForeign: D('20'), totalForeign: D('220'), subtotalBase: D('200'), taxBase: D('20'), totalBase: D('220'),
      pricesIncludeVat: false, paidAt: new Date('2026-12-01T09:00:00Z'), accountingInvoiceId: invoiceId, accountingInvoiceConnector: 'xero',
      lines: {
        create: [
          { description: 'zero-rated line', qty: D('1'), unitPriceForeign: D('100'), unitPriceBase: D('100'), taxForeign: D('0'), taxBase: D('0'), totalForeign: D('100'), totalBase: D('100'), taxRateId: zero.id },
          { description: 'standard line', qty: D('1'), unitPriceForeign: D('100'), unitPriceBase: D('100'), taxForeign: D('20'), taxBase: D('20'), totalForeign: D('100'), totalBase: D('100'), taxRateId: std.id },
        ],
      },
    },
    select: { id: true, lines: { select: { id: true, description: true } } },
  })
  const oid = order.id
  return {
    orderId: oid, invoiceId, prefix: `MX${suffix.slice(0, 6)}-`, taxRateId: std.id,
    zeroLineId: order.lines.find((l) => l.description === 'zero-rated line')!.id, stdLineId: order.lines.find((l) => l.description === 'standard line')!.id,
    cleanup: async () => {
      await db.activityLog.deleteMany({ where: { entityId: oid } }).catch(() => {})
      await db.paymentRemovalReconciliation.deleteMany({ where: { orderId: oid } }).catch(() => {})
      await db.salesOrderRefundLine.deleteMany({ where: { refund: { orderId: oid } } }).catch(() => {})
      await db.salesOrderRefund.deleteMany({ where: { orderId: oid } }).catch(() => {})
      await db.salesOrderLine.deleteMany({ where: { orderId: oid } }).catch(() => {})
      await db.salesOrder.delete({ where: { id: oid } }).catch(() => {})
      await db.taxRate.deleteMany({ where: { id: { in: [std.id, zero.id] } } }).catch(() => {})
    },
  }
}

type WcRefundSpec = { total: number; basis: 'NET' | 'GROSS' | null; lines?: Array<{ lineId: string | null; net: number; chargedTax?: number; postedTaxRate?: number }> }
async function addWcRefund(rig: Rig, w: World, spec: WcRefundSpec) {
  await rig.db.salesOrderRefund.create({
    data: {
      orderId: w.orderId, externalRefundId: 9_000_000 + Math.floor(Math.random() * 1_000_000), totalForeign: String(spec.total), totalBase: String(spec.total), reason: 'WooCommerce refund', totalsBasis: spec.basis,
      ...(spec.lines ? { lines: { create: spec.lines.map((l) => ({ ...(l.lineId ? { salesOrderLineId: l.lineId } : {}), ...(l.postedTaxRate != null ? { postedTaxRate: String(l.postedTaxRate) } : {}), description: 'wc refund line', qty: '1', unitPriceBase: String(l.net), totalForeign: String(l.net), totalBase: String(l.net), ...(l.chargedTax != null ? { chargedTaxForeign: String(l.chargedTax) } : {}) })) } } : {}),
    },
  })
}

/** A removal that never had a credit note, withdrawn ahead of the chargeback, then the real handler and the poller's own clear with the given WooCommerce refund(s) in the window. */
async function mixedReversal(rig: Rig, w: World, removal: number, refunds: WcRefundSpec[], override?: { raiseChargeback?: (orderId: string) => Promise<{ error?: string; manualResolutionRequired?: boolean }> }) {
  const { handleDetectedReversal } = await import('@/lib/domain/accounting/reversal-handling')
  const { withdrawRemovalCreditNotesBeforeChargeback } = await import('@/lib/domain/accounting/payment-removal-reconciliation')
  const windowStart = new Date(Date.now() - 3600_000)
  const recordId = await removeOnly(rig, w, removal)
  assert.equal((await withdrawRemovalCreditNotesBeforeChargeback(w.orderId)).blocked, false)
  assert.equal(await stateOf(rig, recordId), 'WITHDRAWN_FOR_CHARGEBACK')
  for (const r of refunds) await addWcRefund(rig, w, r)
  const done = await handleDetectedReversal(reversedOrder(w), {} as never, { ...wiredReversalEffects(rig, w, windowStart), ...(override ?? {}) })
  return { recordId, done }
}

const COVERED = 'payment_removal_withdrawn_covered_by_reversal'
const ASKED = 'payment_removal_withdrawn_without_chargeback'

test('au4ra M1: a NET refund of the zero-rated line is grossed up from its OWN line (100), not at the order average (110): the 110 removal is NOT covered and a hand credit of 10 is asked for', { skip }, async () => {
  const rig = await openRig()
  const w = await buildMixedWorld(rig)
  const restoreSetting = await enableRemovalCredit(rig)
  try {
    const { done } = await mixedReversal(rig, w, 110, [{ total: 100, basis: 'NET', lines: [{ lineId: w.zeroLineId, net: 100 }] }])
    assert.equal(done.outcome, 'reversed')
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: COVERED } }), 0, 'never "do NOT credit"')
    const ask = await rig.db.activityLog.findFirstOrThrow({ where: { entityId: w.orderId, action: ASKED } })
    assert.match(ask.description, /refund\(s\) of 100 GBP/)
    assert.match(ask.description, /credit 10 GBP by hand if it is still owed/)
    assert.doesNotMatch(ask.description, /Do NOT credit/)
  } finally { await restoreSetting(); await w.cleanup() }
})

test('au4ra M1: a NET refund of the 20% line is grossed up from its own VAT (120, from the sales line, or from the VAT the refund line states) and covers a 110 removal', { skip }, async () => {
  const rig = await openRig()
  const restoreSetting = await enableRemovalCredit(rig)
  try {
    for (const stated of [undefined, 20]) {
      const w = await buildMixedWorld(rig)
      try {
        const { done } = await mixedReversal(rig, w, 110, [{ total: 100, basis: 'NET', lines: [{ lineId: w.stdLineId, net: 100, ...(stated != null ? { chargedTax: stated } : {}) }] }])
        assert.equal(done.outcome, 'reversed')
        assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: ASKED } }), 0, `stated=${stated}`)
        assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: COVERED } }), 1, `stated=${stated}`)
      } finally { await w.cleanup() }
    }
  } finally { await restoreSetting() }
})

test('au4ra M1: a NET refund whose line tax cannot be established counts at its NET figure (an understatement): the hand-credit warning fires, never "do NOT credit"', { skip }, async () => {
  const rig = await openRig()
  const restoreSetting = await enableRemovalCredit(rig)
  try {
    // 1) no lines at all; 2) a line that names no sales line and states no VAT (and no frozen rate).
    const cases: WcRefundSpec[] = [
      { total: 100, basis: 'NET' },
      { total: 100, basis: 'NET', lines: [{ lineId: '', net: 100 }] },
    ]
    for (const spec of cases) {
      const w = await buildMixedWorld(rig)
      try {
        const spec2: WcRefundSpec = spec.lines ? { ...spec, lines: spec.lines.map((l) => ({ ...l, lineId: '' })) } : spec
        if (spec2.lines) {
          // A refund line with NO sales line: written directly (addWcRefund always names one).
          await rig.db.salesOrderRefund.create({ data: { orderId: w.orderId, externalRefundId: 9_100_000 + Math.floor(Math.random() * 1_000_000), totalForeign: '100', totalBase: '100', reason: 'WooCommerce refund', totalsBasis: 'NET', lines: { create: [{ description: 'orphan line', qty: '1', unitPriceBase: '100', totalForeign: '100', totalBase: '100' }] } } })
        }
        const { done } = await mixedReversal(rig, w, 110, spec2.lines ? [] : [spec2])
        assert.equal(done.outcome, 'reversed')
        assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: COVERED } }), 0)
        const ask = await rig.db.activityLog.findFirstOrThrow({ where: { entityId: w.orderId, action: ASKED } })
        assert.match(ask.description, /refund\(s\) of 100 GBP/)
        assert.match(ask.description, /credit 10 GBP by hand/)
      } finally { await w.cleanup() }
    }
  } finally { await restoreSetting() }
})

test('au4ra L: a refund stamped totalsBasis GROSS is used as it stands (30), not grossed up again at the order ratio (33): a 33 removal is NOT covered', { skip }, async () => {
  const rig = await openRig()
  const w = await buildMixedWorld(rig)
  const restoreSetting = await enableRemovalCredit(rig)
  try {
    const { done } = await mixedReversal(rig, w, 33, [{ total: 30, basis: 'GROSS' }])
    assert.equal(done.outcome, 'reversed')
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: COVERED } }), 0)
    const ask = await rig.db.activityLog.findFirstOrThrow({ where: { entityId: w.orderId, action: ASKED } })
    assert.match(ask.description, /refund\(s\) of 30 GBP/)
    assert.match(ask.description, /credit 3 GBP by hand/)
  } finally { await restoreSetting(); await w.cleanup() }
})

/** The reversal alert for the order as an admin would receive it (the real notifyReversalAdmins, the notification read back and removed). */
async function reversalAlertText(rig: Rig, w: World, windowStart: Date): Promise<string> {
  const admin = await rig.db.user.create({ data: { email: `au4ra-${randomUUID()}@example.test`, name: 'au4ra admin', passwordHash: 'x', role: 'ADMIN' }, select: { id: true } })
  try {
    await rig.poller.notifyReversalAdmins({ ...reversedOrder(w), orderNumber: w.prefix } as never, true, false, undefined, windowStart)
    return (await rig.db.notification.findFirstOrThrow({ where: { userId: admin.id, title: 'Payment reversal detected' } })).message
  } finally {
    await rig.db.notification.deleteMany({ where: { userId: admin.id } })
    await rig.db.user.delete({ where: { id: admin.id } })
  }
}

test('au4ra M2: a WooCommerce refund that covers the removal is not offered again by the reversal alert against the rest of the payment', { skip }, async () => {
  const rig = await openRig()
  const w = await buildMixedWorld(rig)
  const restoreSetting = await enableRemovalCredit(rig)
  try {
    const { done } = await mixedReversal(rig, w, 30, [{ total: 30, basis: 'GROSS' }])
    assert.equal(done.outcome, 'reversed')
    const info = await rig.db.activityLog.findFirstOrThrow({ where: { entityId: w.orderId, action: COVERED } })
    assert.match(info.description, /30 GBP of the WooCommerce refund\(s\) is set against this removal and is NOT available against the rest of the reversed payment: only 0 GBP/)
    // The reversal alert (written before the clear, while the removal is still withdrawn-for-chargeback) says the same.
    const w2 = await buildMixedWorld(rig)
    try {
      const windowStart = new Date(Date.now() - 3600_000)
      await withdrawnRemoval(rig, w2, 30)
      await addWcRefund(rig, w2, { total: 30, basis: 'GROSS' })
      const alert = await reversalAlertText(rig, w2, windowStart)
      assert.match(alert, /records a payment removal of 30 GBP/)
      assert.match(alert, /30 GBP of the WooCommerce refund\(s\) is set against this removal and is NOT available against the rest of the reversed payment: only 0 GBP/)
    } finally { await w2.cleanup() }
    // A refund larger than the removal leaves only the excess for the rest.
    const { splitWcRefundAgainstRemoval } = await import('@/lib/domain/accounting/payment-removal-reconciliation')
    const split = splitWcRefundAgainstRemoval(50, 30, 'GBP')
    assert.equal(split.againstRemoval.toString(), '30')
    assert.equal(split.leftForRest.toString(), '20')
    assert.equal(splitWcRefundAgainstRemoval(10, 30, 'GBP').leftForRest.toString(), '0')
  } finally { await restoreSetting(); await w.cleanup() }
})

test('au4ra: a chargeback REFUSED for a person covers the withdrawn removal through the real handler and clearPaidAt: INFO "do NOT credit", no hand-credit request', { skip }, async () => {
  const rig = await openRig()
  const w = await buildMixedWorld(rig)
  const restoreSetting = await enableRemovalCredit(rig)
  try {
    const { recordId, done } = await mixedReversal(rig, w, 30, [], { raiseChargeback: async () => ({ error: 'the posted VAT does not match the order', manualResolutionRequired: true }) })
    assert.equal(done.outcome, 'chargeback-manual')
    assert.equal(await stateOf(rig, recordId), 'SUPERSEDED')
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: ASKED } }), 0)
    const info = await rig.db.activityLog.findFirstOrThrow({ where: { entityId: w.orderId, action: COVERED } })
    assert.equal(info.level, 'INFO')
    assert.match(info.description, /refused for a person/)
    assert.match(info.description, /Do NOT credit them by hand/)
    const after = await rig.db.salesOrder.findUniqueOrThrow({ where: { id: w.orderId }, select: { paidAt: true, paymentRemovedForeign: true } })
    assert.equal(after.paidAt, null)
    assert.equal(after.paymentRemovedForeign, null)
  } finally { await restoreSetting(); await w.cleanup() }
})

async function expectWc(rig: Rig, w: World, removal: number, refunds: WcRefundSpec[], expect: { covered: true } | { counted: number; owed: number }) {
  const { done } = await mixedReversal(rig, w, removal, refunds)
  assert.equal(done.outcome, 'reversed')
  if ('covered' in expect) {
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: ASKED } }), 0)
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: COVERED } }), 1)
  } else {
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: COVERED } }), 0)
    const ask = await rig.db.activityLog.findFirstOrThrow({ where: { entityId: w.orderId, action: ASKED } })
    assert.match(ask.description, new RegExp(`refund\\(s\\) of ${expect.counted} GBP`))
    assert.match(ask.description, new RegExp(`credit ${expect.owed} GBP by hand`))
  }
}

test('au4ra r1 M: a monetary-only NET refund (one unlinked line, no stated VAT) is grossed up at its own frozen rate: 120 covers a 120 removal; without a frozen rate it counts at net', { skip }, async () => {
  const rig = await openRig()
  const restoreSetting = await enableRemovalCredit(rig)
  try {
    let w = await buildMixedWorld(rig)
    try { await expectWc(rig, w, 120, [{ total: 100, basis: 'NET', lines: [{ lineId: null, net: 100, postedTaxRate: 0.2 }] }], { covered: true }) } finally { await w.cleanup() }
    w = await buildMixedWorld(rig)
    try { await expectWc(rig, w, 120, [{ total: 100, basis: 'NET', lines: [{ lineId: null, net: 100 }] }], { counted: 100, owed: 20 }) } finally { await w.cleanup() }
  } finally { await restoreSetting() }
})

test('au4ra r1 L: a refund with a negative (discount) line counts at its net, never above it', { skip }, async () => {
  const rig = await openRig()
  const restoreSetting = await enableRemovalCredit(rig)
  const w = await buildMixedWorld(rig)
  try {
    await expectWc(rig, w, 108, [{ total: 90, basis: 'NET', lines: [{ lineId: w.stdLineId, net: 100, chargedTax: 20 }, { lineId: null, net: -10, chargedTax: -2 }] }], { counted: 90, owed: 18 })
  } finally { await restoreSetting(); await w.cleanup() }
})

test('au4ra r1 L: lines that do not add up to the header total count the refund at its net header figure', { skip }, async () => {
  const rig = await openRig()
  const restoreSetting = await enableRemovalCredit(rig)
  const w = await buildMixedWorld(rig)
  try {
    await expectWc(rig, w, 130, [{ total: 120, basis: 'NET', lines: [{ lineId: w.stdLineId, net: 100, chargedTax: 20 }] }], { counted: 120, owed: 10 })
  } finally { await restoreSetting(); await w.cleanup() }
})

test('au4ra r1 L: two refunds in one window add up (a NET zero-rated 100 and a GROSS 12 count 112): a 120 removal is short by 8', { skip }, async () => {
  const rig = await openRig()
  const restoreSetting = await enableRemovalCredit(rig)
  const w = await buildMixedWorld(rig)
  try {
    await expectWc(rig, w, 120, [{ total: 100, basis: 'NET', lines: [{ lineId: w.zeroLineId, net: 100 }] }, { total: 12, basis: 'GROSS' }], { counted: 112, owed: 8 })
  } finally { await restoreSetting(); await w.cleanup() }
})

/** A removal recorded and withdrawn ahead of the chargeback (the state the reversal alert and the clear both read). */
async function withdrawnRemoval(rig: Rig, w: World, amount: number): Promise<string> {
  const { withdrawRemovalCreditNotesBeforeChargeback } = await import('@/lib/domain/accounting/payment-removal-reconciliation')
  const recordId = await removeOnly(rig, w, amount)
  assert.equal((await withdrawRemovalCreditNotesBeforeChargeback(w.orderId)).blocked, false)
  assert.equal(await stateOf(rig, recordId), 'WITHDRAWN_FOR_CHARGEBACK')
  return recordId
}

test('au4ra r2 L: mixed state (30 withdrawn ahead of the chargeback, 20 recorded later and still waiting, WooCommerce refund 100): the alert and the removal report split against the SAME whole removal (50, 50 left) and the alert says the report is authoritative', { skip }, async () => {
  const rig = await openRig()
  const w = await buildMixedWorld(rig)
  const restoreSetting = await enableRemovalCredit(rig)
  try {
    const windowStart = new Date(Date.now() - 3600_000)
    await withdrawnRemoval(rig, w, 30)
    // A removal recorded AFTER the withdrawal waits for an operator: it is part of the shortfall (50) and the clear withdraws it too, so the refund is set against all of it.
    await removeOnly(rig, w, 20)
    await addWcRefund(rig, w, { total: 100, basis: 'GROSS' })
    const alert = await reversalAlertText(rig, w, windowStart)
    assert.match(alert, /records a payment removal of 50 GBP/)
    assert.doesNotMatch(alert, /removal of 30 GBP/, 'not only the withdrawn part')
    const sentence = /50 GBP of the WooCommerce refund\(s\) is set against this removal and is NOT available against the rest of the reversed payment: only 50 GBP of the refund\(s\) is left for it\./
    assert.match(alert, sentence)
    assert.match(alert, /If a removal report for this order follows, its figures are authoritative\./)
    await rig.poller.clearPaidAtForDetectedReversal(w.orderId, { wcHandled: true, invoiceVoided: false }, windowStart)
    const report = await rig.db.activityLog.findFirstOrThrow({ where: { entityId: w.orderId, action: COVERED } })
    assert.match(report.description, sentence, 'the report names the same split as the alert')
  } finally { await restoreSetting(); await w.cleanup() }
})

test('o3d aka44 L1: invoiceVoided reaches the alert through the real wiring (handleDetectedReversal -> the poller notifier -> notifyReversalAdmins): a VOIDED invoice with a WooCommerce refund names no split; the same without the flag does', { skip }, async () => {
  const rig = await openRig()
  const { handleDetectedReversal } = await import('@/lib/domain/accounting/reversal-handling')
  const admin = await rig.db.user.create({ data: { email: `aka44-${randomUUID()}@example.test`, name: 'aka44 admin', passwordHash: 'x', role: 'ADMIN' }, select: { id: true } })
  const run = async (invoiceVoided: boolean) => {
    const w = await buildMixedWorld(rig)
    try {
      const windowStart = new Date(Date.now() - 3600_000)
      await removeOnly(rig, w, 30)
      await addWcRefund(rig, w, { total: 100, basis: 'GROSS' })
      await rig.db.notification.deleteMany({ where: { userId: admin.id } })
      const effects = { ...wiredReversalEffects(rig, w, windowStart), notifyNeedsAttention: rig.poller.reversalNotifier(false, windowStart) }
      const out = await handleDetectedReversal({ ...reversedOrder(w), orderNumber: w.prefix } as never, { invoiceVoided }, effects as never)
      assert.equal(out.outcome, 'reversed')
      return (await rig.db.notification.findFirstOrThrow({ where: { userId: admin.id, title: 'Payment reversal detected' } })).message
    } finally { await w.cleanup() }
  }
  try {
    assert.doesNotMatch(await run(true), /payment removal of/)
    assert.match(await run(false), /records a payment removal of 30 GBP/)
  } finally { await rig.db.notification.deleteMany({ where: { userId: admin.id } }); await rig.db.user.delete({ where: { id: admin.id } }) }
})

test('o3d r09ht: a removal that never had a credit note, held ahead of a chargeback, starts the stall clock at the HOLD (not an older unrelated report), and is alerted once', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  const restoreSetting = await enableRemovalCredit(rig)
  const admin = await rig.db.user.create({ data: { email: `r09ht-${randomUUID()}@example.test`, name: 'r09ht admin', passwordHash: 'x', role: 'ADMIN' }, select: { id: true } })
  try {
    // An OLD, unrelated withdrawal report on the order must not start the clock for a hold made just now.
    await rig.db.activityLog.create({ data: { entityType: 'SALES_ORDER', entityId: w.orderId, action: 'payment_removal_credit_note_withdrawn', tag: 'accounting', level: 'WARNING', description: 'an earlier restoration report', createdAt: new Date(Date.now() - 200 * 3600 * 1000) } })
    const { withdrawRemovalCreditNotesBeforeChargeback } = await import('@/lib/domain/accounting/payment-removal-reconciliation')
    const recordId = await removeOnly(rig, w, 30)
    assert.equal((await withdrawRemovalCreditNotesBeforeChargeback(w.orderId)).blocked, false)
    assert.equal(await stateOf(rig, recordId), 'WITHDRAWN_FOR_CHARGEBACK')
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: 'payment_removal_held_for_chargeback' } }), 1, 'the hold of a never-noted removal is stamped')
    const title = 'A removal is waiting too long for its chargeback'
    const stalled = () => rig.db.activityLog.count({ where: { entityId: w.orderId, action: 'payment_removal_pending_chargeback_stalled' } })
    await rig.poller.reportStalledPendingChargebacks()
    assert.equal(await stalled(), 0, 'a fresh hold is not stalled, whatever older rows say')
    // 80 hours later the hold is alerted exactly once.
    await rig.db.activityLog.updateMany({ where: { entityId: w.orderId, action: 'payment_removal_held_for_chargeback' }, data: { createdAt: new Date(Date.now() - 80 * 3600 * 1000) } })
    await rig.db.paymentRemovalReconciliation.updateMany({ where: { orderId: w.orderId, kind: 'REMOVED' }, data: { createdAt: new Date(Date.now() - 90 * 3600 * 1000) } }) // the removals were recorded before their (backdated) hold
    await rig.poller.reportStalledPendingChargebacks()
    await rig.poller.reportStalledPendingChargebacks()
    assert.equal(await stalled(), 1)
    const alert = await rig.db.notification.findFirstOrThrow({ where: { userId: admin.id, title, message: { contains: await refOf(rig, w) } } })
    assert.doesNotMatch(alert.message, /credit note of order .* was withdrawn/, 'the wording does not claim a note was withdrawn')
  } finally { await restoreSetting(); await rig.db.notification.deleteMany({ where: { userId: admin.id } }); await rig.db.user.delete({ where: { id: admin.id } }); await w.cleanup() }
})

test('o3d r09ht: the hand-credit sweep repeats a never-credited remainder whose first report failed even after the setting was turned OFF', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  try {
    const { recordId } = await removeAndCredit(rig, w, 30)
    // A remainder created while the setting was on: no credit note (refundId null), tracked through missingForeign, report not yet landed.
    await rig.db.paymentRemovalReconciliation.update({ where: { id: recordId }, data: { ledgerAction: 'MANUAL_CREDIT_NOTE', refundId: null, missingForeign: '10' } })
    await rig.db.salesOrder.update({ where: { id: w.orderId }, data: { paymentRemovedForeign: null, paymentRemovedAt: null } })
    await rig.poller.retryPartialRemovalCreditNotes() // the setting is off in this test
    assert.ok((await rig.db.paymentRemovalReconciliation.findUniqueOrThrow({ where: { id: recordId } })).handCreditReportedAt, 'the warning was reported although the setting is off')
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: 'payment_removal_hand_credit_superseded' } }), 1)
  } finally { await w.cleanup() }
})

test('au4ra r2 L: the refunded gross is read UNDER the order lock: a refund soft-deleted while the clear waits for the lock no longer covers the removal', { skip }, async () => {
  const rig = await openRig()
  const w = await buildMixedWorld(rig)
  const restoreSetting = await enableRemovalCredit(rig)
  try {
    const windowStart = new Date(Date.now() - 3600_000)
    await withdrawnRemoval(rig, w, 30)
    await addWcRefund(rig, w, { total: 30, basis: 'GROSS' })
    const refund = await rig.db.salesOrderRefund.findFirstOrThrow({ where: { orderId: w.orderId, externalRefundId: { not: null } }, select: { id: true } })
    const { lockSalesOrder } = await import('@/lib/domain/sales/allocation-service')
    let clearing: Promise<void> | undefined
    await rig.db.$transaction(async (tx) => {
      await lockSalesOrder(tx, w.orderId)
      clearing = rig.poller.clearPaidAtForDetectedReversal(w.orderId, { wcHandled: true, invoiceVoided: false }, windowStart)
      // Wait until the clear is parked on the order lock, then delete the refund and release.
      let parked = false
      for (let i = 0; i < 100 && !parked; i++) {
        // The waiter must be blocked by THIS transaction's backend (pg_blocking_pids), not any lock waiter in the database.
        const rows = await tx.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`
        parked = Number(rows[0]?.n ?? 0) > 0
        if (!parked) await new Promise((r) => setTimeout(r, 50))
      }
      assert.ok(parked, 'the clear is waiting for the order lock')
      await tx.salesOrderRefund.update({ where: { id: refund.id }, data: { deletedAt: new Date() } })
    })
    await clearing
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: COVERED } }), 0, 'a deleted refund covers nothing: never "do NOT credit"')
    const ask = await rig.db.activityLog.findFirstOrThrow({ where: { entityId: w.orderId, action: ASKED } })
    assert.match(ask.description, /credit 30 GBP by hand/)
  } finally { await restoreSetting(); await w.cleanup() }
})

test('au4ra r3 M: a WooCommerce refund covered the reversal so no removal was withdrawn ahead of a chargeback: the alert still splits the refund against the recorded removal (30 of 100, 70 left); no split when the invoice is voided or a chargeback exists', { skip }, async () => {
  const rig = await openRig()
  const w = await buildMixedWorld(rig)
  try {
    const windowStart = new Date(Date.now() - 3600_000)
    await removeOnly(rig, w, 30) // stays OPERATOR_DECISION: wcHandled raises no chargeback, so nothing withdraws it ahead of one
    await addWcRefund(rig, w, { total: 100, basis: 'GROSS' })
    const alert = await reversalAlertText(rig, w, windowStart)
    assert.match(alert, /records a payment removal of 30 GBP/)
    assert.match(alert, /30 GBP of the WooCommerce refund\(s\) is set against this removal and is NOT available against the rest of the reversed payment: only 70 GBP/)
    // The clear's own gates: a voided invoice is covered by the void, not the refund.
    const admin = await rig.db.user.create({ data: { email: `au4ra-${randomUUID()}@example.test`, name: 'au4ra admin', passwordHash: 'x', role: 'ADMIN' }, select: { id: true } })
    try {
      await rig.poller.notifyReversalAdmins({ ...reversedOrder(w), orderNumber: w.prefix } as never, true, false, undefined, windowStart, true)
      assert.doesNotMatch((await rig.db.notification.findFirstOrThrow({ where: { userId: admin.id, title: 'Payment reversal detected' } })).message, /payment removal of/)
    } finally { await rig.db.notification.deleteMany({ where: { userId: admin.id } }); await rig.db.user.delete({ where: { id: admin.id } }) }
    // A chargeback refund credits the whole order: no removal report exists, so no split.
    await rig.db.salesOrderRefund.create({ data: { orderId: w.orderId, chargeback: true, totalForeign: '120', totalBase: '120', reason: 'Payment reversed (chargeback)' } })
    assert.doesNotMatch(await reversalAlertText(rig, w, windowStart), /payment removal of/)
  } finally { await w.cleanup() }
})

/** Makes every insert of a notification with this title fail for the given users ('all' = every user), until dropped. Scratch database only. */
async function failNotificationsFor(rig: Rig, title: string, userIds: string[] | 'all') {
  const cond = userIds === 'all' ? 'true' : `NEW."userId" IN (${userIds.map((i) => `'${i}'`).join(',')})`
  await rig.db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION r09ht_fail_notif() RETURNS trigger AS $$ BEGIN IF NEW.title = '${title}' AND ${cond} THEN RAISE EXCEPTION 'r09ht: notification refused'; END IF; RETURN NEW; END; $$ LANGUAGE plpgsql`)
  await rig.db.$executeRawUnsafe('DROP TRIGGER IF EXISTS r09ht_fail_notif ON notifications')
  await rig.db.$executeRawUnsafe('CREATE TRIGGER r09ht_fail_notif BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION r09ht_fail_notif()')
  return async () => { await rig.db.$executeRawUnsafe('DROP TRIGGER IF EXISTS r09ht_fail_notif ON notifications') }
}

const STALL_TITLE = 'A removal is waiting too long for its chargeback'

test('o3d r09ht: stall alert is raised BEFORE its marker (nobody notified: no marker, retried next poll) and one failing admin does not re-alert the others every poll', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  const restoreSetting = await enableRemovalCredit(rig)
  const mk = (n: string) => rig.db.user.create({ data: { email: `r09ht-${n}-${randomUUID()}@example.test`, name: `r09ht ${n}`, passwordHash: 'x', role: 'ADMIN' }, select: { id: true } })
  const [a, b] = [await mk('a'), await mk('b')]
  let drop: (() => Promise<void>) | undefined
  try {
    const { withdrawRemovalCreditNotesBeforeChargeback } = await import('@/lib/domain/accounting/payment-removal-reconciliation')
    await removeOnly(rig, w, 30)
    await withdrawRemovalCreditNotesBeforeChargeback(w.orderId)
    await rig.db.activityLog.updateMany({ where: { entityId: w.orderId, action: 'payment_removal_held_for_chargeback' }, data: { createdAt: new Date(Date.now() - 80 * 3600 * 1000) } })
    await rig.db.paymentRemovalReconciliation.updateMany({ where: { orderId: w.orderId, kind: 'REMOVED' }, data: { createdAt: new Date(Date.now() - 90 * 3600 * 1000) } }) // the removals were recorded before their (backdated) hold
    const stalled = () => rig.db.activityLog.count({ where: { entityId: w.orderId, action: 'payment_removal_pending_chargeback_stalled' } })
    const got = (id: string) => rig.db.notification.count({ where: { userId: id, title: STALL_TITLE } })
    // Nobody can be notified: no marker is written (a marker written first would end the retries).
    drop = await failNotificationsFor(rig, STALL_TITLE, 'all')
    await rig.poller.reportStalledPendingChargebacks()
    assert.equal(await stalled(), 0, 'no marker while no admin was notified')
    // One admin refuses: the other was notified, so the marker is written and the next polls do not alert anyone again.
    drop = await failNotificationsFor(rig, STALL_TITLE, [b.id])
    await rig.poller.reportStalledPendingChargebacks()
    assert.equal(await stalled(), 1)
    const before = await got(a.id)
    assert.equal(before > 0, true)
    await rig.poller.reportStalledPendingChargebacks()
    await rig.poller.reportStalledPendingChargebacks()
    assert.equal(await got(a.id), before, 'the notified admin is not alerted again')
    assert.equal(await stalled(), 1)
  } finally {
    await drop?.()
    await restoreSetting()
    for (const u of [a, b]) { await rig.db.notification.deleteMany({ where: { userId: u.id } }); await rig.db.user.delete({ where: { id: u.id } }) }
    await w.cleanup()
  }
})

test('o3d r09ht: the stall clock runs from the EARLIEST unresolved hold (a later hold does not postpone it) and a hold before a resolution is not counted', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  const restoreSetting = await enableRemovalCredit(rig)
  const admin = await rig.db.user.create({ data: { email: `r09ht-e-${randomUUID()}@example.test`, name: 'r09ht e', passwordHash: 'x', role: 'ADMIN' }, select: { id: true } })
  try {
    const { withdrawRemovalCreditNotesBeforeChargeback } = await import('@/lib/domain/accounting/payment-removal-reconciliation')
    await removeOnly(rig, w, 30)
    await withdrawRemovalCreditNotesBeforeChargeback(w.orderId)
    await removeOnly(rig, w, 20)
    await withdrawRemovalCreditNotesBeforeChargeback(w.orderId) // a second, fresh hold
    const holds = await rig.db.activityLog.findMany({ where: { entityId: w.orderId, action: 'payment_removal_held_for_chargeback' }, orderBy: { createdAt: 'asc' }, select: { id: true } })
    assert.equal(holds.length, 2)
    await rig.db.activityLog.update({ where: { id: holds[0]!.id }, data: { createdAt: new Date(Date.now() - 80 * 3600 * 1000) } })
    await rig.db.paymentRemovalReconciliation.updateMany({ where: { orderId: w.orderId, kind: 'REMOVED' }, data: { createdAt: new Date(Date.now() - 90 * 3600 * 1000) } })
    // A resolution NEWER than the old hold ends it: only the fresh hold counts, which is not stalled.
    const resolution = await rig.db.activityLog.create({ data: { entityType: 'SALES_ORDER', entityId: w.orderId, action: 'payment_removal_withdrawal_reopened', tag: 'accounting', level: 'INFO', description: 'put back', createdAt: new Date(Date.now() - 20 * 3600 * 1000) } })
    await rig.db.activityLog.update({ where: { id: holds[1]!.id }, data: { createdAt: new Date(Date.now() - 10 * 3600 * 1000) } })
    const stalled = () => rig.db.activityLog.count({ where: { entityId: w.orderId, action: 'payment_removal_pending_chargeback_stalled' } })
    await rig.poller.reportStalledPendingChargebacks()
    assert.equal(await stalled(), 0, 'the resolved old hold and the fresh one are not stalled')
    // Without the resolution the old hold is unresolved and is reported although a later hold is fresh.
    await rig.db.activityLog.delete({ where: { id: resolution.id } })
    await rig.poller.reportStalledPendingChargebacks()
    assert.equal(await stalled(), 1)
  } finally { await restoreSetting(); await rig.db.notification.deleteMany({ where: { userId: admin.id } }); await rig.db.user.delete({ where: { id: admin.id } }); await w.cleanup() }
})

test('o3d r09ht r2 M: a WooCommerce refund between the withdrawn part (30) and the whole shortfall (50) is reported as PARTLY covering: no "do NOT credit", the 10 left is named for a hand credit', { skip }, async () => {
  const rig = await openRig()
  const w = await buildMixedWorld(rig)
  const restoreSetting = await enableRemovalCredit(rig)
  try {
    const windowStart = new Date(Date.now() - 3600_000)
    await withdrawnRemoval(rig, w, 30)
    await removeOnly(rig, w, 20)
    await addWcRefund(rig, w, { total: 40, basis: 'GROSS' })
    await rig.poller.clearPaidAtForDetectedReversal(w.orderId, { wcHandled: true, invoiceVoided: false }, windowStart)
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: COVERED } }), 0, 'not reported as covered')
    const ask = await rig.db.activityLog.findFirstOrThrow({ where: { entityId: w.orderId, action: ASKED } })
    assert.match(ask.description, /refund\(s\) of 40 GBP/)
    assert.match(ask.description, /credit 10 GBP by hand if it is still owed/)
    assert.doesNotMatch(ask.description, /Do NOT credit/)
  } finally { await restoreSetting(); await w.cleanup() }
})

// Built from the real template, so rewording the phrase the legacy clock keys on fails the tests.
const legacyHoldReport = async () => (await import('@/lib/domain/accounting/payment-removal-reconciliation')).describeShortfallCleared('X', 'GBP', 30, { withdrawn: [{ recordId: 'r', refundId: 'f' }], partlyRestored: [], blocked: [], uncreditedResolved: [], handCredits: [], leftover: 0 } as never, 'pre-chargeback')!.description

test('o3d r09ht r2 L: a hold made before the stamp existed (only the withdrawal report) is still reported after 72 hours', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  const restoreSetting = await enableRemovalCredit(rig)
  const admin = await rig.db.user.create({ data: { email: `r09ht-l-${randomUUID()}@example.test`, name: 'r09ht l', passwordHash: 'x', role: 'ADMIN' }, select: { id: true } })
  try {
    const { recordId } = await removeAndCredit(rig, w, 30)
    await rig.db.paymentRemovalReconciliation.update({ where: { id: recordId }, data: { ledgerAction: 'WITHDRAWN_FOR_CHARGEBACK' } })
    await rig.db.paymentRemovalReconciliation.update({ where: { id: recordId }, data: { createdAt: new Date(Date.now() - 90 * 3600 * 1000) } })
    await rig.db.activityLog.create({ data: { entityType: 'SALES_ORDER', entityId: w.orderId, action: 'payment_removal_credit_note_withdrawn', tag: 'accounting', level: 'WARNING', description: await legacyHoldReport(), createdAt: new Date(Date.now() - 80 * 3600 * 1000) } })
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: 'payment_removal_held_for_chargeback' } }), 0)
    await rig.poller.reportStalledPendingChargebacks()
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: 'payment_removal_pending_chargeback_stalled' } }), 1)
    // A stamped hold that follows the legacy one (the same wait, still unresolved) is not alerted a second time.
    await rig.db.activityLog.create({ data: { entityType: 'SALES_ORDER', entityId: w.orderId, action: 'payment_removal_held_for_chargeback', tag: 'accounting', level: 'INFO', description: 'held', createdAt: new Date(Date.now() - 75 * 3600 * 1000) } })
    await rig.poller.reportStalledPendingChargebacks()
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: 'payment_removal_pending_chargeback_stalled' } }), 1, 'one alert for the wait')
  } finally { await restoreSetting(); await rig.db.notification.deleteMany({ where: { userId: admin.id } }); await rig.db.user.delete({ where: { id: admin.id } }); await w.cleanup() }
})

test('a hold made before the stamp existed over removals with no credit note (no stamp, no report) is still reported once its removal has waited 72 hours, and not before', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  const restoreSetting = await enableRemovalCredit(rig)
  const admin = await rig.db.user.create({ data: { email: `nostamp-${randomUUID()}@example.test`, name: 'nostamp', passwordHash: 'x', role: 'ADMIN' }, select: { id: true } })
  try {
    const recordId = await removeOnly(rig, w, 30)
    await rig.db.paymentRemovalReconciliation.update({ where: { id: recordId }, data: { ledgerAction: 'WITHDRAWN_FOR_CHARGEBACK' } })
    const stalled = () => rig.db.activityLog.count({ where: { entityId: w.orderId, action: 'payment_removal_pending_chargeback_stalled' } })
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: { in: ['payment_removal_held_for_chargeback', 'payment_removal_credit_note_withdrawn'] } } }), 0, 'neither stamp nor report')
    await rig.poller.reportStalledPendingChargebacks()
    assert.equal(await stalled(), 0, 'a fresh wait is not alerted')
    await rig.db.paymentRemovalReconciliation.update({ where: { id: recordId }, data: { createdAt: new Date(Date.now() - 80 * 3600 * 1000) } })
    await rig.poller.reportStalledPendingChargebacks()
    await rig.poller.reportStalledPendingChargebacks()
    assert.equal(await stalled(), 1, 'alerted once')
  } finally { await restoreSetting(); await rig.db.notification.deleteMany({ where: { userId: admin.id } }); await rig.db.user.delete({ where: { id: admin.id } }); await w.cleanup() }
})

test('the legacy stall-clock fallback ignores a restoration report that is not part of the current hold (before the waiting removal, or not worded as a withdrawal ahead of a chargeback)', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  const restoreSetting = await enableRemovalCredit(rig)
  const admin = await rig.db.user.create({ data: { email: `legacy-ign-${randomUUID()}@example.test`, name: 'legacy ign', passwordHash: 'x', role: 'ADMIN' }, select: { id: true } })
  try {
    const { recordId } = await removeAndCredit(rig, w, 30)
    await rig.db.paymentRemovalReconciliation.update({ where: { id: recordId }, data: { ledgerAction: 'WITHDRAWN_FOR_CHARGEBACK' } })
    const stalled = () => rig.db.activityLog.count({ where: { entityId: w.orderId, action: 'payment_removal_pending_chargeback_stalled' } })
    // Older than the waiting removal, with the hold wording: belongs to an earlier episode.
    await rig.db.activityLog.create({ data: { entityType: 'SALES_ORDER', entityId: w.orderId, action: 'payment_removal_credit_note_withdrawn', tag: 'accounting', level: 'WARNING', description: await legacyHoldReport(), createdAt: new Date(Date.now() - 200 * 3600 * 1000) } })
    // After the waiting removal but an ordinary restoration report.
    await rig.db.activityLog.create({ data: { entityType: 'SALES_ORDER', entityId: w.orderId, action: 'payment_removal_credit_note_withdrawn', tag: 'accounting', level: 'WARNING', description: 'The payment removed from order X is back in the ledger (10 GBP restored).', createdAt: new Date(Date.now() - 100 * 3600 * 1000) } })
    await rig.poller.reportStalledPendingChargebacks()
    assert.equal(await stalled(), 0, 'no report of this hold: no clock')
  } finally { await restoreSetting(); await rig.db.notification.deleteMany({ where: { userId: admin.id } }); await rig.db.user.delete({ where: { id: admin.id } }); await w.cleanup() }
})

test('a new hold on an order whose earlier hold ended through its chargeback is not stalled on the first sweep (the old stamp is not this hold)', { skip }, async () => {
  const rig = await openRig()
  const w = await buildWorld(rig)
  const restoreSetting = await enableRemovalCredit(rig)
  const admin = await rig.db.user.create({ data: { email: `old-ep-${randomUUID()}@example.test`, name: 'old ep', passwordHash: 'x', role: 'ADMIN' }, select: { id: true } })
  try {
    const { withdrawRemovalCreditNotesBeforeChargeback } = await import('@/lib/domain/accounting/payment-removal-reconciliation')
    const oldId = await removeOnly(rig, w, 30)
    await withdrawRemovalCreditNotesBeforeChargeback(w.orderId)
    // The old episode ended through its chargeback: the removal is final (no resolution row is written on that path), its stamp is old.
    await rig.db.paymentRemovalReconciliation.update({ where: { id: oldId }, data: { ledgerAction: 'WITHDRAWN', createdAt: new Date(Date.now() - 200 * 3600 * 1000) } })
    await rig.db.activityLog.updateMany({ where: { entityId: w.orderId, action: 'payment_removal_held_for_chargeback' }, data: { createdAt: new Date(Date.now() - 100 * 3600 * 1000) } })
    await removeOnly(rig, w, 20)
    await withdrawRemovalCreditNotesBeforeChargeback(w.orderId)
    await rig.poller.reportStalledPendingChargebacks()
    assert.equal(await rig.db.activityLog.count({ where: { entityId: w.orderId, action: 'payment_removal_pending_chargeback_stalled' } }), 0, 'the fresh hold is not stalled')
  } finally { await restoreSetting(); await rig.db.notification.deleteMany({ where: { userId: admin.id } }); await rig.db.user.delete({ where: { id: admin.id } }); await w.cleanup() }
})
