'use server'

/**
 * The server actions of the RMA section. Every read asks `sales`; every write asks its own right (lib/domain/returns/
 * access.ts), refuses while return cases are switched off, and goes through lib/domain/returns/service.ts.
 */
import { revalidatePath } from 'next/cache'
import { unstable_rethrow } from 'next/navigation'
import { z } from 'zod'

import { logActivity } from '@/lib/activity-log'
import { freshAuthFailureResult, requireFreshPermission, requireInternalUser, requirePermission } from '@/lib/auth/server'
import { getDisplayTimeZone } from '@/lib/display-timezone'
import { db } from '@/lib/db'
import { hasPermission } from '@/lib/permissions'
import { runPostCommit } from '@/lib/domain/post-commit'
import { readOrderStoreCredit, splitRefund } from '@/lib/domain/sales/refund-money-split'
import { returnCaseActionPermission } from '@/lib/domain/returns/access'
import { previewCaseRefund, proposalVersion, requestCaseRefund, type CaseRefundProposal } from '@/lib/domain/returns/case-refund'
import { markCaseRefundPaid } from '@/lib/domain/returns/case-refund-payment'
import { answerCaseShopPayment } from '@/lib/domain/returns/case-shop-payment'
import { withdrawCaseRefund } from '@/lib/domain/returns/case-refund-withdraw'
import { dropOwedCaseRest } from '@/lib/domain/returns/case-shop-payment-rest'
import { confirmStopped } from '@/lib/domain/returns/return-stop'
import { currencyMinorUnits, toDecimal } from '@/lib/domain/math/decimal'
import { readReturnCaseDetail } from '@/lib/domain/returns/detail'
import { ReturnCaseError } from '@/lib/domain/returns/errors'
import { bookReturnGoodsIn, markNotArrived, recordProofOfSending, resolveReturnCaseQuestion, reverseReturnReceipt } from '@/lib/domain/returns/goods-in'
import { readCaseGoodsIn } from '@/lib/domain/returns/goods-in-view'
import { listReturnCases, listReturnCasesOf, parseReturnCaseFilters, readReturnCaseSummary, returnCaseContext } from '@/lib/domain/returns/list'
import { readNewCaseOrder, searchReturnOrders } from '@/lib/domain/returns/new-case'
import { RETURN_CASE_ORDERS } from '@/lib/domain/returns/order-eligibility'
import {
  approveReturnCase, openReturnCase, rejectReturnCase, setReturnCaseAmounts, setReturnCaseStaffNote, withdrawReturnCase,
} from '@/lib/domain/returns/service'
import { readReturnCasesEnabled } from '@/lib/domain/returns/switch'

const context = async () => returnCaseContext(db, new Date(), await getDisplayTimeZone())

export async function getReturnCaseList(params: Record<string, string | string[] | undefined>) {
  await requirePermission('sales')
  if (!(await readReturnCasesEnabled(db))) return { enabled: false as const }
  const filters = parseReturnCaseFilters(params)
  const [list, reasons] = await Promise.all([
    listReturnCases(db, filters, await context()),
    db.returnReason.findMany({ orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], select: { id: true, name: true } }),
  ])
  return { enabled: true as const, filters, list, reasons }
}

/** A case stays readable while the section is switched off. */
export async function getReturnCasePage(caseId: string) {
  await requirePermission('sales')
  const found = await readReturnCaseDetail(db, caseId, await context())
  return found && { enabled: await readReturnCasesEnabled(db), case: found, goods: (await readCaseGoodsIn(db, caseId))! }
}

/** The cases of an order or a customer. Cases are shown while switched off; the button to open one is not. */
export async function getReturnCasesOf(of: { orderId: string } | { customerId: string }) {
  const session = await requirePermission('sales')
  const enabled = await readReturnCasesEnabled(db)
  const where = 'orderId' in of ? { orderId: String(of.orderId) } : { customerId: String(of.customerId) }
  const { rows, total } = await listReturnCasesOf(db, where, await context())
  return {
    cases: rows,
    total,
    enabled,
    // No button on a quote: a case cannot be opened on one.
    canOpen: enabled && hasPermission(session.user.role, 'sales.process')
      && (!('orderId' in of) || (await db.salesOrder.count({ where: { id: String(of.orderId), ...RETURN_CASE_ORDERS } })) > 0),
  }
}

