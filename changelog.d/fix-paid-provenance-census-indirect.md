### Paid-provenance reader census follows aliased and indirect detector paths (tests)

- The census that checks every reversal-deciding `salesOrder` read selects `unregisteredPaidAt` now finds its scope by resolving `detectPaymentReversals` on the module graph instead of matching the call text. Aliased imports, namespace imports, re-export chains, the detector passed as a value, dynamic imports and callers of a wrapper (to any depth) are in scope, so a connector that hands its paid-order query to a helper can no longer escape it.
- Added fixtures proving an aliased import and a query-in-one-module / detector-in-another layout are caught and would have escaped the old regex.

Docs: none — test-only change to a source census; no operator-visible behaviour.
