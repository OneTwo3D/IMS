### Despatch quantity check ignores hand shipments (WMS push)

- The (default OFF) despatch quantity check no longer counts units shipped by hand before the last send against what the warehouse despatched: those units were never in the warehouse order. Hand shipments after the last send and the warehouse order's own despatches are still counted. The switch stays OFF.
- The pre-shipped push already counts hand shipments net of returned (restocked) units, so ordered 5, 2 hand-shipped and both returned and refunded pushes 3; new real-database tests cover returned-not-refunded and refunded-without-return.

Docs: updated docs/mintsoft.md (despatch quantity check no longer needs the "stay OFF until hand shipments are excluded" warning).
