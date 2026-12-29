/**
 * THE REFUND THAT TAKES THE LAST OF AN ORDER TAKES WHAT IS LEFT OF ITS VAT-INCLUSIVE TOTAL, not its own net grossed up again. An order stores
 * each part's net and VAT rounded on their own, so refunds worked out one part at a time can add up to a few pennies more or less than the order.
 *
 * No imports: the refund dialog (a client component) and the refund service read this one function, so both show the same figure. It is a derived
 * figure and is stored nowhere: the refund keeps its net lines, and its credit note posts from those as before. Use it from `refund-remaining.ts`.
 */

// decimal-boundary-ok: rounding of display and comparison figures to the currency's minor unit; nothing computed here is stored
const roundTo = (value: number, digits: number): number => {
  const factor = 10 ** digits
  return Math.round((value + Number.EPSILON * Math.sign(value)) * factor) / factor
}

/** Float noise of the comparisons below. */
const NOISE = 1e-9

/** Net left to refund that is only the fourth decimal place of stored figures. */
const NO_NET_LEFT = 0.005 + NOISE

/** The most a closing figure may differ from the refund's own rounding, in the order currency, however many parts there are. */
export const MAX_CLOSING_ADJUSTMENT = 1

/** How far stored figures of `parts` parts can be out through rounding: a minor unit each, at least one, never more than 1.00. */
export function partsRoundingBound(parts: number, minorUnits: number): number {
  return Math.min(MAX_CLOSING_ADJUSTMENT, Math.max(1, parts) * 10 ** -minorUnits)
}

/** A refund's VAT-inclusive total by its own rounding: each line's net, and its VAT rounded to the minor unit on its own. */
export function ownRoundingGross(lines: ReadonlyArray<{ net: number; rate: number }>, minorUnits: number): number {
  const net = lines.reduce((sum, line) => sum + line.net, 0)
  const vat = lines.reduce((sum, line) => sum + roundTo(line.net * line.rate, minorUnits), 0)
  return roundTo(net + vat, minorUnits)
}

/** What the order and its earlier live refunds come to, in the order currency. */
export type RefundClosingFacts = {
  /** The order's total with VAT, counted store credit included, and the same without VAT (`orderRefundTotals`). */
  orderGross: number
  orderNet: number
  /** What may be left without VAT and still count as nothing (`fullRefundAllowance`). */
  netAllowance: number
  /** `netRoundingShortfall` of the order: net that may still be refunded above `orderNet`. */
  netShortfall: number
  priorNet: number
  /** Null where an earlier refund's figure with VAT cannot be told: nothing is then absorbed. */
  priorGross: number | null
  /** The lines of the earlier refunds. */
  priorParts: number
}

/**
 * The VAT-inclusive figure of a refund. A figure above its own rounding is given only where no net of the order is left. Where it takes the last of the order's net (within the allowance) and differs from its own rounding by no
 * more than `partsRoundingBound` of every refund line of the order, it is what is left of the order's total: `gross` is that, in whole minor units
 * and never above what is left, `adjustment` the difference and `applies` true. Otherwise `gross` is its own figure and nothing changes.
 */
export function closingGross(input: RefundClosingFacts & {
  thisNet: number
  thisGross: number
  /** The lines of this refund. */
  thisParts: number
  minorUnits: number
}): { gross: number; adjustment: number; closes: boolean; applies: boolean } {
  const closes = input.orderNet - input.priorNet - input.thisNet <= input.netAllowance + NOISE
  const unchanged = { gross: input.thisGross, adjustment: 0, closes, applies: false }
  if (!closes || input.priorGross === null) return unchanged
  const unit = 10 ** input.minorUnits
  // Rounded DOWN: an order total finer than the currency is never paid out above itself.
  const left = Math.floor((input.orderGross - input.priorGross) * unit + 1e-6) / unit
  const adjustment = roundTo(left - input.thisGross, input.minorUnits)
  // UPWARDS only where no net is left at all: net still to refund would be paid for here and then again with its own refund.
  if (adjustment > NOISE && input.orderNet + input.netShortfall - input.priorNet - input.thisNet > NO_NET_LEFT) return unchanged
  if (left < 0 || Math.abs(adjustment) > partsRoundingBound(input.priorParts + input.thisParts, input.minorUnits) + NOISE) return unchanged
  return { gross: left, adjustment, closes, applies: true }
}
