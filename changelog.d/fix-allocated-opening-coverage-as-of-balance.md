### Allocated Inventory level check: opening journal coverage is judged against the balance checked (Xero)

- The nightly missing-opening check treated an opening journal as covering its orders whenever it was posted by the time the check ran. A journal posted after the checked balance was read, or dated after that balance's date, is not in that balance, so its orders were wrongly dropped from `allocated_inventory_opening_journal_missing` for it. Coverage is now counted only when the journal is visible in the specific balance being checked (confirmed posted before the balance was read, dated on or before its date), the same rule the level uses for the opening journal amount.
- The dry run and apply are unchanged: they still treat a journal as covering once it has posted.

Docs: none — corrects which balance a nightly diagnostic judges coverage against; the documented operator workflow and wording are unchanged.
