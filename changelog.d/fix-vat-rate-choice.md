### A country with two VAT rates now always gets the same one, the highest (sales, tax)

- When two sales VAT rates match a country (for example Portugal's mainland and Azores rates), IMS used whichever it read first. It now uses the highest effective rate, then the first by name. Stored rates and existing orders are unchanged.
- New warnings, which never block or hold an order: several rates matched, or a UK or EU destination had no rate of its own and took the general rate. They show on the sales order form line and as a `tax_rate_choice_warning` entry on the Activity page for saved and imported orders.
- Margins and reorder planning now find a country's rate whatever its letter case. A company stored as "GB" with rates stored as "gb" no longer reads VAT-inclusive list prices at the 0% general rate.