export async function getReturnCaseSummary() {
  const session = await requirePermission('dashboard')
  if (!hasPermission(session.user.role, 'sales') || !(await readReturnCasesEnabled(db))) return null
  return readReturnCaseSummary(db, await context())
}

export async function searchOrdersForReturn(query: string) {
  await requirePermission('sales.process')
  if (!(await readReturnCasesEnabled(db))) return []
  return searchReturnOrders(db, String(query))
}

export async function getNewReturnCaseOrder(orderId: string) {
  await requirePermission('sales.process')
  if (!(await readReturnCasesEnabled(db))) return null
  return readNewCaseOrder(db, String(orderId))
}

export type ReturnCaseActionResult =
  | { success: true; caseId: string; warning?: string }
  | { success: false; error: string; code?: string }

const SWITCHED_OFF: ReturnCaseActionResult = { success: false, error: 'Returns (RMA) is switched off. Nothing was changed.', code: 'switched_off' }

/**
 * MONEY NEEDS A RECENT SIGN-IN, as on the order page: requesting a refund, recording its payment, withdrawing it and dropping the
 * rest of a payment. A
 * session without the permission still throws; one that signed in too long ago gets the failure the page answers with the
 * sign-in prompt.
 */
async function freshMoneySession(action: 'request_refund' | 'mark_paid' | 'withdraw_refund' | 'drop_rest') {
  try {
    return { session: await requireFreshPermission(returnCaseActionPermission(action, { approved: true })) }
  } catch (error) {
    const failure = freshAuthFailureResult(error)
    if (failure) return { failure: { ...failure, error: 'Sign in again to do this. Nothing was changed.' } }
    throw error
  }
}

/** The service's sentences start in lower case and carry no full stop. */
const sentence = (message: string): string => `${message.charAt(0).toUpperCase()}${message.slice(1)}${/[.!?]$/.test(message) ? '' : '.'}`

const FRIENDLY: Partial<Record<ReturnCaseError['code'], string>> = {
  already_decided: 'Someone else has decided this case in the meantime. Nothing was changed. Reload the page to see it.',
  idempotency_conflict: 'This form was already saved with other content. Reload the page before saving again.',
}

const NOT_SAVED = 'The change could not be saved. Nothing was changed. Try again.'
/** For money: a failure after the change was made must not say that nothing happened. */
const MAYBE_SAVED = 'IMS could not finish this. Reload the page and look whether it was saved before doing it again.'

async function write(action: () => Promise<{ caseId: string; orderId: string; log: string; done: string; warning?: string }>, unexpected: string = NOT_SAVED): Promise<ReturnCaseActionResult> {
  try {
    if (!(await readReturnCasesEnabled(db))) return SWITCHED_OFF
    const result = await action()
    const after = await runPostCommit(async () => {
      // A repeated request changed nothing, so it is not recorded a second time.
      if (result.log) await logActivity({ entityType: 'SALES_ORDER', entityId: result.orderId, tag: 'sales', action: result.log, description: result.done })
      revalidatePath('/sales', 'layout')
      revalidatePath('/dashboard')
    }, 'The change was saved, but recording it in the activity log failed')
    const warning = after.status === 'failed' ? after.error : result.warning
    return { success: true, caseId: result.caseId, ...(warning ? { warning } : {}) }
  } catch (error) {
    unstable_rethrow(error)
    if (error instanceof ReturnCaseError) return { success: false, error: FRIENDLY[error.code] ?? sentence(error.message), code: error.code }
    console.error('Return case action failed', error)
    return { success: false, error: unexpected }
  }
}

const caseRef = (caseId: string) => db.returnCase.findUniqueOrThrow({ where: { id: caseId }, select: { orderId: true, number: true, decidedAt: true } })

