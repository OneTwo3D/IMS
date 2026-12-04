### Fixed
- A tax-rate push row (TAX_RATE_SYNC, a retired writer) queued before the live-from instant is no longer counted as undeliverable residue by `outbound:status`, and `retire:held-backlog` no longer plans it for a wrong "held" retirement; the queue processor retires it as before.
- The retirement log for such a row says "nothing was sent" only when no earlier attempt is recorded; otherwise it tells the operator to check the tax rate in the accounting system.
- `outbound:status` now reports FAILED rows of a retired writer (never re-sent, not cancelled, because their record cannot show nothing was sent) with that instruction.

### Removed
- The unused create-missing-tax-rates server action and registry method (it only ever refused), and an unused `syncEnabled` field from the tax-rate drift read.
