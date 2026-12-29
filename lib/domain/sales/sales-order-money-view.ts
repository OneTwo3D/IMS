/**
 * THE FIGURES A SALES ORDER SHOWS, in ONE basis, derived from the amounts as they are stored.
 *
 * What is stored (createSalesOrder, the WooCommerce importer) and what the ledger is sent:
 *
 *   line.unitPriceForeign, line.discountAmount   the price AS TYPED: gross on a manual order with VAT-inclusive prices, net otherwise
 *   line.totalForeign, line.taxForeign           the line's NET and its VAT, always
 *   order.subtotalForeign                        sum of the line NETS, before the order discount
 *   order.shippingForeign                        NET (grossed up at the order's default rate when the invoice is sent inclusive)
 *   order.discountAmount                         the order discount in the SAME basis as the unit prices (gross when the amounts include VAT)
 *   order.taxForeign                             the order's total VAT (lines + shipping - the VAT in the discount)
 *   order.totalForeign                           the grand total, VAT included: what the invoice books
 *
 * Which basis the typed amounts are in is decided once, by storedAmountsIncludeVat (a WooCommerce order is net whatever the
 * storefront displays). Everything shown follows that one answer:
 *
 *   GROSS basis  every figure includes VAT; a line is its net + ITS OWN VAT (never the header rate: a line can carry a different rate, or 0%),
 *                shipping is grossed up at the order's default rate exactly as the invoice is sent; VAT is "of which", not an addition.
 *   NET basis    every figure excludes VAT; the order's VAT is an addition before the Total.
 *
 * The two ways round the same stored order reconcile to the stored total to the cent. When they do not (a damaged row) the view says so
 * rather than showing a set of figures that does not add up.
 *
 * Pure numbers, no database or Decimal runtime: the order page (a client component), the PDFs and the refund dialog all read this.
 */
import type { ShoppingLinkBasis } from '@/lib/domain/sales/imported-woo-link'
import { orderDiscountReversal, refundableNet } from '@/lib/domain/sales/refund-line-net'
import { planSplitDiscountReversal, type DiscountTaxSplitEntry } from '@/lib/domain/sales/discount-tax-split-plan'
import { closingGross, ownRoundingGross, type RefundClosingFacts } from '@/lib/domain/sales/refund-closing'
import { storedAmountsIncludeVat } from '@/lib/domain/sales/sales-order-vat-basis'

// decimal-boundary-ok: display-only (these are rendering figures, rounded to the minor unit; the stored Decimals are never written back from them)
const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100
const round4 = (n: number): number => Math.round((n + Number.EPSILON) * 10000) / 10000
/** Round to `digits` decimal places (a currency's minor-unit precision). */
const roundTo = (n: number, digits: number): number => {
  const f = 10 ** digits
  return Math.round((n + Number.EPSILON) * f) / f
}

/** Anything off by more than half a minor unit does not reconcile. */
const RECONCILE_TOLERANCE = 0.005

export type MoneyViewLine = {
  id?: string
  qty: number
  unitPriceForeign: number
  discountAmount: number
  totalForeign: number
  taxForeign: number
  /** The line's own rate as a fraction (0.2 = 20%); null when the line names none. */
  taxRatePercent?: number | null
}

export type MoneyViewOrder = {
  pricesIncludeVat: boolean | null | undefined
  shoppingLinks?: ReadonlyArray<ShoppingLinkBasis> | null
  /** The order's default rate as a fraction; null or 0 means "No VAT". */
  taxRatePercent: number | null
  subtotalForeign: number
  discountAmount: number
  shippingForeign: number
  taxForeign: number
  totalForeign: number
  storeCreditForeign?: number | null
  lines: ReadonlyArray<MoneyViewLine>
}

export type SalesOrderMoneyView = {
  basis: 'GROSS' | 'NET'
  /** Short label for a column or a total: "incl. VAT" / "excl. VAT". */
  basisLabel: 'incl. VAT' | 'excl. VAT'
  /** True when the order's VAT is added to the figures before the Total (NET basis); false when it is already inside them (GROSS). */
  vatIsAdditional: boolean
  lines: { unitPrice: number; discount: number; vat: number; total: number }[]
  subtotal: number
  orderDiscount: number
  shipping: number
  vat: number
  storeCredit: number
  total: number
  /** The figure the displayed parts add up to; equal to `total` when the order reconciles. */
  computedTotal: number
  reconciles: boolean
  difference: number
}

