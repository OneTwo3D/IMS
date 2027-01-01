/**
 * A WOOCOMMERCE REFUND FINDS THE REFUND A RETURN CASE ASKED FOR.
 *
 * Only for an order with a refund of a return case that the shop is expected to pay (or paid in the shop and not yet linked), and only with
 * `return_cases_enabled` on. Every other shop refund goes the way it always did (shop-refund-tasks.ts).
 *
 * IMS links by itself when nothing else could be meant: exactly one refund of the order waits for its payment, no other open refund of the
 * order is for this amount, and the currency and the amount including VAT are equal. Linking and recording the payment are ONE commit; the
 * accounting entries are queued after it and a repeat (redelivery, sweep, cron) finishes what stopped in between. Anything else parks the shop
 * refund for a person, who answers on the return case or on the parked row; one answer closes both.
 *
 * Locks, in the refund writer's order: the accounting key, the per-shop-refund key, the order. Everything is read again under them.
 */
import { isShopRefundSettledOutside } from '@/lib/domain/sales/refund-settled-outside'
import { logActivityInTransaction } from '@/lib/activity-log'
import { businessDateYmd } from '@/lib/business-date'
import type { db as appDb } from '@/lib/db'
import { REFUND_ACCOUNTING_LOCK_KEY } from '@/lib/db/advisory-locks'
import { currencyMinorUnits, toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import { REST_OWED_EVENT } from '@/lib/domain/returns/owed-rest'
import { restageReturnCase } from '@/lib/domain/returns/stage'
import { lockSalesOrder } from '@/lib/domain/sales/allocation-service'
import { readPostedInvoiceTaxCodes } from '@/lib/domain/sales/posted-invoice-tax-codes'
import { isExternalRefundIdUniqueConflict } from '@/lib/domain/sales/refund-idempotency'
import { readOrderStoreCredit, splitRefund } from '@/lib/domain/sales/refund-money-split'
import { REFUND_PAYMENT_SETTLED, REFUND_PAYMENT_WAITING } from '@/lib/domain/sales/refund-payment-hold'
import { activeRefundParkWhere } from '@/lib/domain/sales/refund-park-recovery'
import { CASE_PARK_MARK, STORE_CREDIT_PARK_MARK } from '@/lib/domain/sales/shop-refund-question'
import {
  prepareRefundSettlement, queueSettledRefundAccounting, recordRefundSettlementTx, SettlementRefused, SETTLEMENT_TX_OPTIONS,
} from '@/lib/domain/sales/refund-settlement'
import { closeShopRefundTask, findOpenShopRefunds, readRefundGrossForeign, refreshShopRefundSplits, shopRefundExpected, type OpenShopRefund } from '@/lib/domain/sales/shop-refund-tasks'

type Client = typeof appDb
type Tx = Parameters<Parameters<Client['$transaction']>[0]>[0]

export { CASE_PARK_MARK, STORE_CREDIT_PARK_MARK }
/** Timeline codes. */
export const SHOP_REFUND_LINKED_EVENT = 'shop_refund_linked'
export const SHOP_REFUND_REST_EVENT = REST_OWED_EVENT
/** A shop refund a person said was the rest of one already recorded ("only this was paid", and the rest came later): nothing booked. */
export const SHOP_REFUND_REST_PAID_EVENT = 'shop_refund_rest_paid'

export type CaseShopRefund = {
  refundId: string
  caseId: string
  caseNumber: string
  /** Waiting for its payment; else recorded as paid in the shop, and only to be linked. */
  waiting: boolean
  /** Including VAT, order currency; null when it cannot be worked out. */
  gross: Decimal | null
  /** What of `gross` a shop refund pays in money: less where the order was paid partly with store credit. */
  due: Decimal | null
  /** On an order with counted store credit, the most money this refund may pay; else null. */
  moneyCap: Decimal | null
  creditNoteNumber: string | null
  /** The day it was requested, YYYY-MM-DD. */
  requestedDay: string
}

export type CaseShopState = {
  orderId: string
  orderNumber: string
  currency: string
  /** Refunds of the order's return cases that wait for their payment. */
  waiting: CaseShopRefund[]
  /** Refunds of the order's return cases recorded as paid in the shop, whose shop refund has not arrived. */
  paidInShop: CaseShopRefund[]
  /** Refunds of the order's cases recorded as paid from the bank: no shop refund is expected for them. */
  paidFromBank: CaseShopRefund[]
  /** Open "Refund in WooCommerce" tasks of refunds that belong to no case. */
  other: OpenShopRefund[]
  /** Refunds of the order's cases that a shop refund has already been linked to. */
  linked: Array<{ externalRefundId: number; due: Decimal | null; caseId: string; caseNumber: string }>
  /** What "only this was paid" left unpaid of a case's refunds and no shop refund has been said to be since, VAT included. */
  short: Array<{ caseId: string; caseNumber: string; gross: Decimal }>
}

export type CaseShopDecision =
  | { kind: 'link' | 'link-only'; refund: CaseShopRefund }
  | { kind: 'park'; message: string }
  /** No return case is concerned: the shop refund goes the way it always did. */
  | { kind: 'not-case' }

type StateClient = Pick<Tx, 'salesOrder' | 'salesOrderRefund' | 'returnCase' | 'wmsOperatorTask' | 'taxRate' | 'accountingSyncLog' | 'returnCaseEvent' | 'payment'>

export async function readCaseShopState(client: StateClient, orderId: string): Promise<CaseShopState | null> {
  const refunds = await client.salesOrderRefund.findMany({
    where: { orderId, returnCaseId: { not: null }, deletedAt: null },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, returnCaseId: true, paymentState: true, externalRefundId: true, storeCreditRefund: true, paidGrossForeign: true, creditNoteNumber: true, refundedAt: true },
  })
  if (refunds.length === 0) return null
  const order = await client.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { currency: true, orderNumber: true, externalOrderNumber: true, accountingInvoiceId: true } })
  const open = await findOpenShopRefunds(client, orderId)
  const openIds = new Set(open.map((task) => task.refundId))
  const numbers = new Map((await client.returnCase.findMany({ where: { orderId }, select: { id: true, number: true } })).map((row) => [row.id, row.number]))
  const postedCodes = await readPostedInvoiceTaxCodes(client as never, orderId, order.accountingInvoiceId)
  const state: CaseShopState = {
    orderId, orderNumber: order.externalOrderNumber ?? order.orderNumber ?? orderId, currency: order.currency,
    waiting: [], paidInShop: [], paidFromBank: [], other: open.filter((task) => !refunds.some((refund) => refund.id === task.refundId)), linked: [], short: [],
  }
  const events = await client.returnCaseEvent.findMany({
    where: { caseId: { in: [...new Set(refunds.map((refund) => refund.returnCaseId!))] }, code: { in: [SHOP_REFUND_LINKED_EVENT, SHOP_REFUND_REST_PAID_EVENT] } },
    orderBy: [{ at: 'asc' }, { id: 'asc' }],
    select: { caseId: true, code: true, data: true },
  })
  const short = new Map<string, Decimal>()
  for (const event of events) {
    const data = event.data as { shortGross?: string; gross?: string } | null
    const change = event.code === SHOP_REFUND_LINKED_EVENT ? toDecimal(data?.shortGross ?? 0) : toDecimal(data?.gross ?? 0).neg()
    short.set(event.caseId, (short.get(event.caseId) ?? toDecimal(0)).add(change))
  }
  for (const [caseId, gross] of short) if (gross.gt(0)) state.short.push({ caseId, caseNumber: numbers.get(caseId) ?? caseId, gross })
  for (const refund of refunds) {
    if (refund.storeCreditRefund) continue
    const gross = async () => (refund.paidGrossForeign != null ? toDecimal(refund.paidGrossForeign) : readRefundGrossForeign(client, refund.id, postedCodes))
    const moneyCapOf = async () => {
      const credit = await readOrderStoreCredit(client, orderId, refund.id)
      return credit && credit.credit.gt(0) ? credit.moneyLeft : null
    }
    const moneyDue = async (whole: Decimal | null) => (whole === null ? null : splitRefund(await readOrderStoreCredit(client, orderId, refund.id), whole)?.money ?? whole)
    const caseId = refund.returnCaseId!
    const caseNumber = numbers.get(caseId) ?? caseId
    if (refund.externalRefundId !== null) {
      state.linked.push({ externalRefundId: refund.externalRefundId, due: await moneyDue(await gross()), caseId, caseNumber })
      continue
    }
    const waiting = refund.paymentState === REFUND_PAYMENT_WAITING
    if (!waiting && refund.paymentState !== REFUND_PAYMENT_SETTLED) continue
    const whole = await gross()
    const entry: CaseShopRefund = { refundId: refund.id, caseId, caseNumber, waiting, gross: whole, due: await moneyDue(whole), moneyCap: await moneyCapOf(), creditNoteNumber: refund.creditNoteNumber, requestedDay: businessDateYmd(refund.refundedAt) }
    ;(waiting ? state.waiting : openIds.has(refund.id) ? state.paidInShop : state.paidFromBank).push(entry)
  }
  return state
}

