### Interrupted warehouse ASN creations no longer stay recorded as running for ever

- If the server stopped while a Mintsoft ASN was being created, the internal run record (no screen lists it) stayed "running" and was never cleaned up. The daily clean-up now marks such a run failed after 24 hours, with a reason, so it expires like any other run. Only that record changes; the ASN and its purchase order or transfer are not touched.
