/** Return cases and cancelled orders: never charged, what the operator's cancel refuses, and a paid order cancelled after its refund. */
import './scratch-database-setup'
import './no-warehouse-connected'

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import { assertFinished, mockRequestEnvironment, withCaseRefunds, RUN, type CaseRefundWorld } from './return-case-refund-fixtures'

mockRequestEnvironment()
const skip = !RUN

/** One line of 3, all in stock; nothing sent. */
const one = { lines: [3], layers: [{ wh: 'A' as const, qty: 3, cost: 4 }] }
const two = { lines: [1, 2], layers: [{ wh: 'A' as const, qty: 3, cost: 4 }] }

const CANCEL_TEXT = 'This order was not paid. Cancel the order; the case then closes by itself.'

const unpaid = (w: CaseRefundWorld, over: Record<string, unknown> = {}) =>
  w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { paidAt: null, accountingInvoiceId: null, invoiceNumber: null, ...over } })

const caseRow = (w: CaseRefundWorld, id: string) => w.db.returnCase.findUniqueOrThrow({ where: { id }, select: { stage: true, outcome: true, number: true } })
const at = async (w: CaseRefundWorld, id: string) => { const row = await caseRow(w, id); return `${row.stage}:${row.outcome ?? ''}` }

/** The operator's cancel, as the order page makes it. */
const operatorCancel = async (w: CaseRefundWorld) => (await import('@/app/actions/sales')).updateSalesOrderStatus(w.s.orderId, 'CANCELLED')

/** The shop's own cancel. */
const shopCancel = async (w: CaseRefundWorld) => {
  const { cancelSalesOrderFulfillmentState } = await import('@/lib/domain/sales/allocation-service')
  await w.db.$transaction((tx) => cancelSalesOrderFulfillmentState(tx, { orderId: w.s.orderId, automated: true }))
}

async function shown(w: CaseRefundWorld, id: string) {
  const { readReturnCaseDetail } = await import('@/lib/domain/returns/detail')
  const { listReturnCasesOf, returnCaseContext } = await import('@/lib/domain/returns/list')
  const context = await returnCaseContext(w.db, new Date(), 'Europe/London')
  const detail = (await readReturnCaseDetail(w.db, id, context))!
  const listed = (await listReturnCasesOf(w.db, { orderId: w.s.orderId }, context)).rows.find((row) => row.id === id)!
  return { detail, listed }
}

/** A case with no line approved yet. */
async function undecided(w: CaseRefundWorld, units: number[]) {
  const service = await import('@/lib/domain/returns/service')
  const opened = await service.openReturnCase(
    { orderId: w.s.orderId, kind: 'UNKNOWN', idempotencyKey: randomUUID(), lines: units.flatMap((qty, i) => (qty > 0 ? [{ salesOrderLineId: w.lines[i]!, qty }] : [])) },
    'SUPPORT', new Date(), w.db,
  )
  const approve = async () => {
    const rows = await w.db.returnCaseLine.findMany({ where: { caseId: opened.id }, select: { id: true } })
    await service.approveReturnCase(opened.id, { actorId: null, lines: rows.map((row) => ({ caseLineId: row.id, route: 'CANCEL' as const })) }, new Date(), w.db)
  }
  return { id: opened.id, approve }
}

test('[not charged] an unpaid order: the case says to cancel the order, and closes as not charged when it is', { skip }, async () => {
  for (const cancel of [operatorCancel, shopCancel]) {
    await withCaseRefunds(one, async (w) => {
      await unpaid(w)
      const id = await w.open('CANCEL', 3)
      const before = await shown(w, id)
      assert.deepEqual([before.detail.nextStep.text, before.listed.nextStep.text], [CANCEL_TEXT, CANCEL_TEXT])
      const result = await cancel(w)
      if (result) assert.equal(result.success, true, result.error)
      assert.equal(await at(w, id), 'CLOSED:NOT_CHARGED')
      const after = await shown(w, id)
      assert.equal(after.detail.refundable, false)
      assert.equal((await w.refunds()).length, 0)
    })
  }
})

