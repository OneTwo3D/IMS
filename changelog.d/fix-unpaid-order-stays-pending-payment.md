### An unpaid shop order stays Pending payment (sales, fulfilment)
- Allocating an imported shop order that has no payment recorded now reserves its stock but no longer advances it to Allocated, so it never looks ready to fulfil. It advances (Processing, then Allocated) as soon as the store reports it paid.
- Create Shipments, picking, packing and dispatch are refused for such an order (buttons disabled with a tooltip, and refused server side); orders made in IMS and hand-linked orders are unaffected. Warehouse-reported progress is still recorded.
- The sales list and the order page show an "Awaiting payment" badge.
- The store status sync may put an Allocated order back to Pending payment while it is unpaid (allocations kept); `npm run orders:return-unpaid-to-pending` (dry run, `--apply`) does the same for orders already advanced.
- The Stock Allocation card on the order page wraps on a phone: allocation rows stack under the product name and the header buttons wrap instead of running off the screen.
