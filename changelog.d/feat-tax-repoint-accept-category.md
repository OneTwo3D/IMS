### Tax mapping re-point: opt-in category difference, and a command to switch a tax rate on (tax)

- `npm run tax:mapping-repoint` takes an opt-in `--accept-category-difference`. With it a re-point is also accepted when the target differs from an exact duplicate only in a source reporting category of NULL against DOMESTIC, and a source with no country against GB. Rate, Xero tax type, scheme posting type, compound flag and an active target must still match, and an IOSS, VOEC or OSS category is never accepted. The dry run lists each accepted difference, the `--confirm` digest covers the flag and the differences, and every applied row's activity-log entry names the difference. Without the flag nothing changes.
- New `npm run tax:rate-set-active -- --id <tax rate id> --operator <email> [--apply]` switches an inactive tax rate on the way Settings > Accounting > Tax rates does (same locks, same replaced-rate refusal, same activity-log row, no Xero write). Dry run by default.

Docs: docs/installation.md (storefront tax-rate mappings) and help-docs/woocommerce.md (Tax Rates).
