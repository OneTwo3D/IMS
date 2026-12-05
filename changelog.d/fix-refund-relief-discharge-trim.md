### Refund relief written down at discharge no longer strands Allocated Inventory (accounting)

- When a refund's reversal journal turns out never to exist (the posting type was switched off before its accounting retry), the discharge writes the refund's recorded relief down to 0. It now also files the written-down amount as an outstanding Allocated reversal row on the order (plus a WARNING Activity entry), whenever a non-zero relief is written down, whether or not a re-allocation trim had counted it. If the row cannot be recorded the discharge is refused and the refund keeps owing its accounting until the next attempt.
- The nightly completed-order Allocated reversal retry now picks the row up on a completed or delivered order of any revenue basis; it waits while anything is left to ship, then reverses the open debit (capped at what is open, so it is credited once). The row has no hand-post step. A close without refund or full refund of the order clears it the same way; a cancelled order not deferred from its invoice is not retried (a full refund clears it).
- The "Release leftover allocation / discard drafts" action and panel now also work on a delivered order, so a delivered order that waits on leftovers can be cleared.
- The capped-reversal Activity entry no longer says the difference "was never in Allocated Inventory": it says the rest is relieved by a refund's pending accounting retry and that no hand posting is needed.
- Tests: the trim-cap monotonicity test now compares with the pre-change rule; the loader-only test is renamed; a database test covers the discharge paths.

Docs: help-docs/xero-sync.md (generated refusal-kinds table) now describes the row.
