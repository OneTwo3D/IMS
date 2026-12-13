### Tests: bundle and bill-of-materials variations join their WooCommerce parent (first load)
- New `tests/first-load/variant-parents-bundles.test.ts` pins that a variable product whose Qoblex variants are all bundles or bills of materials (Linneoflon FEP 2525727071-01..-05, a StealthMax kit family whose variation SKUs have a different number stem from the WooCommerce parent, a mixed kit/BOM family) is loaded as KIT/BOM variations under the WooCommerce VARIABLE parent with its components, that simple variants still join, and that the bundle of an archived Qoblex product is the one case reported as `WOO_PARENT_WITHOUT_QOBLEX_VARIANT`.

Docs: none — tests only, no behaviour change.
