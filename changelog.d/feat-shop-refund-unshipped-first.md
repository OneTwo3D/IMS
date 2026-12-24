### A WooCommerce refund cancels unshipped units first (sales)

- A refund made in WooCommerce with quantities now cancels units that have not shipped before it treats any unit as returned. Before, on a partly shipped order it booked shipped units first, which restocked goods that never came back and left revenue deferred.
- Units covered by a logged return (Returns inbox or scanner) still count as returned. **Log a returned parcel BEFORE refunding in WooCommerce if the customer still wants the rest of the order.**
- A WooCommerce refund adopts an already restocked arrival, with returns in transit on or off.
- The order activity says how many units were cancelled and what happened to the returned ones. The "no default return warehouse" task is raised only when a returned or unmatched unit is left to deal with.
- A refund that adopted a returned parcel no longer counts as cancelling units still owed, in shipment building, pegs and warehouse despatch checks.
- A full WooCommerce refund with cancelled units now warns when the warehouse reports the whole order sent.
- A picked or packed parcel that holds cancelled units can now be reopened for repack when another shipment of the order has been dispatched.
- A unit an earlier refund returned is now counted against the parcel that refund used, so a parcel restocked later stays available to the next refund.
- After a refund withdraws a draft or parcel, a warehouse despatch warns about the cancelled units, also for a partial refund.
- The "no default return warehouse" task says which returned units are already in stock.
- Which units a refund cancels is unchanged for refunds made in IMS and for chargebacks. The parcel fixes above also apply to them: IMS refunds adopt restocked parcels too.
