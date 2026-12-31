### Readiness gate at phase P2: reconciliation item R10 can now be decided

- Item R10 of the reconciliation pack had no check at phase P2, so the readiness gate could never say GO there. While Xero is still held, P2 now asks the same as P1: IMS has written nothing to Xero since the first load began.
- Once Xero is switched to IMS, R10 asks that IMS wrote nothing to Xero from the first load until the live-from instant, and that no later Xero write is left without a confirmed outcome: a synced posting with no Xero document, or one still processing since before the end of the cycle date. COGS and Unearned Revenue amounts are not compared by R10.
- The pack reads the state from the application's `PRODUCER_HOLD_ENFORCED_DESTINATIONS`, `XERO_WRITE_ALLOWED_TENANT` and `XERO_WRITES_LIVE_FROM`. Run from a terminal, set the three as the application has them; if they are missing or disagree, R10 is inconclusive.
