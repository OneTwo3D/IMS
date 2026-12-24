### A WooCommerce refund cancels unshipped units first (sales)

- A refund made in WooCommerce with quantities now cancels units that have not shipped before it treats any unit as returned. Before, on a partly shipped order it booked shipped units first, which restocked goods that never came back and left revenue deferred.
- Units covered by a logged return (Returns inbox or scanner) still count as returned. **Log a returned parcel BEFORE refunding in WooCommerce if the customer still wants the rest of the order.**
- A WooCommerce refund adopts an already restocked arrival, with returns in transit on or off.
- The order activity says how many units were cancelled and what happened to the returned ones. The "no default return warehouse" task is raised only when a returned or unmatched unit is left to deal with.
- A refund that adopted a returned parcel no longer counts as cancelling units still owed, in shipment building, pegs and warehouse despatch checks.
- A full WooCommerce refund with cancelled units now warns when the warehouse reports the whole order sent.
- Refunds made in IMS and chargebacks are unchanged.
