### Fixed

- **An order line for goods with no linked product no longer counts as costing nothing.** On the dashboard, Sales Statistics, Product Profitability and Customer Mix, such a line (for example a product since deleted in the shop) now means the cost is not known: the order is left out of COGS, profit and margin and counted in the "no cost known" note, as for a product with no cost on record. Sales and units still include it. Duty, fee and gift card lines are unchanged.
