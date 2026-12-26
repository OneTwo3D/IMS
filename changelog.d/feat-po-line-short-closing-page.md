### Added

- **Close missing units** on a purchase order line (part-received orders): close some or all of the units that will not arrive as a supplier refund or as written off, see beforehand what will happen, and undo it. A supplier refund drafts a credit note per bill; a write-off posts the goods value of billed units to the account of a new **write-off reason** under Settings > Inventory.

### Changed

- A draft supplier credit note made for closed units has no Discard button (undo the closing instead), and recording another credit note on a bill that waits for such a refund asks for confirmation.
- The warning about billed units that have not arrived, on closing or cancelling a part-received order, now says to close the missing units per line first.
