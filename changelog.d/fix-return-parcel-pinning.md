### Return parcels stay with the refund they proved (returns)
- A return document's received units are now **pinned to the parcel whose restock cleared them** (new `wms_returns_inbox.cleared_lines`), so a later restock can no longer take back a parcel that already proved a released refund. Rows restocked before this change fall back to a deterministic earliest-first assignment.
- Open (not yet received) document units are never assigned to a parcel that is already restocked, so a document can no longer get stuck In transit with no way to receive or write it off.
- Restocking a returns-inbox parcel is refused ("already booked back by a refund") only when the parcel is the one an earlier restock-at-once refund booked back; open return documents no longer count as cover.
- Tests: pure ledger cases, real-database M1 and M2 sequences, an interleaved restock/dismissal property test, and the netting.
