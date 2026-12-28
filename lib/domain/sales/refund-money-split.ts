/**
 * HOW A REFUND OF AN ORDER PAID PARTLY WITH STORE CREDIT IS GIVEN BACK: money first, up to the money paid for the order (its total), then store
 * credit. The refund and its credit note are one figure; this says what of it a person may pay in money.
 *
 * What is left for a refund is the order's money, less what OTHER refunds are known to have paid (a payment on the refund, a shop refund or a payment
 * row), whenever they were made, less what the unpaid refunds made before it ask for. A refund already paid is judged against the paid ones before it.
 * A refund that is itself store credit takes no money; the others count at what was paid or stated, else what their lines come to with VAT. Only an order whose store credit counts (`countedStoreCredit`) is split: for every other the answer is null
 * and nothing anywhere changes.
 */
import type { Prisma } from '@/app/generated/prisma/client'
import { netRefundAsGross } from '@/lib/domain/accounting/payment-removal-reconciliation'
import { currencyMinorUnits, toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { countedStoreCredit, uncountedStoreCreditReason } from '@/lib/domain/sales/refund-remaining'

type SplitClient = Pick<Prisma.TransactionClient, 'salesOrder' | 'salesOrderRefund' | 'payment'>

export type OrderStoreCredit = {
  currency: string
  /** The store credit that counts, order currency; 0 where there is none or it is not confirmed. */
  credit: Decimal
  /** The money not yet given back or asked for by a refund, order currency, never below 0. */
  moneyLeft: Decimal
  /** Why the order's store credit does not count, or null. */
  notCounted: string | null
}

const REFUND_SELECT = {
  id: true, createdAt: true, storeCreditRefund: true, totalForeign: true, totalsBasis: true,
  paidGrossForeign: true, storefrontAmountForeign: true, statedGrossForeign: true,
  lines: { select: { totalForeign: true, reverseCharge: true, postedTaxRate: true, chargedTaxForeign: true, salesOrderLine: { select: { totalForeign: true, taxForeign: true } } } },
} satisfies Prisma.SalesOrderRefundSelect

type RefundRow = Prisma.SalesOrderRefundGetPayload<{ select: typeof REFUND_SELECT }>

/** What a refund took of the order's money, VAT included. Never less than its net. */
function moneyOf(refund: RefundRow, taxFree: boolean): Decimal {
  if (refund.storeCreditRefund) return toDecimal(0)
  const recorded = refund.paidGrossForeign ?? refund.storefrontAmountForeign ?? refund.statedGrossForeign
  if (recorded !== null) return toDecimal(recorded)
  const net = toDecimal(refund.totalForeign)
  if (taxFree || refund.totalsBasis !== 'NET') return net
  // The rates stored on the lines, where they account for the whole refund; else the VAT stated on them, else that of the order lines.
  const covered = refund.lines.reduce((sum, line) => sum.plus(toDecimal(line.totalForeign)), toDecimal(0)).minus(net).abs().lte('0.01')
  const rated = covered && refund.lines.every((line) => line.reverseCharge === true || line.postedTaxRate !== null || toDecimal(line.totalForeign).isZero())
  if (!rated) return netRefundAsGross(refund)
  return refund.lines.reduce((sum, line) => sum.plus(toDecimal(line.totalForeign).times(line.reverseCharge === true ? 1 : toDecimal(line.postedTaxRate ?? 0).plus(1))), toDecimal(0))
}

type KnownRefundRow = RefundRow & { externalRefundId: number | null }

/**
 * What a refund is known to have paid in money (`paid`: what was recorded on it or by the shop, or its payment rows), and whether that settles it.
 * A refund is settled by a recorded payment or a shop refund, or by rows that cover all it comes to; a PARTLY paid one still asks for the rest.
 */
function knownPaid(refund: KnownRefundRow, rows: Decimal | undefined, taxFree: boolean, digits: number) {
  const asked = moneyOf(refund, taxFree).toDecimalPlaces(digits)
  const paid = rows ?? toDecimal(0)
  const recorded = refund.paidGrossForeign !== null || refund.externalRefundId !== null
  const settled = recorded || paid.gte(asked)
  return { settled, paid: recorded && asked.gt(paid) ? asked : paid, asked }
}

const sumByRefund = (payments: ReadonlyArray<{ refundId: string | null; amount: DecimalInput }>): Map<string, Decimal> => {
  const rows = new Map<string, Decimal>()
  for (const payment of payments) rows.set(payment.refundId!, toDecimal(payment.amount).plus(rows.get(payment.refundId!) ?? 0))
  return rows
}

/**
 * The order's store credit and the money left on it: for the refund `forRefund`, or, without one, for a new refund.
 * Null where the order has no store credit at all.
 */
export async function readOrderStoreCredit(client: SplitClient, orderId: string, forRefund?: string): Promise<OrderStoreCredit | null> {
  const order = await client.salesOrder.findUniqueOrThrow({
    where: { id: orderId },
    select: { currency: true, totalForeign: true, taxForeign: true, storeCreditForeign: true, storeCreditAssessment: true },
  })
  const notCounted = uncountedStoreCreditReason(order, order.currency)
  const credit = countedStoreCredit(order)
  if (credit.isZero() && notCounted === null) return null
  const refunds = await client.salesOrderRefund.findMany({
    where: { orderId, deletedAt: null }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { ...REFUND_SELECT, externalRefundId: true },
  })
  const rows = sumByRefund(await client.payment.findMany({ where: { orderId, refundId: { not: null }, currency: order.currency }, select: { refundId: true, amount: true } }))
  const taxFree = toDecimal(order.taxForeign).isZero()
  const digits = currencyMinorUnits(order.currency)
  const found = forRefund === undefined ? -1 : refunds.findIndex((refund) => refund.id === forRefund)
  const at = found < 0 ? refunds.length : found
  const known = refunds.map((refund) => knownPaid(refund, rows.get(refund.id), taxFree, digits))
  const ownSettled = found >= 0 && known[found]!.settled
  const given = known.reduce((sum, other, index) => {
    if (index === found) return sum
    // A settled refund is judged against the settled ones before it; one still to be paid, against every payment known, later ones too.
    if (ownSettled) return index < at && other.settled ? sum.plus(other.paid) : sum
    if (other.settled || index > at) return sum.plus(other.paid)
    return sum.plus(other.asked.gt(other.paid) ? other.asked : other.paid)
  }, toDecimal(0))
  const left = toDecimal(order.totalForeign).minus(given)
  return { currency: order.currency, credit, moneyLeft: left.gt(0) ? left : toDecimal(0), notCounted }
}

/**
 * THE MONEY THE REFUNDS OF AN ORDER HAVE GIVEN BACK, with `incoming` where given recorded as paid: the payment rows, plus what a refund is known to have paid
 * without one (a shop refund, or a payment recorded on the refund). One sum of money is never counted twice: per refund it is the larger of the two,
 * and what is known without a row is read money first, so never more than the order's total. Call it under the order lock.
 */
export async function readRefundMoneyPaidBack(client: SplitClient, orderId: string, incoming?: { refundId: string; amount: DecimalInput }): Promise<Decimal> {
  const order = await client.salesOrder.findUniqueOrThrow({ where: { id: orderId }, select: { currency: true, totalForeign: true, taxForeign: true } })
  const payments = await client.payment.findMany({ where: { orderId, refundId: { not: null }, currency: order.currency }, select: { refundId: true, amount: true } })
  const rows = sumByRefund(incoming ? [...payments, incoming] : payments)
  const refunds = await client.salesOrderRefund.findMany({
    where: { orderId, deletedAt: null }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { ...REFUND_SELECT, externalRefundId: true },
  })
  const taxFree = toDecimal(order.taxForeign).isZero()
  const digits = currencyMinorUnits(order.currency)
  let room = toDecimal(order.totalForeign)
  let paid = [...rows.values()].reduce((sum, value) => sum.plus(value), toDecimal(0))
  for (const refund of refunds) {
    if (refund.paidGrossForeign === null && refund.externalRefundId === null) continue
    const stated = moneyOf(refund, taxFree).toDecimalPlaces(digits)
    const known = stated.lt(room) ? stated : room.gt(0) ? room : toDecimal(0)
    room = room.minus(known)
    const unrecorded = known.minus(rows.get(refund.id) ?? 0)
    if (unrecorded.gt(0)) paid = paid.plus(unrecorded)
  }
  return paid
}

export type RefundMoneySplit = { money: Decimal; storeCredit: Decimal }

/** A refund of `gross` cut money first. Null where the order's store credit does not count, or all of it is money. */
export function splitRefund(order: OrderStoreCredit | null, gross: DecimalInput): RefundMoneySplit | null {
  if (!order || order.credit.isZero()) return null
  const whole = toDecimal(gross)
  const money = whole.lt(order.moneyLeft) ? whole : order.moneyLeft
  const storeCredit = whole.minus(money)
  return storeCredit.gt(0) ? { money, storeCredit } : null
}

/**
 * THE RECORD ON A PARKED SHOP REFUND THAT A PERSON HAS BEEN SHOWN ITS MONEY FIGURE: kept in the park's payload beside the shop's refund. A hand
 * recording acknowledges only up to that figure (see `createSalesOrderRefund`), so a park made for another reason is refused once, with the figures.
 */
export type RefundMoneyCheck = {
  code: 'refund_money_above_order_total'
  /** The money that would have been paid back, as shown, order currency. */
  givenBackForeign: string
  /** The order and currency the figure was worked out for: on any other it acknowledges nothing. */
  orderId: string
  currency: string
  /** The message the row carried for another reason, kept beside the money one. */
  parkedFor?: string
}
const MONEY_CHECK_KEY = 'imsRefundMoneyCheck'

/** The figure on a parked row, where it was shown for this order in this currency. */
export function readRefundMoneyCheck(payload: unknown, of: { orderId: string; currency: string }): RefundMoneyCheck | null {
  const check = (payload as { [MONEY_CHECK_KEY]?: RefundMoneyCheck } | null | undefined)?.[MONEY_CHECK_KEY]
  if (check?.code !== 'refund_money_above_order_total' || typeof check.givenBackForeign !== 'string') return null
  return check.orderId === of.orderId && check.currency === of.currency ? check : null
}

/** `payload` with that record on it; unchanged where there is none to put. */
export function withRefundMoneyCheck<T>(payload: T, check: Omit<RefundMoneyCheck, 'code'> | null): T {
  if (!check || payload === null || typeof payload !== 'object') return payload
  return { ...payload, [MONEY_CHECK_KEY]: { code: 'refund_money_above_order_total', ...check } }
}

/** `payload` with no such record on it. */
export function withoutRefundMoneyCheck<T>(payload: T): T {
  if (payload === null || typeof payload !== 'object' || !(MONEY_CHECK_KEY in payload)) return payload
  const rest = { ...(payload as Record<string, unknown>) }
  delete rest[MONEY_CHECK_KEY]
  return rest as T
}
