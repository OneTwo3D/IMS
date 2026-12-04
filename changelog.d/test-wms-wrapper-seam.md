### WMS second-connector seam: three more production wrappers entered from outside (tests)

- New `tests/wms-second-connector-seam-wrappers.test.ts` enters the post-maintenance booked-in recheck resolver, the order-push sweep wrapper and the order-reconcile sweep wrapper with the fictitious second connector active, and observes the connector, id, port and capability arms each wrapper derives.
- Test-only; no production code changed.

Docs: none — test-only change, no behaviour or operator-facing surface changes.
