### Return cases: money rules to settle before they can be switched on (switched off) (sales)

Nothing differs while `return_cases_enabled` is off.

- Goodwill, fees and units of all cases of an order stay within what was paid for the items, and shipping claims within the shipping; goodwill for no particular item is taken from money no other case claims, and units claimed after goodwill or an agreed amount are paid as approved.
- A single part of a kit is never priced as a whole kit: approval asks for the amount to pay for it, and claimed or refunded parts no longer count as a kit each.
- "The rest follows" on an order with a discount carries the rest of the discount, so the second credit note reverses sales, discount and VAT as one refund would have.
- The refund cron tries every recorded shop payment and every second request still owed; ones that keep failing no longer hide the others.
- A requested refund can be withdrawn after the order's first nightly batch: the revenue the batch took out of the deferral is deferred again with its own entry, also when a lost batch journal is rebuilt.
