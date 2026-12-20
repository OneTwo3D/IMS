import { Clock } from 'lucide-react'

/** The tooltip on every control an unpaid imported shop order cannot use (the server refuses them too: lib/domain/sales/awaiting-payment.ts). */
export const AWAITING_PAYMENT_HINT = 'This shop order is awaiting payment. It cannot be fulfilled until the storefront reports it paid, or the payment is recorded.'

/** "Awaiting payment": an imported shop order with no payment recorded, so its stock may be reserved but it is not ready to fulfil. */
export function AwaitingPaymentBadge({ compact = false }: { compact?: boolean }) {
  return (
    <span
      data-testid="awaiting-payment-badge"
      title={AWAITING_PAYMENT_HINT}
      className={`inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-50 font-medium text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200 ${compact ? 'px-1.5 py-0 text-[11px]' : 'px-2 py-0.5 text-xs'}`}
    >
      <Clock className="h-3 w-3" />Awaiting payment
    </span>
  )
}
