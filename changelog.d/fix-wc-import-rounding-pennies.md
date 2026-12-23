### WooCommerce orders with a rounding difference are imported

- An order whose total differs from its lines, tax and shipping by rounding (half a minor unit per line, at most 3; with store credit only when the smallest credit is at least 10 times the difference) is now imported. Its sales invoice carries a Rounding adjustment line so that it totals the order; with no Rounding account mapped the invoice is refused.
- An order refused for its coupons or totals keeps that reason on Sync > Exceptions when it is later outside "Import order statuses": the row does not expire and can still be linked to a hand-made order.
