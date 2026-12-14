### Outbound shadow index: concurrent build

- The earlier migration for the uncompacted-rows index on the outbound shadow table (not yet in any release) is now a no-op, so the `CREATE INDEX CONCURRENTLY` migration after it really builds the index and shadow recording is not blocked by a SHARE lock during deploy. Databases that already ran the plain build keep the valid index; the concurrent migration is a no-op there.
