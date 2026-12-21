### WooCommerce import: untaxed shipping no longer holds an invoice whose goods name a 0% rate (sales sync)

- On an order whose goods lines name one mapped 0% rate (for example WooCommerce rate 182 "Taxes & Duties") and whose order default is a taxed rate, shipping that WooCommerce charged no tax on and that names no rate of its own now takes that 0% rate, instead of the invoice being held as not reconciling to the order.
- Unchanged: an unmapped or inactive rate that moved money, a real tax amount that does not reproduce, two different 0% types on the goods (ambiguous), and the export-order Zero Rated shipping rule still hold or resolve exactly as before.

Docs: none — a false-positive hold on an import path is removed; no operator screen, setting or workflow changes.