export function salesOrderMoneyView(order: MoneyViewOrder): SalesOrderMoneyView {
  const gross = storedAmountsIncludeVat(order)
  const headerRate = Number(order.taxRatePercent ?? 0)
  const lines = order.lines.map((l) => ({
    unitPrice: l.unitPriceForeign,
    discount: l.discountAmount,
    vat: l.taxForeign,
    // GROSS: the line's net and its own VAT. NET: the net.
    total: gross ? round4(l.totalForeign + l.taxForeign) : l.totalForeign,
  }))
  const subtotal = gross ? round4(lines.reduce((s, l) => s + l.total, 0)) : order.subtotalForeign
  // Shipping is stored net and goes out grossed up at the order's default rate (queueSalesInvoiceForOrder).
  const shipping = gross && headerRate > 0 ? round4(order.shippingForeign * (1 + headerRate)) : order.shippingForeign
  const orderDiscount = order.discountAmount
  const vat = order.taxForeign
  const storeCredit = Number(order.storeCreditForeign ?? 0)
  const computedTotal = round4(subtotal - orderDiscount + shipping + (gross ? 0 : vat) - storeCredit)
  const difference = round4(computedTotal - order.totalForeign)
  return {
    basis: gross ? 'GROSS' : 'NET',
    basisLabel: gross ? 'incl. VAT' : 'excl. VAT',
    vatIsAdditional: !gross,
    lines,
    subtotal,
    orderDiscount,
    shipping,
    vat,
    storeCredit,
    total: order.totalForeign,
    computedTotal,
    reconciles: Math.abs(difference) < RECONCILE_TOLERANCE,
    difference,
  }
}

export type TotalsRow = { label: string; amount: number; strong?: boolean }

/**
 * The totals block of a printed document (sales order, invoice), in order. The caller supplies the VAT rows it wants
 * (one per rate, or one in all); they sit BEFORE the Total when VAT is additional and AFTER it, as "included", when it is not.
 */
export function documentTotalsRows(view: SalesOrderMoneyView, vatRows: ReadonlyArray<{ label: string; amount: number }>): TotalsRow[] {
  const suffix = ` (${view.basisLabel})`
  const rows: TotalsRow[] = [{ label: `Subtotal${suffix}`, amount: view.subtotal }]
  if (view.orderDiscount > 0) rows.push({ label: `Discount${suffix}`, amount: -view.orderDiscount })
  if (view.shipping > 0) rows.push({ label: `Shipping${suffix}`, amount: view.shipping })
  if (view.vatIsAdditional) for (const r of vatRows) rows.push(r)
  if (view.storeCredit > 0) rows.push({ label: 'Store credit', amount: -view.storeCredit })
  rows.push({ label: 'Total', amount: view.total, strong: true })
  if (!view.vatIsAdditional) for (const r of vatRows) rows.push({ label: `Includes ${r.label}`, amount: r.amount })
  return rows
}

// ---------------------------------------------------------------------------
// Refunds
// ---------------------------------------------------------------------------

/**
 * A refund line is stored NET and the credit note posts it NET (lineAmountsIncludeTax: false), so the ledger adds the VAT at the
 * rate of the tax code the line posts under: the refunded order line's own rate. That is the figure the customer is credited, and
 * the only one an operator should be shown before confirming.
 */
export type RefundAmounts = { net: number; vat: number; gross: number }

export function lineVatRate(line: Pick<MoneyViewLine, 'totalForeign' | 'taxForeign' | 'taxRatePercent'>, orderRate: number | null): number {
  if (line.taxRatePercent != null) return Number(line.taxRatePercent)
  // A line that names no rate: what it was actually charged, else the order's default.
  if (line.totalForeign > 0) return line.taxForeign / line.totalForeign
  return Number(orderRate ?? 0)
}

/** An earlier refund line against an order line, as stored. */
export type PriorRefundLine = { salesOrderLineId: string | null; qty: number; /** Returned units paid back from a return case: they carry no quantity. */ paidUnits?: number; totalForeign: number; totalBase: number; lineKind?: string | null; discountTaxRateId?: string | null }

/**
 * What refunding `qty` units of an order line credits: cut from what the line has LEFT (the same function the refund service runs under
 * the order lock, lib/domain/sales/refund-line-net.ts), so the figures shown are the ones that will be written unless another refund lands first.
 */
