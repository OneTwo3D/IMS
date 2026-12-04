### Verify absent in the accounting system: unlock hard delete for an unproven invoice row (accounting)

- New per-row action on the order page, for Admin and Manager: **Verify absent in the accounting system**. For a cancelled sales-invoice sync row that an operator settled as not posted (or that was retired with no pre-call proof), IMS asks the accounting system read-only for the invoice number the row's own request carried. Only a definite "no such document" from the organisation the row was raised against records a new `VERIFIED_ABSENT` basis, which ledger-standing reads as proven not posted, in one compare-and-swap with the audit entry; the order's hard delete is then no longer blocked by that row.
- A document found in any status (a voided or deleted invoice included), an error, a timeout, a lookup that cannot prove it is complete, a wrong organisation or a row that changed meanwhile records nothing. Daily batch journals, invoice updates and failed or in-flight rows are not verifiable and are refused by name.
- The action refuses (naming why) unless the row's connector is the active accounting connector with its sync switched on, so nothing is asked of a ledger before switch-over. The order delete refusal now points at it.

Docs: help-docs/sales.md (Deleting an order) and help-docs/xero-sync.md (standing table, settlement, deleting an order).
