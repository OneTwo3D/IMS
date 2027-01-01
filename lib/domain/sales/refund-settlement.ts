import type { db as appDb } from '@/lib/db'
import { readOrderStoreCredit, splitRefund } from '@/lib/domain/sales/refund-money-split'
import { getAccountingSettings, type AccountingSettings } from '@/lib/accounting'
import { businessDateYmd } from '@/lib/business-date'
import { REFUND_ACCOUNTING_LOCK_KEY } from '@/lib/db/advisory-locks'
import { INTERNAL_ACTION_BYPASS } from '@/lib/internal-action-bypass'
import { addMoney, currencyMinorUnits, toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { calculateCoverageByLine } from '@/lib/products/fulfillment-coverage'
import { lineFulfillmentRequirements } from '@/lib/products/fulfillment-requirement-snapshot'
import { loadFulfillmentProductGraph } from '@/lib/products/kit-fulfillment'
import { mintRequiredDocumentNumber } from '@/lib/domain/numbering/mint'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import { refundLimits } from '@/lib/domain/sales/refund-limits'
import { netRoundingShortfall } from '@/lib/domain/sales/refund-remaining'
import { REFUND_PAYMENT_SETTLED, REFUND_PAYMENT_WAITING } from '@/lib/domain/sales/refund-payment-hold'
import {
  REFUND_ORDER_STAMP_SELECT, REFUND_SETTLEMENT_ROUTES, heldUnearnedReversalKey, markRefundSettledTx, orderStampsToRestore, parseRefundHeldEntries, refundHeldEntries,
  type RefundSettlementRoute,
} from '@/lib/domain/sales/refund-held-entries'
import { parseRefundAccountingRetrySyncs, refundAccountingSyncsJson, type RefundAccountingSyncRequest } from '@/lib/domain/sales/refund-service'
import { openUnearnedBalance } from '@/lib/domain/sales/refund-unearned-hold'
import { getSalesOrderReference } from '@/lib/sales-order-display'
import { restageReturnCase, restageReturnCasesOfOrder } from '@/lib/domain/returns/stage'
import { readPostedInvoiceTaxCodes } from '@/lib/domain/sales/posted-invoice-tax-codes'
import { readOpenShopQuestions } from '@/lib/domain/sales/shop-refund-question'
import { closeShopRefundTask, readRefundGrossForeign, reviseShopRefundTask, refreshShopRefundSplits } from '@/lib/domain/sales/shop-refund-tasks'

export type SettleRefundResult =
  | {
    ok: true
    /** TRUE when the refund was already settled: nothing was changed. */
    alreadySettled: boolean
    /** Set when the payment is recorded but the entries are not all queued yet: the refund then needs "Retry Accounting", as any refund does. */
    accountingError?: string
  }
  | { ok: false; error: string }

/** Written on the refund in the same commit that records the payment, and cleared by the hand-off that follows: what a crash in between leaves behind. */
export const REFUND_SETTLED_NOT_QUEUED_WARNING = 'The payment of this refund is recorded, but its credit note and entries are not queued yet. Use "Retry Accounting".'

/** A refusal that takes back what the transaction has written: returned instead of thrown, a half-made correction would be committed. */
export class SettlementRefused extends Error {}

const round = (value: Decimal, places: number) => value.toDecimalPlaces(places, 4)

export type RefundSettlementEntered = {
  /** What a person entered when paying by hand: the bank or payment reference (order data, erased with the order) and who entered it. */
  reference?: string | null
  actorId?: string | null
  /** What was paid INCLUDING VAT, where a person or the shop stated it. Absent: what the refund's own lines come to. */
  paidGross?: number | Decimal | null
  /**
   * For a payment recorded by hand on a shop order: BANK closes the "Refund in WooCommerce" task here (no shop refund will follow),
   * SHOP (the default) keeps it, so that the shop refund is matched to this refund when it arrives.
   */
  paidIn?: 'BANK' | 'SHOP'
}

export type RefundSettlementInput = { refundId: string; how: RefundSettlementRoute; paidNetForeign: number; day: string; entered?: RefundSettlementEntered }

export type RecordedSettlement =
  /** `unfinished`: recorded, and the entries are still to be queued. */
  | { ok: true; alreadySettled: boolean; unfinished: boolean }
  | { ok: false; error: string }

/** What a settlement needs that is read outside its transaction. */
export async function prepareRefundSettlement() {
  const settings = await getAccountingSettings()
  const { getNumberingFormats } = await import('@/app/actions/company')
  return { settings, numbering: await getNumberingFormats({ internalBypassToken: INTERNAL_ACTION_BYPASS }) }
}

/**
 * THE MONEY OF A WAITING REFUND HAS BEEN PAID BACK. Records it (once) and queues the two held entries together, the credit note and DR Unearned
 * Revenue / CR Sales, dated on `day`. The credit note gets its number here.
 *
 * `paidNetForeign` is what was paid back, in the order's currency and WITHOUT VAT, the basis of the refund's own `totalForeign`. A figure that differs
 * from it corrects the refund's money before anything is posted (the cancelled units stay as they are). `day` is the day of payment (YYYY-MM-DD).
 * A second or parallel call changes nothing, and finishes the queueing an earlier one did not get to. No person's permission is checked here.
 */
export async function settleRefund(
  refundId: string,
  how: RefundSettlementRoute,
  paidNetForeign: number,
  day: string,
  client: typeof appDb | null = null,
  entered: RefundSettlementEntered = {},
): Promise<SettleRefundResult> {
  const invalid = refusalOfSettlementInput({ refundId, how, paidNetForeign, day })
  if (invalid) return { ok: false, error: invalid }

  const db = client ?? (await import('@/lib/db')).db
  const prepared = await prepareRefundSettlement()

  const recorded = await db.$transaction(
    (tx) => recordRefundSettlementTx(tx, { refundId, how, paidNetForeign, day, entered }, prepared),
    SETTLEMENT_TX_OPTIONS,
  ).catch((error: unknown) => {
    if (error instanceof SettlementRefused) return { ok: false as const, error: error.message }
    throw error
  })

  if (!recorded.ok) return recorded
  const done = { ok: true as const, alreadySettled: recorded.alreadySettled }
  if (!recorded.unfinished) return done
  const accountingError = await queueSettledRefundAccounting(refundId)
  return accountingError ? { ...done, accountingError } : done
}

export const SETTLEMENT_TX_OPTIONS = { maxWait: 30_000, timeout: 60_000 } as const

function refusalOfSettlementInput({ how, paidNetForeign, day }: RefundSettlementInput): string | null {
  if (!REFUND_SETTLEMENT_ROUTES.includes(how)) return 'Unknown payment route'
  if (!Number.isFinite(paidNetForeign) || paidNetForeign <= 0) return 'The amount paid must be more than 0'
  const at = new Date(`${day}T12:00:00.000Z`)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== day) return 'The day of payment must be a date (YYYY-MM-DD)'
  if (day > businessDateYmd(new Date())) return 'The day of payment cannot be in the future'
  return null
}

