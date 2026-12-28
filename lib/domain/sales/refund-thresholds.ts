import { toDecimal, type DecimalInput } from '@/lib/domain/math/decimal'
import { fullRefundAllowance } from '@/lib/domain/sales/refund-remaining'

/** Whether the net left to refund is within the rounding allowance. */
export function isFullRefundAmount(refundedTotal: DecimalInput, orderTotal: DecimalInput): boolean {
  return toDecimal(orderTotal).sub(toDecimal(refundedTotal)).lte(fullRefundAllowance(orderTotal))
}
