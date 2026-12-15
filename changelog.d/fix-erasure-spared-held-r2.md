### Person erasure: spared and held-back records, review fixes (erasure)

- A contact save that races another save of the same contact now answers "reload and save again" instead of waiting on the CRM lock while holding the contact row (no deadlock with an erasure).
- An account the shop answers with an empty email is unreadable (the storefront step refuses) unless its billing email is empty too; the shop reads are retried 3 times (rate limits and server errors, Retry-After up to 10 s) and the refusal says accurately what was already erased.
- Edit order refuses to move an order off or onto a record that belongs to an open person erasure request (member, spared or held back).
- The "not found" answer of the shop is matched on the exact WooCommerce error prefix.
- New read-only pre-deploy check `scripts/erasure-preversion-held-check.ts` (open requests with held-back rows but no saved hash); see the Erasure help page.
