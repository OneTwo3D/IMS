/**
 * A REFUND OF A RETURN CASE HAS BEEN PAID BY HAND. A person gives the day and the reference of the payment; `settleRefund` (the only writer of "paid")
 * records it and queues the held entries. The caller has checked `sales.refund`.
 *
 * The person states what was paid INCLUDING VAT, as a bank statement shows it. What was asked is passed on unchanged; another figure corrects the
 * refund in proportion before anything is posted.
 */
import { businessDateYmd } from '@/lib/business-date'
import { db } from '@/lib/db'
import { currencyMinorUnits, toDecimal } from '@/lib/domain/math/decimal'
import { ReturnCaseError } from '@/lib/domain/returns/errors'
import { readReturnCasesEnabled } from '@/lib/domain/returns/switch'
import { readPostedInvoiceTaxCodes } from '@/lib/domain/sales/posted-invoice-tax-codes'
import { netForPaidGross } from '@/lib/domain/sales/refund-paid-gross'
import { settleRefund } from '@/lib/domain/sales/refund-settlement'
import { readRefundGrossForeign } from '@/lib/domain/sales/shop-refund-tasks'

export type MarkCaseRefundPaidInput = {
  caseId: string
  refundId: string
  /** The day the money left, YYYY-MM-DD. */
  day: string
  reference: string
  /** What was paid including VAT, in the order currency. Leave out when it is exactly what was asked. */
  paidGross?: number | null
  actorId: string | null
  /** Shop orders: paid from the bank (no shop refund follows), or refunded in the shop (one does). */
  paidIn?: 'BANK' | 'SHOP'
}

export type MarkCaseRefundPaidResult = {
  /** The payment was on record already: nothing was changed. */
  alreadyPaid: boolean
  /** Recorded, and its entries still need "Retry Accounting". */
  warning?: string
}

function refuse(message: string): never {
  throw new ReturnCaseError('payment_refused', message)
}

export async function markCaseRefundPaid(input: MarkCaseRefundPaidInput): Promise<MarkCaseRefundPaidResult> {
  if (!(await readReturnCasesEnabled(db))) throw new ReturnCaseError('switched_off', 'return cases are switched off')
  const refund = await db.salesOrderRefund.findFirst({
    where: { id: input.refundId, returnCaseId: input.caseId, deletedAt: null },
    select: { refundedAt: true, totalForeign: true, orderId: true, order: { select: { currency: true, accountingInvoiceId: true } } },
  })
  if (!refund) throw new ReturnCaseError('refund_not_found', 'This refund request is not on the case (it may have been withdrawn).')
  if (!input.reference.trim()) refuse('Enter the reference of the payment.')
  if (input.day < businessDateYmd(refund.refundedAt)) refuse('The day of payment cannot be before the day the refund was requested.')

  const digits = currencyMinorUnits(refund.order.currency)
  const grossNow = async () => readRefundGrossForeign(db, input.refundId, await readPostedInvoiceTaxCodes(db as never, refund.orderId, refund.order.accountingInvoiceId))
  let paidNet = toDecimal(refund.totalForeign)
  if (input.paidGross != null) {
    const asked = await grossNow()
    if (!Number.isFinite(input.paidGross) || input.paidGross <= 0) refuse('The amount paid must be more than 0.')
    if (!asked || asked.lte(0)) refuse('The amount including VAT cannot be worked out for this refund. Leave the amount empty if exactly what was asked was paid.')
    paidNet = netForPaidGross(paidNet, asked, toDecimal(input.paidGross).toDecimalPlaces(digits))
  }

  const settled = await settleRefund(input.refundId, 'BY_HAND', paidNet.toNumber(), input.day, null, {
    reference: input.reference, actorId: input.actorId, paidIn: input.paidIn,
    paidGross: input.paidGross != null ? toDecimal(input.paidGross).toDecimalPlaces(digits) : null,
  })
  if (!settled.ok) refuse(settled.error)
  // Paid already. A repeat with another figure is not the same payment: say so instead of dropping it.
  if (settled.alreadySettled && input.paidGross != null) {
    const stored = await db.salesOrderRefund.findUniqueOrThrow({ where: { id: input.refundId }, select: { paidGrossForeign: true } })
    const recorded = stored.paidGrossForeign != null ? toDecimal(stored.paidGrossForeign) : await grossNow()
    if (recorded && !toDecimal(input.paidGross).toDecimalPlaces(digits).equals(recorded)) {
      refuse(`This refund is already recorded as paid with ${recorded.toFixed(digits)} including VAT. Nothing was changed.`)
    }
  }
  return { alreadyPaid: settled.alreadySettled, ...(settled.accountingError ? { warning: settled.accountingError } : {}) }
}
