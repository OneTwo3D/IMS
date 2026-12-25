### Fixed

- Data retention no longer hides an accounting attempt that was never proven to have failed to reach Xero. An emptied sync row keeps what identifies the posting (no personal data), so **Retry Accounting** does not queue a second credit note; a row emptied by an earlier version asks for a check in Xero instead.
