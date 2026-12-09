### Fix: a no-op warehouse amendment no longer blocks the no-refund close on a create-unsafe link (WMS push)
- When an order's create or adoption left no trusted line read-back, a later amendment the warehouse answers without writing anything (not new, not found, merged survivor, number mismatch, unverifiable, or a header-only amendment that touched no line) used to leave a snapshot token behind. The no-refund close and the completed-order leftovers release then read the link as an amend of unknown outcome and stayed refused after a full despatch. The amend lease release now restores the pre-amend token (null for a create-unsafe link) in the same write.
- An amendment whose outcome is unknown (a write was attempted and not confirmed) keeps its token exactly as before, so the close stays refused for it. A partly applied amendment is unchanged from before this fix (its recorded line ids are forgotten under its token).
- No new warehouse writes.

Docs: none — internal bookkeeping of the amend lease; no operator-visible setting or screen changes, only a refused close that now proceeds.
