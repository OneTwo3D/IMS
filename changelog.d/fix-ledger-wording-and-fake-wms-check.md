### E2E fake Mintsoft answers in the recorded shapes (tests)
- The fake Mintsoft used by end-to-end tests now serves ASN items, products, stock rows and product-update answers with the recorded live keys, and every one of its responses is read back by the production reader in a unit test. No change to how IMS talks to Mintsoft.

Docs: none — only the test double and its unit tests change.