export function refundLineAmounts(
  line: Pick<MoneyViewLine, 'qty' | 'totalForeign' | 'taxForeign' | 'taxRatePercent'> & { id?: string },
  qty: number,
  orderRate: number | null,
  priorRefundLines: ReadonlyArray<PriorRefundLine> = [],
  minorUnits = 2,
): RefundAmounts {
  // (a non-positive qty, or a line with nothing left, is cut to 0 by refundableNet)
  const prior = priorRefundLines.filter((p) => line.id != null && p.salesOrderLineId === line.id)
  const net = refundableNet({
    line: { qty: line.qty, net: line.totalForeign },
    prior: { qty: prior.reduce((s, p) => s + p.qty + (p.paidUnits ?? 0), 0), net: prior.reduce((s, p) => s + p.totalForeign, 0) },
    qty,
    minorUnits,
  })
  return creditAmounts(net, lineVatRate(line, orderRate))
}

/** Net money credited at a rate: VAT rounded per line as the ledger does. */
export function creditAmounts(net: number, rate: number, digits: number = 2): RefundAmounts {
  const vat = roundTo(net * rate, digits)
  return { net, vat, gross: roundTo(net + vat, digits) }
}

export function sumRefundAmounts(parts: ReadonlyArray<RefundAmounts>): RefundAmounts {
  const net = round2(parts.reduce((s, p) => s + p.net, 0))
  const vat = round2(parts.reduce((s, p) => s + p.vat, 0))
  return { net, vat, gross: round2(net + vat) }
}

export type RefundSelection = { lineId: string; qty: number }

/**
 * The refund dialog's lines AS SENT to createRefund, and the figures it shows. What is sent is a PREVIEW: the server cuts each line again
 * from what the order line has left, under the order lock, with the same function. What is displayed is what is sent.
 */
export type RefundRequestPayloadLine = {
  lineId: string | null
  productId: string | null
  description: string
  qty: number
  totalForeign: number
  totalBase: number
  lineKind?: 'shipping'
}

/** The NET shipping charge no refund has given back yet (shipping is stored net). */
export function refundableShippingNet(shippingForeign: number, priorRefundLines: ReadonlyArray<{ lineKind?: string | null; totalForeign: number }>): number {
  const refunded = priorRefundLines.filter((line) => line.lineKind === 'shipping').reduce((sum, line) => sum + line.totalForeign, 0)
  return Math.max(0, round4(shippingForeign - refunded))
}

/**
 * Whether this refund gives back the last of the units: it takes at least one, and no line has a unit left after it (a unit already refunded,
 * or paid back from a return case, is not left).
 */
export function allUnitsBeingRefunded(
  lines: ReadonlyArray<{ id: string; qty: number }>,
  priorRefundLines: ReadonlyArray<{ salesOrderLineId: string | null; qty: number; paidUnits?: number }>,
  selections: ReadonlyArray<RefundSelection>,
): boolean {
  if (!selections.some((selection) => selection.qty > 0)) return false
  return lines.every((line) => {
    const gone = priorRefundLines.filter((prior) => prior.salesOrderLineId === line.id).reduce((sum, prior) => sum + prior.qty + (prior.paidUnits ?? 0), 0)
    const now = selections.filter((selection) => selection.lineId === line.id).reduce((sum, selection) => sum + selection.qty, 0)
    return gone + now >= line.qty - 0.0001
  })
}

/**
 * What the dialog of an order marked fully refunded adds after the amount left, where some or all of it cannot be entered there: no line has a
 * unit left and it is more than the shipping offered. Empty where it can, or may (a unit still to refund).
 */
export function amountLeftNotice(input: {
  lines: ReadonlyArray<{ id: string; qty: number }>
  priorRefundLines: ReadonlyArray<{ salesOrderLineId: string | null; qty: number; paidUnits?: number }>
  amountLeft: number
  shippingLeft: number
}): string {
  const unitsLeft = input.lines.some((line) => {
    const gone = input.priorRefundLines.filter((prior) => prior.salesOrderLineId === line.id).reduce((sum, prior) => sum + prior.qty + (prior.paidUnits ?? 0), 0)
    return line.qty - gone > 0.0001
  })
  if (unitsLeft || input.amountLeft - input.shippingLeft < 0.005) return ''
  return input.shippingLeft > 0
    ? 'Only the shipping charge can be refunded here. The rest belongs to no unit still to refund, so it cannot be refunded in this dialog.'
    : 'It belongs to no unit still to refund and to no shipping charge, so it cannot be refunded in this dialog.'
}

