### The pack chain mirror helper serialises its runs, its caps can be raised, and the gate reads a mirror consistently (ops)

- Operations: `deploy/bin/readiness-snapshot.mjs --pack-mirror` now writes the deployment snapshot, then takes a root-only lock file (`.pack-mirror.lock` in the mirror's parent directory, made whole by a hard link, holding its pid and process start time) for the whole refresh and for the removal after a refusal. A second run that cannot get it stops at once without touching the mirror or the leftover directories (and so does not remove the previous mirror, which still expires by its stamp) and says so; a lock left by a process that no longer exists (pid and start time checked), or an unreadable one older than 30 minutes, is taken over; a run releases only the lock file it made. Before, two overlapping runs could delete each other's fresh mirror or aside directory.
- The 512 MiB and 25,000-entry caps remain the defaults (the entry cap already fits the reader's 5,000 runs of three files) and can be changed in the helper's environment with `IMS_PACK_MIRROR_MAX_BYTES` and `IMS_PACK_MIRROR_MAX_ENTRIES` (plain positive integers; a bad value is a refusal; `sudo` strips them, so pass them through it). The refusal messages name the variable.
- The readiness gate reads the mirror's stamp again after reading the chain: if it changed in between (the helper swapped the mirror mid-read) every pack item is unreadable for that run and the next run reads a settled mirror.
- When a refused refresh removed the previous mirror but could not delete the renamed-aside copy, the helper no longer says a previous mirror "may still be believed": it says the mirror is gone (the gate fails closed) and names the leftover to delete.
- Tests: lock contention (the loser touches nothing, release after success and refusal, dead-owner takeover), the cap override and its validation, the stamp changing or vanishing mid-read, and the aside-only deletion failure message.

#### Operator actions

Production container host only: re-run `deploy/bin/host-bootstrap.sh` from a checkout at the merged sha so the new helper is installed. If a helper run ever reports that the lock is held and no run is under way, delete `.pack-mirror.lock` beside the mirror directory. Raise `IMS_PACK_MIRROR_MAX_BYTES` only if a real chain is refused for size.

Docs: docs/installation.md and deploy/README.md updated; no help-docs change, the gate is operator-only.
