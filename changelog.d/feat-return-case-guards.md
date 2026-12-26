### Return cases: guards needed before they can be switched on (switched off) (sales)

Nothing differs while `return_cases_enabled` is off.

- A unit and its money are claimed once: a refund made on the order page is refused where an open case holds the units or the money, and all cases of an order together cannot claim more than the order has left.
- Approval can split a line into "do not send" and "comes back"; a kit of which only part was sent can only be returned part by part; a case approved "do not send" after its order was closed without a refund holds nothing and owes nothing.
- WooCommerce refunds: a refund of 0.00 asks nothing on the return case (it can still be held under Sync > Exceptions while a refund asked for is waiting to be made in WooCommerce); a refund for an amount already paid from the bank asks instead of being booked twice; where less was paid than recorded, "only this was paid" links it and says what to correct.
- Pennies and VAT: rows shown add up to the total, two half pennies do not ask for more than the order, spread goodwill adds up to the agreed amount, and the VAT-inclusive figure is part of what a person agrees to.
- A paid-short refund no longer releases the revenue of goods the nightly batch has not recorded yet; the customer timeline no longer shows a waiting refund as a credit note.
- Return cases: a claim on a part of a half sent kit leaves the complete kits claimable whole; goods booked in before the decision no longer switch off the money check for the rest of the approval.