export function buildRefundRequest(
  order: {
    taxRatePercent: number | null
    fxRateToBase: number
    currencyMinorUnits?: number
    priorRefundLines?: ReadonlyArray<PriorRefundLine>
    /** What the order and its earlier refunds come to (`readRefundClosingFacts`): a refund that takes the last of the order is shown at what is left. */
    closing?: RefundClosingFacts | null
    /** The order's discount (its own convention) so the preview includes the share the server reverses. */
    discount?: { amount: number; amountsIncludeVat: boolean; /** The discount's tax split by line rate (an order priced with the apportionment on): the reversal is then cut and taxed per rate, as the server does. */ split?: ReadonlyArray<DiscountTaxSplitEntry> | null }
    lines: ReadonlyArray<MoneyViewLine & { id: string; productId: string | null; description: string; totalBase?: number; taxRateId?: string | null }>
  },
  selections: ReadonlyArray<RefundSelection>,
  /** The NET shipping charge to refund with the lines (order currency); see `refundableShippingNet`. */
  shippingNet = 0,
): {
  lines: RefundRequestPayloadLine[]
  perLine: Record<string, RefundAmounts>
  /** The order discount the server adds back (negative amounts), at the order's default rate; zeros when there is none. */
  discountReversal: RefundAmounts
  total: RefundAmounts
  /** What `total.gross` differs by from the lines' own rounding, because it is what is left of the order (`closingGross`); 0 otherwise. It is
   *  rounding, not VAT: `total.vat` stays the lines' own, so net + VAT + this is the gross. */
  closingAdjustment: number
} {
  const perLine: Record<string, RefundAmounts> = {}
  const lines: RefundRequestPayloadLine[] = []
  // Each row the server writes, with the rate it is taxed at.
  const rated: { net: number; rate: number }[] = []
  for (const sel of selections) {
    const line = order.lines.find((l) => l.id === sel.lineId)
    if (!line) continue
    const amounts = refundLineAmounts(line, sel.qty, order.taxRatePercent, order.priorRefundLines ?? [], order.currencyMinorUnits ?? 2)
    perLine[line.id] = amounts
    if (!(sel.qty > 0)) continue
    rated.push({ net: amounts.net, rate: lineVatRate(line, order.taxRatePercent) })
    lines.push({
      lineId: line.id,
      productId: line.productId,
      description: line.description,
      qty: sel.qty,
      totalForeign: amounts.net,
      totalBase: round4(amounts.net / (order.fxRateToBase || 1)),
    })
  }
  // The share of the order discount the server reverses, from the same function it uses under the lock.
  let discountReversal: RefundAmounts = { net: 0, vat: 0, gross: 0 }
  if (order.discount && order.discount.amount > 0 && order.discount.split && order.discount.split.length > 0) {
    const prior = order.priorRefundLines ?? []
    const fx = order.fxRateToBase
    const refundedNetByLine = new Map(lines.map((l) => [l.lineId as string, l.totalForeign]))
    const plan = planSplitDiscountReversal({
      split: order.discount.split,
      lines: order.lines.map((l) => ({ id: l.id, taxRateId: l.taxRateId ?? null, totalForeign: l.totalForeign })),
      refundedNetByLine,
      prior: prior.map((p) => ({ lineKind: p.lineKind ?? null, salesOrderLineId: p.salesOrderLineId, discountTaxRateId: p.discountTaxRateId ?? null, totalForeign: p.totalForeign, totalBase: p.totalBase })),
      fxRateToBase: fx,
      minorUnits: order.currencyMinorUnits ?? 2,
      reversal: (r) => orderDiscountReversal({ discountAmount: r.discountNet, amountsIncludeVat: false, vatRate: 0, orderSaleNet: r.orderSaleNet, priorSaleNet: r.priorSaleNet, priorDiscountForeign: r.priorDiscountForeign, priorDiscountBase: r.priorDiscountBase, refundedSaleNet: r.refundedSaleNet, fxRateToBase: fx, minorUnits: order.currencyMinorUnits ?? 2 }),
    })
    const parts = plan.map((part) => {
      const rate = part.entry.reverseCharge ? 0 : part.entry.rate
      rated.push({ net: -part.foreign, rate })
      const credit = creditAmounts(part.foreign, rate)
      return { net: -credit.net, vat: -credit.vat, gross: -credit.gross }
    })
    discountReversal = sumRefundAmounts(parts)
  } else if (order.discount && order.discount.amount > 0) {
    const prior = order.priorRefundLines ?? []
    const reversal = orderDiscountReversal({
      discountAmount: order.discount.amount,
      amountsIncludeVat: order.discount.amountsIncludeVat,
      vatRate: Number(order.taxRatePercent ?? 0),
      orderSaleNet: order.lines.reduce((sum, l) => sum + l.totalForeign, 0),
      priorSaleNet: prior.filter((p) => p.lineKind !== 'discount' && p.lineKind !== 'shipping' && p.salesOrderLineId).reduce((sum, p) => sum + p.totalForeign, 0),
      priorDiscountForeign: -prior.filter((p) => p.lineKind === 'discount').reduce((sum, p) => sum + p.totalForeign, 0),
      priorDiscountBase: -prior.filter((p) => p.lineKind === 'discount').reduce((sum, p) => sum + p.totalBase, 0),
      refundedSaleNet: lines.reduce((sum, l) => sum + l.totalForeign, 0),
      fxRateToBase: order.fxRateToBase,
      minorUnits: order.currencyMinorUnits ?? 2,
    })
    if (reversal.foreign > 0) {
      rated.push({ net: -reversal.foreign, rate: Number(order.taxRatePercent ?? 0) })
      const credit = creditAmounts(reversal.foreign, Number(order.taxRatePercent ?? 0))
      discountReversal = { net: -credit.net, vat: -credit.vat, gross: -credit.gross }
    }
  }
  // Shipping is added after the discount is worked out: the discount is shared over the goods only.
  const shipping = shippingNet > 0 ? creditAmounts(shippingNet, Number(order.taxRatePercent ?? 0), order.currencyMinorUnits ?? 2) : null
  if (shipping) {
    lines.push({ lineId: null, productId: null, description: 'Shipping', qty: 0, totalForeign: shippingNet, totalBase: round4(shippingNet / (order.fxRateToBase || 1)), lineKind: 'shipping' })
  }
  if (shipping) rated.push({ net: shippingNet, rate: Number(order.taxRatePercent ?? 0) })
  const total = sumRefundAmounts([...Object.values(perLine), discountReversal, ...(shipping ? [shipping] : [])])
  if (order.closing && lines.length > 0) {
    const minorUnits = order.currencyMinorUnits ?? 2
    const thisGross = ownRoundingGross(rated, minorUnits)
    const figure = closingGross({ ...order.closing, thisNet: total.net, thisGross, thisParts: rated.length, minorUnits })
    if (figure.applies) {
      return { lines, perLine, discountReversal, total: { net: total.net, vat: roundTo(thisGross - total.net, minorUnits), gross: figure.gross }, closingAdjustment: figure.adjustment }
    }
  }
  return { lines, perLine, discountReversal, total, closingAdjustment: 0 }
}

