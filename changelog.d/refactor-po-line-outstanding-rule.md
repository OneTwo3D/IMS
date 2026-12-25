### Fixed

- The **Open POs** report and **Reorder Planning** (with the Backorders and Component Shortages reports, which use the same inbound figure) no longer subtract units returned to the supplier from what is still to come. Example: 10 ordered, 4 received, 1 returned showed 5 outstanding and now shows 6, the figure the order itself expects.
- The same reports no longer count units the warehouse stock sync has already booked in as still to come. Example: 10 ordered and 4 booked in by the sync showed 10 outstanding and now shows 6. An order line the sync has filled completely drops out. Inbound quantities, outstanding values, overdue flags and suggested reorder quantities can change for such orders.

### Changed

- What is still to come on a purchase-order line is now worked out in one place for pegging, back-in-stock dates, close-short, the order edit check, the status after a supplier return and the two reports. No figure changes apart from those above.