const figure = z.string().trim().max(20)
const amountSchema = z.object({
  kind: z.enum(['SHIPPING', 'FEE', 'GOODWILL']),
  salesOrderLineId: z.string().nullable().optional(),
  agreedNet: figure,
  note: z.string().max(500).nullable().optional(),
})
const openSchema = z.object({
  orderId: z.string().min(1),
  kind: z.enum(['RETURN', 'WITHDRAWAL', 'REFUND_ONLY', 'UNKNOWN']),
  requestKey: z.string().min(8).max(100),
  lines: z.array(z.object({ salesOrderLineId: z.string().min(1), qty: figure, reasonId: z.string().nullable().optional() })).max(500),
  amounts: z.array(amountSchema).max(50),
  customerNote: z.string().max(4000).optional(),
  staffNote: z.string().max(4000).optional(),
})
const approveSchema = z.object({
  lines: z.array(z.object({ caseLineId: z.string().min(1), approvedQty: figure, route: z.enum(['CANCEL', 'RETURN']).nullable().optional(), cancelQty: figure.optional(), agreedNet: figure.optional() })).max(500),
})

const BAD_INPUT: ReturnCaseActionResult = { success: false, error: 'Some of what was entered cannot be read. Check the figures and try again.' }

export async function openReturnCaseAction(input: z.input<typeof openSchema>): Promise<ReturnCaseActionResult> {
  const session = await requirePermission(returnCaseActionPermission('open', { approved: false }))
  const parsed = openSchema.safeParse(input)
  if (!parsed.success) return BAD_INPUT
  const { requestKey, ...request } = parsed.data
  return write(async () => {
    const opened = await openReturnCase({ ...request, idempotencyKey: requestKey, actorId: session.user.id }, 'SUPPORT', new Date())
    return { caseId: opened.id, orderId: request.orderId, log: 'return_case_opened', done: `Opened return case ${opened.number}` }
  })
}

export async function approveReturnCaseAction(caseId: string, input: z.input<typeof approveSchema>): Promise<ReturnCaseActionResult> {
  const session = await requirePermission(returnCaseActionPermission('approve', { approved: false }))
  const parsed = approveSchema.safeParse(input)
  if (!parsed.success) return BAD_INPUT
  return write(async () => {
    const found = await caseRef(caseId)
    await approveReturnCase(caseId, { lines: parsed.data.lines, actorId: session.user.id }, new Date())
    return { caseId, orderId: found.orderId, log: 'return_case_approved', done: `Approved return case ${found.number}` }
  })
}

export async function rejectReturnCaseAction(caseId: string, input: { reason: string }): Promise<ReturnCaseActionResult> {
  const session = await requirePermission(returnCaseActionPermission('reject', { approved: false }))
  const reason = String(input?.reason ?? '').trim().slice(0, 2000)
  if (!reason) return { success: false, error: 'Write why the case is rejected.' }
  return write(async () => {
    const found = await caseRef(caseId)
    // The reason is for staff. The customer reads the fixed text of a rejected case and nothing typed here.
    await rejectReturnCase(caseId, { actorId: session.user.id, staffReason: reason }, new Date())
    return { caseId, orderId: found.orderId, log: 'return_case_rejected', done: `Rejected return case ${found.number}` }
  })
}

export async function withdrawReturnCaseAction(caseId: string): Promise<ReturnCaseActionResult> {
  const session = await requirePermission(returnCaseActionPermission('withdraw', { approved: false }))
  return write(async () => {
    const found = await caseRef(caseId)
    await withdrawReturnCase(caseId, { actorId: session.user.id }, new Date())
    return { caseId, orderId: found.orderId, log: 'return_case_withdrawn', done: `Recorded that the customer withdrew return case ${found.number}` }
  })
}

