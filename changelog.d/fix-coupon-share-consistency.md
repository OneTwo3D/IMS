### Coupon discount account: refund shares stored consistently (Xero)

- Coupon discount on the discount account (switch still off): a refund's coupon shares are now planned and stored together under a per-order lock, and the shares of earlier, never-built refunds that a refund relies on are stored with it, so concurrent builds and out-of-order refunds can no longer leave shares that do not add up to the line's coupon. The one-way edit clamp is documented in the Xero help page.
