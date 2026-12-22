### Woo import rehearsal tax map (operations)

- `npm run rehearse:woo-import -- --tax-map` now carries `reportingCategory`, `schemePostingTaxType` and `reverseCharge` to the rehearsal's tax rates, refuses unknown or contradictory values, and lists in the report's findings any of them left out that a held or queued invoice verdict could depend on.
