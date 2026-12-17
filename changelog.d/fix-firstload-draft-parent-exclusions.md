### First-load exclusions for eight draft Woo parents (first load)

- New `ops/first-load/sku-exclusions.csv` records the owner's 2026-12-15 ruling: the eight WooCommerce draft parents without loadable Qoblex variants (four with an archived Qoblex product, four POD parents) are left out of the first load, with the 18 WooCommerce variations of the four archived parents. With it in the manifest the dry run reports 0 `WOO_PARENT_WITHOUT_QOBLEX_VARIANT`. No renderer change; the untracked-variant rule stays. The list is for `first-load:prepare` only; the reconciliation pack keeps its own `ops/reconciliation-sku-exclusions.json`.
- `first-load:qoblex-snapshot --sku-exclusions <csv>` copies an exclusion list into the run and lists it in the generated manifest (like `--non-stock-skus`), so the generated manifest carries the ruling unchanged.
- Tests: `tests/first-load/owner-sku-exclusions.test.ts` and a `--sku-exclusions` case in `tests/first-load/qoblex-api.test.ts`.

Docs: docs/first-load-input-spec.md (sku-exclusions section, snapshot command).
