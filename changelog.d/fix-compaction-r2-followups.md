### Shadow record compaction: review follow-ups (outbound shadow)

- The nightly compaction report now counts the rows compacted by batches that ran before a failure and says "stopped after N row(s)", instead of implying nothing was compacted.
- The "compaction stopped for this destination" warning is no longer a one-shot best-effort log line: its notice is kept until the warning has been written, is raised again every night until then, and a failed write marks the nightly cleanup as failed. The `no_operations` state gets its own wording.
- A new migration builds the uncompacted-rows index with `CREATE INDEX CONCURRENTLY IF NOT EXISTS` (plus a validity check), so a database that has not built it yet does not block shadow recording.
- Tests: the summary-key guard now parses TypeScript (a variable, shorthand, spread or computed `summaryEquals`, row summary reads) and reads SQL in every file with aliases, quotes, casts and the jsonb functions; the retention DB test refuses any database that is not the stamped, declared scratch database, and restores every live-since and notice setting. CI stamps its service database for that tier.
