### Fixed

- The **Open POs** report and **Reorder Planning** (with the Backorders and Component Shortages reports, which use the same inbound figure) no longer subtract units returned to the supplier from what is still to come. Example: 10 ordered, 4 received, 1 returned showed 5 outstanding and now shows 6, the figure the order itself expects.
- The same reports no longer count units the warehouse stock sync has already booked in as still to come. Example: 10 ordered and 4 booked in by the sync showed 10 outstanding and now shows 6. An order line the sync has filled completely drops out. Inbound quantities, outstanding values, overdue flags and suggested reorder quantities can change for such orders.
- The purchase order page no longer offers or counts as still due units the warehouse stock sync has already booked in. Example: 10 ordered, 4 booked in by the sync: **Receive Goods** now offers 6 (it offered 10, which the receipt then refused) and shows 4 received, the close dialog says 4 received and 6 dropped, and the **Closed short** badge counts them as received.
- **Purchase Statistics** "Incoming" and the dashboard **Open POs** value leave out those units as well. In the same example Incoming drops from 10 to 6 and the outstanding value from all of the order's net value to six tenths of it.
- The Mintsoft ASN panel on a purchase order no longer counts a line the stock sync has filled as outstanding or as needing a product link, so **Create ASN** is no longer blocked by such a line and reports that nothing is left when every line is filled.

### Changed

- What is still to come on a purchase-order line is now worked out in one place for pegging, back-in-stock dates, close-short, the order edit check, the status after a supplier return, the two reports and the figures above. No figure changes apart from those above.
