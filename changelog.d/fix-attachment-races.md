### Order attachments: reset and expiry-drain races (orders)
- The reset now locks every order before reading attachment names, so a concurrent upload can no longer commit a file the reset then deletes without queueing it.
- The expiry drain runs in one transaction, uses the database clock, skips reservations an upload is claiming, and never unlinks a file an attachment row names. An upload claims its reservation under a row lock; if the reservation was already drained the upload is refused (409, upload again) instead of saving a row for a missing file.

Docs: none — internal race fixes in the attachment upload and cleanup paths; no operator-visible behaviour apart from a rare retryable 409.
