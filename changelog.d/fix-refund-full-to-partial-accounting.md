### A fully refunded order that stops being fully refunded is not deferred twice (accounting)

- A full refund clears the order's "revenue deferred" mark. If a later refund left something on the order, or the full refund was deleted, the nightly batch deferred its revenue a second time, and on an order already shipped nothing ever released it. The batch now defers an order only once.
- Goods such an order still has to send are costed when they ship (DR COGS / CR Inventory), and goods returned later have their cost reversed. A payment reversed on it still raises the chargeback (an order still refunded in full raises none), and it cannot take a return exchange. A chargeback of shipped goods that no batch will cost is not left waiting: it is reported as needing manual work.
- Where the full refund could not prove the order's Allocated Inventory amount, later shipments are not costed and the order is named in the activity log.
- New accounting check: `sales_order_deferred_revenue_stranded` names an amount left in Unearned Revenue that no batch will release.
- This does not correct journals already posted. An order affected before this change has a second revenue deferral journal; check Unearned Revenue and reverse it by hand.
