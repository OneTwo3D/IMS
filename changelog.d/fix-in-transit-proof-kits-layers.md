### Returns in transit: proof is counted per component, per shipped unit, once (returns, costing)
- Cost layer returned quantity for an in-transit refund: a kit refund now counts through its components (it never counted before), a partly shipped line counts all its shipped units back (3 of 3, not 1.8) and its unshipped allocation entries count in full instead of being scaled, and one proven unit is counted once across the refund's cost layers instead of once per layer.
- Backorder release of a refund's return: earlier kit refunds now use up the logged return in component units, so one logged component return no longer proves every later kit refund; units an earlier refund never booked back (for example unshipped cancellations) no longer use up the log.
- Refund accounting retry: the retry's backorder release now uses the same quantity-aware proof as the original refund.
- Help docs: Sales, "How many units a logged return proves".