test('[not charged] the order cancelled first, then the case approved', { skip }, async () => {
  await withCaseRefunds(two, async (w) => {
    await unpaid(w)
    const both = await undecided(w, [1, 2])
    await shopCancel(w)
    assert.equal(await at(w, both.id), 'TO_DECIDE:')
    await both.approve()
    assert.equal(await at(w, both.id), 'CLOSED:NOT_CHARGED')
  })
})

test('[not charged] a payment row, a payment date, an invoice number or a posted invoice prevent it', { skip }, async () => {
  const marks: Array<[string, (w: CaseRefundWorld) => Promise<unknown>]> = [
    ['payment row', (w) => w.db.payment.create({ data: { orderId: w.s.orderId, amount: '1', currency: 'GBP' } })],
    ['paid at', (w) => w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { paidAt: new Date() } })],
    ['invoice number', (w) => w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { invoiceNumber: `NC-${randomUUID().slice(0, 8)}` } })],
    ['accounting invoice', (w) => w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { accountingInvoiceId: `NC-${randomUUID().slice(0, 8)}` } })],
  ]
  for (const [label, mark] of marks) {
    await withCaseRefunds(one, async (w) => {
      await unpaid(w)
      await mark(w)
      try {
        const id = await w.open('CANCEL', 3)
        if (label !== 'accounting invoice') assert.notEqual((await shown(w, id)).listed.nextStep.text, CANCEL_TEXT, label)
        await shopCancel(w)
        assert.equal(await at(w, id), 'REFUND_DUE:', label)
      } finally {
        await w.db.payment.deleteMany({ where: { orderId: w.s.orderId } })
      }
    })
  }
})

test('[not charged] a case on part of the order is not "not charged"', { skip }, async () => {
  for (const units of [[1, 0], [1, 1]]) {
    await withCaseRefunds(two, async (w) => {
      await unpaid(w)
      const part = await undecided(w, units)
      await part.approve()
      assert.notEqual((await shown(w, part.id)).listed.nextStep.text, CANCEL_TEXT, String(units))
      await shopCancel(w)
      assert.notEqual((await caseRow(w, part.id)).outcome, 'NOT_CHARGED', String(units))
    })
  }
})

test('[not charged] the shop cancels while the case is being approved', { skip }, async () => {
  for (let i = 0; i < 3; i++) {
    await withCaseRefunds(one, async (w) => {
      await unpaid(w)
      const whole = await undecided(w, [3])
      const settled = await Promise.allSettled([whole.approve(), shopCancel(w)])
      assert.deepEqual(settled.map((one) => (one.status === 'rejected' ? String(one.reason) : 'ok')), ['ok', 'ok'])
      assert.equal(await at(w, whole.id), 'CLOSED:NOT_CHARGED')
    })
  }
})

test('[cancel guard] the operator cannot cancel while an approved case on a paid order has money to pay and no request', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { accountingInvoiceId: null } })
    const id = await w.open('CANCEL', 3)
    const { number } = await caseRow(w, id)
    const refused = await operatorCancel(w)
    assert.equal(refused.success, false)
    assert.equal(refused.error, `Return case ${number} still has money to pay back. Request that refund first, then cancel the order.`)
    assert.notEqual((await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId } })).status, 'CANCELLED')
  })
})

test('[cancel guard] money without an item counts; a case not approved, or rejected, does not', { skip }, async () => {
  await withCaseRefunds({ ...one, shipping: 5 }, async (w) => {
    await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { accountingInvoiceId: null } })
    const service = await import('@/lib/domain/returns/service')
    const opened = await service.openReturnCase({ orderId: w.s.orderId, kind: 'UNKNOWN', idempotencyKey: randomUUID(), lines: [], amounts: [{ kind: 'SHIPPING', agreedNet: 5 }] }, 'SUPPORT', new Date(), w.db)
    const waiting = await undecided(w, [1])
    await service.approveReturnCase(opened.id, { actorId: null, lines: [] }, new Date(), w.db)
    assert.match((await operatorCancel(w)).error ?? '', /still has money to pay back/)
    await service.rejectReturnCase(waiting.id, { actorId: null }, new Date(), w.db)
    await w.db.returnCase.update({ where: { id: opened.id }, data: { rejectedAt: new Date() } })
    const allowed = await operatorCancel(w)
    assert.equal(allowed.success, true, allowed.error)
  })
})

