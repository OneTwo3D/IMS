### Return cases: follow-ups to the refund from a case (switched off) (sales)

- Withdrawing a refund request, or paying less than was asked, opens another case of the order again when money is owed on it once more.
- An order that was already on hold before a return case goes on to processing only when the storefront import recorded that the hold waits for a bank transfer or cheque, and nothing has changed its status since. Otherwise (including orders imported before this change) it stays on hold, with a warning that names the order.
- A refund proposal that would refund the whole order with goods still to send now shows its rows with a warning; it still cannot be requested as it stands. Units of another case count as not to be sent once they are confirmed as stopped.
- A case cannot be withdrawn once another case's refund has given the whole order's money back with its units counted as not sent.
- A step left over after withdrawing a request is recorded as a warning and finished by the reallocation sweep.
- "Can be returned" no longer counts again the units a refund took for a case that was withdrawn since.
- Money without an item cannot be refunded ahead of the goods by leaving out every item row.
- An order released by a return case after its payment gets the storefront order confirmation it was owed, when those e-mails are switched on.
- One expand-only migration: a column and the trigger that clears it on any status change.

Docs: none — service steps of a switched-off feature with no screens; the help page comes with the screens.
