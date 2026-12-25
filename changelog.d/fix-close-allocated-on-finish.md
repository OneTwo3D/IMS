### Allocated Inventory is closed when an order finishes (accounting)

- A partly refunded order could keep a small balance on Allocated Inventory for good after everything left to send had shipped, when its units had been bought at different costs.
- The daily batch now takes the whole open amount off Allocated Inventory on an order's last shipment, and posts the difference from the cost of the goods shipped to Inventory. A refund that finishes an order takes what is left back to Inventory.
- Nothing is closed where the open amount cannot be proved from stored records. A balance already below zero is left alone and reported in the activity log, to be corrected by hand.
- Orders that finished before this change are not repaired.
