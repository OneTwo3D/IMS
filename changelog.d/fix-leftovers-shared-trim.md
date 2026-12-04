### Completed-order leftovers release: one shared trim, clearer refusal for old warehouse links (sales)
- **Release leftover allocation / discard drafts** now runs the same shipment-safe release a refund of unshipped units uses, instead of a second copy of it, so the allocation rows, the reserved stock and the accounting record cannot drift from each other between the two. What the dialog lists is what that routine will do. Results on the standard cases are unchanged.
- An order whose warehouse link is synced but has no record of which lines were sent (made before that record existed, adopted by hand, or cleared) is now refused with a plain message saying what to check and how to proceed, instead of the generic "could still pick goods".
- A cancelled order's "Discard shipments" activity entry no longer carries an empty `reason` field (its entry is as it was before).
- The release plans each allocation row to its own committed quantity (no recipe reading, no pooling across warehouses), so no row the nightly wait counts is skipped.
- Docs: help-docs/sales.md.
