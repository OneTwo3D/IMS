### Allocated Inventory opening journal at the Xero switch (accounting)

- The P1 shadow period computes and stamps the Group A2 allocation debit (DR Allocated Inventory / CR Inventory) on each order but never posts it to Xero, while Group B relief after the switch credits Allocated Inventory for every stamped order. Orders allocated in the shadow period and shipped after the switch would take the account negative.
- New operator command `npm run allocated:opening-journal`: a dry run prints the amount, the order count, the covered orders and any order it cannot decide; `--apply --yes --by <name>` posts one journal, DR Allocated Inventory / CR Inventory, for the value set aside on open orders whose A2 debit was only a shadow (less shadow Group B reliefs). It refuses unless the Xero switch is on for the date, never posts twice, and records the covered orders (two new tables, additive migration).
- The nightly Allocated Inventory level check now expects the opening journal once it is visible in the Xero balance, and reports `allocated_inventory_opening_journal_missing` when the switch is on and open shadow debits are not covered.

Docs: help-docs/xero-sync.md ("Allocated Inventory opening journal"), docs/woocommerce-live-runbook.md (step X).
