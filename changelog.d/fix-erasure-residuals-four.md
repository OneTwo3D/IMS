### Erasure: close four residual gaps before go-live (fix)

- Anonymise now asks the storefront about every address a record is known by (the contact's email and the customer email on its orders), not only the current email; shared-address refusals cover each of them.
- The storefront erasure application password is bound to the shop it was entered for. A password saved earlier, or one entered for another shop, is refused with a message to enter it again (Sync > WooCommerce).
- The retained erasure record shows the Storefront step as erased at the storefront once the shop completed the request, instead of "Not attempted".
- The Anonymise dialog for an erasure already in progress lists the records that joined the person, as well as the spared and held-back ones.

Docs: help-docs/erasure.md and help-docs/woocommerce.md updated.
