### Removal credit note follow-ups: full reversals credit once, honest shadow wording, blocked withdrawals retried (accounting)
Applies only with `xero_partial_payment_removal_credit_note_enabled` on (off by default and unchanged).
- A full reversal on an order with a live removal credit note now withdraws the note first, then raises the chargeback for the whole order, so exactly one credit results. Before, the chargeback was skipped over the note and the clear then withdrew it, crediting nothing.
- Under the Xero producer hold the removal credit note is only recorded in IMS: the removal alert says it is not sent and must be credited or written off by hand in Xero, and the withdrawal report says a shadow note was never sent and to check Xero for a hand-posted copy.
- The "paid in full with a credit" warning names IMS's own unsent removal credit note and says to delete that refund before the outbound write hold is released, or the customer is credited twice.
- The clear on a full reversal now reads the outstanding removals under the order lock and checks every compare-and-swap count; a blocked withdrawal is retried every poll, and Mark Paid off / delete payment raise the admin alert in the same transaction.
- A removal handed to a person, or the remainder of a partly restored one, now warns when its money comes back (a hand credit may be for money received).
- The credit note gross check no longer skips an order with a rate-less line (taken as zero-rated) and puts rounding on the largest line, refusing beyond a penny. The full-reversal report is written once, with the order number and sensible wording.
- Tests: real-database tests for the reversal order, the retry, hand credits and the warning wording; unit tests for the gross check.
