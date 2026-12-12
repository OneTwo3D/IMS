### Accounting check: shadowed Allocated debits no longer read as stranded (accounting checks)
- The stranded-Allocated check (`invoice_basis_allocation_stranded`) now counts a cancelled or unwound order's Allocated Inventory debit only when the A2 journal that carries it is confirmed posted to the ledger. Under the producer hold (the parallel run, and stage) the journal is only a held shadow although the order still records the amount, so those orders no longer read as stranded debits that never reached Xero.
- Orders left out for that reason are not dropped silently: one info finding, `invoice_basis_allocation_unposted_excluded`, states how many and names them.
- The shadow-reader census declaration for this reader is now shadow-aware.

Docs: help-docs/xero-sync.md (Stranded Allocated check) updated.
