### Fixed

- A partly shipped order that is Processing or On Hold can be finished: once everything still owed has been refunded, **Mark as shipped** takes it through Allocated to Shipped, with the same checks as before. On an On Hold order this releases the hold.
- **Refund** is offered on a partly shipped order that is Processing or On Hold, and only to users who may refund.
- **Allocate** on such a Processing order now says that there was nothing to allocate.
- **Mark as shipped** copies the parcels' tracking numbers to the order and dates the despatch with the latest parcel's.
- The message about units still owed no longer gives a part count for a kit.
