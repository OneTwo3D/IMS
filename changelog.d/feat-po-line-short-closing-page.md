### Added

- **Close missing units** on a purchase order line (part-received orders): close some or all of the units that will not arrive as a supplier refund or as written off, see beforehand what will happen, and undo it. A supplier refund drafts a credit note per bill; a write-off posts the goods value of billed units to the account of a new **write-off reason** under Settings > Inventory.

### Changed

- A draft supplier credit note made for closed units has no Discard button (undo the closing instead), and recording a credit note by hand on an order with closed units that still wait for a refund, or were written off, names the bill and asks for confirmation.
- **Record credit note** asks which bill the credit is for when the order has more than one.
- The close dialog of a part-received order with billed units that have not arrived says to close the missing units per line first.

### Fixed

- A supplier credit note recorded on an order with more than one bill was silently put against the bill entered last. The bill must now be chosen.
