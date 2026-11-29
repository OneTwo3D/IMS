### Supplier prices and manufacturing costs are now hidden from Warehouse and Read Only (security)
- Warehouse and Read-only users no longer receive supplier purchase prices or manufacturing cost lines: they are withheld on the server (the inventory prices permission, already held by Admin, Manager and Finance only), not just hidden on the page.
- **Product page**: suppliers and SKUs stay; last price, base-currency equivalent and FX rate are withheld.
- **Purchase orders**: list totals, line unit costs, discounts, totals, tax, additional costs, landed-cost and freight amounts, bills and supplier credit notes are withheld; the PO PDF is an unpriced copy for these roles; the purchase-orders CSV leaves price and discount columns blank. Quantities, SKUs and receiving are unchanged.
- **Manufacturing**: the order page's cost lines and the cost-lines section of the manufacturing order PDF are withheld; reading cost lines now needs the inventory prices permission.
- **Dashboard**: the Open POs value and incoming-PO totals are withheld from these roles.
- Help docs: Roles and what each can do, Purchasing (PO PDF), Manufacturing.
