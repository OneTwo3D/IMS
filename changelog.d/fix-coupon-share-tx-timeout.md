### Refund coupon shares wait for the per-order lock (sales)
- The transaction that fixes a refund's coupon-discount shares now has explicit bounds (start wait just above the connection-pool bound, 30 s body) instead of Prisma's 2 s / 5 s defaults, so a second attempt for the same order waits for the first rather than failing on a slow lock holder or a busy pool. Behaviour is unchanged when it does run out: nothing is stored, the credit note is not queued without its shares, and the refund is flagged for the accounting retry.
- Adds a real-database test of two concurrent attempts on one order. The `xero_coupon_discount_account_enabled` switch stays off.

Docs: none — internal transaction bounds only, no operator-visible behaviour change.
