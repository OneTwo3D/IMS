### Return cases: corrections to booking goods in, still switched off (sales, warehouse, accounting)

- Taking back a booking whose entry was being posted by hand now names the amount that was to be posted, not the whole or zero, and claiming that reminder no longer cancels the mirrored journal.
- If the nightly batch journals a shipment while a booking's entry is claimed, the entry now says that the batch will not credit it and has to be posted by hand.
- A booking that only waits for the invoice is shown as work of the nightly batch, not as an accounting fault.
- Goods that arrive after being recorded as never arriving can be booked, up to the approved quantity, without the permission to adjust stock.
- A shipment journal that is built again carries the credit for goods booked in before it, unless the booking was taken back before that credit reached the accounts.
- Smaller corrections to the case page and its messages; a repeated "never arrived" request is logged once.
