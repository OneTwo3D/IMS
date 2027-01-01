### Fixed

- The COGS report takes revenue and refunds from the same rules as the Gross Margin report: order discounts come off, gift card lines are not sales, refunds of shipping, duty, fees and gift cards are not taken off, and VAT-inclusive refunds are converted where the stored figures allow.
- Refunds of a whole order are now recognised when store credit paid part of it, and are converted as a whole before being attributed to products (Sales Statistics, Best Sellers, Product Profitability, Gross Margin).
- The Returns report no longer adds net and VAT-inclusive refund totals (it shows Mixed basis and the amounts per basis), and refuses a period with more refunds than it can read instead of counting only part of them.
- Refunded money on no refund line (a refund total that differs from its lines, or a refund with no lines) is no longer dropped by the reports that attribute refunds to products: Gross Margin, COGS, Sales Statistics, Product Profitability and Best Sellers state the amount and no longer mark the figures it could belong to as exact.