export async function setReturnCaseAmountsAction(caseId: string, input: { amounts: Array<z.input<typeof amountSchema>> }): Promise<ReturnCaseActionResult> {
  const session = await requirePermission('sales')
  const parsed = z.array(amountSchema).max(50).safeParse(input?.amounts)
  if (!parsed.success) return BAD_INPUT
  const found = await db.returnCase.findUnique({ where: { id: caseId }, select: { orderId: true, number: true, decidedAt: true } })
  if (!found) return { success: false, error: 'Return case not found.', code: 'case_not_found' }
  await requirePermission(returnCaseActionPermission('set_amounts', { approved: found.decidedAt !== null }))
  return write(async () => {
    await setReturnCaseAmounts(caseId, { amounts: parsed.data, actorId: session.user.id, mayChangeApproved: hasPermission(session.user.role, 'sales.refund') }, new Date())
    return { caseId, orderId: found.orderId, log: 'return_case_amounts_changed', done: `Changed the amounts of return case ${found.number}` }
  })
}

export async function saveReturnCaseStaffNoteAction(caseId: string, input: { note: string }): Promise<ReturnCaseActionResult> {
  await requirePermission(returnCaseActionPermission('staff_note', { approved: false }))
  const note = String(input?.note ?? '').slice(0, 4000)
  return write(async () => {
    const found = await caseRef(caseId)
    await setReturnCaseStaffNote(caseId, { note })
    return { caseId, orderId: found.orderId, log: 'return_case_note_saved', done: `Changed the staff note of return case ${found.number}` }
  })
}

// Goods: booking in, taking back, never arrived, proof of sending and the case's question. The service is handed the
// permission that was checked here. No result of these actions carries a value or a cost.

const bookSchema = z.object({
  caseLineId: z.string().min(1),
  productId: z.string().min(1),
  qty: figure,
  destination: z.string().min(1).max(100),
  requestId: z.string().min(8).max(100),
  unitCost: figure.optional(),
  confirmOverApproved: z.boolean().optional(),
  confirmZeroCost: z.boolean().optional(),
})

const lineOfCase = (caseId: string, caseLineId: string) =>
  db.returnCaseLine.findFirst({ where: { id: caseLineId, caseId }, select: { returnCase: { select: { orderId: true, number: true } }, salesOrderLine: { select: { sku: true } } } })

const owedWarning = 'Saved. The accounting journal is owed: see the case.'

export async function bookReturnGoodsInAction(caseId: string, input: z.input<typeof bookSchema>): Promise<ReturnCaseActionResult> {
  const { user } = await requireInternalUser()
  const permission = hasPermission(user.role, 'stock_control.adjust') ? 'stock_control.adjust' as const : 'purchasing.receive' as const
  const session = await requirePermission(permission)
  const parsed = bookSchema.safeParse(input)
  if (!parsed.success) return BAD_INPUT
  const { unitCost, confirmOverApproved, confirmZeroCost, ...booking } = parsed.data
  // A cost, and more than was approved, are stock adjustment.
  if (unitCost || confirmOverApproved) await requirePermission('stock_control.adjust')
  const actor = { userId: session.user.id, checkedPermission: permission }
  return write(async () => {
    const line = await lineOfCase(caseId, booking.caseLineId)
    if (!line) throw new ReturnCaseError('case_not_found', 'This case has changed. Reload the page.')
    const result = await bookReturnGoodsIn({
      ...booking,
      actor,
      unitCost: unitCost ? { unitCostBase: unitCost, actor: { userId: session.user.id, checkedPermission: 'stock_control.adjust' }, confirmedZero: confirmZeroCost === true } : null,
      refuseOverApproved: !confirmOverApproved,
    })
    const to = booking.destination === 'SCRAP' ? 'scrap' : (await db.warehouse.findUnique({ where: { id: booking.destination }, select: { code: true } }))?.code ?? 'a warehouse'
    return {
      caseId,
      orderId: line.returnCase.orderId,
      log: result.replayed ? '' : 'return_case_goods_booked_in',
      done: `Booked ${booking.qty} x ${line.salesOrderLine.sku ?? 'item'} to ${to} on return case ${line.returnCase.number}`,
      ...(result.posting === 'owed' ? { warning: owedWarning } : {}),
    }
  })
}

