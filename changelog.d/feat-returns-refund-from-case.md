### Return cases: stop the shipment, request and pay a refund (service, switched off) (sales)

- Internal service steps for a return case: hold the order while units are not to be sent, confirm the stop, request a refund that waits for its payment, record the payment by hand, and withdraw a request. There are no buttons for them yet, and `return_cases_enabled` stays off.
- Units booked in on a case count as come back when money is refunded, on the order page too, and units paid for on a case are not refunded again by quantity.
- A refund requested and not paid makes its case late.
- With return cases switched on, money kept on an order with nothing left to ship and nothing sent is no longer deferred as revenue. With the switch off the nightly batch is as before.
- One expand-only migration.
- Docs: none — no operator screen changes yet; the help page is written with the screens.
