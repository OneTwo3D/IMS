### WooCommerce completion refusal settle race (sync)
- Settling an open completion refusal from a non-completed store event now reads, compares and closes the row under the order row lock the raise path uses, so an older event can no longer close a refusal a newer event refreshed in between and drop it from Sync > Exceptions. Rules unchanged: an operator-parked reopen is never settled by a store event, and only a strictly newer event settles.

Docs: none — internal concurrency fix; operator-visible behaviour and documented rules are unchanged.
