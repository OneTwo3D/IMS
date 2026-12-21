### Accounting check now reports orders whose A2 debit the recorded passes do not account for (accounting)
- New check `sales_order_allocation_passes_do_not_account_for_amount`. It reports every sales order with a recorded Allocated Inventory (A2) debit whose per-pass history is missing, unreadable, or does not sum to the recorded amount (half a penny tolerance). Such an order cannot be proved, so a refund or reversal against it credits nothing, and until now that was only seen when a refund happened to touch it.
- Orders staged before the pass history existed (no history, or a history that is short by the pre-existing legacy portion after later passes) are counted in informational findings with a total and a sample of order ids. Any other order is a critical finding of its own: something wrote the debit without going through the single A2 writer.

Docs: none — the accounting check list is not documented in help-docs; the new finding code is self-describing in the invariant report.
