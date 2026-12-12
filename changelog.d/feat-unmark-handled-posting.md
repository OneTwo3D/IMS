### Unmark a refused posting that was marked handled by mistake (exception inbox)
- New **Unmark** button on the "Refused postings resolved in the last 30 days" list of Sync > Exceptions, for rows marked as handled. After a confirmation it clears the suppression and reopens the refusal, under the same per-posting lock the mark takes, and logs who reversed it. Same permission as marking.
- Queued rows the mark cancelled are NOT revived (owner ruling): reviving one is a separate action, and the next normal attempt to post is judged afresh. Unmarking a row that is not marked is refused with a clear message.
- Tests: concurrency tier (mark, unmark, re-raise, race on the lock) and the mark-handled unit suite.
