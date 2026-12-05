### Refund relief written down after a re-allocation trim no longer strands Allocated Inventory (accounting)

- When a refund's reversal journal turns out never to exist (the posting type was switched off before its accounting retry) and a re-allocation trim of the same order had already been capped partly by that refund's recorded relief, the discharge now files the held-back amount as an outstanding Allocated reversal on the order (plus an Activity entry). An invoice-based order's nightly run raises it once the order is completed and nothing is left to ship; any other order shows it in the exception inbox. It clears when a whole-open-debit reversal queues or finds nothing open, so it is credited once.
- The capped-reversal Activity entry no longer says the difference "was never in Allocated Inventory": it says the rest is relieved by a refund's pending accounting retry and that nothing is to be posted by hand.
- Tests: the trim-cap monotonicity test now compares with the pre-change rule; the loader-only test is renamed; a database test covers the discharge paths.

Docs: none — internal accounting follow-up on a narrow configuration-change window; the Activity wording and exception row are self-describing and no operator procedure changes.
