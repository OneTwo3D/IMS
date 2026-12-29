/**
 * CANCEL WITH REFUND, in one step, for the webshop: a case is opened and approved as "do not send", and its refund is requested, all in one
 * transaction. A refusal anywhere, the shop's own steps included, leaves nothing: no case, no refund, no released stock, no task.
 *
 * It stops before the refund where units may already be at the warehouse (`confirm_stop`: the refund is then requested with
 * `requestCaseRefund`, WHICH MUST BE GIVEN THE SAME TWO STEPS, or what the units gave stays valid), and where a whole order was never charged
 * (`cancel_order`: there is nothing to refund, and cancelling the order closes the case). It does not cancel the order itself.
 *
 * `lines: 'all'` takes the unshipped units (a fee that is a line of the order among them), never shipping: ask for that in `amounts`. The refund covers what was charged: store
 * credit used to pay the order when it was placed is not returned by it.
 *
 * The shop's steps run inside the transaction, may run more than once and must write only through `tx`.
 *
 * It checks no permission. A caller for staff needs `requireFreshPermission('sales.refund')`, and `sales.process` because it approves.
 */
import { createHash } from 'node:crypto'

import { Prisma, type ReturnCaseOutcome, type ReturnCaseSource, type ReturnCaseStage } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { uniqueConstraintFields } from '@/lib/db/prisma-unique-violation'
import { REFUND_ACCOUNTING_LOCK_KEY } from '@/lib/db/advisory-locks'
import { currencyMinorUnits, toDecimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { computeAvailability, readCaseClaims, readOrderLineUnits } from '@/lib/domain/returns/availability'
import { confirmOnRecord, proposeCaseRefund, unbookedSaleRefusal } from '@/lib/domain/returns/case-refund'
import {
  finishCaseRefundAfterCommit, inPlainWords, makeCaseRefundInTx, readStepInputs, STEPS_TX_OPTIONS, type CaseRefundStep, type StepInputs, type StoreCreditStep,
} from '@/lib/domain/returns/case-refund-steps'
import { readOwedCaseRests } from '@/lib/domain/returns/case-shop-payment-rest'
import { ReturnCaseError } from '@/lib/domain/returns/errors'
import { overpaidWithVat } from '@/lib/domain/returns/proposal-gross'
import { CANCEL_WITH_REFUND_EVENT, personWithdrewRefund, refundStandsWithdrawn } from '@/lib/domain/returns/shop-steps'
import { approveReturnCaseInTx, openReturnCaseInTx, type ReturnCaseAmountInput } from '@/lib/domain/returns/service'
import { cancelWouldCloseIt, factsLineIds, neverShippingLineIds, restageReturnCase, RETURN_CASE_FACTS_SELECT } from '@/lib/domain/returns/stage'
import { readReturnCasesEnabled } from '@/lib/domain/returns/switch'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import type { CreateSalesOrderRefundResult } from '@/lib/domain/sales/refund-service'

export type { CaseRefundStep, StoreCreditStep } from '@/lib/domain/returns/case-refund-steps'

type Tx = Prisma.TransactionClient

export type CancelWithRefundInput = {
  orderId: string
  /** `all`: every unit not yet shipped and not claimed by a case. */
  lines: 'all' | ReadonlyArray<{ salesOrderLineId: string; qty: DecimalInput; reasonId?: string | null }>
  amounts?: readonly ReturnCaseAmountInput[]
  /** `SHOP_CANCEL` for the shop. */
  source: ReturnCaseSource
  /** The same key asks the same thing once: a repeat answers with the case and refunds already made. */
  key: string
  actorId: string | null
  /** May refuse, or say how much of the refund is store credit. */
  beforeRefund?: CaseRefundStep
  /** Required when `beforeRefund` names store credit. */
  issueStoreCredit?: StoreCreditStep
}

export type CancelWithRefundResult = {
  caseId: string
  number: string
  stage: ReturnCaseStage
  outcome: ReturnCaseOutcome | null
  /** Store credit first, then money. */
  refundIds: string[]
  /**
   * `confirm_stop`: somebody has to confirm that the units are not sent. `rest_owed`: the money part of a split refund is not made yet; DO NOT
   * CANCEL THE ORDER YET (IMS cannot refund a cancelled order). `cancel_order`: never charged, cancel the order. `request_refund`: the units
   * are stopped and nothing is refunded: call `requestCaseRefund` with the same steps. `refund_withdrawn`: a person
   * withdrew a refund of this case. DO NOT ASK AGAIN, with this key or another: a person carries on from the case page. `requestCaseRefund`
   * with `beforeRefund` is refused for such a case, so the steps do not run a second time.
   */
  next: 'none' | 'confirm_stop' | 'rest_owed' | 'cancel_order' | 'request_refund' | 'refund_withdrawn'
  /** With `lines: 'all'`: shipping (and any fee) of the order that this cancellation does not refund, without VAT, in the order currency. */
  notCovered?: string
  replayed: boolean
  /** Recorded, and something after it is still to be done. */
  warning?: string
}

const RETRIED_CONSTRAINTS = new Set(['number', 'idempotencyKey', 'return_cases_number_key', 'return_cases_idempotencyKey_key'])
const NOT_PAID = 'This order was not paid, so no money can go back. Ask for the cancellation without any amount.'

function refuse(message: string): never {
  throw new ReturnCaseError('refund_refused', message)
}

/** What was asked, without any typed text. */
const fingerprintOf = (input: CancelWithRefundInput): string => createHash('sha256').update(JSON.stringify([
  input.orderId,
  input.source,
  input.lines === 'all' ? 'all' : input.lines.map((line) => JSON.stringify([line.salesOrderLineId, toDecimal(line.qty).toFixed(), line.reasonId ?? null])).sort(),
  (input.amounts ?? []).map((amount) => JSON.stringify([amount.kind, amount.salesOrderLineId ?? null, toDecimal(amount.agreedNet).toFixed()])).sort(),
])).digest('hex')

type CancelLine = Exclude<CancelWithRefundInput['lines'], 'all'>[number]

async function allOpenUnits(tx: Tx, orderId: string): Promise<CancelLine[]> {
  const units = await readOrderLineUnits(tx, orderId)
  const claims = await readCaseClaims(tx, orderId)
  return [...units.values()].flatMap((line) => {
    if (line.unreadable) throw new ReturnCaseError('shipped_unreadable', `What has shipped of ${line.sku || line.description} cannot be counted: cancel its units one by one.`)
    const qty = computeAvailability(line, claims).unshipped.floor()
    return qty.gt(0) ? [{ salesOrderLineId: line.salesOrderLineId, qty }] : []
  })
}

async function findReplay(tx: Tx, input: CancelWithRefundInput, key: string) {
  const found = await tx.returnCase.findUnique({
    where: { idempotencyKey: key },
    select: { id: true, number: true, orderId: true, events: { where: { code: CANCEL_WITH_REFUND_EVENT }, select: { data: true } } },
  })
  if (!found) return null
  const asked = found.events[0]?.data as { fingerprint?: string } | null | undefined
  if (found.orderId !== input.orderId || asked?.fingerprint !== fingerprintOf(input)) throw new ReturnCaseError('idempotency_conflict', 'this retry key was used for a different request')
  return { caseId: found.id, caseNumber: found.number }
}

type Made = { caseId: string; caseNumber: string; replayed: boolean; result: Extract<CreateSalesOrderRefundResult, { success: true }> | null }

async function cancelInTx(tx: Tx, input: CancelWithRefundInput, key: string, writer: StepInputs, now: Date): Promise<Made> {
  // The advisory key first, then the order lock: the refund writer's own order.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${REFUND_ACCOUNTING_LOCK_KEY})`
  await lockSalesOrder(tx, input.orderId)
  const earlier = await findReplay(tx, input, key)
  if (earlier) return { ...earlier, replayed: true, result: null }

  const lines = input.lines === 'all' ? await allOpenUnits(tx, input.orderId) : input.lines
  if (lines.length === 0 && (input.amounts ?? []).length === 0) throw new ReturnCaseError('not_available', 'Nothing on this order is left to cancel.')
  const opened = await openReturnCaseInTx(tx, {
    orderId: input.orderId,
    kind: lines.length > 0 ? 'UNKNOWN' : 'REFUND_ONLY',
    idempotencyKey: key,
    lines: lines.map((line) => ({ salesOrderLineId: line.salesOrderLineId, qty: line.qty, reasonId: line.reasonId ?? null, requestedRoute: 'CANCEL' as const })),
    amounts: input.amounts,
    actorId: input.actorId,
  }, input.source, now)
  // A case this key opened some other way (no event of this function): not this request.
  if (opened.replayed) throw new ReturnCaseError('idempotency_conflict', 'this retry key was used for a different request')
  const caseId = opened.id
  await approveReturnCaseInTx(tx, caseId, { actorId: input.actorId }, now)
  for (const id of await confirmOnRecord(tx, input.orderId, caseId)) await restageReturnCase(tx, id, { code: 'stop_confirmed', now, data: { automatic: true } })

  const done = async (result: Made['result']): Promise<Made> => {
    await restageReturnCase(tx, caseId, { code: CANCEL_WITH_REFUND_EVENT, now, actorId: input.actorId, data: { fingerprint: fingerprintOf(input), shopSteps: input.beforeRefund !== undefined } })
    return { caseId, caseNumber: opened.number, replayed: false, result }
  }

  const order = await tx.salesOrder.findUniqueOrThrow({ where: { id: input.orderId }, select: { status: true, returnHoldAt: true, invoiceNumber: true, paidAt: true } })
  const unpaid = await unbookedSaleRefusal(tx, input.orderId, order) !== null
  if (unpaid && (input.amounts ?? []).length > 0) refuse(NOT_PAID)
  const found = await tx.returnCase.findUniqueOrThrow({ where: { id: caseId }, select: RETURN_CASE_FACTS_SELECT })
  // The goods may still be sent: nothing is paid back until somebody says they will not be.
  if (found.stage === 'STOPPING') return done(null)
  // Never charged, and the whole order: there is no refund to make.
  if (cancelWouldCloseIt(found, await neverShippingLineIds(tx, factsLineIds([found])))) return done(null)

  // Never charged, part of an order: the units come off it for 0.
  const zero = unpaid ? Object.fromEntries(found.lines.map((line) => [`line:${line.id}`, 0])) : undefined
  const proposal = await proposeCaseRefund(tx, caseId, zero ? { amounts: zero } : {})
  const unfit = proposal.warning ?? await overpaidWithVat(tx, proposal, writer.accountingSettings.reverseChargeSalesTaxType, { euVatScheme: writer.euVatSchemeSnapshot === true })
  if (unfit) refuse(unfit)
  const { result } = await makeCaseRefundInTx(tx, {
    caseId, caseNumber: opened.number, orderId: input.orderId, key, fingerprint: fingerprintOf(input), actorId: input.actorId,
    proposal, now, writer, beforeRefund: input.beforeRefund, issueStoreCredit: input.issueStoreCredit,
  })
  return done(result)
}

/** A clash of the case number or of the retry key, which the next attempt reads. Any other unique conflict is not helped by trying again. */
function isCaseClash(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.meta?.modelName !== 'ReturnCase') return false
  const fields = uniqueConstraintFields(error)
  return fields !== null && fields.length === 1 && RETRIED_CONSTRAINTS.has(fields[0]!)
}

