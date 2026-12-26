/**
 * IS THIS REFUND PAID, AND WHAT WAS PAID: the one reader the return case code asks.
 *
 * A refund that can wait for its payment (`paymentState`) is paid once its settled time is set, on that time. A refund of
 * the old route has no payment state: it is treated as paid, on the day it was recorded (`refundedAt`).
 *
 * The amount is what the customer got back, VAT included. A refund row stores its total WITHOUT VAT, so the gross is
 * known where the storefront stated it, where the order carries no VAT at all, or where the caller has worked it out from
 * the tax codes on the refund's own lines (refund-gross.ts). Otherwise it is null: it is never worked out from a guess at
 * the rate.
 */
import { toDecimal, type Decimal, type DecimalInput } from '@/lib/domain/math/decimal'

export type RefundForPayment = {
  refundedAt: Date
  paymentState: string | null
  settledAt: Date | null
  storeCreditRefund: boolean
  totalForeign: DecimalInput
  totalsBasis: string | null
  statedGrossForeign: DecimalInput | null
  storefrontAmountForeign: DecimalInput | null
  /** What was paid for a refund that waited. */
  paidGrossForeign: DecimalInput | null
}

export type RefundPayment = {
  paid: boolean
  paidAt: Date | null
  paidGrossForeign: Decimal | null
}

export function readRefundPayment(refund: RefundForPayment, order: { taxForeign: DecimalInput }, fromLines: Decimal | null = null): RefundPayment {
  const stated = refund.paidGrossForeign ?? refund.storefrontAmountForeign ?? refund.statedGrossForeign
  const gross = stated != null
    ? toDecimal(stated)
    : refund.totalsBasis === 'NET' && toDecimal(order.taxForeign).isZero()
      ? toDecimal(refund.totalForeign)
      : fromLines
  if (!refund.paymentState) return { paid: true, paidAt: refund.refundedAt, paidGrossForeign: gross }
  const paid = refund.settledAt !== null
  return { paid, paidAt: refund.settledAt, paidGrossForeign: paid ? gross : null }
}
