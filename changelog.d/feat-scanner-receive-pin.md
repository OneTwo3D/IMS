### Receiving a purchase order on the scanner needs a PIN sign-in (scanners)

- Scanner API: `POST /api/mobile/v1/pos/:id/receive` answers `403 pin_required` without a PIN sign-in while the scanner's **Ask for a PIN** switch is on, as write-offs and stock changes already do. Listing and opening the waiting orders needs no PIN.
- A receipt that was already booked is still acknowledged when it is sent again after the sign-in ended; nothing is booked twice.
