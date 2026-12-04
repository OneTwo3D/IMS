### update.sh refuses a bad backup directory before stopping anything (ops)

- update.sh now refuses a bad `IMS_BACKUP_DIR` at pre-flight, before this run stops, fences or migrates anything new, instead of after the site is already down. The same ancestry walk runs in a read-only check mode that creates nothing (so it also runs under `--dry-run`); the authoritative check at the dump is unchanged.
