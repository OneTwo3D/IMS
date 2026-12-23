### Interrupted warehouse ASN creations no longer show as running for ever

- If the server stopped while a Mintsoft ASN was being created, the run stayed "running" in the sync history. The daily clean-up now marks such a run failed after 24 hours, with a reason. Only the history entry changes; the ASN and its purchase order or transfer are not touched.