const sameAmount = (gross: Decimal | null, amount: Decimal, currency: string): boolean =>
  gross !== null && gross.toDecimalPlaces(currencyMinorUnits(currency)).equals(amount.toDecimalPlaces(currencyMinorUnits(currency)))

/** What becomes of a shop refund of `amount`. Pure: the same answer before and under the locks. */
export function decideCaseShopRefund(state: CaseShopState | null, shopRefund: { wcRefundId: number; amount: Decimal; storeCredit: boolean; amountMissing?: boolean }): CaseShopDecision {
  if (!state) return { kind: 'not-case' }
  const { wcRefundId, amount, storeCredit } = shopRefund
  const { currency, waiting, paidInShop, paidFromBank, other } = state
  // A shop refund the shop STATES to be nothing moves no money: there is nothing to ask a person about. One whose amount is
  // missing or unreadable is not that (the import reads it as 0): it is asked about like any other that does not fit.
  if (amount.isZero() && !shopRefund.amountMissing) return { kind: 'not-case' }
  const expected = [...waiting, ...paidInShop]
  const money = (value: Decimal | null) => (value === null ? 'an amount IMS cannot work out' : `${value.toFixed(currencyMinorUnits(currency))} ${currency}`)
  const head = `WooCommerce refund ${wcRefundId} (${money(amount)}) on order ${state.orderNumber} was NOT recorded and nothing was linked.`
  const cases = (list: ReadonlyArray<{ caseNumber: string }>) => [...new Set(list.map((entry) => entry.caseNumber))].join(', ')

  if (storeCredit) {
    if (expected.length === 0) return { kind: 'not-case' }
    return { kind: 'park', message: `${head} It ${STORE_CREDIT_PARK_MARK}, so it does not pay the money refund return case ${cases(expected)} asked for. Look at it in WooCommerce. ${CASE_PARK_MARK}` }
  }
  if (shopRefund.amountMissing) {
    const concerned = [...expected, ...paidFromBank, ...state.linked]
    if (concerned.length === 0) return { kind: 'not-case' }
    return { kind: 'park', message: `WooCommerce refund ${wcRefundId} on order ${state.orderNumber} was NOT recorded and nothing was linked: its amount could not be read, and return case ${cases(concerned)} has a refund on this order. ${CASE_PARK_MARK}` }
  }
  // No more than what "only this was paid" left unpaid: it may be that rest, which the case's credit note already covers.
  const owing = state.short.filter((entry) => amount.toDecimalPlaces(currencyMinorUnits(currency)).lte(entry.gross))
  if (owing.length > 0) {
    return { kind: 'park', message: `${head} Return case ${cases(owing)} recorded that less was paid than its refund, and this is no more than what was short. If it is that rest, say so on the case: nothing is booked, so check first that the credit note was not lowered meanwhile. ${CASE_PARK_MARK}` }
  }
  if (expected.length === 0) {
    // A second shop refund of an amount already matched to a case: money may have been paid twice, so a person looks.
    const twice = state.linked.filter((entry) => entry.externalRefundId !== wcRefundId && sameAmount(entry.due, amount, currency))
    const bank = paidFromBank.filter((entry) => sameAmount(entry.due, amount, currency))
    if (twice.length === 0 && bank.length > 0) {
      return { kind: 'park', message: `${head} Return case ${cases(bank)} already recorded a payment of this amount from the bank. If this is that payment, say so; if it is a second payment, record it as a separate refund. ${CASE_PARK_MARK}` }
    }
    if (twice.length === 0) return { kind: 'not-case' }
    return {
      kind: 'park',
      message: `${head} Return case ${cases(twice)} already has WooCommerce refund ${twice.map((entry) => entry.externalRefundId).join(', ')} for this amount. If this is a second payment, record it as a separate refund. ${CASE_PARK_MARK}`,
    }
  }

  const equal = expected.filter((entry) => sameAmount(entry.due, amount, currency))
  // An open refund of no case that is, or may be, for this amount makes it a person's choice.
  const rivals = other.filter((task) => shopRefundExpected(task) === null || (task.currency === currency && sameAmount(toDecimal(shopRefundExpected(task)!), amount, currency)))
  if (equal.length === 1 && rivals.length === 0 && !paidFromBank.some((entry) => sameAmount(entry.due, amount, currency))) {
    const [refund] = equal
    if (refund.waiting && waiting.length === 1) return { kind: 'link', refund }
    if (!refund.waiting) return { kind: 'link-only', refund }
  }

  const asked = expected.map((entry) => `${entry.caseNumber}: ${money(entry.due)}${entry.waiting ? ' to pay' : ' recorded as paid in the shop'}`).join('; ')
  const rest = other.map((task) => `${task.creditNoteNumber ?? task.refundId}: ${shopRefundExpected(task) ?? 'tax-inclusive amount unknown'} ${task.currency ?? currency}`).join('; ')
  return {
    kind: 'park',
    message: `${head} The shop paid ${money(amount)}; return case refunds expected: ${asked}.${rest ? ` Other IMS refunds still owed in WooCommerce: ${rest}.` : ''} ${CASE_PARK_MARK}`,
  }
}

