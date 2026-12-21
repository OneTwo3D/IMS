### Every writer of the WMS ASN tables is checked against the global lock order (WMS)
- Audited every writer of `wms_asn_maps` and `wms_asn_line_maps` against the transfer/ASN lock order. All but one already took their locks in order or needed none. The exception was reconciling the credit on a retired ASN for a goods purchase order: it held the order's cost layers and then took the ASN line rows implicitly on its first update. It now takes the closed ASN headers and line rows inside the revaluation scope lock, before the cost layers, and a non-goods order takes them on entry.
- A new test lists every writer with its verdict and exact write count, so a new writer that skips the ordering helpers fails CI.

Docs: none — internal lock-ordering change and a test; no operator-visible behaviour changes.
