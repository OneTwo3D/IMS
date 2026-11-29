### Close without refund: despatch record follow-ups (sales, warehouse)
- A partly refunded line no longer blocks **Close without refund** for ever: what the warehouse was sent is the ordered quantity less the units refunded when the order was last sent (a refund recorded in the minute before that send, or after it, is not subtracted, so the close still refuses while the warehouse may hold units).
- The warehouse despatch record is now written for every shipment the despatch accounts for, including one already marked shipped, one shipment at a time, so one failed write no longer skips the others and a later poll repairs a record that was lost.
- Added tests for the despatch record writer and for the refunded-quantity cover.
- Help text (Sales) corrected: units that came back are not subtracted from what shipped.
