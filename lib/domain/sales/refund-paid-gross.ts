/** A payment is stated with VAT; a refund is stored without. The one conversion: nothing else scales a paid amount. */
import { toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'

/** The net of `paidGross` for a refund of `net` that comes to `gross` with VAT: the stored net itself where the amount is the same. */
export function netForPaidGross(net: DecimalInput, gross: Decimal, paidGross: DecimalInput): Decimal {
  const paid = toDecimal(paidGross)
  return paid.equals(gross) ? toDecimal(net) : toDecimal(net).mul(paid).div(gross).toDecimalPlaces(4)
}
