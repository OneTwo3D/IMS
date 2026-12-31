### Product name first in lists, and money on reports

- Lists, search results, order and purchase order lines, stock screens and reports show the product name first, bold and larger, with the SKU smaller underneath. Columns that only ever show a SKU are unchanged.
- Report pages that printed raw figures now show money with the currency symbol, thousands separators and two decimals (unit costs may show more); negative amounts read -£1.00. Foreign amounts carry their own currency. Quantities, percentages, the "at most" / "at least" marks and CSV exports are unchanged.
- Lists that show the name first are now ordered by name, then SKU: the product list (until a column heading is clicked), goods-in, product search pickers, stock count pickers and lines, the top-bar search, the stock position reports and Inventory Valuation. Exports, printed documents and the scanner API keep their order.
- Sales Analytics in original currency gives each total once per currency instead of adding currencies together, on screen and in the CSV export (`totals.EUR.revenue` instead of `totals.revenue`). Grouped by product it shows the product name first.
- Unit costs on reports no longer show trailing zeros beyond two decimals.
- The top-bar search shows the product name first.
