### Xero tax rates: IMS no longer writes them (retired writers)
- Xero is the tax-rate master. The "Generate missing rates" action, the `TAX_RATE_SYNC` enqueue on saving a rate, and the Xero `POST /TaxRates` call are retired: each refuses with one named reason (`lib/accounting/tax-rate-master.ts`) and no setting (`xero_sync_tax_rate`) turns them back on. Reading Xero tax rates, the drift check and the mapping screens are unchanged.
- A `TAX_RATE_SYNC` row already queued is never sent: the processor cancels it (warning `xero_tax_rate_sync_refused_master`) when the producer hold is off, and the same under the hold, where it is retired too; open `tax_rate_sync` refusals in the exception inbox are closed by a migration.
- The Settings tax-rate table no longer has the "Generate missing rates" button or its dialog; the drift badge now says to align the IMS rate with Xero.
- The producer census and writers check no longer list an IMS tax-rate writer (`xero.tax-rate` is in `NO_PRODUCER`).
