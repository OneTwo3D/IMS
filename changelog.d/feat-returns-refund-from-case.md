### Return cases: stop the shipment, request and pay a refund (service, switched off) (sales)

- Internal service steps for a return case: hold the order while units are not to be sent, confirm the stop, request a refund that waits for its payment, record the payment by hand, and withdraw a request. There are no buttons for them yet, and `return_cases_enabled` stays off.
- Units booked in on a case count as come back when money is refunded, on the order page too, and units paid for on a case are not refunded again by quantity.
- A refund requested and not paid makes its case late.
- A case always has a way to end: a refund made outside it can cover part of what it claims, and once the units or the money left on the order do not cover it, it closes and releases its hold, saying so in its history.
- An order that was on hold waiting for its payment when a case held it goes on to processing if the payment arrived meanwhile.
- A proposed refund is the units' own share of the line: money held back on one unit is not added to the next.
- A return-case hold keeps an order off merge hold, and a held order gets the warehouse task.
- With return cases switched on, money kept on an order with nothing left to ship and nothing sent is no longer deferred as revenue. With the switch off the nightly batch is as before.
- One expand-only migration.
- Docs: the merge hold section of the warehouse help. The return case help page is written with the screens.
