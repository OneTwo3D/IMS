### Sales, margin and returns reports state the shop's period and goods revenue

- The dashboard and the sales, customer, margin, profitability and returns reports count an order on the day the shop took it and a refund on the day the shop made it, so an old order imported today no longer appears in this week.
- Revenue is goods excluding VAT, after discounts, without shipping. Net revenue deducts goods refunds on the same basis. A figure that cannot be exact says so.
- Duty and fees charged to customers are no longer counted as sales and are shown as one separate amount. Deleted shop products show as "Deleted product: <name>".
- Returns report: **Refunded** and **Returned** quantities are separate; the return rate uses goods that actually came back, out of the units shipped in the period; refunded shipping, duty and fees are one separate amount.
- Migration (expand-only): new column for the shop's refund time on a refund, filled by the import, and an index on the shop's order date. `npm run refunds:shop-date:backfill` fills it for refunds already imported (dry run unless `--apply` is given).
- Figures will move compared with the previous release. `scripts/sql/sales-report-before-after.sql` prints old and new side by side for a period (read only).
- Store credit counts towards an order's value only where the import assessed it, as in the refund limits.
