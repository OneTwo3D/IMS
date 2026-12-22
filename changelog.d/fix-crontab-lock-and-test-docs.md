### Crontab lock and cutover script hardening (operations)

- The application now refuses a symbolic link at the crontab reconciliation lock path, as the deployment scripts already did. The schedule is not applied and the message says why.
- The deployment libraries no longer rely on the caller's shell options to stop when a lock or output file cannot be opened: each such step refuses with its own message.
- Preparing the crontab lock a second time in one run is now refused.
- The development notes and a workflow comment about the database test tiers were corrected: the commands need an existing migrated database, and stale test counts were removed.
