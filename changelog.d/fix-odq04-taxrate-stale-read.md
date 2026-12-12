### Xero tax-rate list: an older read can no longer replace a newer one (accounting)
- When two tax-rate sweeps overlap, the one whose Xero read started earlier but finished writing last is now refused. The stored list, its header, the drift snapshot and the last-checked time stay those of the newer read.
- The list's read time is now the instant the Xero request was started (it used to be the moment the write began). Sweeps that do not overlap store exactly as before.
- A refused sweep is recorded as a warning in the activity log (`xero_tax_rate_list_stale_read_refused`) and is not an error.
