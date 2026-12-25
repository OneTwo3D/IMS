### A temporary mail-server refusal is retried and no longer suppresses the address (email)

- A 4xx SMTP reply (greylisting, a busy mailbox, a server closing the connection, a temporary refusal of the sender) was treated as a permanently invalid recipient: the queued email failed for good and the customer's address was added to the suppression list. It is now retried with the usual backoff, up to the usual attempt limit, and the address is not suppressed.
- Permanent (5xx) refusals and a lost final reply behave as before.
- Addresses already suppressed this way are not removed automatically.
