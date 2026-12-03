### Writer cut-off DB test no longer fails after 2 December 2026 (tests)
- The "Xero last check before the transport" test used a fixed payment date of 2026-12-02 against a cut-off of one day before now, so from 3 December the payment date fell before the cut-off and the row was shadowed instead of refused. The test now uses today's date.
Docs: none — test-only change, no behaviour in the application changes.
