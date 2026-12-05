import { roundQuantity, toDecimal, type Decimal } from '@/lib/domain/math/decimal'
import type { InvoiceLine } from '../types'
import { xeroUnitDpFields, type XeroTaxRateOf } from './write-path'

/**
 * THE COUPON DISCOUNT SHAPE of a sales invoice (lib/domain/accounting/coupon-discount-shape.ts): a goods line that carries a per-line discount is sent GROSS (no
 * `DiscountAmount`), and the discount is its own negative line on the discount account at the SAME tax type. This module decides which lines split and what each discount
 * line carries; invoices.ts places them.
 *
 * TAX MUST NOT CHANGE. The document sent in the old shape has, per line, tax(round2(Q x U - D)); the split has tax(round2(Q x U)) on the goods line and -tax(D) on the discount line.
 * Xero rounds tax PER LINE, so the two can differ by a penny (for example 20% on 0.10 gross, 0.05 discount: 0.02 - 0.01 = 0.01 against tax(0.05) = 0.01, but 33.33 / 10.01 pairs
 * do not always agree). Where they differ, the discount line carries an explicit `TaxAmount` that makes the pair add up to exactly the old line's tax. The rate of every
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
}

/** True when the line is a discount the shape moves: a positive discount that leaves something to sell (a line discounted to nothing is a free item, not a discount). */
export function lineTakesDiscountShape(line: InvoiceLine): boolean {
  const discount = sentDiscountOf(line)
  if (discount.lte(0)) return false
  const gross = money(toDecimal(line.quantity).mul(toDecimal(xeroUnitDpFields(line.quantity, line.unitAmount).UnitAmount)))
  return gross.sub(discount).gt(0)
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
    const unit = toDecimal(xeroUnitDpFields(line.quantity, line.unitAmount).UnitAmount)
    const gross = money(toDecimal(line.quantity).mul(unit))
    const taxNetted = taxOf(gross.sub(discount), rate, input.inclusive)
    const taxGoods = taxOf(gross, rate, input.inclusive)
    const taxDiscountNatural = taxOf(discount, rate, input.inclusive).negated()
    const discountLine: Record<string, unknown> = {
      Description: `Coupon discount: ${line.description}`,
      Quantity: 1,
      UnitAmount: discount.negated().toNumber(),
      AccountCode: input.discountAccountCode,
      TaxType: line.taxType,
    }
    // Only when the per-line rounding would move the tax by a penny: the pair then carries exactly the netted line's tax.
    if (!taxGoods.add(taxDiscountNatural).eq(taxNetted)) discountLine.TaxAmount = taxNetted.sub(taxGoods).toNumber()
    out.push({ lineIndex, discountLine })
  })
  return out
}
