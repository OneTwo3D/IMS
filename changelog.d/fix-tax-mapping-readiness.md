### Storefront tax-rate mappings: go-live check, operator re-point, no mapping to an inactive rate (tax)

- The readiness gate has a new check, *Every storefront tax-rate mapping is adopted and names an active IMS rate* (required at P1 and P2, listed at P0). It fails with the whole list of mappings that carry no store identity, belong to another store, or name an inactive, replaced or missing IMS rate, each with the active rates of the same Xero tax type. `npm run tax:mapping-readiness` prints the same list on its own.
- `npm run tax:mapping-repoint` re-points chosen mappings at active rates (dry run by default; `--apply --confirm <digest>` writes the plan it printed), refuses inactive, replaced, purchase-only or other-Xero-type targets, takes the tax-code and mapping locks, and logs one activity-log row per mapping. The mapper on the Sync page now logs its re-points too.
- Importing tax rates from the store no longer maps a WooCommerce rate to an inactive IMS rate: an active namesake wins, a re-key replacement is followed, and a rate with only an inactive namesake is reported and left unmapped.

Docs: docs/installation.md, "Storefront tax-rate mappings: adopted, and naming active rates" and the readiness gate table.
