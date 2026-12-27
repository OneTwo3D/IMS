/**
 * THE ANSWERS TO "PAID 45.00, REQUESTED 48.00", on the return case. The caller has checked `sales.refund`.
 *
 * PAID_THIS     the shop refund is the payment of that case refund: corrected to what was paid where it differs, linked and recorded once.
 * REST_FOLLOWS  the same, and a second request for the difference (only when less was paid).
 * ONLY_THIS     less was paid than the case's refund is recorded as paid with: the record was wrong. Linked, nothing booked; the
 *               person is told to correct the credit note by the difference.
 * REST_PAID     the shop refund is the rest of one that ONLY_THIS left unpaid: the case's refund already covers it. Nothing is booked
 *               and the parked row is closed for good.
 * SEPARATE      the shop refund is imported as its own refund by the ordinary route; the case's refund keeps waiting.
 *
 * Each closes the parked row too, and each can be repeated without effect.
 */
import { randomUUID } from 'node:crypto'

import type { db as appDb } from '@/lib/db'
import { businessDateYmd as businessDay } from '@/lib/business-date'
import { logActivityInTransaction } from '@/lib/activity-log'
import { withLedgerCheck } from '@/lib/domain/accounting/hand-post-instruction'
import { REFUND_ACCOUNTING_LOCK_KEY } from '@/lib/db/advisory-locks'
import { currencyMinorUnits, toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { ReturnCaseError } from '@/lib/domain/returns/errors'
import { requestOwedCaseRest, type RestIntent } from '@/lib/domain/returns/case-shop-payment-rest'
import { restageReturnCase } from '@/lib/domain/returns/stage'
import { readReturnCasesEnabled } from '@/lib/domain/returns/switch'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import { readPostedInvoiceTaxCodes } from '@/lib/domain/sales/posted-invoice-tax-codes'
import { netForPaidGross } from '@/lib/domain/sales/refund-paid-gross'
import { settledOutsideImsNote, SETTLED_OUTSIDE_IMS_NOTE_PREFIX } from '@/lib/domain/sales/refund-cn-parity'
import { isExternalRefundIdUniqueConflict } from '@/lib/domain/sales/refund-idempotency'
import { REFUND_PAYMENT_SETTLED, REFUND_PAYMENT_WAITING } from '@/lib/domain/sales/refund-payment-hold'
import { activeRefundParkWhere } from '@/lib/domain/sales/refund-park-recovery'
import {
  finishSettledRefund, prepareRefundSettlement, queueSettledRefundAccounting, recordRefundSettlementTx, SettlementRefused, SETTLEMENT_TX_OPTIONS,
} from '@/lib/domain/sales/refund-settlement'
import { CASE_PARK_MARK, SHOP_REFUND_LINKED_EVENT, SHOP_REFUND_REST_EVENT, SHOP_REFUND_REST_PAID_EVENT, STORE_CREDIT_PARK_MARK, readCaseShopState, shopRefundDay } from '@/lib/domain/sales/shop-refund-case-link'
import { closeShopRefundTask, readRefundGrossForeign } from '@/lib/domain/sales/shop-refund-tasks'

export type ShopPaymentAnswer = 'PAID_THIS' | 'REST_FOLLOWS' | 'ONLY_THIS' | 'REST_PAID' | 'SEPARATE'

export type AnswerShopPaymentInput = {
  caseId: string
  parkId: string
  /** The case's refund the answer is about; not needed for SEPARATE. */
  refundId?: string | null
  answer: ShopPaymentAnswer
  actorId: string | null
}

export type AnswerShopPaymentResult = { alreadyAnswered: boolean; warning?: string }

export type AnswerShopPaymentDeps = {
  queue?: (refundId: string) => Promise<string | undefined>
  /** For tests: runs once "a separate refund" has claimed the parked row; a throw here leaves the claim, as a crash would. */
  claimed?: () => Promise<void>
  /** For tests: stands in for the import of the separate refund. */
  importSeparate?: (orderNumber: number, payload: unknown) => Promise<{ outcome: string; error?: string }>
}

function refuse(message: string): never {
  throw new ReturnCaseError('payment_refused', message)
}

const ELSEWHERE = 'This WooCommerce refund has been recorded as something else in the meantime. Nothing was changed.'
const GONE = 'This WooCommerce refund is no longer waiting for an answer. Nothing was changed.'

function parkedRefund(payload: unknown): { amount: Decimal; dateCreated: unknown } | null {
  const stated = (payload as { amount?: unknown } | null)?.amount
  if (typeof stated !== 'string' && typeof stated !== 'number') return null
  if (String(stated).trim() === '') return null
  const amount = toDecimal(String(stated).trim()).abs()
  return amount.isFinite() && amount.gt(0) ? { amount, dateCreated: (payload as { date_created?: unknown }).date_created } : null
}

export async function answerCaseShopPayment(client: typeof appDb, input: AnswerShopPaymentInput, deps: AnswerShopPaymentDeps = {}): Promise<AnswerShopPaymentResult> {
  if (!(await readReturnCasesEnabled(client))) throw new ReturnCaseError('switched_off', 'return cases are switched off')
  const found = await client.returnCase.findUnique({ where: { id: input.caseId }, select: { orderId: true, number: true } })
  if (!found) throw new ReturnCaseError('case_not_found', 'return case not found')
  const orderId = found.orderId
  const parkWhere = { id: input.parkId, entityType: 'SalesOrder', entityId: orderId }
  const park = await client.shoppingSyncLog.findFirst({ where: parkWhere, select: { externalId: true, payload: true, status: true, errorMessage: true } })
  const wcRefundId = Number(park?.externalId)
  if (!park || !Number.isSafeInteger(wcRefundId) || wcRefundId <= 0) refuse(GONE)

  const closePark = () => client.shoppingSyncLog.updateMany({
    where: { ...activeRefundParkWhere(), externalId: String(wcRefundId), entityId: orderId },
    data: { status: 'SYNCED', syncedAt: new Date(), errorMessage: null },
  })

  // Answered before (a repeat, a redelivery, the parked row): finish what may be left, change nothing else.
  // soft-delete exception (identity check): a shop refund already recorded is never recorded again.
  const repeated = async (): Promise<AnswerShopPaymentResult | null> => {
    const held = await client.salesOrderRefund.findFirst({ where: { externalRefundId: wcRefundId }, select: { id: true, orderId: true, returnCaseId: true } })
    if (!held) return null
    const same = held.orderId === orderId && (input.answer === 'SEPARATE' ? held.returnCaseId === null : held.id === input.refundId)
    if (!same) refuse(ELSEWHERE)
    // A separate refund is recorded by the import, which leaves the parked row: closed here, also after a stop in between.
    if (input.answer === 'SEPARATE') await closePark()
    const accounting = await finishSettledRefund(client, held.id)
    const rest = input.answer === 'REST_FOLLOWS' ? await requestOwedCaseRest(client, input.caseId, wcRefundId) : undefined
    const warning = [accounting, rest].filter(Boolean).join(' ')
    return { alreadyAnswered: true, ...(warning ? { warning } : {}) }
  }
  if (input.answer === 'REST_PAID') return recordRestPaid(client, input, { orderId, wcRefundId, number: found.number })
  const before = await repeated()
  if (before) return before
  const marked = (row: { status: string; errorMessage: string | null }) => row.status === 'QUARANTINED' && row.errorMessage?.includes(CASE_PARK_MARK) === true
  if (!marked(park)) refuse(GONE)

  if (input.answer === 'SEPARATE') {
    const link = await client.shoppingOrderLink.findFirst({ where: { orderId, connector: 'woocommerce' }, select: { externalOrderId: true } })
    if (!link) refuse('This order is no longer linked to a WooCommerce order.')
    // The import runs in transactions of its own: the row is claimed first, so that "the rest" cannot close it meanwhile.
    const claim = await claimForSeparate(client, parkWhere, wcRefundId)
    if (!claim) {
      const answered = await repeated()
      if (answered) return answered
      refuse(GONE)
    }
    await deps.claimed?.()
    let recorded = false
    try {
      const { syncWcRefund } = await import('@/lib/connectors/woocommerce/sync/refund-sync')
      const run = deps.importSeparate ?? ((orderNumber, payload) => syncWcRefund(orderNumber, payload as never, { db: client, separateFromCase: true }))
      const result = await run(Number(link.externalOrderId), park.payload)
      if (result.outcome === 'applied' || result.outcome === 'already-applied') {
        recorded = true
        await closePark()
        return { alreadyAnswered: result.outcome === 'already-applied' }
      }
      refuse(result.error ?? 'The WooCommerce refund could not be recorded. See Sync > Exceptions.')
    } finally {
      if (!recorded) await releaseClaim(client, parkWhere, wcRefundId, claim)
    }
  }

  if (!input.refundId) refuse('Choose the refund this payment was for.')
  const refundId = input.refundId
  if (park.errorMessage?.includes(STORE_CREDIT_PARK_MARK)) refuse('This WooCommerce refund is store credit, not money, so it cannot pay this refund.')
  const paid = parkedRefund(park.payload)
  if (!paid) refuse('The parked WooCommerce refund has no usable amount. Retry it under Sync > Exceptions first.')
  const prepared = await prepareRefundSettlement()

  let unfinished: boolean
  let correction: string | undefined
  try {
    unfinished = await client.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${REFUND_ACCOUNTING_LOCK_KEY})`
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`wc_refund:${wcRefundId}`}))`
      await lockSalesOrder(tx, orderId)
      const fresh = await tx.shoppingSyncLog.findFirst({ where: parkWhere, select: { status: true, errorMessage: true } })
      // soft-delete exception (identity check): as above, under the locks.
      const taken = await tx.salesOrderRefund.findFirst({ where: { externalRefundId: wcRefundId }, select: { id: true } })
      if (taken || !fresh || !marked(fresh)) throw new SettlementRefused(GONE)
      const refund = await tx.salesOrderRefund.findFirst({
        where: { id: refundId, returnCaseId: input.caseId, orderId, deletedAt: null, externalRefundId: null, storeCreditRefund: false },
        select: {
          paymentState: true, paidGrossForeign: true, refundedAt: true, totalForeign: true, totalBase: true,
          order: { select: { currency: true, accountingInvoiceId: true } },
          lines: { orderBy: { id: 'asc' }, select: { salesOrderLineId: true, productId: true, description: true, lineKind: true, returnCaseLineId: true, totalForeign: true, totalBase: true, discountTaxRateId: true } },
        },
      })
      const waiting = refund?.paymentState === REFUND_PAYMENT_WAITING
      if (!refund || !(waiting || refund.paymentState === REFUND_PAYMENT_SETTLED)) throw new SettlementRefused('That refund request is no longer waiting for this payment. Nothing was changed.')
      const digits = currencyMinorUnits(refund.order.currency)
      const postedCodes = await readPostedInvoiceTaxCodes(tx as never, orderId, refund.order.accountingInvoiceId)
      const asked = refund.paidGrossForeign != null ? toDecimal(refund.paidGrossForeign) : await readRefundGrossForeign(tx, refundId, postedCodes)
      if (!asked) throw new SettlementRefused('The amount including VAT cannot be worked out for this refund.')
      const amount = paid.amount.toDecimalPlaces(digits)
      const equal = amount.equals(asked)
      const overstated = input.answer === 'ONLY_THIS'
      // Only a refund recorded as paid IN THE SHOP (still expecting its shop refund, as the page reads it): one paid from the bank
      // was paid whatever the shop says it paid. Read under the order lock.
      if (overstated && !(!waiting && amount.lt(asked) && (await readCaseShopState(tx, orderId))?.paidInShop.some((entry) => entry.refundId === refundId))) {
        throw new SettlementRefused('This answer is for a refund recorded as paid in the shop with more than the shop paid.')
      }
      if (!waiting && !equal && !overstated) throw new SettlementRefused(`This refund is already recorded as paid with ${asked.toFixed(digits)} including VAT. Nothing was changed.`)
      correction = overstated
        ? withLedgerCheck(`The refund is recorded as paid with ${asked.toFixed(digits)} ${refund.order.currency} and only ${amount.toFixed(digits)} was paid: nothing was booked again. Correct the credit note and the payment in the accounting system by ${asked.sub(amount).toFixed(digits)} ${refund.order.currency}.`)
        : undefined
      if (input.answer === 'REST_FOLLOWS' && !(waiting && amount.lt(asked))) throw new SettlementRefused('A rest follows only when less was paid than was requested.')

      const linked = await tx.salesOrderRefund.updateMany({ where: { id: refundId, externalRefundId: null, deletedAt: null }, data: { externalRefundId: wcRefundId } })
      if (linked.count === 0) throw new SettlementRefused(GONE)
      await closeShopRefundTask(tx, refundId, input.actorId)
      await tx.shoppingSyncLog.updateMany({
        where: { ...activeRefundParkWhere(), externalId: String(wcRefundId), entityId: orderId },
        data: { status: 'SYNCED', syncedAt: new Date(), errorMessage: null },
      })
      // What a "only this was paid" leaves unpaid is kept, so that the rest is not credited again if it is paid later.
      const shortGross = overstated ? { shortGross: asked.sub(amount).toFixed(digits) } : {}
      await restageReturnCase(tx, input.caseId, { code: SHOP_REFUND_LINKED_EVENT, now: new Date(), actorId: input.actorId, data: { refundId, externalRefundId: wcRefundId, ...shortGross } })

      let queue = false
      if (waiting) {
        const paidNet = equal ? toDecimal(refund.totalForeign) : netForPaidGross(refund.totalForeign, asked, amount)
        if (input.answer === 'REST_FOLLOWS') {
          const intent: RestIntent = { wcRefundId, fromRefundId: refundId, actorId: input.actorId, ...restLines(refund, paidNet) }
          await restageReturnCase(tx, input.caseId, { code: SHOP_REFUND_REST_EVENT, now: new Date(), actorId: input.actorId, data: intent as never })
        }
        const settled = await recordRefundSettlementTx(tx, {
          refundId, how: 'WOOCOMMERCE', paidNetForeign: paidNet.toNumber(), day: shopRefundDay(paid.dateCreated, businessDay(refund.refundedAt)),
          entered: { paidGross: amount, actorId: input.actorId },
        }, prepared)
        if (!settled.ok) throw new SettlementRefused(settled.error)
        queue = settled.unfinished
      }
      await logActivityInTransaction(tx, {
        userId: input.actorId,
        entityType: 'SALES_ORDER',
        entityId: orderId,
        tag: 'sync',
        action: 'wc_refund_confirmed_settles_ims_refund',
        level: correction ? 'WARNING' : 'INFO',
        description: `WooCommerce refund ${wcRefundId} (${amount.toFixed(digits)} ${refund.order.currency}) was confirmed by a person on return case ${found.number} as the payment of its refund of ${asked.toFixed(digits)}.`
          + (input.answer === 'REST_FOLLOWS' ? ` A second request is made for the remaining ${asked.sub(amount).toFixed(digits)}.` : '')
          + (waiting ? ' No second credit note was raised.' : ' Nothing was booked again.')
          + (correction ? ` ${correction}` : ''),
        metadata: { shoppingSyncLogId: input.parkId, externalRefundId: wcRefundId, imsRefundId: refundId, returnCaseId: input.caseId },
      })
      return queue
    }, SETTLEMENT_TX_OPTIONS)
  } catch (error) {
    if (!(error instanceof SettlementRefused) && !isExternalRefundIdUniqueConflict(error)) throw error
    // A parallel answer may have done exactly this.
    const after = await repeated()
    if (after) return after
    refuse(error instanceof SettlementRefused ? error.message : ELSEWHERE)
  }

  const accounting = unfinished ? await (deps.queue ?? queueSettledRefundAccounting)(refundId) : undefined
  const rest = input.answer === 'REST_FOLLOWS' ? await requestOwedCaseRest(client, input.caseId, wcRefundId) : undefined
  const warning = [accounting, rest, correction].filter(Boolean).join(' ')
  return { alreadyAnswered: false, ...(warning ? { warning } : {}) }
}

