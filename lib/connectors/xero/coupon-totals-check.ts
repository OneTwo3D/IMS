import { roundQuantity, toDecimal } from '@/lib/domain/math/decimal'
import { loadStoredXeroRateOf } from './tax-rate-lookup'

/**
 * THE POST-RESPONSE CHECK OF A COUPON-DISCOUNT-SHAPED DOCUMENT. The shape relies on IMS's model of how Xero totals a document that carries an explicit `TaxAmount` on its discount lines
 * (per line to the penny, an explicit TaxAmount overriding the computed tax). Until that is proven on the demo organisation, and as a standing safety net after, the document Xero RETURNS is
 * compared with the total and tax the model gives for the body that was SENT. A difference changes nothing (no reversal): the caller raises an ERROR and an operator inbox row so it is seen.
 */
type Line = { Quantity?: number; UnitAmount?: number; DiscountAmount?: number; TaxType?: string; TaxAmount?: number }

/** The total and tax the model predicts for a sent body, or null when a tax rate is not known. Pure. */
export function modelSentDocumentTotals(body: Record<string, unknown>, rateOf: (taxType: string) => number | null): { total: string; tax: string } | null {
  const inclusive = body.LineAmountTypes === 'Inclusive'
  let amounts = toDecimal(0)
  let tax = toDecimal(0)
  for (const line of (body.LineItems as Line[] | undefined) ?? []) {
    const amount = roundQuantity(toDecimal(line.Quantity ?? 0).mul(toDecimal(line.UnitAmount ?? 0)).sub(toDecimal(line.DiscountAmount ?? 0)), 2)
    const type = (line.TaxType ?? '').trim()
    const rate = type === 'NONE' ? 0 : type === '' ? null : rateOf(type)
    let lineTax: ReturnType<typeof toDecimal>
    if (line.TaxAmount !== undefined) lineTax = toDecimal(line.TaxAmount)
    else if (rate === null) return null
    else if (rate === 0) lineTax = toDecimal(0)
    else {
      const r = toDecimal(rate)
      lineTax = inclusive ? roundQuantity(amount.sub(amount.div(toDecimal(1).add(r.div(100)))), 2) : roundQuantity(amount.mul(r).div(100), 2)
    }
    amounts = amounts.add(amount)
    tax = tax.add(lineTax)
  }
  return { total: (inclusive ? amounts : amounts.add(tax)).toFixed(2), tax: tax.toFixed(2) }
}

/** null when Xero's returned Total and TotalTax equal the model's (or cannot be compared); else the operator-facing sentence. */
export async function couponTotalsMismatch(what: string, sent: Record<string, unknown>, returned: { Total?: number; TotalTax?: number }): Promise<string | null> {
  if (typeof returned.Total !== 'number' || typeof returned.TotalTax !== 'number') return null
  const rates = await loadStoredXeroRateOf()
  if (!rates.ok) return null
  const modelled = modelSentDocumentTotals(sent, rates.rateOf)
  if (!modelled) return null
  const dTotal = toDecimal(returned.Total).sub(modelled.total).abs()
  const dTax = toDecimal(returned.TotalTax).sub(modelled.tax).abs()
  if (dTotal.lt('0.005') && dTax.lt('0.005')) return null
  return `${what} was posted with its coupon discount on the discount account, but Xero's returned total ${returned.Total.toFixed(2)} and VAT ${returned.TotalTax.toFixed(2)} differ from the ${modelled.total} and ${modelled.tax} IMS predicted for the document it sent. Nothing was reversed. Check the document in Xero (its VAT per tax type and the 200/220 split) before relying on the shape.`
}
