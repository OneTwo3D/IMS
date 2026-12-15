### Erasure follow-ups: storefront read refusals and order-only retention dating (erasure)

- The storefront erasure step now says "outage, retry later" when the shop answers one account and then hangs or fails past the 30 second clock; "too many accounts to check in time" is only reported when the failed read was started with less than a full try's time left.
- The "cannot identify the storefront account" text and its documentation now say what is true: the account email is blank or hidden (a billing email is never used in its place).
- Erasing a single legacy order (imported before the storefront customer id was stored on orders) of a customer who stays live now also reads that customer's own storefront id and WooCommerce links for the retention check, so the delete-by date is floored at the erasure date. It can only get later than before, never earlier.
- Hardening only: storefront customer ids on links are validated as text, matching the lock code. No stored value was affected.
- Tests: a customer whose only signal is a WooCommerce link counts, a non-WooCommerce link does not; a hang after one good read is an outage.
- Docs: help-docs/erasure.md updated (order-only erasure of legacy orders).
