### Return cases: corrections to the core, still switched off (sales)

- A request can say whether units are to be cancelled or returned, and approval can set it. On a part-shipped line with no route given, approval asks instead of guessing. One migration adds `requestedRoute`.
- A line with nothing to pay (agreed at 0, or a free line) no longer waits for a refund or tells the customer one is being prepared.
- A part of a kit can come back only as far as that part was despatched. A shipment that cannot be read blocks only its own line. A customer withdrawal is always recorded and is checked at approval.
- A line without a product on a finished order counts as sent; on a cancelled order nothing is left to stop.
- An order edit (in IMS or a WooCommerce rewrite of an unpaid order) that would remove, change or shrink a line with a return case is refused with the case number.
- A return reason used by a case cannot be deleted; quantities are whole units; erasure empties the request's check value.
- The "please send the items" text no longer points at an address that is not shown.
