### Parallel run: a shadowed posting is never created live beside its shadow (Xero)

- A posting IMS held as a shadow during the parallel run now counts as occupied. Whenever IMS would send the same work after the hold is lifted, it refuses with nothing sent and logs `accounting_enqueue_refused_held_shadow` ("held during the parallel run; the incumbent system owns this posting: reconcile, do not re-post"). Every creator is covered, follow-ups included, and the check reads the persistent shadow record, so it holds after the sync row has expired. A failed or possibly-landed IMS attempt for the same key is still reported first. While the hold still stands a repeat is counted on the shadow as before. Daily batches keep their own rules. There is no release path from a shadow to a live posting; this is documented.
- A shadowed invoice payment records its payment id in the shadow summary, and deleting a payment receipt also reads the persistent shadow record. (Payment registrations are never deleted by retention, so this is a second line of defence; shadows written before this change carry no payment id.)

Docs: help-docs/xero-sync.md (Sync Log, shadow entry); docs/installation.md.
