### E2E fake Mintsoft answers in the recorded shapes (tests)
- The fake Mintsoft used by end-to-end tests now serves ASN items, products, stock rows and product-update answers with the recorded live keys, and every one of its responses is read back by the production reader in a unit test. No change to how IMS talks to Mintsoft.


### Unrecorded ledger write records say what the attempt did (accounting)
- The record IMS keeps when it could not save the result of a write to the accounting system no longer says that a document, draft, journal or payment exists there or is still unposted. It says what the ledger accepted and what that attempt did, because the ledger may have changed since. The instructions on what to check and do are the same.

Docs: none — no help page quotes these record sentences and the operator steps are unchanged.
