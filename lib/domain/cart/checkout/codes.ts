/**
 * EVERY CODE `cart_checkouts.last_error_code` CAN HOLD. Whoever writes the column takes the code from this type, so that a new one is added here, and
 * the table of sentences for staff (staff-sentences.ts) does not compile until it has one. All are reasons of a flag but `provider_unreachable`,
 * which only says why a payment is still pending,
 * and `capture_unanswered` on a capture the job is still asking for.
 */
export const CHECKOUT_CODES = [
  // payment (pay.ts)
  'payment_mismatch', 'payment_reversed', 'duplicate_payment', 'payment_unclear', 'input_gone', 'provider_unreachable',
  // completion and capture (complete.ts)
  'credit_not_supported', 'order_cancelled', 'capture_failed', 'capture_not_recorded', 'paid_date_removed', 'receipt_exists',
  'settlement_rate_missing', 'customer_erased', 'frozen_input_unreadable', 'invoice_not_queued', 'completion_failed', 'regime_disagrees', 'captured_after_check', 'capture_unknown_after_check',
  // completion: a setting the order's invoice needs is not there (complete.ts)
  'invoice_vat_account_missing', 'invoice_fee_account_missing', 'invoice_rounding_account_missing', 'invoice_tax_type_unproven',
  'invoice_shipping_account_missing', 'invoice_discount_account_missing', 'invoice_reverse_charge_type_missing', 'invoice_rate_scheme_incomplete',
  'invoice_connector_unsupported', 'invoice_fee_taxed_outside_scheme', 'invoice_tax_code_missing',
  'invoice_gift_card_account_missing',
  'invoice_gift_card_taxed',
  // recovery (recovery.ts)
  'payment_overdue', 'capture_unanswered', 'capture_not_possible',
] as const

export type CheckoutCode = (typeof CHECKOUT_CODES)[number]

/**
 * The codes that say the money may be taken. None of them is replaced by one that says it was not: a later refusal tells nothing about the request
 * they stand for, and only a confirmation of the provider or a person settles it.
 */
export const MONEY_MAY_BE_TAKEN: readonly string[] = ['capture_not_recorded', 'capture_unknown_after_check', 'capture_unanswered'] satisfies CheckoutCode[]

/** What `order_gone` says, wherever it is answered. */
export const ORDER_GONE_MESSAGE = 'The order of this checkout no longer exists.'
