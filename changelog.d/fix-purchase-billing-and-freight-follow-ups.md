### Purchasing: a later delivery can be billed after a supplier credit

- After a unit was billed, returned and credited, the units still to arrive can now be billed: the units a posted return credit note covers no longer count as billed. New bills, bill edits and the over-billing notice use the same rule, and the goods-in-transit (GR/IR) sub-ledger clears those units even when more arrives before the credit is posted.
- A return credit note now records which units it is for. Draft, hand-entered and unrecorded credit notes free no units.
- A draft return credit is now worked out line by line: the returned units not yet paid for, at the price each line was billed at. A return on a second line is no longer reduced by what was credited for the first. Once the order has a hand-entered credit note, a draft covers only the new return, and Finance is asked to check the note against it and any earlier returned units. An earlier return credit that records no units is still counted, so it is never credited twice.
- The list of foreign-currency bills not created by IMS no longer treats a credited unit as still on its way.

### Purchasing: linked freight orders no longer stay "PO Sent"

- A linked freight order is marked Received once no goods order it is linked to has anything outstanding, including after a warehouse book-in, a stock alignment, a replacement turned into a credit, a goods order closed or cancelled, another order partly returned, or a freight order raised after the goods arrived. Status and date only; costs and journals are unchanged.
- A freight order that shows Received can still be cancelled while it has no bill and no posted credit note (not once a linked goods order is closed, whose costs are locked).

### Purchasing: the order page counts units booked in by the stock sync

- The Received column, and the Received figures in the return and bill dialogs, now include units booked in by the warehouse stock sync. The dialogs say that those units cannot yet be returned (or, for a supplier paid on receipt, billed) there. A prepaid supplier's bill is now prefilled from what has arrived.
