### Fixed

- A full refund with no return, made after dispatch and before the daily batch has journaled the shipment, now books the cost of the dispatched units as Cost of Goods Sold. It used to give their value back to Inventory and never book the cost. The daily batch preview shows the same figures. For a full refund made before this change whose shipment was never journaled, the next daily batch books the cost, so check for a manual journal first. A fully refunded, never deferred order whose goods came back and whose refund does not record what came back is left uncosted and logged as a warning.
- With returns held in transit, a return of a dispatched unit the daily batch has not journaled yet now moves its cost from Cost of Goods Sold to Stock in Transit when the refund is made, and the return document covers it. Cost of Goods Sold reads low until the next batch. Refunds made before this change are not restated.
- The daily batch rebuilds a lost inventory allocation journal for a fully refunded order whose dispatched goods it still accounts for.
- The daily batch and its preview no longer recognise revenue that a refund still waiting to queue its journals is going to reverse.
