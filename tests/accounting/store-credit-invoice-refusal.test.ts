import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { mock } from 'node:test'

import { LEDGER_CHECK_PREAMBLE } from '@/lib/domain/accounting/hand-post-instruction'
import { claimHeldFrom } from '@/lib/domain/accounting/sync-claim-fence'
import { toDecimal } from '@/lib/domain/math/decimal'
import {
  orderCarriesStoreCredit,
  storeCreditBlock,
  storeCreditCreditNotePosterError,
  storeCreditFollowUpPosterError,
  storeCreditSettlementPlanMismatchError,
  storeCreditSettlementPlanMissingError,
  storeCreditInvoicePosterError,
  storeCreditInvoiceQueuedNotice,
  storeCreditInvoiceRefusalReason,
} from '@/lib/domain/accounting/store-credit-invoice-refusal'

/**
 * An order that carries store credit does not get a sales invoice (or a credit note) posted until the
 * 813/816 payment posting exists. The refusal is read from the ORDER, under the order lock, in the
 * poster's own guard, so it covers every producer (import, held release, manual re-queue, update).
 */

type Row = { customerId: string | null; status: string; storeCreditForeign: unknown; storeCreditAssessment?: unknown }
const state: { row: Row | null; refundRow: { order: { storeCreditForeign: unknown; storeCreditAssessment?: unknown } } | null | 'throw'; retired: number; settings: Record<string, string> } = {
  row: null, refundRow: null, retired: 0, settings: {},
}

mock.module('@/lib/db', {
  namedExports: {
    db: {
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          $queryRaw: async () => [],
          setting: { findUnique: async ({ where }: { where: { key: string } }) => (where.key in state.settings ? { value: state.settings[where.key] } : null) },
          salesOrder: { findUnique: async ({ where }: { where: { id: string } }) => (where.id === 'order-of-refund' ? (state.refundRow as { order: unknown }).order : state.row) },
          salesOrderRefund: {
            findUnique: async () => {
              if (state.refundRow === 'throw') throw new Error('connection reset')
              return state.refundRow ? { orderId: 'order-of-refund' } : null
            },
          },
          accountingSyncLog: { updateMany: async () => { state.retired += 1; return { count: 1 } } },
          accountingEvent: { findMany: async () => [], updateMany: async () => ({ count: 0 }) },
          accountingEventLog: { createMany: async () => ({ count: 0 }) },
        }),
    },
  },
})

const ATTEMPT = { id: 'sync-1', attemptRevision: 1 }
const HELD = claimHeldFrom(new Date('2026-04-01T11:58:00.000Z'))

async function processor() {
  return import('@/lib/connectors/xero/sync-processor')
}

function precondition(name: string, facts: Record<string, unknown>): void {
  // eslint-disable-next-line no-console
  console.log(`PRECONDITION ${name}: ${JSON.stringify(facts)}`)
}

test.beforeEach(() => {
  state.row = { customerId: 'cust-1', status: 'PROCESSING', storeCreditForeign: '0.0000' }
  state.refundRow = null
  state.retired = 0
  state.settings = {}
})

test('CONTROL: an order with NO store credit posts (the rig can say yes)', async () => {
  const { guardCancelledSalesOrderInvoice } = await processor()
  const result = await guardCancelledSalesOrderInvoice(ATTEMPT, 'SalesOrder', 'order-1', HELD)
  precondition('no credit', { storeCreditForeign: state.row!.storeCreditForeign })
  assert.equal(result.post, true)
})

test('an order that carries store credit is REFUSED before posting, as an ordinary sync failure', async () => {
  const { guardCancelledSalesOrderInvoice } = await processor()
  state.row = { customerId: 'cust-1', status: 'PROCESSING', storeCreditForeign: '12.0000' }
  const result = await guardCancelledSalesOrderInvoice(ATTEMPT, 'SalesOrder', 'order-1', HELD)
  precondition('credit order', { storeCreditForeign: state.row.storeCreditForeign, orderCarriesStoreCredit: orderCarriesStoreCredit(state.row.storeCreditForeign) })
  assert.equal(result.post, false)
  assert.equal(result.post === false && result.result.success, false, 'a failure the row shows, not a skip')
  assert.equal(result.post === false && result.result.error, storeCreditInvoicePosterError(), 'the single-sourced text')
  assert.equal(state.retired, 0, 'it does not retire the row: the posting is still owed')
})