/** Shipping (and any fee line the case did not take) of the order that neither the case's amounts nor another refund covers, without VAT, in the order currency. */
async function uncoveredShippingAndFees(caseId: string, orderId: string): Promise<string | undefined> {
  const order = await db.salesOrder.findUniqueOrThrow({
    where: { id: orderId },
    select: {
      currency: true, shippingForeign: true,
      lines: { select: { id: true, totalForeign: true, externalFeeItemId: true, wclcFeeKind: true } },
      refunds: { where: { deletedAt: null, OR: [{ returnCaseId: null }, { returnCaseId: { not: caseId } }] }, select: { lines: { select: { lineKind: true, salesOrderLineId: true, totalForeign: true } } } },
    },
  })
  const found = await db.returnCase.findUniqueOrThrow({
    where: { id: caseId },
    select: { lines: { select: { salesOrderLineId: true } }, amounts: { select: { kind: true, salesOrderLineId: true, agreedNet: true } } },
  })
  const fees = new Set(order.lines.filter((line) => line.externalFeeItemId !== null || line.wclcFeeKind !== null).map((line) => line.id))
  const sum = (values: DecimalInput[]) => values.reduce<ReturnType<typeof toDecimal>>((total, value) => total.add(toDecimal(value)), toDecimal(0))
  const charged = sum([order.shippingForeign, ...order.lines.filter((line) => fees.has(line.id)).map((line) => line.totalForeign)])
  const covered = sum([
    ...order.refunds.flatMap((refund) => refund.lines)
      .filter((line) => line.lineKind === 'shipping' || (line.salesOrderLineId !== null && fees.has(line.salesOrderLineId)))
      .map((line) => line.totalForeign ?? 0),
    ...found.amounts.filter((amount) => amount.kind === 'SHIPPING' || (amount.salesOrderLineId !== null && fees.has(amount.salesOrderLineId))).map((amount) => amount.agreedNet),
    ...order.lines.filter((line) => fees.has(line.id) && found.lines.some((own) => own.salesOrderLineId === line.id)).map((line) => line.totalForeign),
  ])
  const left = charged.sub(covered)
  return left.gt(0) ? left.toFixed(currencyMinorUnits(order.currency)) : undefined
}

