### Sales invoice update policy refusal no longer claims Xero is unchanged (xero)
- The refusal of a queued sales-invoice update whose EU VAT regime settings changed no longer says the Xero invoice was not changed: an earlier attempt on the row may have landed before its response was lost. It now tells the operator to compare Xero's current version with the update, settle the row if it landed, and otherwise restore the settings and retry or correct it by hand, as the scheme posting-type refusal does.

Docs: none — operator-facing refusal wording only; the message is not documented in help-docs.
