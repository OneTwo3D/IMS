### Supplier, landed cost and COGS reports state real dates and real costs (reports)

- Orders and receipts copied from Qoblex are reported under the day they were ordered and the day the goods arrived, not the night they were copied. Receipts already copied are dated by the database migration. Accounting, stock costing and exchange rates are unchanged.
- Goods arriving on the expected delivery day are on time. Average delivery time also counts orders closed after a delivery.
- Landed Cost Analysis shows received units at their stock cost and units still to come at the expected landed cost, marked as expected, and takes orders by their order date. Its CSV has `orderDate` (was `createdDate`) and a new `basis` column. Open Purchase Orders, Purchase Price Variance and the purchase statistics use the same costs, so landed values no longer read zero.
- The COGS report splits a bundle's sales value and refunds over its components by share of cost, and names the bundle on each such row (new CSV columns `bundleSku` and `bundleName`).