test('an order HELD FOR REVIEW (credit appeared / conflict after import) is refused even with a stored credit of 0, with its own text', async () => {
  const { guardCancelledSalesOrderInvoice, guardStoreCreditCreditNote } = await processor()
  state.row = { customerId: 'cust-1', status: 'PROCESSING', storeCreditForeign: '0.0000', storeCreditAssessment: 'REVIEW_REQUIRED' }
  const result = await guardCancelledSalesOrderInvoice(ATTEMPT, 'SalesOrder', 'order-1', HELD)
  precondition('review order', { storeCreditForeign: '0.0000', storeCreditAssessment: 'REVIEW_REQUIRED' })
  assert.equal(result.post, false)
  assert.equal(result.post === false && result.result.error, storeCreditInvoicePosterError('REVIEW'))
  assert.match(storeCreditInvoicePosterError('REVIEW'), /held for store-credit review/)
  state.refundRow = { order: { storeCreditForeign: '0.0000', storeCreditAssessment: 'REVIEW_REQUIRED' } }
  assert.equal((await guardStoreCreditCreditNote('SalesOrderRefund', 'refund-1'))?.error, storeCreditCreditNotePosterError('REVIEW'))
  // ASSESSED with no credit is the ordinary order: it posts.
  state.row = { customerId: 'cust-1', status: 'PROCESSING', storeCreditForeign: '0.0000', storeCreditAssessment: 'ASSESSED' }
  assert.equal((await guardCancelledSalesOrderInvoice(ATTEMPT, 'SalesOrder', 'order-1', HELD)).post, true)
})

test('a CANCELLED credit order is still just retired (cancellation wins over the refusal)', async () => {
  const { guardCancelledSalesOrderInvoice } = await processor()
  state.row = { customerId: 'cust-1', status: 'CANCELLED', storeCreditForeign: '12.0000' }
  const result = await guardCancelledSalesOrderInvoice(ATTEMPT, 'SalesOrder', 'order-1', HELD)
  precondition('cancelled credit order', { status: state.row.status, storeCreditForeign: state.row.storeCreditForeign })
  assert.equal(result.post === false && result.result.skipped, true)
  assert.equal(state.retired, 1)
})

test('an UNREADABLE credit amount fails closed: it is not "no credit"', async () => {
  const { guardCancelledSalesOrderInvoice } = await processor()
  state.row = { customerId: 'cust-1', status: 'PROCESSING', storeCreditForeign: 'garbage' }
  const result = await guardCancelledSalesOrderInvoice(ATTEMPT, 'SalesOrder', 'order-1', HELD)
  precondition('unreadable', { storeCreditForeign: 'garbage', carries: orderCarriesStoreCredit('garbage') })
  assert.equal(result.post, false)
})

test('REFUND of a credit order: its credit note is refused too; a no-credit refund, and other references, pass', async () => {
  const { guardStoreCreditCreditNote } = await processor()
  state.refundRow = { order: { storeCreditForeign: '12.0000' } }
  const refused = await guardStoreCreditCreditNote('SalesOrderRefund', 'refund-1')
  precondition('refund of credit order', { storeCreditForeign: '12.0000' })
  assert.equal(refused?.success, false)
  assert.equal(refused?.error, storeCreditCreditNotePosterError())

  state.refundRow = { order: { storeCreditForeign: '0.0000' } }
  assert.equal(await guardStoreCreditCreditNote('SalesOrderRefund', 'refund-1'), null, 'control: no credit posts')
  assert.equal(await guardStoreCreditCreditNote('SalesOrder', 'order-1'), null, 'not a refund-keyed note: not this guard')

  state.refundRow = null
  assert.equal((await guardStoreCreditCreditNote('SalesOrderRefund', 'refund-1'))?.success, false, 'a refund that cannot be found fails closed')
  state.refundRow = 'throw'
  const unreadable = await guardStoreCreditCreditNote('SalesOrderRefund', 'refund-1')
  assert.equal(unreadable?.success, false, 'an order that cannot be read is not "no store credit"')
  assert.match(unreadable?.error ?? '', /Could not read the order of refund refund-1/)
})

