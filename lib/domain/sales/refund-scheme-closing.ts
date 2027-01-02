/**
 * THE EU IOSS / VOEC / DDP REFUND THAT TAKES THE LAST OF AN ORDER is recorded at what is left of the order's total with VAT, so that the credit
 * notes of its part refunds add up to the invoice exactly. A scheme refund freezes its gross (`statedGrossForeign`) from its own lines, rounded
 * once per refund, while the invoice totals the order as it was stored (VAT rounded line by line, plus its rounding line): together the
 * refunds could miss it by a penny either way. Pure; the refund writer calls it under the order lock.
 *
 * It is `closingGross`, the rule every other refund of the last of an order follows, with the scheme's own conditions: every earlier live refund
 * states its gross (else what is left is not known), and the figure must be one the credit note treatment accepts. Where any condition fails,
 * the refund keeps its own figure.
 *
 * A GIFT CARD (and a fee charged no VAT) still to be refunded is set aside: its own refund bears no VAT and goes back at exactly its price, so it
 * can take up no penny. The refund that takes the last of everything ELSE is then the one recorded at what is left. Without this, an order whose
 * card was refunded last came out a penny or two off its invoice.
 */
import { refundTaxAndTotal, schemeRefundToleranceMinorUnits } from '@/lib/domain/accounting/eu-vat-credit-note'
import { predictedUntaxedTotal } from '@/lib/domain/accounting/eu-vat-treatment'
import { currencyMinorUnits, toDecimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { closingFactsOf, closingGross, netRoundingExcess, type NetShortfallOrder } from '@/lib/domain/sales/refund-remaining'

export type SchemePriorRefund = {
  totalForeign: DecimalInput; totalsBasis: string | null; statedGrossForeign: DecimalInput | null; parts: number
  /** Read for the lines charged no VAT only. */
  lines?: ReadonlyArray<{ salesOrderLineId: string | null; totalForeign: DecimalInput }>
}

export function schemeClosingGross(input: {
  order: NetShortfallOrder & { fxRateToBase: DecimalInput; lines: ReadonlyArray<unknown> }
  /** Every earlier refund of the order that is not deleted. */
  priors: ReadonlyArray<SchemePriorRefund>
  own: {
    /** The figure the refund would be frozen at from its own lines. */
    gross: number
    manualRefund: boolean
    lines: ReadonlyArray<{ lineId?: string | null; qty: number; totalForeign: number; rate: DecimalInput }>
  }
  /** The order's lines charged no VAT that its invoice carries on No VAT (gift cards, untaxed fees). */
  noVatLines?: ReadonlyArray<{ id: string; totalForeign: DecimalInput }>
}): { grossForeign: number; adjustmentForeign: number } | null {
  const { order, priors, own } = input
  if (priors.some((prior) => prior.statedGrossForeign === null)) return null
  const facts = closingFactsOf(order, priors.map((prior) => ({
    totalForeign: prior.totalForeign, totalsBasis: prior.totalsBasis, gross: prior.statedGrossForeign, parts: prior.parts,
    // `closingFactsOf` absorbs nothing beside a scheme refund for an ordinary one; here every figure is a stated one.
    schemeTreatedAt: null,
  })))
  if (!facts) return null
  const minorUnits = currencyMinorUnits(order.currency)
  const net = own.lines.reduce((sum, line) => sum + line.totalForeign, 0)
  const against = (setAside: number) => closingGross({
    ...facts,
    orderGross: toDecimal(facts.orderGross).minus(setAside).toNumber(),
    orderNet: toDecimal(facts.orderNet).minus(setAside).toNumber(),
    // Net is still to be refunded only where PARTS are: a penny the total holds above them (the invoice's rounding line) is no part to refund.
    netShortfall: toDecimal(facts.netShortfall).minus(netRoundingExcess(order)).toNumber(),
    thisNet: Math.round(net * 10000) / 10000, thisGross: own.gross, thisParts: own.lines.length, minorUnits,
  })
  let figure = against(0)
  // Not on a discounted order: nothing says how much of the discount a gift card bore (gift-card-refund-rules.ts).
  if (!figure.closes && !toDecimal(order.discountAmount ?? 0).gt(0)) {
    const refunded = [...priors.flatMap((prior) => prior.lines ?? []), ...own.lines.map((line) => ({ salesOrderLineId: line.lineId, totalForeign: line.totalForeign }))]
    const outstanding = (input.noVatLines ?? []).reduce((sum, line) => {
      const left = refunded.reduce((rest, row) => (row.salesOrderLineId === line.id ? rest.minus(toDecimal(row.totalForeign)) : rest), toDecimal(line.totalForeign))
      return left.gt(0) ? sum.plus(left) : sum
    }, toDecimal(0))
    if (outstanding.gt(0)) figure = against(outstanding.toNumber())
  }
  if (!figure.applies || figure.adjustment === 0) return null

  // The figures the credit note treatment will work from: each line as the payload sends it (quantity x the stored unit amount).
  const sent = own.lines.map((line) => (line.qty > 0
    ? { quantity: line.qty, unitAmount: toDecimal(line.totalForeign).div(line.qty).toDecimalPlaces(6).toNumber(), rate: line.rate }
    : { quantity: 1, unitAmount: line.totalForeign, rate: line.rate }))
  const documentNet = predictedUntaxedTotal({ currency: order.currency, lines: sent.map((line) => ({ quantity: line.quantity, unitAmount: line.unitAmount, accountCode: '' })) })
  const pricedTax = sent.reduce((sum, line) => sum.plus(toDecimal(line.quantity).times(toDecimal(line.unitAmount)).times(toDecimal(line.rate))), toDecimal(0))
  // A refund that bears no VAT (gift cards, untaxed fees) gets no VAT line from a penny of rounding.
  if (documentNet === null || !pricedTax.gt(0)) return null
  const accepted = refundTaxAndTotal({
    net: documentNet, pricedTax, rawGross: documentNet.plus(pricedTax), statedGross: toDecimal(figure.gross), currency: order.currency,
    toleranceMinorUnits: schemeRefundToleranceMinorUnits({ refundLines: own.lines.length, orderLines: order.lines.length, manualRefund: own.manualRefund }),
  })
  return accepted.ok ? { grossForeign: figure.gross, adjustmentForeign: figure.adjustment } : null
}