export async function reverseReturnReceiptAction(caseId: string, input: { receiptId: string; requestId: string }): Promise<ReturnCaseActionResult> {
  const session = await requirePermission('stock_control.adjust')
  const receiptId = String(input?.receiptId ?? '')
  return write(async () => {
    const found = await db.returnCaseReceipt.findFirst({ where: { id: receiptId, caseLine: { caseId } }, select: { caseLine: { select: { returnCase: { select: { orderId: true, number: true } } } } } })
    if (!found) throw new ReturnCaseError('case_not_found', 'This booking is not on this case. Reload the page.')
    const result = await reverseReturnReceipt({ receiptId, requestId: String(input?.requestId ?? ''), actor: { userId: session.user.id, checkedPermission: 'stock_control.adjust' } })
    return {
      caseId,
      orderId: found.caseLine.returnCase.orderId,
      log: result.replayed ? '' : 'return_case_goods_taken_back',
      done: `Took a booking of returned goods back on return case ${found.caseLine.returnCase.number}`,
      ...(result.posting === 'owed' ? { warning: owedWarning } : {}),
    }
  })
}

export async function markNotArrivedAction(caseId: string, input: { caseLineId: string; qty: string; reason: string; requestId: string }): Promise<ReturnCaseActionResult> {
  const session = await requirePermission(returnCaseActionPermission('never_arrived', { approved: true }))
  const reason = String(input?.reason ?? '').trim().slice(0, 2000)
  if (!reason) return { success: false, error: 'Write why these units will not arrive.' }
  return write(async () => {
    const line = await lineOfCase(caseId, String(input?.caseLineId ?? ''))
    if (!line) throw new ReturnCaseError('case_not_found', 'This case has changed. Reload the page.')
    const result = await markNotArrived({ caseLineId: input.caseLineId, qty: String(input?.qty ?? ''), reason, requestId: String(input?.requestId ?? ''), actor: { userId: session.user.id, checkedPermission: 'sales.process' } })
    return { caseId, orderId: line.returnCase.orderId, log: result.replayed ? '' : 'return_case_never_arrived', done: `Recorded units as never arrived on return case ${line.returnCase.number}` }
  })
}

export async function recordProofOfSendingAction(caseId: string, input: { sentOn: string }): Promise<ReturnCaseActionResult> {
  const session = await requirePermission(returnCaseActionPermission('proof_of_sending', { approved: true }))
  const day = String(input?.sentOn ?? '')
  // Noon of the day typed, so that no time zone moves it to the day before.
  const sentOn = /^\d{4}-\d{2}-\d{2}$/.test(day) ? new Date(`${day}T12:00:00Z`) : null
  if (!sentOn || Number.isNaN(sentOn.getTime())) return { success: false, error: 'Choose the day the customer sent the goods.' }
  return write(async () => {
    const found = await caseRef(caseId)
    await recordProofOfSending({ caseId, sentOn, actor: { userId: session.user.id, checkedPermission: 'sales.process' } })
    return { caseId, orderId: found.orderId, log: 'return_case_proof_of_sending', done: `Recorded proof of sending on return case ${found.number}` }
  })
}

export async function resolveReturnCaseQuestionAction(caseId: string): Promise<ReturnCaseActionResult> {
  const session = await requirePermission(returnCaseActionPermission('answer_question', { approved: true }))
  return write(async () => {
    const found = await caseRef(caseId)
    await resolveReturnCaseQuestion({ caseId, actor: { userId: session.user.id, checkedPermission: 'sales.process' } })
    return { caseId, orderId: found.orderId, log: 'return_case_question_answered', done: `Settled the question of return case ${found.number}` }
  })
}

// Stopping and money: confirming that units will not be sent, requesting a refund, recording its payment and withdrawing
// the request. The libraries do not check permissions: each action here does.

const stopSchema = z.object({
  /** `remaining`: what the page showed as still to be stopped on the line. */
  lines: z.array(z.object({ caseLineId: z.string().min(1), units: figure, remaining: z.number().int().positive() })).min(1).max(500),
  requestId: z.string().min(8).max(100),
})