/**
 * "A SEPARATE REFUND" CLAIMS THE PARKED ROW while its import runs: a mark in the row's own text, written and read under the shop refund's
 * lock. The row stays quarantined, so a redelivery leaves it alone, and "the rest" refuses it. A claim a crash left behind does not stop
 * another "separate refund" (the writer records a shop refund once), which also drops claims older than any import runs.
 */
const CLAIM = / \[being recorded as a separate refund ([0-9a-f-]+) (\d+)\]/g
const CLAIM_ABANDONED_MS = 10 * 60_000

type ParkWhere = { id: string; entityType: string; entityId: string }

async function claimForSeparate(client: typeof appDb, parkWhere: ParkWhere, wcRefundId: number): Promise<string | null> {
  const claim = ` [being recorded as a separate refund ${randomUUID()} ${Date.now()}]`
  return client.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`wc_refund:${wcRefundId}`}))`
    const row = await tx.shoppingSyncLog.findFirst({ where: parkWhere, select: { status: true, errorMessage: true } })
    if (row?.status !== 'QUARANTINED' || !row.errorMessage?.includes(CASE_PARK_MARK)) return null
    const running = row.errorMessage.replace(CLAIM, (mark, _id, at: string) => (Date.now() - Number(at) > CLAIM_ABANDONED_MS ? '' : mark))
    await tx.shoppingSyncLog.updateMany({ where: parkWhere, data: { errorMessage: running + claim } })
    return claim
  })
}

/** The import failed: this claim is given back, and only this one. */
async function releaseClaim(client: typeof appDb, parkWhere: ParkWhere, wcRefundId: number, claim: string): Promise<void> {
  await client.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`wc_refund:${wcRefundId}`}))`
    const row = await tx.shoppingSyncLog.findFirst({ where: parkWhere, select: { errorMessage: true } })
    if (row?.errorMessage?.includes(claim)) await tx.shoppingSyncLog.updateMany({ where: parkWhere, data: { errorMessage: row.errorMessage.replace(claim, '') } })
  })
}