test('the poster consults the guards BEFORE it can send: create, update and credit note', () => {
  const src = readFileSync('lib/connectors/xero/sync-processor.ts', 'utf8')
  const region = (from: string, to: string) => {
    const a = src.indexOf(from)
    const b = src.indexOf(to, a + 1)
    assert.ok(a >= 0 && b > a, `markers ${from} .. ${to} must both be present or this scan measures nothing`)
    return src.slice(a, b)
  }
  const create = region("case 'SALES_INVOICE': {", "case 'SALES_INVOICE_UPDATE': {")
  const update = region("case 'SALES_INVOICE_UPDATE': {", "case 'PURCHASE_INVOICE': {")
  const note = region("case 'CREDIT_NOTE': {", "case 'PURCHASE_CREDIT_NOTE': {")
  const at = (text: string, needle: string) => text.indexOf(needle)
  precondition('wiring', {
    createGuard: at(create, 'guardCancelledSalesOrderInvoice('), createPost: at(create, 'pushSalesInvoice({'),
    updateGuard: at(update, 'guardCancelledSalesOrderInvoice('), updatePost: at(update, 'updateSalesInvoice('),
    noteGuard: at(note, 'guardStoreCreditCreditNote('), notePost: at(note, 'pushCreditNote({'),
  })
  for (const [name, text, guard, post] of [
    ['create', create, 'guardCancelledSalesOrderInvoice(', 'pushSalesInvoice({'],
    ['update', update, 'guardCancelledSalesOrderInvoice(', 'updateSalesInvoice('],
    ['credit note', note, 'guardStoreCreditCreditNote(', 'pushCreditNote({'],
  ] as const) {
    assert.ok(at(text, guard) > 0 && at(text, post) > 0, `${name}: guard and post are both present`)
    assert.ok(at(text, guard) < at(text, post), `${name}: the guard runs before the post`)
  }
  assert.match(note, /if \(storeCreditRefusal\) return storeCreditRefusal/, 'a credit-note refusal is returned, not swallowed')
})

test('operator text is single-sourced, conditional, and states nothing the evidence cannot support', () => {
  const reason = storeCreditInvoiceRefusalReason()
  const notice = storeCreditInvoiceQueuedNotice('1001', 'GBP 12.00')
  precondition('text', { reasonChars: reason.length })
  assert.ok(storeCreditInvoicePosterError().endsWith(reason), 'the poster error is the reason, verbatim')
  assert.ok(notice.includes(reason), 'the import notice carries the same reason, verbatim')
  // The queued notice is written before any attempt, so it must not claim anything was or was not sent.
  assert.doesNotMatch(notice, /NOTHING WAS SENT|was not sent|nothing was sent/i)
  assert.match(notice, /IMS will refuse the sales invoice queued for it when that invoice comes up for posting/)
  // The only instruction in the reason is conditional and names the check first.
  const instructions = reason.split(/(?<=[.!?])\s+/).filter((s) => /\braise\b/i.test(s))
  assert.equal(instructions.length, 1)
  assert.match(instructions[0], /^If this order must be invoiced now, first check the ledger/)
  for (const text of [reason, storeCreditCreditNotePosterError()]) {
    assert.doesNotMatch(text, /\b(reverse|void|re-?post|delete)\b/i, 'no destructive money instruction')
  }
  assert.match(storeCreditCreditNotePosterError(), /check the ledger first, then raise/)
  // Both hand-post instructions carry the repo's ledger-check preamble in front, by construction.
  for (const text of [reason, storeCreditCreditNotePosterError()]) {
    assert.ok(text.includes(LEDGER_CHECK_PREAMBLE), 'the ledger-check preamble is in front of the hand-post instruction')
  }
})

/* ---------------------------------------------------------------------------------------------------------------------------------------
 * STORE-CREDIT SETTLEMENT (switch `xero_store_credit_settlement_enabled`). OFF = every test above, byte for byte. ON lifts exactly the three refusals
 * and the payment gate for an order that CARRIES credit and arrives with the plan that accounts for it; nothing else.
 * ------------------------------------------------------------------------------------------------------------------------------------- */


const SWITCH = 'xero_store_credit_settlement_enabled'
const CREDIT_ROW: Row = { customerId: 'cust-1', status: 'PROCESSING', storeCreditForeign: '12.0000' }

