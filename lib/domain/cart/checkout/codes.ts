/**
 * EVERY CODE `cart_checkouts.last_error_code` CAN HOLD. Whoever writes the column takes the code from this type, so that a new one is added here, and
 * the table of sentences for staff (staff-sentences.ts) does not compile until it has one. All are reasons of a flag but `provider_unreachable`,
 * which only says why a payment is still pending.
 */
export const CHECKOUT_CODES = [
  // payment (pay.ts)
  'payment_mismatch', 'payment_reversed', 'duplicate_payment', 'payment_unclear', 'input_gone', 'provider_unreachable',
  // completion and capture (complete.ts)
  'credit_not_supported', 'order_cancelled', 'capture_failed', 'capture_not_recorded', 'paid_date_removed', 'receipt_exists',
  'settlement_rate_missing', 'customer_erased', 'frozen_input_unreadable', 'invoice_not_queued', 'completion_failed',
  // recovery (recovery.ts)
  'payment_overdue', 'capture_unanswered', 'capture_not_possible',
] as const

export type CheckoutCode = (typeof CHECKOUT_CODES)[number]
