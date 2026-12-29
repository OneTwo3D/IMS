/**
 * A REFUND OF A RETURN CASE MADE INSIDE THE CALLER'S TRANSACTION, with the webshop's own parts in it: `beforeRefund` (revoke what the
 * units gave, say how much of the refund is store credit) and `issueStoreCredit`. A refusal of either, or of the refund writer, throws,
 * and the caller's transaction undoes everything. The refund writer's own "transactions" are savepoints of that one.
 *
 * STORE CREDIT AND MONEY ARE TWO REFUNDS. The credit half carries the units, is paid at once and is made here. The money half is the
 * existing "rest" of a case (case-shop-payment-rest.ts): recorded on the case in this transaction and requested right after the commit,
 * because the refund writer takes no further refund of an order until the one before has been handed to accounting. A stop in between
 * leaves it owed, the case open, and the refund cron to make it.
 */
import { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import { REFUND_ACCOUNTING_LOCK_KEY } from '@/lib/db/advisory-locks'
import { INTERNAL_ACTION_BYPASS } from '@/lib/internal-action-bypass'
import { currencyMinorUnits, toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import {
  buildCaseRequest, CHANGED_SINCE_SHOWN, confirmOnRecord, findRequest, fingerprintOf, proposalVersion, proposeCaseRefund, shopRefundsThis,
  type CaseRefundProposal, type RequestCaseRefundInput, type RequestCaseRefundResult,
} from '@/lib/domain/returns/case-refund'
import { restLines } from '@/lib/domain/returns/case-shop-payment'
import { requestOwedCaseRest, type RestIntent } from '@/lib/domain/returns/case-shop-payment-rest'
import { ReturnCaseError } from '@/lib/domain/returns/errors'
import { REST_OWED_EVENT } from '@/lib/domain/returns/owed-rest'
import { personWithdrewRefund, SHOP_MAKES_REFUND, SHOP_REFUND_WITHDRAWN } from '@/lib/domain/returns/shop-steps'
import { overpaidWithVat, readProposalGross } from '@/lib/domain/returns/proposal-gross'
import { restageReturnCase } from '@/lib/domain/returns/stage'
import { readReturnCasesEnabled } from '@/lib/domain/returns/switch'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import { readOrderStoreCredit, splitRefund } from '@/lib/domain/sales/refund-money-split'
import { netForPaidGross } from '@/lib/domain/sales/refund-paid-gross'
import { createSalesOrderRefund, STORE_CREDIT_SHOP_ORDER_REFUSAL, type CreateSalesOrderRefundResult } from '@/lib/domain/sales/refund-service'
import { readRefundWriterInputs } from '@/lib/domain/sales/refund-writer-inputs'
import { SHOP_REFUND_CONNECTOR } from '@/lib/domain/sales/shop-refund-tasks'

type Tx = Prisma.TransactionClient

/**
 * THE SHOP'S STEPS run inside the refund's transaction and MAY RUN MORE THAN ONCE (the transaction is tried again after a clash): they must
 * write only through `tx`, and send or call nothing outside the database.
 */
export type CaseRefundStep = (
  tx: Tx,
  refund: {
    caseId: string
    caseNumber: string
    orderId: string
    key: string
    currency: string
    /** The whole refund, VAT included, in the order currency. */
    grossForeign: string
    /** The order's confirmed store credit, order currency; "0" where it has none. */
    orderStoreCreditForeign: string
    /**
     * How this refund divides when money goes back first, up to the money paid for the order, and then store credit. The two add up to
     * `grossForeign`. To give back as this says, name `storeCreditShareForeign` as `storeCreditGrossForeign`.
     */
    moneyShareForeign: string
    storeCreditShareForeign: string
    lines: ReadonlyArray<{ salesOrderLineId: string | null; qty: number; amountForeign: number }>
  },
) => Promise<{ refuse?: string; storeCreditGrossForeign?: string } | void>

export type StoreCreditStep = (
  tx: Tx,
  credit: { refundId: string; orderId: string; currency: string; grossForeign: string },
) => Promise<{ refuse?: string } | void>

export const STEPS_TX_OPTIONS = { maxWait: 30_000, timeout: 60_000 } as const

function refuse(message: string): never {
  throw new ReturnCaseError('refund_refused', message)
}

const shopRefused = (reason: string): never => refuse(`The shop refused: ${reason.trim().replace(/\.+$/, '')}. Nothing was changed.`)

const round4 = (value: number): number => Math.round(value * 10_000) / 10_000

/** What the refund writer is handed, read before the transaction: each of these reads has its own connection. */
export async function readStepInputs() {
  const writer = await readRefundWriterInputs(INTERNAL_ACTION_BYPASS)
  const { accountingSettings } = writer
  if (!accountingSettings) refuse('The accounting settings could not be read. Nothing was changed: try again.')
  return { ...writer, accountingSettings }
}
export type StepInputs = Awaited<ReturnType<typeof readStepInputs>>

/**
 * The proposal cut in two: what the store credit of `credit` (VAT included) pays, and the rest. Both halves have the proposal's rows in its
 * proportion, the order discount included; the credit half keeps every unit.
 */
async function splitForStoreCredit(tx: Tx, proposal: CaseRefundProposal, ofLines: string, credit: Decimal, reverseChargeSalesTaxType: string | null | undefined, scheme: { euVatScheme: boolean }) {
  const paidNet = netForPaidGross(proposal.totalForeign, toDecimal(ofLines), credit)
  const rest = restLines({
    totalForeign: proposal.totalForeign,
    totalBase: proposal.totalBase,
    lines: [
      ...proposal.rows.map((row, from) => ({
        from, salesOrderLineId: row.salesOrderLineId, productId: row.productId, description: row.description, lineKind: row.kind === 'shipping' ? 'shipping' : 'sale',
        returnCaseLineId: row.caseLineId, totalForeign: row.amountForeign, totalBase: row.amountBase, discountTaxRateId: null,
      })),
      ...proposal.discountParts.map((part) => ({
        salesOrderLineId: null, productId: null, description: 'Order discount', lineKind: 'discount', returnCaseLineId: null,
        totalForeign: -part.foreign, totalBase: -part.base, discountTaxRateId: part.entry?.taxRateId ?? null,
      })),
    ],
  }, paidNet)
  const restRows = rest.lines as Array<RestIntent['lines'][number] & { from: number }>
  const rows = proposal.rows.map((row, index) => {
    const other = restRows.find((line) => line.from === index)
    return other ? { ...row, amountForeign: round4(row.amountForeign - other.totalForeign), amountBase: round4(row.amountBase - other.totalBase) } : row
  })
  const discountParts = proposal.discountParts.map((part) => {
    const other = rest.discount?.find((entry) => entry.taxRateId === (part.entry?.taxRateId ?? null))
    return other ? { ...part, foreign: round4(part.foreign - other.foreign), base: round4(part.base - other.base) } : part
  })
  const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)
  const credited: CaseRefundProposal = {
    ...proposal, rows, discountParts, discountMoved: true,
    totalForeign: round4(sum(rows.map((row) => row.amountForeign)) - sum(discountParts.map((part) => part.foreign))),
    totalBase: round4(sum(rows.map((row) => row.amountBase)) - sum(discountParts.map((part) => part.base))),
  }
  const digits = currencyMinorUnits(proposal.currency)
  const comesTo = await readProposalGross(tx, credited, reverseChargeSalesTaxType, scheme)
  if (comesTo !== credit.toFixed(digits) || rows.some((row) => row.amountForeign < 0 || row.amountBase < 0)) {
    refuse(`Store credit of ${credit.toFixed(digits)} ${proposal.currency} cannot be split exactly from this refund. Give all of it, or none, as store credit.`)
  }
  return { credited, rest: { lines: restRows.map(({ from: _from, ...line }) => line), discount: rest.discount } }
}

/** One case refund (the whole proposal, or its store credit half) in the caller's transaction. The caller holds the advisory key and the order lock. */
export async function makeCaseRefundInTx(tx: Tx, input: {
  caseId: string
  caseNumber: string
  orderId: string
  key: string
  fingerprint: string
  actorId: string | null
  proposal: CaseRefundProposal
  payBeforeGoods?: { reason: string } | null
  now: Date
  writer: StepInputs
  beforeRefund?: CaseRefundStep
  issueStoreCredit?: StoreCreditStep
}): Promise<{ result: Extract<CreateSalesOrderRefundResult, { success: true }>; restRef: string | null }> {
  const { proposal, writer } = input
  const reverseCharge = writer.accountingSettings.reverseChargeSalesTaxType
  const digits = currencyMinorUnits(proposal.currency)
  const scheme = { euVatScheme: writer.euVatSchemeSnapshot === true }
  let credit: Decimal | null = null
  let gross: string | null = null
  // The figure of the lines themselves, which is what store credit is cut from: a refund that takes the last of the order comes to less, and it
  // is the money half, made last, that takes that up. Read before the shop's step, so a change made during it shows as a split that does not fit.
  let ofLines: string | null = null
  if (input.beforeRefund) {
    gross = await readProposalGross(tx, proposal, reverseCharge, scheme)
    if (gross === null) refuse('The amount including VAT cannot be worked out for this refund. Nothing was changed.')
    ofLines = await readProposalGross(tx, proposal, reverseCharge, { ...scheme, takeUpRest: false })
    if (ofLines === null) refuse('The amount including VAT cannot be worked out for this refund. Nothing was changed.')
    const storeCredit = await readOrderStoreCredit(tx, input.orderId)
    const split = splitRefund(storeCredit, gross)
    const answer = await input.beforeRefund(tx, {
      orderStoreCreditForeign: (storeCredit?.credit ?? toDecimal(0)).toFixed(digits),
      moneyShareForeign: split ? split.money.toFixed(digits) : toDecimal(gross).toFixed(digits),
      storeCreditShareForeign: (split?.storeCredit ?? toDecimal(0)).toFixed(digits),
      caseId: input.caseId, caseNumber: input.caseNumber, orderId: input.orderId, key: input.key, currency: proposal.currency,
      grossForeign: gross,
      lines: proposal.rows.map((row) => ({ salesOrderLineId: row.salesOrderLineId, qty: row.qty || row.paidForQty, amountForeign: row.amountForeign })),
    })
    if (answer?.refuse) shopRefused(answer.refuse)
    if (answer?.storeCreditGrossForeign !== undefined) {
      const named = answer.storeCreditGrossForeign.trim()
      if (!/^\d+(\.\d+)?$/.test(named) || toDecimal(named).decimalPlaces() > digits) refuse(`The store credit ${named} is not an amount in ${proposal.currency}. Nothing was changed.`)
      if (toDecimal(named).gt(gross)) refuse(`The store credit is more than the refund comes to (${gross} ${proposal.currency}). Nothing was changed.`)
      if (toDecimal(named).gt(0)) credit = toDecimal(named)
    }
  }

  let booked = proposal
  let rest: Pick<RestIntent, 'lines' | 'discount' | 'grossForeign'> | null = null
  if (credit) {
    if (!input.issueStoreCredit) throw new ReturnCaseError('invalid_input', 'store credit was named and no step gives it')
    if (await tx.shoppingOrderLink.count({ where: { orderId: input.orderId, connector: SHOP_REFUND_CONNECTOR } }) > 0) refuse(STORE_CREDIT_SHOP_ORDER_REFUSAL)
    if (credit.lt(gross!)) {
      ({ credited: booked, rest } = await splitForStoreCredit(tx, proposal, ofLines!, credit, reverseCharge, scheme))
      rest.grossForeign = toDecimal(gross!).sub(credit).toFixed(digits)
    }
  }

  let restRef: string | null = null
  const { lines, request } = buildCaseRequest(booked, {
    caseId: input.caseId, key: input.key, fingerprint: input.fingerprint, actorId: input.actorId, payBeforeGoods: input.payBeforeGoods, now: input.now,
    // Before the case is restaged for the credit half, so it never stands closed while money is still owed.
    beforeStage: async (inner, refundId) => {
      if (!rest) return
      restRef = `credit:${refundId}`
      const intent: RestIntent = { ref: restRef, fromRefundId: refundId, actorId: input.actorId, ...rest }
      await restageReturnCase(inner, input.caseId, { code: REST_OWED_EVENT, now: input.now, actorId: input.actorId, data: intent as unknown as Prisma.InputJsonValue })
    },
  })
  const result = await createSalesOrderRefund(tx, {
    orderId: input.orderId,
    lines,
    reason: `Return case ${input.caseNumber}`,
    creditNotePrefix: writer.creditNotePrefix,
    accountingSettings: writer.accountingSettings,
    activeAccountingConnector: writer.accountingSettings.connector ?? undefined,
    creditNotePostingEnabled: writer.creditNotePostingEnabled,
    ...(writer.euVatSchemeSnapshot ? { euVatSchemeSnapshot: true } : {}),
    // Store credit is paid with the refund; money waits to be paid; units cancelled for 0 have nothing to wait for.
    ...(credit ? { paidByStoreCredit: true } : { waitForPayment: booked.totalBase > 0 }),
    enforcePerTargetBalances: true,
    returnCaseRequest: request,
  })
  // Thrown, never returned: the writer can fail after writing, and only a throw takes it back.
  if (!result.success) refuse(result.error)
  if (credit) {
    const answer = await input.issueStoreCredit!(tx, { refundId: result.createdRefund.id, orderId: input.orderId, currency: proposal.currency, grossForeign: credit.toFixed(digits) })
    if (answer?.refuse) shopRefused(answer.refuse)
  }
  return { result, restRef }
}

/**
 * What follows the commit: the refund's ordinary follow-ups, then the money half where store credit paid only part. The refund is committed,
 * so nothing here fails it: what does not finish is said, and is finished by the retry sweep and the refund cron.
 */
export async function finishCaseRefundAfterCommit(input: {
  caseId: string
  caseNumber: string
  orderId: string
  writer: StepInputs
  result: Extract<CreateSalesOrderRefundResult, { success: true }> | null
}): Promise<string | undefined> {
  const warnings: string[] = []
  try {
    if (input.result) {
      const { runRefundFollowUps } = await import('@/app/actions/sales')
      const done = await runRefundFollowUps(INTERNAL_ACTION_BYPASS, {
        orderId: input.orderId, reason: `Return case ${input.caseNumber}`, refundResult: input.result,
        accountingSettings: input.writer.accountingSettings, creditNotePostingEnabled: input.writer.creditNotePostingEnabled,
      })
      const problem = done.success ? done.warning : done.error
      if (problem) warnings.push(problem)
    }
    const owed = await requestOwedCaseRest(db, input.caseId)
    if (owed) warnings.push(owed)
  } catch (error) {
    console.error(`[case-refund] follow-ups of return case ${input.caseId} did not finish`, error)
    warnings.push('The refund is recorded, and something after it did not finish. IMS tries again by itself; check the order.')
  }
  return warnings.length > 0 ? warnings.join(' ') : undefined
}

/**
 * A fault of the database, in the words of a person: the webshop shows this message, and Prisma's own names files and columns. A refusal
 * and anything a shop step throws pass as they are.
 */
export function inPlainWords(error: unknown): unknown {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError || error instanceof Prisma.PrismaClientUnknownRequestError || error instanceof Prisma.PrismaClientValidationError)) return error
  console.error('[return-cases] the refund transaction failed', error)
  return new ReturnCaseError('refund_refused', 'Something went wrong in IMS. Nothing was changed: try again.')
}