/** A person says the parked shop refund is the rest "only this was paid" left unpaid. Under the refund writer's locks; books nothing. */
async function recordRestPaid(
  client: typeof appDb, input: AnswerShopPaymentInput, at: { orderId: string; wcRefundId: number; number: string },
): Promise<AnswerShopPaymentResult> {
  const { orderId, wcRefundId } = at
  const by = (input.actorId ? (await client.user.findUnique({ where: { id: input.actorId }, select: { name: true } }))?.name : null) ?? 'a person'
  return client.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${REFUND_ACCOUNTING_LOCK_KEY})`
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`wc_refund:${wcRefundId}`}))`
    await lockSalesOrder(tx, orderId)
    const park = await tx.shoppingSyncLog.findFirst({ where: { id: input.parkId, entityType: 'SalesOrder', entityId: orderId }, select: { status: true, errorMessage: true, payload: true } })
    if (park?.status === 'SYNCED' && park.errorMessage?.startsWith(SETTLED_OUTSIDE_IMS_NOTE_PREFIX)) return { alreadyAnswered: true }
    // soft-delete exception (identity check): a shop refund already recorded is something else by now.
    const taken = await tx.salesOrderRefund.findFirst({ where: { externalRefundId: wcRefundId }, select: { id: true } })
    if (taken || park?.status !== 'QUARANTINED' || !park.errorMessage?.includes(CASE_PARK_MARK) || park.errorMessage.includes(STORE_CREDIT_PARK_MARK)) throw new ReturnCaseError('payment_refused', GONE)
    if (park.errorMessage.search(CLAIM) !== -1) {
      throw new ReturnCaseError('payment_refused', 'This WooCommerce refund is being recorded as a separate refund. If that did not finish, answer "This is a separate refund" again.')
    }
    const paid = parkedRefund(park.payload)
    const short = (await readCaseShopState(tx, orderId))?.short.find((entry) => entry.caseId === input.caseId)
    if (!paid || !short || paid.amount.gt(short.gross)) throw new ReturnCaseError('payment_refused', 'This is more than what this case recorded as unpaid. Nothing was changed.')
    const { currency } = await tx.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { currency: true } })
    const gross = paid.amount.toFixed(currencyMinorUnits(currency))
    await tx.shoppingSyncLog.updateMany({
      where: { ...activeRefundParkWhere(), externalId: String(wcRefundId), entityId: orderId },
      data: { status: 'SYNCED', syncedAt: new Date(), errorMessage: settledOutsideImsNote({ by, reason: `the rest of the refund of return case ${at.number}`, hold: park.errorMessage }) },
    })
    await restageReturnCase(tx, input.caseId, { code: SHOP_REFUND_REST_PAID_EVENT, now: new Date(), actorId: input.actorId, data: { externalRefundId: wcRefundId, gross } })
    await logActivityInTransaction(tx, {
      userId: input.actorId,
      entityType: 'SALES_ORDER',
      entityId: orderId,
      tag: 'sync',
      action: 'wc_refund_confirmed_rest_of_ims_refund',
      level: 'INFO',
      description: `WooCommerce refund ${wcRefundId} (${gross} ${currency}) was confirmed by a person on return case ${at.number} as the rest of its refund. Nothing was booked.`,
      metadata: { shoppingSyncLogId: input.parkId, externalRefundId: wcRefundId, returnCaseId: input.caseId },
    })
    return { alreadyAnswered: false }
  }, SETTLEMENT_TX_OPTIONS)
}

