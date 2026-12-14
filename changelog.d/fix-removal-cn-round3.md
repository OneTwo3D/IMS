### Partial payment removal credit note: round 3 hardening (xero)
- While an order's full reversal is pending (the chargeback is deferred, being accounted or failed), no removal credit note is raised for ANY removal of that order, including ones still waiting for their note; the raise step and the retry sweep both hold them. The setting stays off by default and nothing changes while it is off.
- A failed put-back of a withdrawn removal now holds that order's measurement for the poll, so the later restoration is not recorded past it and the hand-credit alert is not lost.
- A removal withdrawn ahead of a chargeback that is never raised (payment-identity reversal with a new payment, Mark Unpaid, deleted payment) is now reported: IMS withdrew the credit note and credited nothing in its place.
- Only a proven reading (a stated non-zero paid amount) puts a withdrawn removal back; unstated or undecided readings no longer cause put-back and raise/withdraw churn.
- A failed hand-credit report reaches the poll result and is repeated by the next poll (also on the paid-again path).
- A put-back removal only partly covered by a restoration is tracked as a hand-handled removal with the missing amount (not simply superseded). The owner ruling is unchanged: the whole note is withdrawn, no smaller note is raised, and an admin alert asks for a hand credit of the remainder.
- When the VAT gross check of a removal credit note cannot be run (a code that cannot be priced) an INFO activity says so, naming the line and code. Help text corrected for Xeroom-posted invoices.
- Tests: new real-database cases for each item.