/** `requestCaseRefund` with the webshop's steps: one transaction from the case to the refund. */
export async function requestCaseRefundWithSteps(input: RequestCaseRefundInput, now: Date): Promise<RequestCaseRefundResult> {
  const located = await db.returnCase.findUnique({ where: { id: input.caseId }, select: { orderId: true, number: true } })
  if (!located) throw new ReturnCaseError('case_not_found', 'return case not found')
  const writer = await readStepInputs()
  const made = await db.$transaction(async (tx) => {
    // The advisory key first, then the order lock: the refund writer's own order.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${REFUND_ACCOUNTING_LOCK_KEY})`
    await lockSalesOrder(tx, located.orderId)
    const repeat = await findRequest(tx, input)
    if (repeat) return { repeat }
    // The shop's steps are what `beforeRefund` does: without it they are not done.
    if (!input.beforeRefund && await shopRefundsThis(tx, input.caseId)) refuse(SHOP_MAKES_REFUND)
    // What a person withdrew is not made again with the shop's steps: they have run for it already.
    if (input.beforeRefund && personWithdrewRefund(await tx.returnCaseEvent.findMany({ where: { caseId: input.caseId, code: 'refund_withdrawn' }, select: { code: true, data: true } }))) {
      refuse(SHOP_REFUND_WITHDRAWN)
    }
    for (const id of await confirmOnRecord(tx, located.orderId, input.caseId)) await restageReturnCase(tx, id, { code: 'stop_confirmed', now, data: { automatic: true } })
    const proposal = await proposeCaseRefund(tx, input.caseId, input)
    const rc = writer.accountingSettings.reverseChargeSalesTaxType
    const scheme = { euVatScheme: writer.euVatSchemeSnapshot === true }
    const unfit = proposal.warning ?? await overpaidWithVat(tx, proposal, rc, scheme)
    if (unfit) refuse(unfit)
    if (input.expected !== undefined && input.expected !== proposalVersion({ ...proposal, grossForeign: await readProposalGross(tx, proposal, rc, scheme) })) refuse(CHANGED_SINCE_SHOWN)
    return makeCaseRefundInTx(tx, {
      caseId: input.caseId, caseNumber: located.number, orderId: located.orderId, key: input.idempotencyKey, fingerprint: fingerprintOf(input),
      actorId: input.actorId, proposal, payBeforeGoods: input.payBeforeGoods, now, writer, beforeRefund: input.beforeRefund, issueStoreCredit: input.issueStoreCredit,
    })
  }, STEPS_TX_OPTIONS).catch((error: unknown) => { throw inPlainWords(error) })
  const after = { caseId: input.caseId, caseNumber: located.number, orderId: located.orderId, writer }
  if ('repeat' in made) {
    const warning = await finishCaseRefundAfterCommit({ ...after, result: null })
    return { ...made.repeat!, ...(warning ? { warning } : {}) }
  }
  const warning = await finishCaseRefundAfterCommit({ ...after, result: made.result })
  return { refundId: made.result.createdRefund.id, replayed: false, ...(warning ? { warning } : {}) }
}
