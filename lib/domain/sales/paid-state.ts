import { compareDecimal, subtractMoney, toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'

// ---------------------------------------------------------------------------
// IS THE ORDER FULLY PAID? (o3d-cdhl)
// ---------------------------------------------------------------------------
//
// `SalesOrder.paidAt` says the order was paid. It cannot say that the accounting ledger later stopped holding
// PART of that payment. That part is recorded in `paymentRemovedForeign`, and `paidAt` stays set (revenue was
// recognised on the payment, and whether to unwind it is the order owner's decision).
//
// So "fully paid" is `paidAt` set AND no part of the payment recorded as missing. Every reader that asks whether an
// order is fully paid, or how much of it is, asks through here, so one order shows one answer on every screen.

export type PaidStateFields = {
  paidAt: Date | null | undefined
  /** `SalesOrder.paymentRemovedForeign`: the part of the paid amount the ledger no longer holds, order currency. */
  paymentRemovedForeign?: DecimalInput
}

/** The part of the payment recorded as missing, as a Decimal (0 for none). */
export function paymentRemovedAmount(order: Pick<PaidStateFields, 'paymentRemovedForeign'>): Decimal {
  if (order.paymentRemovedForeign == null) return toDecimal(0)
  const value = toDecimal(order.paymentRemovedForeign)
  return compareDecimal(value, 0) > 0 ? value : toDecimal(0)
}

/** True when part of the payment is recorded as missing from the ledger. */
export function hasPaymentRemoved(order: Pick<PaidStateFields, 'paymentRemovedForeign'>): boolean {
  return compareDecimal(paymentRemovedAmount(order), 0) > 0
}

/** Paid, and no part of the payment is recorded as removed. */
export function isFullyPaid(order: PaidStateFields): boolean {
  return order.paidAt != null && !hasPaymentRemoved(order)
}

/** Paid, but only in part because the ledger no longer holds the rest. */
export function isPartlyPaidAfterRemoval(order: PaidStateFields): boolean {
  return order.paidAt != null && hasPaymentRemoved(order)
}

/** What the order is held as paid, in the order currency: the total less any part recorded as removed. Zero when unpaid. */
export function paidAmountForeign(order: PaidStateFields & { totalForeign: DecimalInput }): Decimal {
  if (order.paidAt == null) return toDecimal(0)
  const paid = subtractMoney(order.totalForeign, paymentRemovedAmount(order))
  return compareDecimal(paid, 0) < 0 ? toDecimal(0) : paid
}

/** The shortfall (order currency) standing as of a date: the sum of the signed history changes made on or before it. */
export function shortfallAsOf(
  history: ReadonlyArray<{ kind: string; amountForeign: unknown; createdAt: Date }> | null | undefined,
  asOf: Date,
): Decimal {
  // A caller that did not load the history gets "nothing recorded", never a throw. Callers that also hold the order's current
  // columns pass those on instead (see `shortfallNow`).
  if (!Array.isArray(history)) return toDecimal(0)
  let sum = toDecimal(0)
  for (const row of history) {
    if (row.createdAt.getTime() > asOf.getTime()) continue
    const amount = toDecimal(row.amountForeign as never)
    sum = row.kind === 'REMOVED' ? sum.plus(amount) : sum.minus(amount)
  }
  return compareDecimal(sum, 0) < 0 ? toDecimal(0) : sum
}

/**
 * The shortfall standing NOW for a row that may or may not carry the history: the history when it was loaded, otherwise the
 * order's current column. Never throws.
 */
export function shortfallNow(order: {
  paymentRemovals?: ReadonlyArray<{ kind: string; amountForeign: unknown; createdAt: Date }> | null
  paymentRemovedForeign?: DecimalInput
}): Decimal {
  return Array.isArray(order.paymentRemovals) ? shortfallAsOf(order.paymentRemovals, new Date()) : paymentRemovedAmount(order)
}

/** One row of `SalesOrderPaidEvent` as the as-of reader needs it. */
export type PaidEventRow = {
  id: number
  paidAt: Date | null
  previousPaidAt: Date | null
  effectiveAt: Date
  createdAt: Date
}

/**
 * The paid date the order held AS OF a date (null = not paid then), from the append-only paid-state history.
 *
 * `paidAt` is the current state only, so a clear (full payment reversal, delete-payment, Mark Paid toggle) loses the earlier date. The history
 * keeps it: among the events effective on or before `asOf` the LAST WRITTEN one decides (write order, not effective date, so a re-pay carrying a
 * backdated paid date still wins over the clear it follows). With no event effective yet, the state is what the FIRST write found
 * (`previousPaidAt`), which also covers an order that was paid before the history existed. An order with no events at all (or a caller that did
 * not load them) falls back to the current column, exactly as before the history existed.
 */
export function paidAtAsOf(
  order: { paidAt?: Date | null; paidEvents?: ReadonlyArray<PaidEventRow> | null },
  asOf: Date,
): Date | null {
  const events = order.paidEvents
  if (!Array.isArray(events) || events.length === 0) return order.paidAt ?? null
  // Write order is the SERIAL id: it is taken at insert, after the writer holds the order's row lock, so it follows commit order. `createdAt`
  // is the transaction START and can invert under that lock, so it is never used to order.
  const byWrite = (a: PaidEventRow, b: PaidEventRow) => a.id - b.id
  const effective = events.filter((e) => e.effectiveAt.getTime() <= asOf.getTime()).sort(byWrite)
  if (effective.length > 0) return effective[effective.length - 1]!.paidAt
  const first = [...events].sort(byWrite)[0]!
  return first.previousPaidAt
}
