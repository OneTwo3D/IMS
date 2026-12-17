### First load takes each open PO's destination from Qoblex (first load)

- The API-rendered incoming-stock file carries a `Ship To` column; an open PO received into `1 MIL1` loads into MIL1 and one received into `3 Restock` into RESTOCK. Any other receiving location is still refused (`ShipToNotMilOrRestock`, `UNMAPPED_VALUE`). The hand-export map keeps the constant MIL1.
- The reconciliation pack accepts the snapshot's incoming-stock map as well as the hand-export one (by digest) and ignores `Ship To`, so the snapshot's files still read in the pack.

Docs: docs/first-load-input-spec.md (incoming stock), docs/installation.md (reconciliation pack incoming report).
