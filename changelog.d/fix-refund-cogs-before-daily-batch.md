### Fixed

- A full refund with no return, made after dispatch and before the daily batch has journaled the shipment, now books the cost of the dispatched units as Cost of Goods Sold. It used to give their value back to Inventory and never book the cost. The daily batch preview shows the same figures. For a full refund made before this change whose shipment was never journaled, the next daily batch books the cost, so check for a manual journal first.
