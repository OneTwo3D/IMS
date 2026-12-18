### Erasure: close four residual gaps before go-live (fix)

- Anonymise asks the storefront about more than the current email: the account email the shop holds for the record's own storefront customers, and the order emails that are provably the record's own (same mailbox as one of its identities, or not owned by another live contact and not by another storefront account). An order email that is also another live contact's email refuses the step before anything is sent; one whose shop account belongs to someone else is left out and reported.
- The storefront erasure application password is bound to the shop it was entered for. A password saved earlier, or one entered for another shop, is refused with a message to enter it again (Sync > WooCommerce).
- The retained erasure record shows the Storefront step from what the step proved in that erasure request: erased at the storefront, erased but the shop kept some data, or not attempted (no stale audit row counts).
- The Anonymise dialog for an erasure already in progress lists the records that joined the person, as well as the spared and held-back ones, and no longer promises a resume on a record that is not on the request.

Operator action: after this release, enter the storefront erasure application password again once (Sync > WooCommerce > Storefront erasure request > save). Until then Anonymise on a contact with a storefront account or orders is refused with a message saying so (nothing is erased). Release type: major.

Docs: help-docs/erasure.md and help-docs/woocommerce.md updated.
