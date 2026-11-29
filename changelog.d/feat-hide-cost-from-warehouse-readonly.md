### Supplier prices and manufacturing costs are now hidden from Warehouse and Read Only (security)
- Warehouse and Read-only users no longer receive supplier purchase prices or manufacturing cost lines: they are withheld on the server (the inventory prices permission, already held by Admin, Manager and Finance only), not just hidden on the page.
- **Product page**: suppliers and SKUs stay; last price, base-currency equivalent and FX rate are withheld.
- **Purchase orders**: list totals, line unit costs, discounts, totals, tax, additional costs, landed-cost and freight amounts, bills and supplier credit notes are withheld; the PO PDF is an unpriced copy for these roles; the purchase-orders CSV leaves price and discount columns blank. Quantities, SKUs and receiving are unchanged.
- **Manufacturing**: the order page's cost lines and the cost-lines section of the manufacturing order PDF are withheld; reading cost lines now needs the inventory prices permission.
- **Dashboard**: the Open POs value and incoming-PO totals are withheld from these roles.
- **Sales orders**: COGS and margin (order and per-line, list and page) are withheld from these roles on the server, and the columns and cards are not drawn.
- **Purchase order page for Warehouse**: no longer errors on the WMS ASN read (it needs Sync, which Warehouse lacks); the Xero prepayment total is withheld; receipt warnings about floored landed credits carry no amounts for these roles; Edit and Create Bill buttons follow purchasing create/invoice.
- Help docs: Roles and what each can do, Purchasing (PO PDF), Manufacturing.
