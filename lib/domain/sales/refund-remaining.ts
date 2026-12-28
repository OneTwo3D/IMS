import { toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { REFUND_TOTAL_EPSILON } from '@/lib/domain/sales/o2c-guards'

/**
 * WHAT MAY BE LEFT OF AN ORDER THAT STILL COUNTS AS FULLY REFUNDED: 0.1% of its net total, never less than the slack the "too much" check
 * has (`REFUND_TOTAL_EPSILON`) and never more than 5p, in base currency. It is there for rounding only, so a charge of more than 5p keeps
 * the order open however large the order is.
 */
export function fullRefundAllowance(orderTotal: DecimalInput): Decimal {
  const share = toDecimal(orderTotal).mul('0.001')
  if (share.lt(REFUND_TOTAL_EPSILON)) return toDecimal(REFUND_TOTAL_EPSILON)
  return share.gt(MAX_ALLOWANCE) ? toDecimal(MAX_ALLOWANCE) : share
}

const MAX_ALLOWANCE = '0.05'
