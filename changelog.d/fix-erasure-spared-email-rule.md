### Anonymise: a spared record joined by the email rule is protected too (erasure)

- A record excluded from an erasure request is now also protected when it joined the person through the shared-mailbox rule: a later alias of its mailbox (same address, capital letters or `+tag`) is held back, neither erased in IMS nor sent to the storefront, with an audit row and a note in the Anonymise result.
- The storefront step refuses, before sending anything, when a member to be erased has the same email address (ignoring capitals) as a spared record, because the storefront would erase the spared person's account as well.