export async function confirmStoppedAction(caseId: string, input: z.input<typeof stopSchema>): Promise<ReturnCaseActionResult> {
  const session = await requirePermission(returnCaseActionPermission('confirm_stopped', { approved: true }))
  const parsed = stopSchema.safeParse(input)
  if (!parsed.success) return BAD_INPUT
  return write(async () => {
    const found = await caseRef(caseId)
    await confirmStopped({
      caseId,
      lines: parsed.data.lines.map((line) => ({ caseLineId: line.caseLineId, units: Number(line.units), shown: line.remaining })),
      requestId: parsed.data.requestId,
      actorId: session.user.id,
    }, new Date())
    return { caseId, orderId: found.orderId, log: 'return_case_stop_confirmed', done: `Confirmed units as not to be sent on return case ${found.number}` }
  })
}

const choicesSchema = z.object({
  leaveOut: z.array(z.string().max(200)).max(600),
  /** By row key, without VAT, as typed. */
  amounts: z.record(z.string().max(200), figure),
  payBeforeGoods: z.object({ reason: z.string().max(1000) }).nullable(),
})

/** Typed amounts as numbers; null when one of them cannot be read. */
function readAmounts(typed: Record<string, string>): Record<string, number> | null {
  const amounts: Record<string, number> = {}
  for (const [key, text] of Object.entries(typed)) {
    if (!/^(\d+(\.\d{0,4})?|\.\d{1,4})$/.test(text)) return null
    amounts[key] = Number(text)
  }
  return amounts
}

const BAD_AMOUNT = 'Enter each amount as a number of 0 or more, with a point for the pence.'

export type CaseRefundView = {
  version: string
  currency: string
  /** `leaveKey`: what leaving the row out leaves out. Money without an item is left out whole, over all its rows. */
  rows: Array<{ key: string; leaveKey: string; kind: CaseRefundProposal['rows'][number]['kind']; description: string; units: number; paidForUnits: number; amount: string; max: string }>
  discount: string | null
  /** An item, or goodwill, comes to less than it would, because part of the money was already paid back or claimed. */
  reduced: boolean
  goodwillReduced: boolean
  total: string
  /** What would be paid; null when the VAT cannot be worked out. */
  totalWithVat: string | null
  /** What of `totalWithVat` goes back as money and what as store credit; null where all of it is money. */
  split: { money: string; storeCredit: string } | null
  /** A row of this request has VAT added to it. */
  vatOnTop: boolean
  warning: string | null
}

export type CaseRefundPreview = { success: true; proposal: CaseRefundView } | { success: false; error: string }

export async function proposeCaseRefundAction(caseId: string, input: z.input<typeof choicesSchema>): Promise<CaseRefundPreview> {
  await requirePermission(returnCaseActionPermission('request_refund', { approved: true }))
  const parsed = choicesSchema.safeParse(input)
  if (!parsed.success) return { success: false, error: BAD_AMOUNT }
  const amounts = readAmounts(parsed.data.amounts)
  if (!amounts) return { success: false, error: BAD_AMOUNT }
  try {
    if (!(await readReturnCasesEnabled(db))) return { success: false, error: 'Returns (RMA) is switched off.' }
    const proposal = await previewCaseRefund(caseId, {
      leaveOut: parsed.data.leaveOut,
      amounts,
      // The rows can be looked at before the reason is written; the request itself needs it.
      payBeforeGoods: parsed.data.payBeforeGoods && { reason: parsed.data.payBeforeGoods.reason.trim() || 'not written yet' },
    })
    const digits = currencyMinorUnits(proposal.currency)
    // Shown to whole minor units, rounded cumulatively, so that the rows shown add up to the total shown.
    let sum = toDecimal(0)
    const shown = proposal.rows.map((row) => {
      const before = sum.toDecimalPlaces(digits)
      sum = sum.plus(row.amountForeign)
      return sum.toDecimalPlaces(digits).minus(before)
    })
    const total = toDecimal(proposal.totalForeign).toDecimalPlaces(digits)
    const discount = shown.reduce((all, amount) => all.plus(amount), toDecimal(0)).minus(total)
    return {
      success: true,
      proposal: {
        version: proposalVersion(proposal),
        currency: proposal.currency,
        rows: proposal.rows.map((row, index) => ({
          key: row.key, leaveKey: row.amountId ? `amount:${row.amountId}` : row.key, kind: row.kind, // The page names the kind itself.
          description: row.kind === 'goodwill' ? row.description.replace(/^Goodwill: /, '') : row.description, units: row.qty, paidForUnits: row.paidForQty,
          amount: shown[index]!.toFixed(digits), max: toDecimal(row.maxForeign).toFixed(digits),
        })),
        discount: discount.gt(0) ? discount.toFixed(digits) : null,
        reduced: proposal.reduced === true,
        goodwillReduced: proposal.goodwillReduced === true,
        total: total.toFixed(digits),
        totalWithVat: proposal.grossForeign,
        split: await readRequestSplit(proposal.orderId, proposal.grossForeign, digits),
        vatOnTop: proposal.grossForeign !== null && total.lt(proposal.grossForeign),
        warning: proposal.warning ?? null,
      },
    }
  } catch (error) {
    unstable_rethrow(error)
    if (error instanceof ReturnCaseError) return { success: false, error: sentence(error.message) }
    console.error('Return case refund proposal failed', error)
    return { success: false, error: 'The refund could not be worked out. Try again.' }
  }
}

