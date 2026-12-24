/** Shared by the status action and the order page (which cannot import the database side). */
export const WAITING_REFUND_REFUSAL = 'A refund on this order still has accounting to finish, so it cannot be marked as shipped yet. IMS retries by itself every 15 minutes; you can also use "Retry Accounting" on the order (this needs the permission to refund).'
/** What every route that would rebuild or trim a waiting refund's reservations answers instead. */
export const WAITING_REFUND_RESERVATIONS_REFUSAL = 'A refund on this order still has accounting to finish, so its reservations are not changed yet. IMS retries by itself every 15 minutes; you can also use "Retry Accounting" on the order.'

/** A retry refused only because an Allocated Inventory reversal of this order has not settled yet. Stored on the refund. */
export const WAITING_REFUND_REVERSAL_UNSETTLED = 'An earlier change of this order\'s reservations is still on its way to the accounts (an Allocation Reversal journal that has not posted yet), so this refund\'s accounting cannot be finished yet. Nothing was booked for the refund and its units stay reserved. IMS finishes it by itself after that journal has posted. If it does not, find the order\'s Allocation Reversal entry on the accounting sync page: retry it if it failed, and check that accounting sync is switched on.'
