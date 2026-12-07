### Mintsoft product content: verified field names, no short description, read-back (internal)
- The Mintsoft `Description` wire name is now marked verified after a controlled live test; `ShortDescription` does not exist in Mintsoft (it answers "Nothing to update/add" and changes nothing), so it is removed from the content wire map and the hub's short description is no longer projected for Mintsoft.
- A content write now counts as applied only when Mintsoft answers `Success: true` AND a read-back of the product shows the value; otherwise it is handled as a refusal (back-off, discrepancy after the cap). No live content write switch is enabled.
- A write that Mintsoft stored with a small difference (truncation, re-encoding, a rewritten picture URL) is recorded as applied with a warning on the product's content line instead of a refusal; an unreadable read-back is counted with the usual back-off.

Docs: docs/mintsoft.md ("Product Content To Mintsoft").
