import { Clock } from 'lucide-react'
import { ToneBadge } from '@/components/ui/status-badge'

/** The tooltip on every control an unpaid imported shop order cannot use (the server refuses them too: lib/domain/sales/awaiting-payment.ts). */
export const AWAITING_PAYMENT_HINT = 'This shop order is awaiting payment. It cannot be fulfilled until the storefront reports it paid, or the payment is recorded.'

/** "Awaiting payment": an imported shop order with no payment recorded, so its stock may be reserved but it is not ready to fulfil. */
export function AwaitingPaymentBadge({ compact = false }: { compact?: boolean }) {
  return (
    <ToneBadge tone="warning" size="sm" icon={Clock} data-testid="awaiting-payment-badge" title={AWAITING_PAYMENT_HINT} className={compact ? 'px-1.5 py-0 text-[11px]' : undefined}>
      Awaiting payment
    </ToneBadge>
  )
}
