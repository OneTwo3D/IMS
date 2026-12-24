/** Shared by the status action and the order page (which cannot import the database side). */
export const WAITING_REFUND_REFUSAL = 'A refund on this order still has accounting to finish, so it cannot be marked as shipped yet. IMS retries by itself every 15 minutes; you can also use "Retry Accounting" on the order (this needs the permission to refund).'
/** What every route that would rebuild or trim a waiting refund's reservations answers instead. */
export const WAITING_REFUND_RESERVATIONS_REFUSAL = 'A refund on this order still has accounting to finish, so its reservations are not changed yet. IMS retries by itself every 15 minutes; you can also use "Retry Accounting" on the order.'