test('[cancel guard] the shop\'s own cancel is never refused, and with the switch off neither is the operator\'s', { skip }, async () => {
  for (const [label, cancel] of [['shop', shopCancel], ['switched off', operatorCancel]] as const) {
    await withCaseRefunds(one, async (w) => {
      await w.db.salesOrder.update({ where: { id: w.s.orderId }, data: { accountingInvoiceId: null } })
      await w.open('CANCEL', 3)
      if (label === 'switched off') await w.db.setting.update({ where: { key: 'return_cases_enabled' }, data: { value: 'false' } })
      const result = await cancel(w)
      if (result) assert.equal(result.success, true, result.error)
      assert.equal((await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId } })).status, 'CANCELLED', label)
    })
  }
})

test('[paid and cancelled] a paid order the shop cancelled before its refund is refused with what to do', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await w.batch()
    const id = await w.open('CANCEL', 3)
    await shopCancel(w)
    await assert.rejects(() => w.request(id), /This order is cancelled, so IMS cannot make a refund for it\. Pay the customer back and correct it in the accounting system by hand, then note it here\./)
  })
})

test('[cancel after refund] a manual order paid by hand, invoice posted, nothing shipped: refund from the case, mark it paid, then cancel; the ledger ends at zero', { skip }, async () => {
  await withCaseRefunds({ lines: [5], layers: [{ wh: 'A' as const, qty: 5, cost: 4 }] }, async (w) => {
    const invoiceId = (await w.db.salesOrder.findUniqueOrThrow({ where: { id: w.s.orderId } })).accountingInvoiceId!
    assert.equal(await w.db.shoppingOrderLink.count({ where: { orderId: w.s.orderId } }), 0, 'a manual order')
    await w.db.accountingSyncLog.create({
      data: { connector: 'xero', type: 'SALES_INVOICE', status: 'SYNCED', externalTransactionId: invoiceId, referenceType: 'SalesOrder', referenceId: w.s.orderId, payload: {} },
    })
    try {
      await w.batch()
      const caseId = await w.open('CANCEL', 5)
      const { refundId } = await w.request(caseId)
      await w.batch()
      const { markCaseRefundPaid } = await import('@/lib/domain/returns/case-refund-payment')
      await markCaseRefundPaid({ caseId, refundId, day: new Date().toISOString().slice(0, 10), reference: 'bank', actorId: null, paidIn: 'BANK' })
      await w.batch()
      const cancelled = await operatorCancel(w)
      assert.equal(cancelled.success, true, cancelled.error)
      assert.equal(await at(w, caseId), 'CLOSED:REFUNDED')
      assert.equal(await w.db.wmsOperatorTask.count({ where: { orderId: w.s.orderId, status: 'OPEN' } }), 0)
      await assertFinished(w, { sent: 0, kept: 0 }, 'cancelled after the refund')
    } finally {
      await w.db.accountingSyncLog.deleteMany({ where: { referenceId: w.s.orderId, type: 'SALES_INVOICE' } })
    }
  })
})

const events = (w: CaseRefundWorld, caseId: string) => w.db.returnCaseEvent.findMany({ where: { caseId }, orderBy: [{ at: 'asc' }, { id: 'asc' }], select: { code: true } }).then((rows) => rows.map((row) => row.code))
const CANCELLED_STEP = 'The order is cancelled: pay the customer back by hand and correct it in the accounting system'

/** An unpaid order, cancelled by the shop, whose case closed as not charged. */
async function notCharged(w: CaseRefundWorld) {
  await unpaid(w)
  const id = await w.open('CANCEL', 3)
  await shopCancel(w)
  assert.equal(await at(w, id), 'CLOSED:NOT_CHARGED')
  return id
}