/**
 * A recorded refund line as its credit note posts it, resolved on the SERVER from what is persisted (see credit-note-display.ts):
 * `postedNet` is the column the credit note actually carries (the base column on a base-currency order, the foreign one otherwise) and
 * `vatRate` the rate of the tax code the line was snapshotted under, or null when that code cannot be priced.
 */
export type CreditNoteLineFacts = { salesOrderLineId: string | null; postedNet: number; vatRate: number | null; vatRateEstimated?: boolean }

/**
 * A recorded refund as its credit note carries it: the posted net of each line with the VAT the ledger adds at the rate of its persisted
 * posting tax code. A line whose code cannot be priced falls back to the refunded order line's own rate (the order's default rate for a
 * line that links to none, such as a shipping refund).
 */
export function creditNoteAmounts(
  order: { taxRatePercent: number | null; lines: ReadonlyArray<MoneyViewLine & { id: string }> },
  refund: { lines: ReadonlyArray<CreditNoteLineFacts> },
  /** The currency's minor-unit digits (default 2); a 3- or 4-decimal currency must pass its own or its figures round to the penny. */
  digits: number = 2,
): { perLine: RefundAmounts[]; total: RefundAmounts } {
  const rateOf = (rl: CreditNoteLineFacts): number => {
    const orderLine = rl.salesOrderLineId ? order.lines.find((l) => l.id === rl.salesOrderLineId) : undefined
    return rl.vatRate ?? (orderLine ? lineVatRate(orderLine, order.taxRatePercent) : Number(order.taxRatePercent ?? 0))
  }
  // Per-line figures are for display (each rounded to the minor unit); the TOTAL is summed from the unrounded 4 dp amounts and rounded once, so
  // many tiny lines do not drift by a rounding error each.
  const perLine = refund.lines.map((rl) => creditAmounts(roundTo(rl.postedNet, digits), rateOf(rl), digits))
  const rawNet = refund.lines.reduce((s, rl) => s + rl.postedNet, 0)
  const rawVat = perLine.reduce((s, l) => s + l.vat, 0)
  return { perLine, total: { net: roundTo(rawNet, digits), vat: roundTo(rawVat, digits), gross: roundTo(rawNet + rawVat, digits) } }
}
