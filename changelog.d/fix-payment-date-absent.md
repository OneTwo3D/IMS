### A payment request with no payment date is refused, not dated today (accounting)
- A queued invoice whose payload asks for a payment but carries no `_paymentDate` used to be registered as paid on the day the sweep ran. It is now refused with the existing "payload field cannot be read" message naming `_paymentDate`, the obligation stays pending, and nothing is queued with a guessed date. The WooCommerce importer always writes the date alongside a payment request, so no current order is affected.

Docs: none — no current producer emits the refused state, so there is no operator-visible change in normal use.