test('[recorded afterwards] a payment reopens a case closed as not charged, deleting it closes it again, and an unchanged case gets no history row', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    const id = await notCharged(w)
    const { addPayment, deletePayment } = await import('@/app/actions/sales')
    try {
      const paid = await addPayment({ orderId: w.s.orderId, amount: 10, currency: 'GBP' })
      assert.equal(paid.success, true, paid.error)
      assert.equal(await at(w, id), 'REFUND_DUE:')
      const after = await shown(w, id)
      assert.deepEqual([after.detail.nextStep.text, after.listed.nextStep.text, after.detail.refundable], [CANCELLED_STEP, CANCELLED_STEP, false])
      const history = await events(w, id)
      assert.equal(history.at(-1), 'order_paid')
      const again = await addPayment({ orderId: w.s.orderId, amount: 5, currency: 'GBP' })
      assert.equal(again.success, true, again.error)
      assert.deepEqual(await events(w, id), history, 'nothing changed, nothing written')
      for (const payment of await w.db.payment.findMany({ where: { orderId: w.s.orderId } })) {
        const removed = await deletePayment(payment.id, w.s.orderId)
        assert.equal(removed.success, true, removed.error)
      }
      assert.equal(await at(w, id), 'CLOSED:NOT_CHARGED')
      assert.equal((await events(w, id)).at(-1), 'order_payment_removed')
    } finally {
      await w.db.payment.deleteMany({ where: { orderId: w.s.orderId } })
    }
  })
})

/** What the shop sends for this order. */
const wcPayload = (w: CaseRefundWorld, over: Record<string, unknown>) => ({
  id: 900000 + Math.floor(Math.random() * 90000), number: `W-${w.s.orderId.slice(-6)}`, status: 'cancelled', currency: 'GBP', total: '30.00', customer_id: 0, order_key: 'key',
  billing: {}, shipping: {}, line_items: [], shipping_lines: [], coupon_lines: [], fee_lines: [], tax_lines: [], refunds: [], meta_data: [], ...over,
}) as never

test('[recorded afterwards] a shop payment or a shop invoice number reopens a case closed as not charged', { skip }, async () => {
  const later: Array<[string, Record<string, unknown>, string]> = [
    ['payment', { date_paid_gmt: new Date().toISOString().slice(0, 19), payment_method: 'card' }, 'order_paid'],
    ['invoice number', { meta_data: [{ key: '_wcpdf_invoice_number', value: `WC-INV-${randomUUID().slice(0, 8)}` }] }, 'order_invoiced'],
  ]
  for (const [label, over, code] of later) {
    await withCaseRefunds(one, async (w) => {
      const id = await notCharged(w)
      const { updateExistingWcOrderFromPayload } = await import('@/lib/connectors/woocommerce/sync/order-import')
      try {
        await updateExistingWcOrderFromPayload(w.s.orderId, wcPayload(w, over))
        assert.equal(await at(w, id), 'REFUND_DUE:', label)
        assert.ok((await events(w, id)).includes(code), label)
      } finally {
        await w.db.payment.deleteMany({ where: { orderId: w.s.orderId } })
        await w.db.shoppingSyncLog.deleteMany({ where: { entityId: w.s.orderId } })
      }
    })
  }
})

test('[recorded afterwards] an invoice number generated in IMS reopens a case closed as not charged', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    const id = await notCharged(w)
    const { generateInvoiceNumber } = await import('@/app/actions/sales')
    const made = await generateInvoiceNumber(w.s.orderId)
    assert.equal(made.success, true, made.error)
    assert.equal(await at(w, id), 'REFUND_DUE:')
    assert.equal((await events(w, id)).at(-1), 'order_invoiced')
  })
})

test('[not charged] a sales invoice that may stand in the ledger prevents it, with or without the order knowing its id', { skip }, async () => {
  await withCaseRefunds(one, async (w) => {
    await unpaid(w)
    await w.db.accountingSyncLog.create({ data: { connector: 'xero', type: 'SALES_INVOICE', status: 'SYNCED', externalTransactionId: `NB-${randomUUID().slice(0, 8)}`, referenceType: 'SalesOrder', referenceId: w.s.orderId, payload: {} } })
    try {
      const id = await w.open('CANCEL', 3)
      await shopCancel(w)
      assert.equal(await at(w, id), 'REFUND_DUE:')
    } finally {
      await w.db.accountingSyncLog.deleteMany({ where: { referenceId: w.s.orderId, type: 'SALES_INVOICE' } })
    }
  })
})
