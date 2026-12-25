/**
 * IS THIS REFUND PAID, AND WHAT WAS PAID: the one reader the return case code asks.
 *
 * UNTIL A REFUND CAN WAIT FOR ITS PAYMENT (there is no payment state on the refund yet), this answers for EVERY refund:
 * paid, on the day the refund was recorded (`refundedAt`). That is the rule for a refund of the old route, which is
 * treated as paid. The change that adds the payment state must rewrite this function (paid = the settled time is set,
 * an empty state = old route = paid) and nothing else in the return case code.
 *
 * The amount is what the customer got back, VAT included. A refund row stores its total WITHOUT VAT, so the gross is
 * known only where the storefront stated it, or where the order carries no VAT at all. Otherwise it is null: it is never
 * worked out from a guess at the rate.
 */
import { toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'

export type RefundForPayment = {
  refundedAt: Date
  storeCreditRefund: boolean
  totalForeign: DecimalInput
  totalsBasis: string | null
  statedGrossForeign: DecimalInput | null
  storefrontAmountForeign: DecimalInput | null
}

export type RefundPayment = {
  paid: boolean
  paidAt: Date | null
  paidGrossForeign: Decimal | null
}

export function readRefundPayment(refund: RefundForPayment, order: { taxForeign: DecimalInput }): RefundPayment {
  const stated = refund.storefrontAmountForeign ?? refund.statedGrossForeign
  const gross = stated != null
    ? toDecimal(stated)
    : refund.totalsBasis === 'NET' && toDecimal(order.taxForeign).isZero()
      ? toDecimal(refund.totalForeign)
      : null
  return { paid: true, paidAt: refund.refundedAt, paidGrossForeign: gross }
}
