import { addMoney, compareDecimal, multiplyMoney, roundQuantity, subtractMoney, toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import type { RefundRequestLine } from '@/lib/domain/sales/refund-service'

// ---------------------------------------------------------------------------
// A PARTIAL PAYMENT REMOVAL, BOOKED AS A CREDIT NOTE (owner decision on o3d-hqvrp.395)
// ---------------------------------------------------------------------------
//
// When the ledger stops holding part of an order's payment, IMS raises a credit note for the REMOVED amount through the ordinary refund
// path (so it is staged behind the outbound write hold like every other credit note). The goods are not returned and nothing is restocked:
// every line is a price-only credit (quantity 0), which is how the refund path already carries an amount without units.
//
// The removed amount is spread pro rata over what the order is made of. Each sale line and the shipping charge is credited at the same
// fraction of its net value, so each carries the VAT of its own tax code at its own rate (the VAT is apportioned pro rata to the removed amount
// by construction), and the refund path unwinds the deferred revenue (Unearned Revenue, then the Group A1/B recognition) from the net it is
// handed, the same way it does for any partial refund. An order-level discount is mirrored as its OWN negative line (the way the chargeback path does, and the way the
// invoice carries it): the lines are credited at their PRE-discount nets and the discount line at the same fraction of the discount, so every line, and the discount
// at the order default tax code, carries VAT at its own rate and the credit note's gross equals the removed amount, on a mixed-rate order too.

export type RemovalCreditOrderLine = { lineId: string; productId: string | null; description: string; totalBase: DecimalInput; /** The line's VAT rate as a fraction (0.2), for the gross check; the caller passes the rate of the code the line will POST at (its own rate, else the order default's: the credit note's tax code chain). Omit it only when that rate cannot be named: the gross check is then NOT run (a guess at 0% would move the wrong drift onto the largest line). */ taxRate?: number }

export type RemovalCreditPlan =
  | { ok: true; lines: RefundRequestLine[]; ratio: Decimal; netTotalBase: Decimal; /** The order-level discount (net, base) the plan mirrors as a negative line; 0 when the order has none. */ discountBase: Decimal; /** False when the gross check was SKIPPED (a rate could not be named, or the order's base/foreign rate is unknown): the credit note is raised without it, and the caller says so. */ grossCheckRan: boolean }
  | { ok: false; reason: string }

/**
 * How far the order's own figures may disagree (lines plus shipping, less the stored discount, against the net total) before the plan refuses to guess: a minor unit.
 * Beyond it the order carries something the invoice's lines do not (a fee, a surcharge, a discount stored gross, a restated figure), and crediting the gap to the largest
 * line would put the wrong VAT on the credit note.
 */
const FIGURES_TOLERANCE = toDecimal('0.01')
/** The most the credit note's gross may differ from the removed amount once the rounding is placed on the largest line: one minor unit. */
const MINOR_UNIT = toDecimal('0.01')

export function planRemovalCreditNoteLines(input: {
  lines: ReadonlyArray<RemovalCreditOrderLine>
  shippingBase: DecimalInput
  /** The order's net total in base currency: total less tax, so already net of any order discount. */
  orderNetTotalBase: DecimalInput
  /**
   * The order-level discount the INVOICE carries (net of VAT, base currency), taken from the order's stored discount: the very figure the invoice's discount line is built from and
   * the refund path reverses (`SalesOrder.discountAmount`). Never inferred from the other figures. 0 when the order has none.
   */
  orderDiscountBase: DecimalInput
  /** The order's gross total and the removed part of it, both in the order currency. */
  totalForeign: DecimalInput
  removedForeign: DecimalInput
  /** For the gross check (all three needed, with every line's `taxRate`): the order's shipping and discount rates (fractions), and the order's base per foreign unit. */
  shippingTaxRate?: number
  discountTaxRate?: number
  baseOverForeign?: DecimalInput
}): RemovalCreditPlan {
  const total = toDecimal(input.totalForeign)
  const removed = toDecimal(input.removedForeign)
  if (compareDecimal(total, 0) <= 0) return { ok: false, reason: 'the order has no total to apportion the removed amount against' }
  if (compareDecimal(removed, 0) <= 0) return { ok: false, reason: 'the removed amount is not positive' }
  if (compareDecimal(removed, total) > 0) return { ok: false, reason: 'the removed amount is larger than the order total' }
  const ratio = removed.div(total)

  const targets = input.lines
    .map((l) => ({ line: l, base: toDecimal(l.totalBase), kind: 'sale' as const }))
    .filter((t) => compareDecimal(t.base, 0) > 0)
  const shipping = toDecimal(input.shippingBase)
  const lineSum = targets.reduce((sum, t) => addMoney(sum, t.base), toDecimal(0))
  const gross = addMoney(lineSum, compareDecimal(shipping, 0) > 0 ? shipping : 0)
  if (compareDecimal(gross, 0) <= 0) return { ok: false, reason: 'the order has no line value to credit' }

  const netTotal = toDecimal(input.orderNetTotalBase)
  if (compareDecimal(netTotal, 0) <= 0) return { ok: false, reason: 'the order has no net total to apportion the removed amount against' }
  const targetNet = roundQuantity(multiplyMoney(netTotal, ratio), 4)
  const discountBase = compareDecimal(input.orderDiscountBase, 0) > 0 ? roundQuantity(toDecimal(input.orderDiscountBase), 4) : toDecimal(0)
  // The three figures must agree: lines + shipping - discount = net total. If they do not, something else moved the total and the credit would not mirror the invoice.
  const gap = subtractMoney(subtractMoney(gross, discountBase), netTotal).abs()
  if (compareDecimal(gap, FIGURES_TOLERANCE) > 0) {
    return { ok: false, reason: `the order's lines, shipping and discount do not add up to its net total (they differ by ${gap.toFixed(2)}), so the invoice's own lines cannot be mirrored` }
  }

  const lines: RefundRequestLine[] = targets.map((t) => ({
    lineId: t.line.lineId,
    productId: t.line.productId,
    description: t.line.description,
    qty: 0,
    totalBase: roundQuantity(multiplyMoney(t.base, ratio), 4).toNumber(),
    lineKind: t.kind,
  }))
  if (compareDecimal(shipping, 0) > 0) {
    lines.push({ lineId: null, productId: null, description: 'Shipping', qty: 0, totalBase: roundQuantity(multiplyMoney(shipping, ratio), 4).toNumber(), lineKind: 'shipping' })
  }
  const discountCredit = compareDecimal(discountBase, 0) > 0 ? roundQuantity(multiplyMoney(discountBase, ratio), 4) : toDecimal(0)
  // The residue of rounding each part is put on the largest positive one, so the credit's net is exactly the apportioned figure.
  const positive = lines.reduce((s, l) => addMoney(s, l.totalBase), toDecimal(0))
  const residue = subtractMoney(addMoney(targetNet, discountCredit), positive)
  if (compareDecimal(residue, 0) !== 0) {
    const largest = lines.reduce((best, l) => (l.totalBase > best.totalBase ? l : best), lines[0]!)
    largest.totalBase = roundQuantity(addMoney(largest.totalBase, residue), 4).toNumber()
  }
  const kept = lines.filter((l) => l.totalBase > 0)
  if (kept.length === 0) return { ok: false, reason: 'the removed amount is too small to credit' }
  if (compareDecimal(discountCredit, 0) > 0) {
    kept.push({ lineId: null, productId: null, description: 'Order discount', qty: 0, totalBase: discountCredit.neg().toNumber(), lineKind: 'discount' })
  }
  // THE GROSS CHECK: Xero works VAT out per line, so on a multi-line mixed-rate order the credit note's gross can drift from the removed amount by pennies. It is computed here as
  // the credit note will post (each line at the rate of the code it posts at, rounded once per line). Any drift is put on the LARGEST positive line (its net moved by the drift grossed down at that
  // line's own rate), so the invoice is not left with a residual; a drift that cannot be closed to within one minor unit refuses the plan. A line whose posting rate the caller could not name is
  // never assumed to be zero-rated (the credit note posts it at its code or the order default, with VAT): the check is not run at all for such an order, and nothing is moved.
  const everyRateKnown = kept.every((l) => l.lineKind === 'shipping' || l.lineKind === 'discount' || (l.lineId != null && input.lines.find((x) => x.lineId === l.lineId)?.taxRate != null))
  // The shipping / discount rate is needed only when the credit actually carries such a line (an order with neither must not skip the check for want of a rate it never uses).
  const shippingNeedsRate = kept.some((l) => l.lineKind === 'shipping')
  const discountNeedsRate = kept.some((l) => l.lineKind === 'discount')
  const grossCheckRan = everyRateKnown && input.baseOverForeign != null && (!shippingNeedsRate || input.shippingTaxRate != null) && (!discountNeedsRate || input.discountTaxRate != null)
  if (grossCheckRan) {
    const rateOfLine = new Map(input.lines.map((l) => [l.lineId, l.taxRate as number]))
    const rateOf = (l: RefundRequestLine): number => (l.lineKind === 'shipping' ? (input.shippingTaxRate ?? 0) : l.lineKind === 'discount' ? (input.discountTaxRate ?? 0) : (rateOfLine.get(l.lineId ?? '') ?? 0))
    const grossOf = (): Decimal => kept.reduce((sum, l) => addMoney(sum, roundQuantity(multiplyMoney(l.totalBase, 1 + rateOf(l)), 2)), toDecimal(0))
    const expectedBase = roundQuantity(multiplyMoney(removed, input.baseOverForeign), 2)
    let grossBase = grossOf()
    // Only ROUNDING is moved: per-line rounding can drift by up to a penny a line. A bigger gap is the order carrying something the lines do not, and is refused, never absorbed.
    const roundingAllowance = toDecimal(Math.max(0.02, 0.01 * kept.length))
    if (compareDecimal(subtractMoney(grossBase, expectedBase).abs(), roundingAllowance) > 0) return { ok: false, reason: `the credit note's gross (${grossBase.toFixed(2)}) would differ from the removed amount (${expectedBase.toFixed(2)}) by more than rounding` }
    const candidates = kept.filter((l) => l.lineKind !== 'discount')
    const largestLine = candidates.reduce<RefundRequestLine | null>((best, l) => (best === null || l.totalBase > best.totalBase ? l : best), null)
    for (let attempt = 0; attempt < 4 && largestLine && compareDecimal(subtractMoney(grossBase, expectedBase), 0) !== 0; attempt++) {
      const drift = subtractMoney(expectedBase, grossBase)
      const moved = roundQuantity(addMoney(largestLine.totalBase, drift.div(1 + rateOf(largestLine))), 4)
      if (compareDecimal(moved, 0) <= 0) break
      largestLine.totalBase = moved.toNumber()
      grossBase = grossOf()
    }
    const drift = subtractMoney(grossBase, expectedBase).abs()
    if (compareDecimal(drift, MINOR_UNIT) > 0) return { ok: false, reason: `the credit note's gross (${grossBase.toFixed(2)}) would differ from the removed amount (${expectedBase.toFixed(2)}) by more than rounding` }
  }
  return { ok: true, lines: kept, ratio, netTotalBase: targetNet, discountBase, grossCheckRan }
}

/** The reason text on the credit note. It names the removal record for the reader only: the link that stops a second credit note is the record's own refund id, claimed in the refund transaction. */
export const partialRemovalCreditReason = (recordId: string): string => `Payment partly removed from the ledger (removal ${recordId})`

export const PARTIAL_REMOVAL_CREDIT_NOTE_SETTING_KEY = 'xero_partial_payment_removal_credit_note_enabled'

/** Cutoff: only removals recorded AFTER the flag was turned on are credited automatically (ISO time; set by the poller when it first sees the flag on, cleared while it is off). */
export const PARTIAL_REMOVAL_CREDIT_NOTE_ENABLED_AT_KEY = 'xero_partial_payment_removal_credit_note_enabled_at'

/** The ledgerAction terminal state of a removal that needs a person (a refusal that will never clear); the poller never retries it. */
export const REMOVAL_LEDGER_ACTION_MANUAL = 'MANUAL_CREDIT_NOTE'
/** A removal recorded before the flag was enabled: never credited automatically, listed in the operator report. */
export const REMOVAL_LEDGER_ACTION_BACKLOG = 'BACKLOG_NOT_CREDITED'
/** A removal whose amount the order's shortfall no longer covers (a partial restoration took it below): never credited automatically, warned once, out of the retry set. */
export const REMOVAL_LEDGER_ACTION_SUPERSEDED = 'SUPERSEDED'
/** Transient failures of one removal's credit note after which it is handed to a person (MANUAL_CREDIT_NOTE). */
export const REMOVAL_CREDIT_NOTE_MAX_TRANSIENT_ATTEMPTS = 5