/** The day the money left, by the shop's own date of the refund: never in the future and never before the request. */
export function shopRefundDay(dateCreated: unknown, requestedDay: string): string {
  const today = businessDateYmd(new Date())
  const stated = typeof dateCreated === 'string' && /^\d{4}-\d{2}-\d{2}/.test(dateCreated) ? dateCreated.slice(0, 10) : today
  const day = stated > today ? today : stated
  return day < requestedDay ? requestedDay : day
}

async function lockShopRefund(tx: Tx, orderId: string, wcRefundId: number): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${REFUND_ACCOUNTING_LOCK_KEY})`
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`wc_refund:${wcRefundId}`}))`
  await lockSalesOrder(tx, orderId)
}

/** soft-delete exception (identity check): includes a soft-deleted refund on purpose, so a shop refund is never recorded twice. */
const holderOf = (tx: Tx, wcRefundId: number) => tx.salesOrderRefund.findFirst({ where: { externalRefundId: wcRefundId }, select: { id: true, orderId: true, returnCaseId: true } })

/** Set the shop refund's id on the case's refund, close its task and every parked row of it, and write the timeline. */
async function linkTx(tx: Tx, input: { orderId: string; refund: CaseShopRefund; wcRefundId: number; actorId: string | null }): Promise<void> {
  const linked = await tx.salesOrderRefund.updateMany({
    where: { id: input.refund.refundId, orderId: input.orderId, deletedAt: null, externalRefundId: null },
    data: { externalRefundId: input.wcRefundId },
  })
  if (linked.count === 0) throw new SettlementRefused('That refund changed while it was being linked. Nothing was changed.')
  await closeShopRefundTask(tx, input.refund.refundId, input.actorId)
  await refreshShopRefundSplits(tx, input.orderId)
  await tx.shoppingSyncLog.updateMany({
    where: { ...activeRefundParkWhere(), externalId: String(input.wcRefundId), entityId: input.orderId },
    data: { status: 'SYNCED', syncedAt: new Date(), errorMessage: null },
  })
  await restageReturnCase(tx, input.refund.caseId, { code: SHOP_REFUND_LINKED_EVENT, now: new Date(), actorId: input.actorId, data: { refundId: input.refund.refundId, externalRefundId: input.wcRefundId } })
}

