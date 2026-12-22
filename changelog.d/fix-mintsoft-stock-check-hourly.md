### Fixed

- Mintsoft stock sync: a binding set to 60 minutes now runs on every hourly cron firing. The due check counted from when the previous run finished, so the next firing came a few seconds too early and the check ran every second hour. It now counts from when the run started (for a scheduled run, when the cron fired), with a tolerance of at most 45 seconds for cron jitter. **Last Sync** on a binding shows that start time.
