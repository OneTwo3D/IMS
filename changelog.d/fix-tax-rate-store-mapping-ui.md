### Map a store tax rate to an existing IMS tax rate from the Tax Rates tab (sync)
- A new **Store rate mapping** card on Sync > Tax Rates lists the WooCommerce tax rates (read only) and lets an operator create, re-point or remove the mapping of a store rate id to an existing IMS tax rate, with no IMS tax rate created and nothing written to WooCommerce. Before this, a clean install could only get mappings through **Import from store**, which also created duplicate, untyped IMS rates.
- When the store cannot be read (including a timeout, a network failure or missing credentials, which no longer abort the card's data load), the card still shows the mappings IMS holds and an **Add by rate id** form maps an id by hand. The IMS rate must exist, be active, not be replaced and not be purchase-only; each store rate id has one mapping; every change is audit-logged and needs the `sync` permission.

Docs: help-docs/woocommerce.md (Tax Rates, Store rate mapping).
