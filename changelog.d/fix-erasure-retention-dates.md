### Erasure accounting record (erasure)

- The delete-by date now also considers the storefront-updated, fulfilled-outside-IMS and payment-removed dates (this can run later than the real Xero document, the safe side).
- A customer erasure where the customer or any erased order carries a storefront customer id is recorded as kept by law, dated from the later of the latest posted document and the erasure date, since WooCommerce orders IMS never imported or refused may be in Xero. Single-order erasures use the orders' own storefront customer id only.
