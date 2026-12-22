### Receivables and turnover: figures marked ≤ are rounded up, and AR Aging shows the marks
- AR Aging now marks each bucket, each customer's Outstanding and the Outstanding total **≤** (at most) or **≈** (approximate) where a credit or payment on the orders it adds up could not be placed exactly. The CSV gains `currentBound`, `bucket1Bound` to `bucket4Bound` and `outstandingBound` columns at the end.
- Customer Aging overdue buckets now carry the same mark as the amount due, and show the same figure.
- A figure marked **≤** on AR Aging, Currency Summary, customer lifetime value and turnover is now rounded up, so it cannot fall below the true amount.
- A customer's this-year and per-year turnover is now marked from that year's orders only, not from all of the customer's orders.
