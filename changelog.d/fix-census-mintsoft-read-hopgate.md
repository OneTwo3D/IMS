### Producer census: the guarded Mintsoft read must keep its hop gate (internal)
- The MINT-3 census now records a Mintsoft call's hop gate separately from its redirect refusal: the declared guarded read (`MINT_READ_TRANSPORT`) must pass BOTH a known hop gate and `refuseRedirects: true`, so deleting the `hopGate` line from the reconciliation read turns the census red instead of staying green on `refuseRedirects` alone.
- A `hopGate` only counts when it is, calls or references a known gate (`mintsoftReadHopRefusal`, `mintsoftHopGate`, `archiveHopRefusal`, `targetHoldRefusal`); `hopGate: undefined` or `() => null` no longer counts. Operator transports must also pass a known hop gate.
- A declared site that fails is reported once (not once generically and once specifically); the undeclared-site remedy and the summary line name all three declared-transport allowlists.
- Tests mutate the real reconciliation-read source (strip, stub or null the gate, drop the redirect refusal, change the method to POST) and assert the member-call callee and gated flag.

Docs: none — internal CI census script and its tests; no operator or user-facing behaviour or documentation changes.
