### Erasure storefront verdict: end-to-end wiring tests (tests)

- The concurrency tier now drives the operator's Anonymise through the real storefront step to the retained erasure record, instead of injecting the verdict: propagated, propagated-items-kept, addresses-skipped and not-attempted are each proven from what the step did.
- New case: a customer anonymised outside the erasure flow that carries the same address neither blocks the erasure nor lowers its verdict, while a live customer with that address still refuses it before anything is sent.

Docs: none — test-only change, no behaviour or operator text changed.