/** The difference, spread over what the refund was made of (the order discount is inside those figures), the rounding on the largest. */
function restLines(
  refund: { totalForeign: unknown; totalBase: unknown; lines: ReadonlyArray<{ salesOrderLineId: string | null; productId: string | null; description: string; lineKind: string | null; returnCaseLineId: string | null; totalForeign: unknown; totalBase: unknown; discountTaxRateId: string | null }> },
  paidNet: Decimal,
): Pick<RestIntent, 'lines' | 'discount'> {
  const restForeign = toDecimal(refund.totalForeign as never).sub(paidNet).toDecimalPlaces(4)
  const restBase = toDecimal(refund.totalBase as never).mul(restForeign).div(toDecimal(refund.totalForeign as never)).toDecimalPlaces(4)
  const part = (value: unknown, rest: Decimal, total: unknown) => toDecimal(value as never).mul(rest).div(toDecimal(total as never)).toDecimalPlaces(4)
  // The order discount goes with the items in the same share: the rest then reverses sales and discount as the whole refund would.
  const discount = refund.lines.filter((line) => line.lineKind === 'discount').map((line) => ({
    taxRateId: line.discountTaxRateId,
    foreign: part(line.totalForeign, restForeign, refund.totalForeign).neg().toNumber(),
    base: part(line.totalBase, restBase, refund.totalBase).neg().toNumber(),
  })).filter((line) => line.foreign > 0)
  const lines = refund.lines.filter((line) => line.lineKind !== 'discount' && toDecimal(line.totalForeign as never).gt(0)).map((line) => ({
    salesOrderLineId: line.salesOrderLineId,
    productId: line.productId,
    description: line.description,
    shipping: line.lineKind === 'shipping',
    caseLineId: line.returnCaseLineId,
    totalForeign: part(line.totalForeign, restForeign, refund.totalForeign),
    totalBase: part(line.totalBase, restBase, refund.totalBase),
  }))
  // The rounding rest goes on the largest row, so that the rows less the discount are exactly what is still owed.
  const largest = lines.reduce((best, line) => (line.totalForeign.gt(best.totalForeign) ? line : best), lines[0]!)
  const sum = (values: readonly Decimal[]) => values.reduce((total, value) => total.add(value), toDecimal(0))
  largest.totalForeign = largest.totalForeign.add(restForeign.add(sum(discount.map((line) => toDecimal(line.foreign)))).sub(sum(lines.map((line) => line.totalForeign))))
  largest.totalBase = largest.totalBase.add(restBase.add(sum(discount.map((line) => toDecimal(line.base)))).sub(sum(lines.map((line) => line.totalBase))))
  return { lines: lines.map((line) => ({ ...line, totalForeign: line.totalForeign.toNumber(), totalBase: line.totalBase.toNumber() })).filter((line) => line.totalForeign > 0), discount }
}
