### Completed orders: release leftover allocation and discard undispatched drafts (sales)
- Admin and Manager users get **Release leftover allocation / discard drafts** on a completed order that still holds allocation beyond what shipped or a never-dispatched draft shipment, with a required reason and a preview of exactly what changes. Allocation behind shipped units is never released; drafts are not discarded when the order was sent to the warehouse or has a recorded despatch.
- The release goes through the normal allocation release, so stock and the Allocated Inventory reversal move as for a deallocation, and the nightly Allocated reversal retry then proceeds instead of waiting. The "needs a person" line names this action.
- Docs: help-docs/sales.md and help-docs/xero-sync.md.
