### Parallel run: shadow occupancy now covers the whole parallel run, and an edited document (Xero)

- Every shadow now occupies its posting, whatever its reason and whenever it was made. This covers the documented parallel-run state (no write grant and no live-from date: reason "the outbound-write grant for this destination is not set"), a shadow made after a live-from date that was already past when the grant was set, and a grant lost later (the operator posts that one by hand). Once IMS would send the same work it is refused with nothing sent. Previously only the short window between setting the grant and the live-from date was covered.
- For invoices, bills and credit notes the check is by subject: a shadow of any content for the same order, purchase invoice, refund or supplier credit note and the same type occupies it, so an order edited after it was shadowed (new content, new payload-hashed key) no longer posts a second document once the hold stops shadowing.
- Every refusal over a shadow, on every enqueue path (including the Xero queue, the durable-record refusal and follow-ups), now also records an exception-inbox entry (one per posting) so the operator has something to mark handled.
- The refusal now says what to do: check Xero; if the document is missing there, post it by hand and mark the posting handled (there is still no button that sends a shadow from IMS). This also covers a genuinely new posting the rule cannot tell apart (a fixed key or a document date edited across the live-from date).
- Shadows made by retiring the held backlog now carry their key digest (and payment id) like other shadows.

Docs: help-docs/xero-sync.md (Sync Log, shadow entry); docs/installation.md (producer-side hold).
