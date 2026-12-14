### Partial payment removal credit note: round 4 review fixes (xero)
- The "withdrawn without chargeback" alert no longer invites a double credit. It asks for a hand credit only when money is genuinely still owed back. When a refused chargeback, a VOIDED invoice or a WooCommerce refund covers the reversal, an informational alert says NOT to credit the removal by hand. Removals that never had a credit note are worded separately.
- An order whose payment is reported as part held by a ledger that did not list its payments is now treated as holding money, so a withdrawn removal is put back. A restoration is not recorded past a removal still waiting for its chargeback, and a waiting removal the shortfall can no longer hold is released and reported instead of blocking the order for ever. A removal waiting more than 72 hours for its chargeback raises a visible admin alert.
- The pre-chargeback hold fails closed: an unreadable credit note setting holds the waiting removals.
- The remainder tracking of a never-credited, partly restored removal and its hand-credit sweep now apply only while the setting is on (the setting stays off by default, nothing stored changes).
- The "gross check skipped" INFO row is written once the credit note exists and says so, naming the refund.
- The hand-credit sweep raises one admin alert per order, repeats only the half that did not land, and pages through all unreported removals. Help text states that its failures are console-logged only.
- Tests: new real-database cases for each item.
