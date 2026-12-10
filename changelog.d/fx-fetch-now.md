### FX Rates page: "Fetch rates now" (settings)
- Settings > Accounting > FX Rates has a **Fetch rates now** button, also in the empty state, for administrators with the company-settings permission. It runs the existing source-aware refresh on demand (the Aelia read and ingest when Aelia is the FX source, read-only against the store) and reports what was stored and, per currency, why no rate could be stored, such as a currency not configured in Aelia. No rate is invented. Manual pinning is unchanged.

Docs: help-docs/settings.md (FX Rates tab).
