### Mintsoft stock check: alert on new or grown stock differences

The stock sync now emails (and shows in the app) the binding's report recipients a list of SKUs whose IMS and Mintsoft quantities differ: quantities, difference, first seen, the open orders reserving the stock, and a hint when two SKUs look mis-booked. An alert needs the difference on two consecutive runs, and is sent only when it is new or has grown. It replaces the count-only notice. Mintsoft bundles and non-inventory products with no IMS stock are no longer reported. Recipients and thresholds can be edited on the binding's row (**Edit alerts**).
Docs: help-docs/warehouse.md, help-docs/documents-email.md, docs/mintsoft.md.
