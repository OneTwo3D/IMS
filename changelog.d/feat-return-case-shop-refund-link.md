### A WooCommerce refund finds the refund its return case asked for (returns, switched off)

- Only for orders with a requested refund of a return case, and only with `return_cases_enabled` on. Every other shop refund behaves as before.
- IMS records the payment by itself when exactly one requested refund of the order waits, and the WooCommerce refund has the same currency and the same amount including VAT. Otherwise the case asks: the shop amount is right, the rest follows, or this is a separate refund.
- "Mark as paid" on a shop order asks whether it was refunded in WooCommerce or paid by bank. Paid by bank closes the "Refund in WooCommerce" task.
- The amount paid including VAT is kept on the refund (new column `sales_order_refunds.paid_gross_foreign`) and shown to staff and customer. A payment day before the request is refused.
- A case that releases its hold now judges the age of the order confirmation from the release, sends none when everything was refunded, and a withdrawal follow-up that keeps failing no longer holds up newer ones.
- While a shop refund waits for an answer on a case, "Mark as paid" is refused (a payment in the shop of exactly the parked amount stays allowed), so the money cannot be booked twice. The question stays on the case after a withdrawal.
- A requested refund on a foreign-currency order now takes the base-currency share with the base currency's decimals, so a refund in a currency without decimals (yen) waits to be paid as others do.
