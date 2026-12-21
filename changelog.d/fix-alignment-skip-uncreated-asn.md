### Stock alignment no longer credits an ASN that was never created at Mintsoft (inventory)
- The Mintsoft stock sync's align-up treated every open ASN line as a place to absorb a rise in warehouse stock, including a reservation left `CREATE_PENDING` by a push that failed or was never attempted. Units could be credited against an ASN Mintsoft has never heard of. Such never-sent reservations are now skipped, both when choosing the lines and when listing the purchase orders to price. A reservation that was claimed before (the warehouse may hold it) and one in flight still count. A rise with no other open ASN line stays an open discrepancy, as before.

Docs: docs/architecture.md (Mintsoft stock sync paragraph).
