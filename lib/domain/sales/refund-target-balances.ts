/**
 * o3d-w00 (Codex r2 #2 / r3 #2): what each PART of an order still has left to refund.
 *
 * `createSalesOrderRefund` caps the ORDER total. That does not stop one line absorbing money that came
 * off another: the total reconciles while the credit posts to the wrong account under the wrong VAT
 * identity. So each target — every order line, plus the shipping charge — carries its own remaining
 * balance, net of what earlier refunds already credited to it.
 *
 * Codex r3 #2: this calculation is only sound when it is performed under the same lock the refund
 * commits under. Computed ahead of the transaction it is advisory only — two concurrent recordings for
 * one order each read the same £10 line as fully refundable, each allocate £10, and both then serialise
 * successfully inside `createSalesOrderRefund` because its locked check enforces only the order-wide
 * ceiling. The authoritative call therefore happens INSIDE the refund transaction, after
 * `lockSalesOrder`; the exception-inbox action calls the same helper beforehand purely so the operator
 * gets a named, immediate refusal instead of a generic one. One implementation, so the two can't drift.
 */

import { countedStoreCredit, orderRefundTotals, type StoreCreditFacts } from '@/lib/domain/sales/refund-remaining'
import { toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'

/** Half a currency minor unit — these are penny comparisons on 2dp figures. */
export const REFUND_TARGET_BALANCE_EPSILON = 0.005

export type RefundTargetOrder = {
  shippingForeign?: DecimalInput
  lines: readonly { id: string; description?: string | null; totalForeign?: DecimalInput; taxForeign?: DecimalInput }[]
}

/** A refund line that already exists on the order (any prior refund). */
export type PriorRefundTargetLine = {
  salesOrderLineId?: string | null
  lineKind?: string | null
  totalForeign?: DecimalInput
  /** The VAT the source stated it returned on this line; absent/null when none was stated. */
  chargedTaxForeign?: DecimalInput | null
}

/** A NET foreign-currency amount this recording wants to put on one target. */
export type RefundTargetAllocation = {
  lineId?: string | null
  lineKind?: 'sale' | 'shipping' | 'discount' | null
  netForeign: DecimalInput
  /** The VAT the source states this money bore; null when it states none (then no VAT cap applies to it). */
  taxForeign?: DecimalInput | null
}

export type OverAllocatedRefundTarget = {
  /** 'shipping', or the order line's description (falling back to its id). */
  label: string
  allocatedNetForeign: Decimal
  remainingNetForeign: Decimal
  chargedNetForeign: Decimal
  /** True when earlier refunds are the reason it no longer fits — worth saying out loud. */
  reducedByPriorRefunds: boolean
  /** `tax`: the net fits but the VAT stated for it does not. The three figures above are then VAT. */
  kind?: 'net' | 'tax'
}

function targetKey(lineId: string | null | undefined, lineKind: string | null | undefined): string | null {
  if (lineKind === 'discount') return null // a mirrored discount is negative money, not a refund target
  if (lineId) return `line:${lineId}`
  if (lineKind === 'shipping') return 'shipping'
  // An unlinked SALE line is un-attributable by construction; the uniform-tax gate governs it, not this.
  return null
}

/**
 * The first target this allocation would over-refund, or null when every one of them fits.
 *
 * Allocations are AGGREGATED per target first: two rows against one line each pass their own balance
 * check and together exceed it.
 */
export function findOverAllocatedRefundTarget(input: {
  order: RefundTargetOrder
  priorRefundLines: readonly PriorRefundTargetLine[]
  allocations: readonly RefundTargetAllocation[]
  epsilon?: number
  /** Order lines whose cumulative refunded VAT is ALSO held to the VAT the line bore (fee lines). */
  taxCappedLineIds?: ReadonlySet<string>
}): OverAllocatedRefundTarget | null {
  const epsilon = toDecimal(input.epsilon ?? REFUND_TARGET_BALANCE_EPSILON)
  const orderLineById = new Map(input.order.lines.map((line) => [line.id, line]))

  const priorByKey = new Map<string, Decimal>()
  const priorTaxByKey = new Map<string, Decimal>()
  for (const priorLine of input.priorRefundLines) {
    const key = targetKey(priorLine.salesOrderLineId, priorLine.lineKind)
    if (!key) continue
    priorByKey.set(key, (priorByKey.get(key) ?? toDecimal(0)).add(toDecimal(priorLine.totalForeign ?? 0)))
    // A prior line that stated no VAT (a manual refund, or any older row) is counted at the order line's own charged rate, which a net within its balance can never push past the line's VAT.
    const orderLine = orderLineById.get(key.slice('line:'.length))
    let priorTax: Decimal | null = priorLine.chargedTaxForeign != null ? toDecimal(priorLine.chargedTaxForeign) : null
    if (priorTax === null && orderLine && toDecimal(orderLine.totalForeign ?? 0).gt(0)) {
      priorTax = toDecimal(priorLine.totalForeign ?? 0).mul(toDecimal(orderLine.taxForeign ?? 0)).div(toDecimal(orderLine.totalForeign ?? 0))
    }
    if (priorTax !== null) priorTaxByKey.set(key, (priorTaxByKey.get(key) ?? toDecimal(0)).add(priorTax))
  }

  const allocatedByKey = new Map<string, Decimal>()
  const allocatedTaxByKey = new Map<string, Decimal>()
  const orderedKeys: string[] = []
  for (const allocation of input.allocations) {
    const key = targetKey(allocation.lineId, allocation.lineKind ?? (allocation.lineId ? 'sale' : null))
    if (!key) continue
    if (!allocatedByKey.has(key)) orderedKeys.push(key)
    allocatedByKey.set(key, (allocatedByKey.get(key) ?? toDecimal(0)).add(toDecimal(allocation.netForeign)))
    if (allocation.taxForeign != null) allocatedTaxByKey.set(key, (allocatedTaxByKey.get(key) ?? toDecimal(0)).add(toDecimal(allocation.taxForeign).abs()))
  }

  for (const key of orderedKeys) {
    const allocated = allocatedByKey.get(key) ?? toDecimal(0)
    const isShipping = key === 'shipping'
    const line = isShipping ? undefined : orderLineById.get(key.slice('line:'.length))
    if (!isShipping && !line) continue // "not on this order" is a different, earlier refusal
    const charged = isShipping ? toDecimal(input.order.shippingForeign ?? 0) : toDecimal(line?.totalForeign ?? 0)
    const prior = priorByKey.get(key) ?? toDecimal(0)
    const remaining = charged.sub(prior)
    if (allocated.sub(remaining).gt(epsilon)) {
      return {
        label: isShipping ? 'shipping' : (line?.description || `line ${line?.id}`),
        allocatedNetForeign: allocated,
        remainingNetForeign: remaining,
        chargedNetForeign: charged,
        reducedByPriorRefunds: prior.gt(0),
      }
    }
    // The VAT cap, for the lines asked for: the VAT stated for this money against what the line's own VAT has left after the VAT earlier refunds returned on it.
    const lineId = key.slice('line:'.length)
    const stated = allocatedTaxByKey.get(key)
    if (!isShipping && line && stated !== undefined && input.taxCappedLineIds?.has(lineId)) {
      const chargedTax = toDecimal(line.taxForeign ?? 0)
      const priorTax = priorTaxByKey.get(key) ?? toDecimal(0)
      const remainingTax = chargedTax.sub(priorTax)
      if (stated.sub(remainingTax).gt(epsilon)) {
        return {
          label: line.description || `line ${line.id}`,
          allocatedNetForeign: stated,
          remainingNetForeign: remainingTax,
          chargedNetForeign: chargedTax,
          reducedByPriorRefunds: priorTax.gt(0),
          kind: 'tax',
        }
      }
    }
  }
  return null
}

/** The operator-facing refusal for an over-allocated target — one wording, wherever it is raised. */
export function overAllocatedRefundTargetMessage(over: OverAllocatedRefundTarget): string {
  if (over.kind === 'tax') {
    return (
      `The VAT refunded on ${over.label} (${over.allocatedNetForeign.toFixed(2)}) is more than it ` +
      `has left to refund (${over.remainingNetForeign.toFixed(2)} of the ${over.chargedNetForeign.toFixed(2)} it bore` +
      `${over.reducedByPriorRefunds ? ', after earlier refunds' : ''}). ` +
      'Split the refund across the parts it actually covered.'
    )
  }
  return (
    `The amount allocated to ${over.label} (${over.allocatedNetForeign.toFixed(2)} net) is more than it ` +
    `has left to refund (${over.remainingNetForeign.toFixed(2)} net` +
    `${over.reducedByPriorRefunds ? ', after earlier refunds' : ''}). ` +
    'Split the refund across the parts it actually covered.'
  )
}

/**
 * WHICH SAFEGUARDS A REFUND CALLER GETS. A refund from the public action (an operator in the UI) is always capped per target and has its
 * itemised sale lines cut from what each order line has left; both only ever REFUSE or REDUCE, so they need no internal capability.
 * An internal caller (storefront sync, chargeback poller, exception-inbox hand recording) states its own reconciled amounts and keeps the
 * caps opt-in: the per-target cap by option, the re-cut never.
 */
export function refundSafeguards(input: { isInternal: boolean; requestedPerTargetCap?: boolean }): {
  enforcePerTargetBalances: boolean
  deriveSaleLineNetsFromStoredBalance: boolean
} {
  return {
    enforcePerTargetBalances: !input.isInternal || input.requestedPerTargetCap === true,
    deriveSaleLineNetsFromStoredBalance: !input.isInternal,
  }
}

/**
 * A REFUND QUANTITY IS NEVER NEGATIVE OR NOT A NUMBER, for any caller. Every internal builder sends the absolute quantity (WooCommerce's negative
 * refund quantities are made positive at the boundary); a negative or non-finite one would be written as is and later offset a real refund in the
 * quantity history (-1 then +2 passes a 1-unit line).
 */
export function invalidQuantityRefusal(lines: readonly { qty: number }[]): string | null {
  return lines.some((line) => !Number.isFinite(line.qty) || line.qty < 0)
    ? 'A refund quantity must be zero or more.'
    : null
}

/**
 * A SHIPPING OR DISCOUNT ROW IS MONEY ONLY: no product and no quantity. Stock return, COGS reversal and the quantity caps all key on a
 * row's productId and qty, so a shipping row carrying a product and a quantity (with a return warehouse) would restock that product while the
 * sale line's money was never refunded. Every caller that builds such rows (chargeback, storefront sync, the inbox) already sends productId
 * null and qty 0; this holds for every caller.
 */
export function nonSaleRowRefusal(lines: readonly { productId?: string | null; qty: number; lineKind?: 'sale' | 'shipping' | 'discount' | null }[]): string | null {
  const bad = lines.find((line) => (line.lineKind === 'shipping' || line.lineKind === 'discount') && (line.productId || line.qty > 0))
  return bad
    ? `A ${bad.lineKind} refund row carries money only: it cannot name a product or a quantity (stock is returned only through sale lines).`
    : null
}

/**
 * WHAT A PUBLIC (operator-typed) REFUND MAY CONTAIN. Itemised order lines only: the refund dialog sends nothing else. A mirrored order
 * discount line (negative money) or a monetary line attributed to no order line would let a caller offset the ceiling, e.g. an unlinked
 * +100 sale line beside a -100 discount line records a refund of 0 while the credit note posts the grossed-up sale line. Storefront
 * sync, the chargeback poller and the exception inbox do send such lines and are not subject to this.
 */
export function publicRefundLineRefusal(lines: readonly { lineId?: string | null; qty: number; lineKind?: 'sale' | 'shipping' | 'discount' | null }[]): string | null {
  if (lines.some((line) => line.lineKind === 'discount')) {
    return 'A refund entered by hand cannot carry a discount line. Refund the order lines themselves.'
  }
  // Each accepted line's kind must match its target: a sale line is an order line (it has an id); shipping is the order's shipping charge (it has none).
  if (lines.some((line) => line.lineKind === 'shipping' && line.lineId)) {
    return 'A shipping refund is against the order\'s shipping charge, not an order line.'
  }
  // A line-linked sale row refunds units: amount-only (quantity 0) rows skip the locked quantity derivation and checks, so they are for internal paths only
  // (storefront sync, the inbox's hand recording); a price-only change by an operator would need its own validated route.
  if (lines.some((line) => (line.lineKind ?? 'sale') === 'sale' && !(line.qty > 0))) {
    return 'Every refunded order line needs a quantity above zero.'
  }
  if (lines.some((line) => !line.lineId && line.lineKind !== 'shipping')) {
    return 'Every refunded line must be a line of the order. An amount attributed to no order line cannot be refunded here.'
  }
  return null
}

/** What the order was paid before VAT in its own currency: money plus counted store credit (`orderRefundTotals`), less VAT, never below 0. */
export function netPaidForeign(order: { totalForeign: DecimalInput; taxForeign: DecimalInput } & StoreCreditFacts): number {
  return orderRefundTotals({ total: order.totalForeign, tax: order.taxForeign, storeCredit: countedStoreCredit(order) }).net.toNumber()
}

/**
 * Whether an operator refund's NET, in the order currency, would pass what the order was paid before VAT in that currency (the column a
 * foreign credit note posts), with every earlier refund row counted. ONE rule for the refund writer and for what the order page offers.
 */
export function exceedsNetPaidForeign(order: Parameters<typeof netPaidForeign>[0] & { /** `netRoundingShortfall` of the order. */ netShortfallForeign?: DecimalInput }, priorNetForeign: number, newNetForeign: number): boolean {
  return priorNetForeign + newNetForeign > netPaidForeign(order) + toDecimal(order.netShortfallForeign ?? 0).toNumber() + REFUND_TARGET_BALANCE_EPSILON
}

/**
 * The part of an order a refund row counts as in the rounding allowance below: the order line, else shipping (ONE charge, whatever rate it is
 * grossed up at, so a rate change between two refunds adds nothing), else its kind at its rate (the discount is taxed once per rate).
 */
export function refundAllowancePart(lineId: string | null | undefined, lineKind: string | null | undefined, rate: number): string {
  if (lineId) return lineId
  return lineKind === 'shipping' ? 'shipping' : `${lineKind ?? 'sale'}:${rate}`
}

/** One minor unit of the currency, and never less than the half penny (0.005) that both checks allow any currency: a unit of 0.001 is finer. */
function leastRoundingAllowance(minorUnits: number): number {
  return Math.max(10 ** -minorUnits, REFUND_TARGET_BALANCE_EPSILON)
}

/**
 * HOW FAR THE REFUNDS OF AN ORDER, VAT INCLUDED, MAY PASS WHAT IT WAS PAID AS ROUNDING. An order stores each part's net and VAT rounded on
 * their own, so a part's net grossed up again can come to half a minor unit, grossed up at its rate, more than was paid for it (20.83 at 20%
 * is 24.996 against 24.99). The allowance is that figure for each DISTINCT part refunded (order line, shipping, discount rate), and never less
 * than `leastRoundingAllowance`. Refunding a part in several steps adds nothing to it: the parts' nets are capped on their own.
 */
export function refundRoundingAllowance(partRates: Iterable<number>, minorUnits: number): number {
  const unit = 10 ** -minorUnits
  let total = 0
  for (const rate of partRates) total += (unit / 2) * (1 + Math.max(0, rate))
  return Math.max(leastRoundingAllowance(minorUnits), total)
}

/**
 * The first order line whose refunds, once the credit note is GROSSED UP, would exceed what the customer paid for it (its stored net plus
 * its stored VAT). The grossing rate is the higher of the line's own charged rate and the rate of the tax code the credit note posts it
 * under (`postedRate`, null when that code cannot be priced), so a code worth more than the line was charged at cannot return more than
 * was paid. Net refunds are already capped per line; this closes the gap a differing posting rate would open. `leastRoundingAllowance`
 * is allowed as rounding, however many refunds the line has had.
 */
export function findGrossOverPaidBalance(input: {
  orderLines: readonly { id: string; description?: string | null; totalForeign?: DecimalInput; taxForeign?: DecimalInput }[]
  priorRefundLines: readonly PriorRefundTargetLine[]
  allocations: readonly RefundTargetAllocation[]
  postedRate: (lineId: string) => number | null
  /** Decimal places of the order's currency. */
  minorUnits: number
}): { label: string; refundedGross: Decimal; paidGross: Decimal } | null {
  const allowance = toDecimal(leastRoundingAllowance(input.minorUnits))
  const net = new Map<string, Decimal>()
  const add = (id: string, value: DecimalInput) => net.set(id, (net.get(id) ?? toDecimal(0)).add(toDecimal(value)))
  for (const prior of input.priorRefundLines) if (prior.salesOrderLineId && prior.lineKind !== 'discount') add(prior.salesOrderLineId, prior.totalForeign ?? 0)
  const touched = new Set<string>()
  for (const allocation of input.allocations) {
    if (!allocation.lineId || allocation.lineKind === 'discount') continue
    add(allocation.lineId, allocation.netForeign)
    touched.add(allocation.lineId)
  }
  for (const line of input.orderLines) {
    if (!touched.has(line.id)) continue
    const chargedNet = toDecimal(line.totalForeign ?? 0)
    const chargedTax = toDecimal(line.taxForeign ?? 0)
    const ownRate = chargedNet.gt(0) ? chargedTax.div(chargedNet) : toDecimal(0)
    const posted = input.postedRate(line.id)
    const rate = posted != null && toDecimal(posted).gt(ownRate) ? toDecimal(posted) : ownRate
    const refundedGross = (net.get(line.id) ?? toDecimal(0)).mul(toDecimal(1).add(rate))
    const paidGross = chargedNet.add(chargedTax)
    if (refundedGross.sub(paidGross).gt(allowance)) {
      return { label: line.description || `line ${line.id}`, refundedGross, paidGross }
    }
  }
  return null
}
