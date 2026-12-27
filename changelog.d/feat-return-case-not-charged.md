### Return cases: never charged, cancelled orders, money across order types (switched off) (sales)

Nothing differs while `return_cases_enabled` is off. No migration.

- A case on an order that was never paid or invoiced says to cancel the order, and closes as "Cancelled, not charged" when the order is cancelled, by a person or by the shop. A case on only part of the order does not.
- A case closed that way opens again when a payment, a paid date or an invoice is recorded on the order afterwards, and closes again when the payment is removed.
- An operator's cancellation is refused while an approved case on a paid order still has money to pay back and no refund was requested; the message names what to do first. The shop's own cancellation is never refused.
- A case on a cancelled order says to pay back and correct the accounts by hand instead of offering a refund. Where no payment or store credit is recorded on the order, it says to check before paying anything back.
- The proposal of a case warns when a discount over the whole order meets a gift card, as the refund itself would.
- Tests refund a case in two parts across VAT rates, reverse charge, one-stop-shop and delivered-duty-paid orders, fee lines, order discounts and other currencies.