async function readRequestSplit(orderId: string, gross: string | null, digits: number) {
  if (gross === null) return null
  const split = splitRefund(await readOrderStoreCredit(db, orderId), gross)
  return split ? { money: split.money.toFixed(digits), storeCredit: split.storeCredit.toFixed(digits) } : null
}

const requestSchema = choicesSchema.extend({ requestKey: z.string().min(8).max(100), version: z.string().min(1).max(100), withoutShopSteps: z.boolean().optional() })

export async function requestCaseRefundAction(caseId: string, input: z.input<typeof requestSchema>): Promise<ReturnCaseActionResult> {
  const { session, failure } = await freshMoneySession('request_refund')
  if (failure) return failure
  const parsed = requestSchema.safeParse(input)
  if (!parsed.success) return BAD_INPUT
  const amounts = readAmounts(parsed.data.amounts)
  if (!amounts) return { success: false, error: BAD_AMOUNT }
  const { payBeforeGoods } = parsed.data
  if (payBeforeGoods && !payBeforeGoods.reason.trim()) return { success: false, error: 'Say why the money goes back before the goods.' }
  return write(async () => {
    const found = await caseRef(caseId)
    const result = await requestCaseRefund({
      caseId,
      idempotencyKey: parsed.data.requestKey,
      expected: parsed.data.version,
      leaveOut: parsed.data.leaveOut,
      amounts,
      payBeforeGoods,
      actorId: session.user.id,
      // Confirmed on the form: `sales.refund` was checked above.
      withoutShopSteps: parsed.data.withoutShopSteps,
    })
    return {
      caseId,
      orderId: found.orderId,
      log: result.replayed ? '' : 'return_case_refund_requested',
      done: `Requested a refund on return case ${found.number}`,
      ...(result.warning ? { warning: result.warning } : {}),
    }
  }, MAYBE_SAVED)
}

const paidSchema = z.object({
  refundId: z.string().min(1).max(100),
  day: z.string().max(20),
  reference: z.string().trim().max(200),
  /** Including VAT; empty when it is exactly what was asked. */
  paidGross: figure,
  /** Shop orders: from the bank, or refunded in the shop. */
  paidIn: z.enum(['', 'BANK', 'SHOP']).default(''),
})

