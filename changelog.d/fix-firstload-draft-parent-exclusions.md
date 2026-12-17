### First-load exclusions for eight draft Woo parents (first load)

- New `ops/first-load/sku-exclusions.csv` records the owner's 2026-12-15 ruling: the eight WooCommerce draft parents without loadable Qoblex variants (four archived-bundle families, four POD parents) are left out of the first load, with the 18 variations of the archived-bundle and StealthMax parents. With it in the manifest the dry run reports 0 `WOO_PARENT_WITHOUT_QOBLEX_VARIANT`. No renderer change; the untracked-variant rule stays.
- Test `tests/first-load/owner-sku-exclusions.test.ts` keeps the file well formed.

Docs: docs/first-load-input-spec.md (sku-exclusions section).