test('SETTLEMENT OFF: a plan on the payload does not lift the refusal, and the text is the unchanged one (parity)', async () => {
  const { guardCancelledSalesOrderInvoice } = await processor()
  state.row = CREDIT_ROW
  for (const settings of [{}, { [SWITCH]: 'false' }, { [SWITCH]: 'TRUE' }, { [SWITCH]: '1' }] as Array<Record<string, string>>) {
    state.settings = settings
    const result = await guardCancelledSalesOrderInvoice(ATTEMPT, 'SalesOrder', 'order-1', HELD, { planGross: toDecimal('12') })
    assert.equal(result.post, false, JSON.stringify(settings))
    assert.equal(result.post === false && result.result.error, storeCreditInvoicePosterError(), JSON.stringify(settings))
  }
})

test('SETTLEMENT ON: an order that carries credit posts when its plan accounts for exactly that credit', async () => {
  const { guardCancelledSalesOrderInvoice } = await processor()
  state.settings = { [SWITCH]: 'true' }
  state.row = CREDIT_ROW
  const result = await guardCancelledSalesOrderInvoice(ATTEMPT, 'SalesOrder', 'order-1', HELD, { planGross: toDecimal('12') })
  assert.equal(result.post, true)
  assert.equal(result.post === true && result.customerId, 'cust-1')
  // The same to the penny, in another spelling.
  assert.equal((await guardCancelledSalesOrderInvoice(ATTEMPT, 'SalesOrder', 'order-1', HELD, { planGross: toDecimal('12.00') })).post, true)
})

test('SETTLEMENT ON: no plan, or a plan for a different amount, or a plan for credit the order does not carry, is refused with NOTHING SENT', async () => {
  const { guardCancelledSalesOrderInvoice } = await processor()
  state.settings = { [SWITCH]: 'true' }
  state.row = CREDIT_ROW
  const noPlan = await guardCancelledSalesOrderInvoice(ATTEMPT, 'SalesOrder', 'order-1', HELD, { planGross: null })
  assert.equal(noPlan.post === false && noPlan.result.error, storeCreditSettlementPlanMissingError())
  const different = await guardCancelledSalesOrderInvoice(ATTEMPT, 'SalesOrder', 'order-1', HELD, { planGross: toDecimal('11.00') })
  assert.equal(different.post === false && different.result.error, storeCreditSettlementPlanMismatchError())
  state.row = { customerId: 'cust-1', status: 'PROCESSING', storeCreditForeign: '0.0000' }
  const phantom = await guardCancelledSalesOrderInvoice(ATTEMPT, 'SalesOrder', 'order-1', HELD, { planGross: toDecimal('12') })
  assert.equal(phantom.post === false && phantom.result.error, storeCreditSettlementPlanMismatchError(), 'a plan for credit the order does not carry would book a liability that is not owed')
  assert.match(storeCreditSettlementPlanMissingError(), /^BEFORE acting on this: [\s\S]*NOTHING WAS SENT/)
  assert.equal(state.retired, 0)
})

test('SETTLEMENT ON: an UPDATE of a credit order is still refused (it passes no plan), and a REVIEW hold is refused even with a plan', async () => {
  const { guardCancelledSalesOrderInvoice } = await processor()
  state.settings = { [SWITCH]: 'true' }
  state.row = CREDIT_ROW
  const update = await guardCancelledSalesOrderInvoice(ATTEMPT, 'SalesOrder', 'order-1', HELD)
  assert.equal(update.post === false && update.result.error, storeCreditInvoicePosterError())
  state.row = { customerId: 'cust-1', status: 'PROCESSING', storeCreditForeign: '12.0000', storeCreditAssessment: 'REVIEW_REQUIRED' }
  const review = await guardCancelledSalesOrderInvoice(ATTEMPT, 'SalesOrder', 'order-1', HELD, { planGross: toDecimal('12') })
  assert.equal(review.post === false && review.result.error, storeCreditInvoicePosterError('REVIEW'))
  // An unreadable credit amount stays a refusal (it fails closed on the plan comparison, never reads as "no credit").
  state.row = { customerId: 'cust-1', status: 'PROCESSING', storeCreditForeign: 'garbage' }
  const garbage = await guardCancelledSalesOrderInvoice(ATTEMPT, 'SalesOrder', 'order-1', HELD, { planGross: toDecimal('12') }).then((r) => r.post, () => 'threw')
  assert.notEqual(garbage, true)
})

