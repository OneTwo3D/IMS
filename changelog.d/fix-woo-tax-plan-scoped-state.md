### WooCommerce tax-rate plan no longer sets a state on postcode-scoped rates (tax)

- The tax-rate plan read a region from the IMS rate name ("PT-30 VAT" is region 30) and planned to set that state on the matching store rate. For Madeira the store rate is scoped by postcodes (90* to 94*) with no state, and WooCommerce has no states for Portugal, so the change would have stopped the rate matching and Madeira orders would have been charged 23% instead of 22%. A store rate that carries a postcode or a city now never gets a state set or changed; the plan reports the new finding `REGION_NOT_APPLIED_SCOPED` and leaves the rate linked and unchanged. Unscoped rates are planned as before.

Docs: docs/installation.md updated (tax-rate plan section); no help-docs change, the plan is operator-only.
