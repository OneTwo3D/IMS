import { roundQuantity, toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import type { InvoiceLine } from '../types'
import { couponLineTakesDiscountShape, couponSplitAmount } from '@/lib/domain/accounting/coupon-discount-shape'
import { xeroUnitDpFields, type XeroTaxRateOf } from './write-path'

/**
 * THE COUPON DISCOUNT SHAPE of a sales invoice (lib/domain/accounting/coupon-discount-shape.ts): a goods line that carries a per-line discount is sent GROSS (no
 * `DiscountAmount`), and the discount is its own negative line on the discount account at the SAME tax type. This module decides which lines split and what each discount
 * line carries; invoices.ts places them.
 *
 * TAX MUST NOT CHANGE. The document sent in the old shape has, per line, tax(round2(Q x U - D)); the split has tax(round2(Q x U)) on the goods line and -tax(D) on the discount line.
 * Xero rounds tax PER LINE, so the two can differ by a penny (for example 20% on 0.10 gross, 0.05 discount: 0.02 - 0.01 = 0.01 against tax(0.05) = 0.01, but 33.33 / 10.01 pairs
 * do not always agree). The discount line therefore always carries an explicit `TaxAmount` (netted tax less goods tax), so the pair adds up to exactly the old line's tax. The rate of every
 * non-NONE tax type of a split line must be known (the stored Xero tax-rate list); a type whose rate is not known REFUSES the document, never posts a guess.
 * The tax model is the one `predictXeroDocumentTotal` uses (write-path.ts): per line, 2dp; Exclusive adds round2(amount x rate); Inclusive carves round2(amount - amount / (1 + rate)) out.
 */

export class XeroCouponDiscountShapeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'XeroCouponDiscountShapeError'
  }
}

export function isXeroCouponDiscountShapeError(error: unknown): error is XeroCouponDiscountShapeError {
  return error instanceof XeroCouponDiscountShapeError
}

const money = (value: Decimal): Decimal => roundQuantity(value, 2)

/** The discount as the connector sends it: whole pennies. Same rule as write-path.ts's `sentDiscount`. */
function sentDiscountOf(line: { discountAmount?: number | null }): Decimal {
  return line.discountAmount && line.discountAmount > 0 ? toDecimal(Math.round(line.discountAmount * 100) / 100) : toDecimal(0)
}

export type CouponDiscountSplit = {
  /** Index of the goods line (into `data.lines`) whose `DiscountAmount` is NOT sent. */
  lineIndex: number
  /** The negative discount line, ready for the payload. */
  discountLine: Record<string, unknown>
  /** What stays NETTED on the goods line as its `DiscountAmount`: the discount that did not come from a coupon (a discount added by hand). Zero = the goods line is sent gross, as for every coupon-only line. */
  keptDiscount: number
}

/** True when the line is a discount the shape moves (the rule shared with the importer's stamp). */
export function lineTakesDiscountShape(line: InvoiceLine): boolean {
  return couponLineTakesDiscountShape(line)
}

function taxOf(amount: Decimal, rate: number, inclusive: boolean): Decimal {
  if (rate === 0) return toDecimal(0)
  const r = toDecimal(rate)
  return inclusive ? money(amount.sub(amount.div(toDecimal(1).add(r.div(100))))) : money(amount.mul(r).div(100))
}

export function planCouponDiscountLines(input: {
  lines: readonly InvoiceLine[]
  inclusive: boolean
  discountAccountCode: string
  rateOf: XeroTaxRateOf | undefined
  what: string
}): CouponDiscountSplit[] {
  const out: CouponDiscountSplit[] = []
  input.lines.forEach((line, lineIndex) => {
    if (!lineTakesDiscountShape(line)) return
    const type = (line.taxType ?? '').trim()
    const rate = type === 'NONE' ? 0 : type === '' ? null : (input.rateOf?.(type) ?? null)
    if (rate === null) {
      throw new XeroCouponDiscountShapeError(`${input.what} cannot be posted with its coupon discount on the discount account: the rate of ${type === '' ? 'a line with no tax type' : `tax type ${type}`} is not known (it is not in the stored Xero tax-rate list, or it has several components), so the tax cannot be proved identical to the netted document. Nothing was sent.`)
    }
    const discount = sentDiscountOf(line)
    // Only the coupon-attributed part moves; a discount an operator added by hand stays netted on the goods line (zero for a line that records no such part, the whole discount moving as ever).
    const split = couponSplitAmount(line)
    const kept = discount.sub(split)
    const unit = toDecimal(xeroUnitDpFields(line.quantity, line.unitAmount).UnitAmount)
    const gross = money(toDecimal(line.quantity).mul(unit))
    const taxNetted = taxOf(gross.sub(discount), rate, input.inclusive)
    const taxGoods = taxOf(gross.sub(kept), rate, input.inclusive)
    const discountLine: Record<string, unknown> = {
      Description: `Coupon discount: ${line.description}`,
      Quantity: 1,
      UnitAmount: split.negated().toNumber(),
      AccountCode: input.discountAccountCode,
      TaxType: line.taxType,
      // ALWAYS explicit: the pair carries exactly the netted line's tax whatever way Xero rounds a negative amount.
      TaxAmount: taxNetted.sub(taxGoods).toNumber(),
    }
    out.push({ lineIndex, discountLine, keptDiscount: kept.toNumber() })
  })
  return out
}

