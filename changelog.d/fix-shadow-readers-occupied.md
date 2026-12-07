### Parallel run: a shadowed posting is never created live beside its shadow (Xero)

- A posting IMS held as a shadow during the parallel run now counts as occupied. If the same posting is raised again once the hold is lifted, IMS refuses it with nothing sent and logs `accounting_enqueue_refused_held_shadow` ("held during the parallel run; the incumbent system owns this posting: reconcile, do not re-post"). While the hold still stands a repeat is counted on the shadow as before. There is no release path from a shadow to a live posting; this is documented.
- A shadowed invoice payment now records its payment id in the shadow summary, and deleting a payment receipt reads the persistent shadow record, so a shadowed payment no longer looks unregistered after the sync row has expired.

Docs: help-docs/xero-sync.md (Sync Log, shadow entry).
