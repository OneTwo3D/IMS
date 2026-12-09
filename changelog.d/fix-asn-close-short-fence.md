### Closing an ASN short can no longer lose a late booking (Mintsoft ASNs)
- **Close short** now reads the warehouse's current booked quantities (a read-only lookup) before closing, and is refused, with the SKU and both quantities, when the warehouse shows more booked in than IMS has recorded, or when the ASN cannot be read. Press **Recheck booked-in** first, then close.
- Booking events and the close now queue on the same ASN row, so an event arriving while the close runs is either counted by the close (which then refuses) or lands after it.
- A booking that still arrives for an ASN closed short is no longer applied silently: it appears in **Sync > Exceptions** as a review item, and approving it receives the units.
- If the warehouse says the ASN no longer exists (HTTP 404), or serves it with no item for a line, the refusal says so and an administrator (only) gets **Close short anyway**, recorded as an override. A reply IMS cannot read, or an item it could not interpret, is treated as unreadable: try again, no override. A transient read failure still just asks to try again.
- Webhook ingestion never loses a booking to the new lock: after a bounded wait it inserts the event without it.

Docs: help-docs/purchasing.md (Close short).