export type CreditNoteCouponSplit = {
  /** Index of the credit-note line (into `data.lines`) that is sent at its full price. */
  lineIndex: number
  /** The Quantity and 4dp UnitAmount that line is sent with: its netted amount plus the share, to the penny. */
  goods: { Quantity: number; UnitAmount: number }
  /** The discount line, on the discount account, same tax type, carrying the explicit tax that keeps the pair equal to the netted line. */
  discountLine: Record<string, unknown>
}

/**
 * THE COUPON DISCOUNT SHAPE OF A SALES CREDIT NOTE. A line of the credit note (`unitAmount` x `quantity`, the netted amount N the ledger would credit today) that hands back a share D of
 * the coupon discount is sent as the goods at N + D on the line's own account, plus a line of -D on the discount account at the SAME tax type: a mirror of the invoice, which posted the goods
 * gross and the discount as its own negative line. The pair carries exactly the tax the netted line carries, because the discount line has an explicit `TaxAmount` of (tax of N) less (tax of
 * N + D), each as Xero rounds it (per line, to the penny), so the document's total and tax are those of the netted credit note whatever way Xero rounds a negative amount. The goods line's
 * quantity is never altered: its unit price is (N + D) / quantity at four places, and a line whose price cannot reproduce N + D to the penny at that precision is refused.
 */
export function planCreditNoteCouponLines(input: {
  lines: readonly InvoiceLine[]
  inclusive: boolean
  discountAccountCode: string
  rateOf: XeroTaxRateOf | undefined
  what: string
}): CreditNoteCouponSplit[] {
  const out: CreditNoteCouponSplit[] = []
  input.lines.forEach((line, lineIndex) => {
    const share = line.couponDiscountShare && line.couponDiscountShare > 0 ? toDecimal(Math.round(line.couponDiscountShare * 100) / 100) : toDecimal(0)
    if (share.lte(0)) return
    const type = (line.taxType ?? '').trim()
    const rate = type === 'NONE' ? 0 : type === '' ? null : (input.rateOf?.(type) ?? null)
    if (rate === null) {
      throw new XeroCouponDiscountShapeError(`${input.what} cannot be posted with its coupon discount on the discount account: the rate of ${type === '' ? 'a line with no tax type' : `tax type ${type}`} is not known (it is not in the stored Xero tax-rate list, or it has several components), so the tax cannot be proved identical to the netted credit note. Nothing was sent.`)
    }
    const net = money(toDecimal(line.quantity).mul(toDecimal(xeroUnitDpFields(line.quantity, line.unitAmount).UnitAmount)))
    const gross = net.add(share)
    const unit = roundQuantity(gross.div(toDecimal(line.quantity)), 4)
    if (!money(toDecimal(line.quantity).mul(unit)).eq(gross)) {
      throw new XeroCouponDiscountShapeError(`${input.what} cannot be posted with its coupon discount on the discount account: line "${line.description}" (quantity ${line.quantity}) cannot be priced at ${gross.toFixed(2)} to four decimal places, so its goods and discount lines would not add up to the credit note's amount. Nothing was sent.`)
    }
    const discountLine: Record<string, unknown> = {
      Description: `Coupon discount: ${line.description}`,
      Quantity: 1,
      UnitAmount: share.negated().toNumber(),
      AccountCode: input.discountAccountCode,
      TaxType: line.taxType,
      TaxAmount: taxOf(net, rate, input.inclusive).sub(taxOf(gross, rate, input.inclusive)).toNumber(),
    }
    out.push({ lineIndex, goods: { Quantity: line.quantity, UnitAmount: unit.toNumber() }, discountLine })
  })
  return out
}