test('SETTLEMENT ON: the refund credit note of a credit order is no longer refused (it is the refund amount); review holds and OFF still are', async () => {
  const { guardStoreCreditCreditNote } = await processor()
  state.refundRow = { order: { storeCreditForeign: '12.0000' } }
  assert.equal((await guardStoreCreditCreditNote('SalesOrderRefund', 'refund-1'))?.error, storeCreditCreditNotePosterError(), 'OFF: refused as before')
  state.settings = { [SWITCH]: 'true' }
  assert.equal(await guardStoreCreditCreditNote('SalesOrderRefund', 'refund-1'), null, 'ON: posts')
  state.refundRow = { order: { storeCreditForeign: '0.0000', storeCreditAssessment: 'REVIEW_REQUIRED' } }
  assert.equal((await guardStoreCreditCreditNote('SalesOrderRefund', 'refund-1'))?.error, storeCreditCreditNotePosterError('REVIEW'), 'ON: a review hold is still refused')
})

test('SETTLEMENT ON: the customer payment registers for a credit order; the invoice email and the WooCommerce note stay refused; a review hold refuses the payment', async () => {
  const { guardStoreCreditFollowUp } = await processor()
  state.row = CREDIT_ROW
  assert.equal((await guardStoreCreditFollowUp('order-1', 'payment registration'))?.error, storeCreditFollowUpPosterError('payment registration'), 'OFF: refused as before')
  state.settings = { [SWITCH]: 'true' }
  assert.equal(await guardStoreCreditFollowUp('order-1', 'payment registration'), null, 'ON: the payment is registered')
  assert.equal((await guardStoreCreditFollowUp('order-1', 'invoice email'))?.error, storeCreditFollowUpPosterError('invoice email'))
  assert.equal((await guardStoreCreditFollowUp('order-1', 'WooCommerce invoice note'))?.error, storeCreditFollowUpPosterError('WooCommerce invoice note'))
  state.row = { customerId: 'cust-1', status: 'PROCESSING', storeCreditForeign: '0.0000', storeCreditAssessment: 'REVIEW_REQUIRED' }
  assert.equal((await guardStoreCreditFollowUp('order-1', 'payment registration'))?.error, storeCreditFollowUpPosterError('payment registration', 'REVIEW'))
})

// ---- PARALLEL-PHASE DRAFT: the store-credit guard does not apply ------------------------------------------------------------------------------------
// A draft beside Xeroom is full value with no credit applied and no payment. Refusing it told the operator to post the invoice by hand, which would create a SECOND REAL invoice.

test('a parallel-phase DRAFT of an order that carries store credit is NOT refused (the guard is driven with a draft row)', async () => {
  const { guardCancelledSalesOrderInvoice } = await processor()
  state.row = { customerId: 'cust-1', status: 'PROCESSING', storeCreditForeign: '12.0000', storeCreditAssessment: null }
  // control: the same order, same call, not a draft - still refused (the guard still works for a real invoice)
  const real = await guardCancelledSalesOrderInvoice(ATTEMPT, 'SalesOrder', 'order-1', HELD, { planGross: null })
  assert.equal(real.post, false)
  for (const settings of [{} as Record<string, string>, { xero_store_credit_settlement_enabled: 'true' }]) {
    state.settings = settings
    const draft = await guardCancelledSalesOrderInvoice(ATTEMPT, 'SalesOrder', 'order-1', HELD, { planGross: null }, true)
    assert.equal(draft.post, true, JSON.stringify(settings))
    if (draft.post) assert.equal(draft.customerId, 'cust-1')
  }
})

test('a DRAFT of a CANCELLED order is still retired by the guard, never posted', async () => {
  const { guardCancelledSalesOrderInvoice } = await processor()
  state.row = { customerId: 'cust-1', status: 'CANCELLED', storeCreditForeign: '12.0000', storeCreditAssessment: null }
  const result = await guardCancelledSalesOrderInvoice(ATTEMPT, 'SalesOrder', 'order-1', HELD, { planGross: null }, true)
  assert.equal(result.post, false)
})

test('a credit column nobody READ is not "no credit": absent refuses, null (the stored none) does not', () => {
  // `undefined` is a select that left the column out. It used to read as no credit and waved the order
  // through to an invoice stated at the full goods value.
  assert.equal(orderCarriesStoreCredit(undefined), true)
  assert.equal(storeCreditBlock({ storeCreditForeign: undefined, storeCreditAssessment: null }), 'CREDIT')
  assert.equal(orderCarriesStoreCredit(null), false, 'CONTROL: an explicit null is still none')
  assert.equal(storeCreditBlock({ storeCreditForeign: '0', storeCreditAssessment: null }), null, 'CONTROL: a read zero posts')
})
