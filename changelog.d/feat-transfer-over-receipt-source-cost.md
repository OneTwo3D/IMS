### Approved transfer over-receipts are now booked, costed from the source warehouse (Mintsoft ASNs)
- When the warehouse books in more units on a transfer ASN than were dispatched, approving the review now books the excess instead of losing it. The extra units are consumed from the **source warehouse's** stock and oldest cost layers first (the same costing a normal transfer dispatch uses) and received at the destination at that cost, in one transaction, so source and destination values balance.
- If the source warehouse cannot cover the excess (available stock net of reservations, and cost-layer cover), the approval is refused with the reason and the event stays in **Sync > Exceptions**; nothing is written and nothing goes negative.
- An over-receipt that is not approved is unchanged, and so are purchase-order ASNs. Nothing is written to Mintsoft.

Docs: help-docs/warehouse.md (Transfer received over the expected quantity).
