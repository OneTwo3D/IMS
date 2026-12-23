### Booking a scanned return refuses a shared order number (scanners)

- Scanner API: `POST /api/mobile/v1/returns` answers `422 refused` when more than one order has the order's shop number, as the order lookup already does. A return that was already booked is still acknowledged when it is sent again.