/**
 * The record of a payment, inside the caller's transaction: what a link of a shop refund commits together with it. It takes the settlement's
 * own locks (the accounting key, then the order); a caller that already holds them takes them again at no cost. A refusal is returned, or
 * thrown as `SettlementRefused` where rows were already written. When the result says `unfinished`, the caller queues the entries after
 * its commit (`queueSettledRefundAccounting`); what stops between the two is found by the warning written here.
 */
export async function recordRefundSettlementTx(
  tx: Parameters<Parameters<typeof appDb.$transaction>[0]>[0],
  input: RefundSettlementInput,
  { settings, numbering }: Awaited<ReturnType<typeof prepareRefundSettlement>>,
): Promise<RecordedSettlement> {
  const invalid = refusalOfSettlementInput(input)
  if (invalid) return { ok: false, error: invalid }
  const { refundId, how, paidNetForeign, day, entered = {} } = input
  const at = new Date(`${day}T12:00:00.000Z`)
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${REFUND_ACCOUNTING_LOCK_KEY})`
  const owner = await tx.salesOrderRefund.findUnique({ where: { id: refundId }, select: { orderId: true } })
  if (!owner) return { ok: false, error: 'Refund not found' }
  await lockSalesOrder(tx, owner.orderId)
  const refund = await tx.salesOrderRefund.findUnique({
    where: { id: refundId },
    select: {
      id: true, orderId: true, deletedAt: true, paymentState: true, heldEntries: true, totalForeign: true, totalBase: true, refundedAt: true,
      accountingRetryRequired: true, accountingWarning: true, returnCaseId: true, schemeTreatedAt: true, unearnedReversedAmount: true, unearnedReversalParkedAmount: true,
      lines: { select: { id: true, qty: true, unitPriceForeign: true, unitPriceBase: true, totalForeign: true, totalBase: true, chargedTaxForeign: true } },
    },
  })
  if (!refund) return { ok: false, error: 'Refund not found' }
  if (refund.paymentState === REFUND_PAYMENT_SETTLED) {
    // Stopped between recording the payment and queueing its entries: the repeated call finishes the job.
    return { ok: true, alreadySettled: true, unfinished: refund.accountingRetryRequired && refund.accountingWarning === REFUND_SETTLED_NOT_QUEUED_WARNING }
  }
  if (refund.deletedAt) return { ok: false, error: 'This refund has been deleted' }
  if (refund.paymentState !== REFUND_PAYMENT_WAITING) return { ok: false, error: 'This refund is not waiting for a payment' }
  if (day < businessDateYmd(refund.refundedAt)) return { ok: false, error: 'The day of payment cannot be before the day the refund was requested' }
  // AN ORDER PAID PARTLY WITH STORE CREDIT: a refund of it pays no more money than is left of what was paid for the order, the rest is credit.
  // A stated figure above that is refused, the shop's too: its callers park or refuse such a shop refund before they get here.
  const credit = await readOrderStoreCredit(tx, refund.orderId, refundId)
  const split = credit && credit.credit.gt(0) ? credit : null
  const overMoney = split !== null && entered.paidGross != null && toDecimal(entered.paidGross).gt(split.moneyLeft)
  if (split && overMoney) {
    const next = how === 'BY_HAND' ? 'Leave the amount empty if the money part was paid and the rest given as store credit.' : 'Nothing was recorded; check the WooCommerce refund and the store credit given in the shop.'
    return { ok: false, error: `Part of this order was paid with store credit, so no more than ${split.moneyLeft.toFixed(2)} ${split.currency} can be paid back in money for this refund. ${next}` }
  }
  const moneyPart = (whole: Decimal) => (split ? splitRefund(split, whole)?.money ?? whole : whole)
  // A shop refund that waits for an answer may BE this money: recording it here too would book it twice.
  if (how === 'BY_HAND' && refund.returnCaseId) {
    const asked = async () => readRefundGrossForeign(tx, refundId, await readPostedInvoiceTaxCodes(tx as never, refund.orderId,
      (await tx.salesOrder.findUniqueOrThrow({ where: { id: refund.orderId }, select: { accountingInvoiceId: true } })).accountingInvoiceId))
    const whole = entered.paidGross == null && Math.abs(paidNetForeign - toDecimal(refund.totalForeign).toNumber()) < 0.005 ? await asked() : null
    const recording = entered.paidGross != null ? toDecimal(entered.paidGross) : whole === null ? null : moneyPart(whole)
    const refusal = await openShopQuestionRefusal(tx, refund.orderId, entered.paidIn, recording)
    if (refusal) return { ok: false, error: refusal }
  }
  // What could be sent at the request (the allocated stock) is finished first: one outstanding hand-off at a time.
  if (refund.accountingRetryRequired) return { ok: false, error: 'This refund\'s stock entry is still to be queued. Use "Retry Accounting", then record the payment.' }
  const held = parseRefundHeldEntries(refund.heldEntries)
  if (!held) return { ok: false, error: 'The entries this refund holds cannot be read' }

  let syncs: RefundAccountingSyncRequest[] = parseRefundAccountingRetrySyncs(held.unearned as never)
  let asked = held.asked
  let unearnedReversedAmount: number | null = null
  const askedForeign = toDecimal(refund.totalForeign)
  const paid = round(toDecimal(paidNetForeign), 4)
  if (paid.minus(askedForeign).abs().gte('0.005')) {
    const corrected = await correctWaitingRefundAmount(tx, { refund, held: syncs, paid, settings, day })
    if (!corrected.ok) throw new SettlementRefused(corrected.error)
    syncs = corrected.syncs
    unearnedReversedAmount = corrected.unearnedReversedAmount
    asked = { totalForeign: refund.totalForeign.toString(), totalBase: refund.totalBase.toString() }
  }
  syncs = syncs.map((sync) => ({ ...sync, payload: { ...sync.payload, date: day } }))

  const order = await tx.salesOrder.findUniqueOrThrow({ where: { id: refund.orderId }, select: { accountingInvoiceId: true } })
  const postedCodes = await readPostedInvoiceTaxCodes(tx as never, refund.orderId, order.accountingInvoiceId)
  // What was paid, VAT included: as stated, else what the lines (as corrected) come to.
  const linesGross = entered.paidGross != null ? null : await readRefundGrossForeign(tx, refundId, postedCodes)
  const paidGross = entered.paidGross != null ? toDecimal(entered.paidGross) : linesGross === null ? null : moneyPart(linesGross)

  const creditNoteNumber = await mintRequiredDocumentNumber(tx, 'credit_note', { fallbackPrefix: numbering.cn_prefix })
  await markRefundSettledTx(tx, {
    refundId,
    how,
    at,
    data: {
      creditNoteNumber,
      paidGrossForeign: paidGross,
      heldEntries: refundHeldEntries({ unearned: syncs, stampsBefore: held.stampsBefore, asked }),
      ...(unearnedReversedAmount !== null ? { unearnedReversedAmount } : {}),
      // From here this refund owes its accounting like any other: durable first, queued next, retried if that fails.
      accountingRetryRequired: true,
      accountingRetrySyncs: refundAccountingSyncsJson(syncs),
      accountingWarning: REFUND_SETTLED_NOT_QUEUED_WARNING,
      ...(entered.reference?.trim() ? { settlementReference: await referenceToKeep(tx, refund.orderId, entered.reference) } : {}),
    },
  })
  if (how === 'BY_HAND') {
    if (entered.paidIn === 'BANK') await closeShopRefundTask(tx, refundId, entered.actorId ?? null)
    // The task's figure is the whole refund: with store credit and no stated amount it is read from the lines, and its money part said apart.
    else await reviseShopRefundTask(tx, { refundId, postedCodes, paidByHandOn: day, paidGross: split && entered.paidGross == null ? null : paidGross })
  }
  if (refund.returnCaseId) {
    await restageReturnCase(tx, refund.returnCaseId, { code: 'refund_paid', now: new Date(), actorId: entered.actorId ?? null, data: { refundId, how, day, amountForeign: paid.toNumber() } })
  }
  // Its money is now known to be paid: what the order's other open shop tasks ask for in money follows.
  await refreshShopRefundSplits(tx, refund.orderId)
  // A payment of less than was asked leaves money over: another case of the order that closed for want of it opens again.
  await restageReturnCasesOfOrder(tx, refund.orderId, { code: 'order_refunded', now: new Date(), actorId: entered.actorId ?? null, data: { refundId } }, { onlyIfChanged: true })
  return { ok: true, alreadySettled: false, unfinished: true }
}

/**
 * The present retry: it checks the VAT against the tax table as it is now, queues both entries in one transaction and discharges the
 * obligation. Returns why it did not, or undefined.
 */
export async function queueSettledRefundAccounting(refundId: string): Promise<string | undefined> {
  // Every route that records a payment comes here after its commit, so the customer's refund e-mail is asked for here too (once per refund; never throws).
  const { queueStorefrontRefundEmailIfEligible } = await import('@/lib/storefront-customer-email')
  await queueStorefrontRefundEmailIfEligible(refundId)
  const { retryRefundAccounting } = await import('@/app/actions/sales')
  const queued = await retryRefundAccounting(refundId, { internalBypassToken: INTERNAL_ACTION_BYPASS })
  return queued.success || queued.skipped ? undefined : queued.error
}

/** A payment that stopped before its entries were queued, finished: nothing where nothing is owed. */
export async function finishSettledRefund(client: Pick<typeof appDb, 'salesOrderRefund'>, refundId: string): Promise<string | undefined> {
  const owed = await client.salesOrderRefund.findFirst({
    where: { id: refundId, deletedAt: null, accountingRetryRequired: true, accountingWarning: REFUND_SETTLED_NOT_QUEUED_WARNING },
    select: { id: true },
  })
  return owed ? queueSettledRefundAccounting(refundId) : undefined
}

/**
 * Why a payment typed by hand cannot be recorded while the shop's refunds wait for an answer on a case, or null. Paid in the shop with exactly
 * the parked amount is that very refund and is allowed; paid from the bank waits for the answer whatever the amount. Runs under the order lock.
 */
async function openShopQuestionRefusal(
  tx: Parameters<Parameters<typeof appDb.$transaction>[0]>[0],
  orderId: string,
  paidIn: 'BANK' | 'SHOP' | undefined,
  recording: Decimal | null,
): Promise<string | null> {
  const questions = (await readOpenShopQuestions(tx, [orderId], { includeRetrying: true })).filter((question) => !question.storeCredit)
  if (questions.length === 0) return null
  const { currency } = await tx.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { currency: true } })
  const digits = currencyMinorUnits(currency)
  const money = (value: string) => toDecimal(value).abs().toFixed(digits)
  const other = questions.find((question) => paidIn === 'BANK' || question.amount === null || recording === null
    || !toDecimal(question.amount).abs().toDecimalPlaces(digits).equals(recording.toDecimalPlaces(digits)))
  if (!other) return null
  return `WooCommerce refund ${other.wcRefundId}${other.amount === null ? '' : ` of ${money(other.amount)}`} waits for an answer on a return case of this order. Answer it on that case first.`
}

async function referenceToKeep(tx: Parameters<Parameters<typeof appDb.$transaction>[0]>[0], orderId: string, reference: string): Promise<string | null> {
  const order = await tx.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { erasedAt: true } })
  return order.erasedAt ? null : reference.trim().slice(0, 200)
}

type WaitingRefundMoney = {
  id: string
  orderId: string
  totalForeign: Decimal
  totalBase: Decimal
  schemeTreatedAt: Date | null
  unearnedReversedAmount: Decimal | null
  unearnedReversalParkedAmount: Decimal | null
  lines: Array<{ id: string; qty: Decimal; unitPriceForeign: Decimal; unitPriceBase: Decimal; totalForeign: Decimal; totalBase: Decimal; chargedTaxForeign: Decimal | null }>
}

/**
 * A DIFFERENT AMOUNT WAS PAID. Nothing of this refund's money is in the accounts yet, so it is corrected where it stands: every line in proportion,
 * the unearned revenue worked out again by the refund service's rule (goods still to ship: as much as is paid; nothing left: all that is open),
 * and the order's refund state with it. Runs under the order lock.
 */
async function correctWaitingRefundAmount(
  tx: Parameters<Parameters<typeof appDb.$transaction>[0]>[0],
  input: { refund: WaitingRefundMoney; held: RefundAccountingSyncRequest[]; paid: Decimal; settings: AccountingSettings; day: string },
): Promise<{ ok: true; syncs: RefundAccountingSyncRequest[]; unearnedReversedAmount: number | null } | { ok: false; error: string }> {
  const { refund, paid, settings } = input
  if (refund.schemeTreatedAt) return { ok: false, error: `This refund is under the EU one-stop-shop scheme, whose VAT was fixed for the amount asked. A different amount cannot be recorded on it: withdraw the request on the return case and request the amount that was paid. Type ${paid.toFixed(4)} as the amount without VAT.` }
  const askedForeign = toDecimal(refund.totalForeign)
  if (askedForeign.lte(0) || refund.lines.length === 0) return { ok: false, error: 'This refund has no amount to correct' }
  const factor = paid.div(askedForeign)
  const newTotalBase = round(toDecimal(refund.totalBase).mul(factor), 4)

  const order = await tx.salesOrder.findUniqueOrThrow({
    where: { id: refund.orderId },
    select: {
      id: true, orderNumber: true, externalOrderNumber: true, totalBase: true, taxBase: true, storeCreditForeign: true, storeCreditAssessment: true, fxRateToBase: true, refundStatus: true, unearnedRevenueAmount: true,
      accountingInvoiceId: true, shippingForeign: true, lines: { select: { id: true, totalForeign: true, taxForeign: true } },
      // As the writer's ceiling (netRoundingShortfall).
      currency: true, totalForeign: true, taxForeign: true, discountAmount: true, discountTaxSplit: true, taxRatePercent: true, pricesIncludeVat: true, shoppingLinks: { select: { connector: true, handLinked: true } },
      ...REFUND_ORDER_STAMP_SELECT,
    },
  })
  const others = await tx.salesOrderRefund.findMany({
    where: { orderId: refund.orderId, id: { not: refund.id }, deletedAt: null },
    orderBy: { createdAt: 'desc' },
    select: { totalBase: true, totalsBasis: true, heldEntries: true },
  })
  const limits = refundLimits({ ...order, netShortfallForeign: netRoundingShortfall(order) }, others)
  if (limits.wouldExceed(newTotalBase.toNumber())) return { ok: false, error: 'The amount paid would take the refunds past the order total' }
  const isFull = limits.wouldBeFull(newTotalBase.toNumber())
  if (factor.gt(1) && await paysMoreThanATarget(tx, refund, order, factor)) {
    return { ok: false, error: 'The amount paid is more than is left to refund on one of the lines or on shipping. Refund the difference separately.' }
  }

  // Lines in proportion, so the VAT mix stays what it was; the rounding remainder goes on the largest line.
  const largest = [...refund.lines].sort((a, b) => toDecimal(b.totalForeign).abs().comparedTo(toDecimal(a.totalForeign).abs()))[0]!
  const scaled = refund.lines.map((line) => ({ line, foreign: round(toDecimal(line.totalForeign).mul(factor), 4), base: round(toDecimal(line.totalBase).mul(factor), 4) }))
  const restForeign = paid.minus(scaled.reduce((sum, row) => addMoney(sum, row.foreign), toDecimal(0)))
  const restBase = newTotalBase.minus(scaled.reduce((sum, row) => addMoney(sum, row.base), toDecimal(0)))
  for (const row of scaled) {
    const foreign = row.line.id === largest.id ? row.foreign.plus(restForeign) : row.foreign
    const base = row.line.id === largest.id ? row.base.plus(restBase) : row.base
    const qty = toDecimal(row.line.qty)
    await tx.salesOrderRefundLine.update({
      where: { id: row.line.id },
      data: {
        totalForeign: foreign,
        totalBase: base,
        unitPriceForeign: qty.gt(0) ? round(foreign.div(qty), 6) : round(toDecimal(row.line.unitPriceForeign).mul(factor), 6),
        unitPriceBase: qty.gt(0) ? round(base.div(qty), 6) : round(toDecimal(row.line.unitPriceBase).mul(factor), 6),
        ...(row.line.chargedTaxForeign != null ? { chargedTaxForeign: round(toDecimal(row.line.chargedTaxForeign).mul(factor), 4) } : {}),
      },
    })
  }
  await tx.salesOrderRefund.update({ where: { id: refund.id }, data: { totalForeign: paid, totalBase: newTotalBase } })

  const current = input.held[0]
  const heldAmount = current ? unearnedDebit(current) : toDecimal(0)
  let send = toDecimal(0)
  if (refund.unearnedReversalParkedAmount != null) {
    // The revenue entry is parked until another journal is confirmed, and that confirmation waits for this payment: the parked figure is re-sized
    // here (nothing was sent), and the release caps it at what is open then.
    const parked = !isFull && await anythingStillToShip(tx, order.id)
      ? toDecimal(refund.unearnedReversalParkedAmount).plus(newTotalBase.minus(toDecimal(refund.totalBase)))
      : toDecimal(order.unearnedRevenueAmount ?? 0)
    await tx.salesOrderRefund.update({ where: { id: refund.id }, data: { unearnedReversalParkedAmount: round(parked.lt(0) ? toDecimal(0) : parked, 2) } })
  } else if (toDecimal(order.unearnedRevenueAmount ?? 0).gt(0)) {
    const balance = await openUnearnedBalance(tx, order.id, refund.id, settings)
    if (balance.kind !== 'ok') return { ok: false, error: `How much unearned revenue the amount paid takes cannot be worked out: ${balance.reason}` }
    const open = toDecimal(balance.open)
    const wanted = !isFull && await anythingStillToShip(tx, order.id)
      ? heldAmount.plus(newTotalBase.minus(toDecimal(refund.totalBase)))
      : open
    send = round(wanted.gt(open) ? open : wanted.lt(0) ? toDecimal(0) : wanted, 2)
  }

  // The order's refund state follows the amount.
  if (isFull && order.refundStatus !== 'FULL') await tx.salesOrder.update({ where: { id: order.id }, data: { refundStatus: 'FULL' } })
  if (!isFull && order.refundStatus === 'FULL') {
    // A full refund cleared the order's marks; put back what a waiting refund of this order saw before it. Without them the order reads as
    // deferred with the mark cleared: no batch defers it again or releases the rest, which would stay in Unearned Revenue.
    const own = await tx.salesOrderRefund.findUniqueOrThrow({ where: { id: refund.id }, select: { heldEntries: true } })
    const marks = [own, ...others].flatMap((row) => parseRefundHeldEntries(row.heldEntries)?.stampsBefore ?? [])
    await tx.salesOrder.update({ where: { id: order.id }, data: { refundStatus: 'PARTIAL', ...orderStampsToRestore(order, marks) } })
  }

  let syncs: RefundAccountingSyncRequest[] = []
  if (send.gt(0)) {
    const amount = send.toNumber()
    const orderRef = getSalesOrderReference(order)
    const template: RefundAccountingSyncRequest = current ?? {
      type: 'UNEARNED_REV_REVERSAL',
      referenceType: 'SalesOrderRefund',
      referenceId: refund.id,
      idempotencyKey: heldUnearnedReversalKey(refund.id),
      chartConnector: settings.connector,
      payload: {
        reference: `Unearned reversal: ${orderRef}`,
        narration: `Unearned revenue reversal - refund on order ${orderRef}`,
        lines: [
          { accountCode: settings.unearnedRevenueAccount, description: `Unearned revenue reversal: ${orderRef}`, debit: 0 },
          { accountCode: settings.salesAccount, description: `Unearned revenue reversal: ${orderRef}`, credit: 0 },
        ],
      },
    }
    const lines = (template.payload.lines as Array<{ debit?: number; credit?: number }>).map((line) => (
      line.debit !== undefined ? { ...line, debit: amount } : { ...line, credit: amount }
    ))
    syncs = [{ ...template, payload: { ...template.payload, lines } }]
  }
  await reviseShopRefundTask(tx, { refundId: refund.id, postedCodes: await readPostedInvoiceTaxCodes(tx as never, order.id, order.accountingInvoiceId) })
  return { ok: true, syncs, unearnedReversedAmount: refund.unearnedReversedAmount != null || send.gt(0) ? send.toNumber() : null }
}

/** Would paying `factor` times what was asked give back more of an order line, or of the shipping, than the order sold? */
async function paysMoreThanATarget(
  tx: Parameters<Parameters<typeof appDb.$transaction>[0]>[0],
  refund: WaitingRefundMoney,
  order: { shippingForeign: Decimal | null; lines: Array<{ id: string; totalForeign: Decimal }> },
  factor: Decimal,
): Promise<boolean> {
  const rows = await tx.salesOrderRefundLine.findMany({
    where: { refund: { orderId: refund.orderId, deletedAt: null } },
    select: { refundId: true, salesOrderLineId: true, lineKind: true, totalForeign: true },
  })
  const taken = new Map<string, Decimal>()
  const mine = new Set<string>()
  for (const row of rows) {
    const target = row.lineKind === 'shipping' ? 'shipping' : row.lineKind === 'discount' ? null : row.salesOrderLineId
    if (!target) continue
    const own = row.refundId === refund.id
    if (own) mine.add(target)
    taken.set(target, addMoney(taken.get(target) ?? 0, own ? toDecimal(row.totalForeign).mul(factor) : row.totalForeign))
  }
  const sold = new Map<string, Decimal>([['shipping', toDecimal(order.shippingForeign ?? 0)], ...order.lines.map((line) => [line.id, toDecimal(line.totalForeign)] as [string, Decimal])])
  return [...mine].some((target) => taken.get(target)!.gt((sold.get(target) ?? toDecimal(0)).plus('0.005')))
}

function unearnedDebit(sync: RefundAccountingSyncRequest): Decimal {
  const lines = Array.isArray(sync.payload.lines) ? sync.payload.lines as Array<{ debit?: number }> : []
  return lines.reduce((sum, line) => addMoney(sum, line.debit ?? 0), toDecimal(0))
}

/**
 * Whether a unit of the order that ships is still neither shipped nor refunded, or shipped and not yet journaled. An order with nothing that ships counts as open until the
 * nightly batch has recorded its release (`releaseOnly`): that takes the deferred rest once, so a later difference would stay deferred.
 */
async function anythingStillToShip(tx: Parameters<Parameters<typeof appDb.$transaction>[0]>[0], orderId: string): Promise<boolean> {
  const order = await tx.salesOrder.findUniqueOrThrow({
    where: { id: orderId },
    select: {
      lines: { select: { id: true, productId: true, qty: true, fulfillmentRequirements: true } },
      shipments: { where: { status: 'SHIPPED' }, select: { releaseOnly: true, shipmentJournalDate: true, lines: { select: { lineId: true, productId: true, qty: true } } } },
      refunds: { where: { deletedAt: null }, select: { lines: { select: { salesOrderLineId: true, qty: true } } } },
    },
  })
  const graph = await loadFulfillmentProductGraph(tx, order.lines.flatMap((line) => (line.productId ? [line.productId] : [])))
  const shippable = order.lines.filter((line) => !!line.productId && graph.get(line.productId)?.type !== 'NON_INVENTORY')
  // Goods that left and whose revenue the nightly batch has not recorded yet are still to be released: taking the open rest
  // now would recognise them a day early.
  if (order.shipments.some((shipment) => !shipment.releaseOnly && shipment.shipmentJournalDate === null)) return true
  if (shippable.length === 0) return (await tx.shipment.count({ where: { orderId, status: 'SHIPPED', releaseOnly: true } })) === 0
  const requirements = new Map(shippable.map((line) => [line.id, lineFulfillmentRequirements({ ...line, productId: line.productId!, qty: Number(line.qty) } as never, graph)
    .map((requirement) => ({ productId: requirement.productId, factor: requirement.factor.toNumber() }))]))
  const shipped = calculateCoverageByLine(requirements, order.shipments.flatMap((shipment) => shipment.lines.map((line) => ({ lineId: line.lineId, productId: line.productId, qty: Number(line.qty) }))))
  const refunded = new Map<string, number>()
  for (const refund of order.refunds) {
    for (const line of refund.lines) {
      if (line.salesOrderLineId) refunded.set(line.salesOrderLineId, (refunded.get(line.salesOrderLineId) ?? 0) + Number(line.qty))
    }
  }
  return shippable.some((line) => Number(line.qty) - Math.min(Number(line.qty), shipped.get(line.id) ?? 0) - (refunded.get(line.id) ?? 0) > 0.0000001)
}
