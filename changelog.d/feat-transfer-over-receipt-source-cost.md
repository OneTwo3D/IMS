### Approved transfer over-receipts are now booked, costed from the source warehouse (Mintsoft ASNs)
- When the warehouse books in more units on a transfer ASN than were dispatched, approving the review now books the excess instead of losing it. The extra units are consumed from the **source warehouse's** stock and oldest cost layers first (the same costing a normal transfer dispatch uses) and received at the destination at that cost, in one transaction, so source and destination values balance.
- If the source warehouse cannot cover the excess (available stock net of reservations, and cost-layer cover), the approval is refused with the reason and the event stays in **Sync > Exceptions**; nothing is written and nothing goes negative.
- An over-receipt that is not approved is unchanged, and so are purchase-order ASNs. Nothing is written to Mintsoft.

- The approval is also refused (back to review, with the reason) when the warehouse has booked more since the review than the operator saw, or when other units of the same transfer line are still in transit on another ASN row. The reasons are shown in the approval result and recorded in the activity log.
- **Operator note (release):** approving a transfer over-receipt now takes the excess out of the source warehouse. Before approving a transfer over-receipt event that was already waiting in review at release, check whether anyone has already fixed the excess with a manual stock adjustment; if so, that adjustment must be reversed first or the units will be counted twice.

Docs: help-docs/warehouse.md (Transfer received over the expected quantity).
