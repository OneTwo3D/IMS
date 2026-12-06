- Accounting invariants: the read of unpaid-invoice revenue deferrals that are stranded or hold an open Allocated Inventory debit is now taken in id-ordered pages of 500 instead of one unbounded query. The findings are unchanged; nothing posted or journaled changes.
Docs: none — internal read is paged with identical results; no operator-visible behaviour changes.
