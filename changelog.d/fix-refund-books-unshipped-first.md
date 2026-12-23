### Fixed

- A refund with no return on a partly shipped order line now books the units that have not shipped first, so their Unearned Revenue and Allocated Inventory no longer stay standing after the rest of the order ships. Refunds with a return, shop refunds and chargebacks are unchanged, and earlier refunds are not restated.
- Units a refund took from a returns-inbox arrival are no longer returned a second time by a later refund of the same line.
- A damaged kit recipe on one order line no longer stops a refund of another line.
- A refund made after dispatch and before the daily batch has journaled the shipment no longer releases Allocated Inventory for the units that left (it was released a second time by the batch).
- A partly shipped kit keeps the allocated cost of only what is still to ship when a kit is refunded.