export type CaseShopRefundImport = {
  orderId: string
  wcRefundId: number
  /** Order currency, VAT included. */
  amount: Decimal
  storeCredit: boolean
  /** The shop's message carries no amount that can be read; `amount` is then 0 and means nothing. */
  amountMissing?: boolean
  dateCreated: unknown
  /** The shop's own time of the refund, for the customer's e-mail. */
  paidAt?: Date | null
  /** Queue the entries of a settled refund; a test stops here. */
  queue?: (refundId: string) => Promise<string | undefined>
  /** Write the parked row, in the transaction that decided it: under the order lock nothing records the payment in between. */
  park: (tx: Tx, message: string) => Promise<void>
}

export type CaseShopRefundImportResult =
  | { kind: 'linked'; refundId: string; accountingError?: string; productIds: string[] }
  | { kind: 'already' }
  | { kind: 'settled' }
  | { kind: 'park'; message: string }
  | { kind: 'not-case' }

/** The import's step: link and record by itself, or say why a person has to. */
export async function importCaseShopRefund(client: Client, input: CaseShopRefundImport): Promise<CaseShopRefundImportResult> {
  const seen = await readCaseShopState(client, input.orderId)
  if (seen?.linked.some((entry) => entry.externalRefundId === input.wcRefundId)) return { kind: 'already' }
  const first = decideCaseShopRefund(seen, input)
  if (first.kind === 'not-case') return { kind: 'not-case' }
  const prepared = await prepareRefundSettlement()
  let done: CaseShopRefundImportResult & { unfinished?: boolean }
  try {
    done = await client.$transaction(async (tx): Promise<CaseShopRefundImportResult & { unfinished?: boolean }> => {
      await lockShopRefund(tx, input.orderId, input.wcRefundId)
      const held = await holderOf(tx, input.wcRefundId)
      if (held) return held.orderId === input.orderId ? { kind: 'already' } : { kind: 'not-case' }
      // A person may have answered its parked row since the delivery was read: it must not be linked to another waiting case.
      if (await isShopRefundSettledOutside(tx, input.orderId, String(input.wcRefundId))) return { kind: 'settled' }
      const state = await readCaseShopState(tx, input.orderId)
      const decision = decideCaseShopRefund(state, input)
      if (decision.kind === 'not-case') return decision
      if (decision.kind === 'park') {
        await input.park(tx, decision.message)
        return decision
      }
      const { refund } = decision
      await linkTx(tx, { orderId: input.orderId, refund, wcRefundId: input.wcRefundId, actorId: null })
      let unfinished = false
      if (decision.kind === 'link') {
        const stored = await tx.salesOrderRefund.findUniqueOrThrow({ where: { id: refund.refundId }, select: { totalForeign: true } })
        const settled = await recordRefundSettlementTx(tx, {
          refundId: refund.refundId, how: 'WOOCOMMERCE', paidNetForeign: toDecimal(stored.totalForeign).toNumber(),
          day: shopRefundDay(input.dateCreated, refund.requestedDay), entered: { paidGross: input.amount },
        }, prepared)
        if (!settled.ok) throw new SettlementRefused(settled.error)
        unfinished = settled.unfinished
      }
      const digits = currencyMinorUnits(state!.currency)
      await logActivityInTransaction(tx, {
        userId: null,
        entityType: 'SALES_ORDER',
        entityId: input.orderId,
        tag: 'sync',
        action: 'wc_refund_linked_by_ims',
        level: 'INFO',
        description: (refund.due && refund.gross?.gt(refund.due) ? `${refund.gross.sub(refund.due).toFixed(digits)} ${state!.currency} of this refund is store credit, not paid by the linked refund: check that it has been given in the shop. ` : '')
          + `IMS linked WooCommerce refund ${input.wcRefundId} (${input.amount.toFixed(digits)} ${state!.currency}) by itself to the refund of return case ${refund.caseNumber}: `
          + (decision.kind === 'link'
            ? `it is the only refund of order ${state!.orderNumber} waiting to be paid, in the same currency and for the same amount. The payment is recorded; no second credit note was raised.`
            : `that refund was recorded as paid in the shop with the same amount, on order ${state!.orderNumber}. Nothing was booked again.`),
        metadata: { externalRefundId: input.wcRefundId, imsRefundId: refund.refundId, returnCaseId: refund.caseId },
      })
      await tx.shoppingSyncLog.create({
        data: { direction: 'FROM_CONNECTOR', status: 'SYNCED', entityType: 'SalesOrder', entityId: input.orderId, externalId: String(input.wcRefundId), syncedAt: new Date() },
      })
      const lines = await tx.salesOrderRefundLine.findMany({ where: { refundId: refund.refundId, qty: { gt: 0 }, productId: { not: null } }, select: { productId: true } })
      return { kind: 'linked', refundId: refund.refundId, unfinished, productIds: lines.map((line) => line.productId!) }
    }, SETTLEMENT_TX_OPTIONS)
  } catch (error) {
    // What stops a link (the stock entry still to be queued, a figure that cannot be booked) is said on the parked row. A quarantined row is
    // not tried again by a later delivery: a person answers it on the return case page or on the parked row.
    if (error instanceof SettlementRefused) {
      const message = `WooCommerce refund ${input.wcRefundId} was NOT recorded and nothing was linked: ${error.message} ${CASE_PARK_MARK}`
      await client.$transaction(async (tx) => {
        await lockShopRefund(tx, input.orderId, input.wcRefundId)
        if (!(await holderOf(tx, input.wcRefundId))) await input.park(tx, message)
      }, SETTLEMENT_TX_OPTIONS)
      return { kind: 'park', message }
    }
    if (isExternalRefundIdUniqueConflict(error)) return { kind: 'already' }
    throw error
  }
  if (done.kind !== 'linked') return done
  const { queueStorefrontRefundEmailIfEligible } = await import('@/lib/storefront-customer-email')
  await queueStorefrontRefundEmailIfEligible(done.refundId, { paidAt: input.paidAt })
  const accountingError = done.unfinished ? await (input.queue ?? queueSettledRefundAccounting)(done.refundId) : undefined
  return { kind: 'linked', refundId: done.refundId, productIds: done.productIds, ...(accountingError ? { accountingError } : {}) }
}