export async function cancelWithRefund(input: CancelWithRefundInput, now: Date = new Date()): Promise<CancelWithRefundResult> {
  const key = input.key.trim()
  if (!key) throw new ReturnCaseError('invalid_input', 'no retry key')
  const writer = await readStepInputs()
  let made: Made
  for (let attempt = 1; ; attempt++) {
    try {
      made = await db.$transaction((tx) => cancelInTx(tx, input, key, writer, now), STEPS_TX_OPTIONS)
      break
    } catch (error) {
      // Two orders that share a case number, or one key used on two orders at once: the next attempt reads what the other wrote.
      if (!isCaseClash(error) || attempt >= 5) throw inPlainWords(error)
    }
  }

  // A repeat finishes a second request still owed; with the switch off it only answers.
  const warning = made.result || (made.replayed && await readReturnCasesEnabled(db))
    ? await finishCaseRefundAfterCommit({ caseId: made.caseId, caseNumber: made.caseNumber, orderId: input.orderId, writer, result: made.result })
    : undefined

  const found = await db.returnCase.findUniqueOrThrow({ where: { id: made.caseId }, select: RETURN_CASE_FACTS_SELECT })
  const refunds = await db.salesOrderRefund.findMany({
    where: { returnCaseId: made.caseId, deletedAt: null },
    orderBy: [{ storeCreditRefund: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true },
  })
  const restOwed = (await readOwedCaseRests(db, made.caseId)).length > 0
  const history = await db.returnCaseEvent.findMany({
    where: { caseId: made.caseId, code: { in: ['refund_requested', 'refund_withdrawn'] } },
    orderBy: [{ at: 'asc' }, { id: 'asc' }], select: { code: true, data: true },
  })
  // A person's decision stands until somebody requests a refund of the case again.
  const withdrawn = personWithdrewRefund(history) && (refundStandsWithdrawn(history) || refunds.length === 0)
  const next = withdrawn ? 'refund_withdrawn' : found.stage === 'STOPPING' ? 'confirm_stop'
    : restOwed ? 'rest_owed'
      : cancelWouldCloseIt(found, await neverShippingLineIds(db as never, factsLineIds([found]))) ? 'cancel_order'
        : found.stage === 'REFUND_DUE' && refunds.length === 0 ? 'request_refund'
          : 'none'
  const notCovered = input.lines === 'all' ? await uncoveredShippingAndFees(made.caseId, input.orderId) : undefined
  return {
    caseId: made.caseId, number: made.caseNumber, stage: found.stage, outcome: found.outcome,
    refundIds: refunds.map((refund) => refund.id), next, replayed: made.replayed,
    ...(notCovered ? { notCovered } : {}), ...(warning ? { warning } : {}),
  }
}
