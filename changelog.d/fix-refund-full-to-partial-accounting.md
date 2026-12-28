### A fully refunded order that stops being fully refunded is not deferred twice (accounting)

- A full refund clears the order's "revenue deferred" mark. If a later refund left something on the order, or the full refund was deleted, the nightly batch deferred its revenue a second time, and on an order already shipped nothing ever released it. The batch now defers an order only once.
- Goods such an order still has to send are costed when they ship (DR COGS / CR Inventory).
- This does not correct journals already posted. An order affected before this change has a second revenue deferral journal; check Unearned Revenue and reverse it by hand.
