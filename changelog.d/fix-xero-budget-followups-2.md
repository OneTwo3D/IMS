### Xero shared call budget: review follow-ups (xero)
- `eu-vat:shadow --live-read` now keeps `XERO_DAY_CALL_BUDGET` in its environment, so it enforces the same daily limit as every other process (it always used 950 before).
- Connecting Xero while IMS's shared daily call count is spent or unreadable now says so: "the daily Xero call limit is used up, try again after <time> UTC" (or that the count could not be read), instead of blaming the organisation's base currency or the demo check. Still nothing is connected.
- A retry that cannot read the shared count after a real Xero `429` now hands back a rate-limit answer the queue always defers (no retry is spent).
- `reconcile:pack` reads the shared count (SELECT only, nothing written) before its first Xero request and refuses, saying why, when under 40 calls remain or the count is unreadable.
- Slots given back after a refusal before sending are now awaited, so a short command does not exit before the release lands.
- The EU VAT shadow no-write test now names the one write it allows (the shared count); its headers no longer say nothing can write. The docs list every command that does not spend from the shared count.
