### Product export follows the list filters; fee lines no longer reported as unmatched

- **Inventory → Export CSV** now exports the products matching the current search and filters, with their variants (the same set as **Edit by CSV** for all products matching the filter). With nothing filtered it exports every product, as before.
- A WooCommerce fee line (for example "EU Import Duty" or "EU Customs Fee") on an imported order is no longer reported as a line that matched no IMS product. A product line that matches nothing is still reported. Amounts and VAT are booked as before.
