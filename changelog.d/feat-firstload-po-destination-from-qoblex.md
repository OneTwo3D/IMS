### First load takes each open PO's destination from Qoblex (first load)

- The API-rendered incoming-stock file carries a `Ship To` column; an open PO received into `1 MIL1` loads into MIL1 and one received into `3 Restock` into RESTOCK. Any other receiving location is still refused (`ShipToNotMilOrRestock`, `UNMAPPED_VALUE`). The hand-export map keeps the constant MIL1.

Docs: docs/first-load-input-spec.md (incoming stock).
