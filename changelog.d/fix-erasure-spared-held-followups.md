### Erasure: held-back records, shop account emails and the shared-identity refusal (erasure)

- Records held back from a person erasure are saved on the request like spared ones, so they stay protected on every click; their email cannot be changed while the request is open.
- Before the storefront step sends anything, IMS reads (GET only) the current account email of each linked storefront customer of the spared and held records and treats it as protected; if the shop cannot be read, the step is refused.
- The shared-identity refusal names both records by id and name, says that excluding the record being erased lets the resume continue, and no longer says nothing was erased when earlier clicks already erased records.
- Saving a contact only refuses an actual email change (other details save, and the global CRM lock is taken only for an email change); the CSV contact import applies the same refusal.
