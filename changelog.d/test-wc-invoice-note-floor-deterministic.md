### WooCommerce invoice-note floor boundary test no longer flaky (tests)
- The DB test that crosses the live-from instant now retries the crossing on a fresh instant when a stall makes it start after, or step over, the instant, and is bounded by the live decisions it must observe rather than a wall-clock end. Every product assertion still runs on every row; no product code changed.

Docs: none — test-only change, no behaviour or operator-facing change.
