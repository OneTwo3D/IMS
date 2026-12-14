### Erasure: spared and held-back records are checked fail-closed against every storefront account (erasure)

- The shop account email is now read for every storefront customer id of a spared or held-back record, including ids that only its orders carry, and again immediately before each send (no stale answer across sends).
- Only a 404 carrying WooCommerce's "invalid id" code counts as "customer gone". Any other 404, a server error, a network error or an answer without an email refuses the send.
- A refused resume message no longer says "nothing was erased" when earlier clicks erased records of the request.
- A CSV row whose email change is refused (open erasure) still saves its other columns and reports the refusal. The stored email is compared with the row locked, so a concurrent change cannot be overwritten unchecked.
- Merge and unmerge are refused for held-back records of an open erasure request, like members and spared records.
