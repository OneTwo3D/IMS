### Erasure: close four residual gaps before go-live (fix)

- Anonymise asks the storefront about more than the current email, but only about addresses that are provably the record's own: the account email the shop holds for the record's own storefront customer (its account link; an id carried only by an order is never used) and order emails that are the same mailbox as those. Every other order email is not sent and not looked up; the result says how many order emails and storefront accounts known only from orders were left out, and the erasure record then shows that it was only partly erased at the storefront. An address that a live contact outside the erasure also carries (as their email or an order email) refuses the step before anything is sent.
- The storefront erasure application password is bound to the shop it was entered for. A password saved earlier, or one entered for another shop, is refused with a message to enter it again (Sync > WooCommerce).
- The retained erasure record shows the Storefront step from what the step proved in that erasure request: erased at the storefront, erased but the shop kept some data, or not attempted (no stale audit row counts).
- The Anonymise dialog for an erasure already in progress lists the records that joined the person, as well as the spared and held-back ones, and no longer promises a resume on a record that is not on the request.

Operator action: after this release, enter the storefront erasure application password again once (Sync > WooCommerce > Storefront erasure request > save). Until then Anonymise on a contact with a storefront account or orders is refused with a message saying so (nothing is erased). Release type: major.

Docs: help-docs/erasure.md and help-docs/woocommerce.md updated.