export async function markCaseRefundPaidAction(caseId: string, input: z.input<typeof paidSchema>): Promise<ReturnCaseActionResult> {
  const { session, failure } = await freshMoneySession('mark_paid')
  if (failure) return failure
  const parsed = paidSchema.safeParse(input)
  if (!parsed.success) return BAD_INPUT
  const { refundId, day, reference, paidGross, paidIn } = parsed.data
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return { success: false, error: 'Choose the day the money was paid.' }
  const gross = paidGross === '' ? null : readAmounts({ paidGross })?.paidGross
  if (gross === undefined) return { success: false, error: BAD_AMOUNT }
  return write(async () => {
    const found = await caseRef(caseId)
    if (!paidIn && await db.shoppingOrderLink.count({ where: { orderId: found.orderId } }) > 0) {
      throw new ReturnCaseError('payment_refused', 'Say whether it was paid by bank or refunded in the shop.')
    }
    const result = await markCaseRefundPaid({ caseId, refundId, day, reference, paidGross: gross, actorId: session.user.id, ...(paidIn ? { paidIn } : {}) })
    return {
      caseId,
      orderId: found.orderId,
      log: result.alreadyPaid ? '' : 'return_case_refund_paid',
      done: `Recorded the payment of a refund on return case ${found.number}`,
      // Recorded before: nothing changed, and the person should know it.
      ...(result.warning ? { warning: `The payment is recorded. ${sentence(result.warning)}` } : result.alreadyPaid ? { warning: 'This payment was recorded already. Nothing was changed.' } : {}),
    }
  }, MAYBE_SAVED)
}

export async function withdrawCaseRefundAction(caseId: string, input: { refundId: string }): Promise<ReturnCaseActionResult> {
  const { session, failure } = await freshMoneySession('withdraw_refund')
  if (failure) return failure
  const refundId = String(input?.refundId ?? '')
  return write(async () => {
    const found = await caseRef(caseId)
    const result = await withdrawCaseRefund({ caseId, refundId, actorId: session.user.id })
    // The withdrawal writes its own activity record.
    return { caseId, orderId: found.orderId, log: '', done: '', ...(result.warning ? { warning: `The request is withdrawn. ${result.warning}` } : {}) }
  }, MAYBE_SAVED)
}

export async function dropCaseRestAction(caseId: string, input: { wcRefundId?: number; ref?: string }): Promise<ReturnCaseActionResult> {
  const { session, failure } = await freshMoneySession('drop_rest')
  if (failure) return failure
  const ref = typeof input?.ref === 'string' && input.ref.length > 0 && input.ref.length <= 100 ? input.ref : undefined
  const wcRefundId = ref === undefined ? Number(input?.wcRefundId) : undefined
  if (wcRefundId !== undefined && !Number.isSafeInteger(wcRefundId)) return BAD_INPUT
  return write(async () => {
    const found = await caseRef(caseId)
    const result = await dropOwedCaseRest({ caseId, ...(ref === undefined ? { wcRefundId } : { ref }), actorId: session.user.id })
    return { caseId, orderId: found.orderId, log: result === 'already' ? '' : 'return_case_rest_dropped', done: `Dropped the rest of a payment on return case ${found.number}` }
  }, MAYBE_SAVED)
}

const shopPaymentSchema = z.object({
  parkId: z.string().min(1).max(100),
  refundId: z.string().max(100),
  answer: z.enum(['PAID_THIS', 'REST_FOLLOWS', 'ONLY_THIS', 'REST_PAID', 'SEPARATE']),
})

export async function answerCaseShopPaymentAction(caseId: string, input: z.input<typeof shopPaymentSchema>): Promise<ReturnCaseActionResult> {
  const { session, failure } = await freshMoneySession('mark_paid')
  if (failure) return failure
  const parsed = shopPaymentSchema.safeParse(input)
  if (!parsed.success) return BAD_INPUT
  const { parkId, refundId, answer } = parsed.data
  return write(async () => {
    const found = await caseRef(caseId)
    const result = await answerCaseShopPayment(db, { caseId, parkId, refundId: refundId || null, answer, actorId: session.user.id })
    return {
      caseId,
      orderId: found.orderId,
      log: result.alreadyAnswered ? '' : 'return_case_shop_refund_answered',
      done: `Answered a WooCommerce refund on return case ${found.number}`,
      ...(result.warning ? { warning: `Recorded. ${sentence(result.warning)}` } : {}),
    }
  }, MAYBE_SAVED)
}
