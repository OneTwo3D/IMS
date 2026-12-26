/**
 * What a payment provider says of a payment, apart from providers/payment.ts so that the providers it imports can read the list too.
 * `amount` and `currency` are judged only where the state is `authorised`: elsewhere a provider may answer 0.
 */
export const PAYMENT_STATES = ['authorised', 'failed', 'pending'] as const
export type PaymentState = (typeof PAYMENT_STATES)[number]
