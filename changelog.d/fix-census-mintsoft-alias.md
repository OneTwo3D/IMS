### Producer census sees aliased Mintsoft transport calls (tooling)
- MINT-3 now flags any call whose options literal names `connectorName: 'Mintsoft'`, whatever the callee is called, so a transport reached through an alias such as `const send = deps.fetchImpl ?? connectorFetch` can no longer slip past the barrier check.
- The guarded GET shared by the reconciliation pack and the lifecycle review reader (`mintsoftGuardedGet`) is declared in the new `MINT_READ_TRANSPORT` allowlist (GET only, hop gate required, stale entry is red).

Docs: none — census tooling and its self-test only; no operator-visible behaviour changes.
