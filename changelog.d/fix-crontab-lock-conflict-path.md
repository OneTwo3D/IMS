### Crontab lock conflict names the lock that was held (deploy)

- On a host mid-rollout, a conflict on the pre-relocation crontab lock was reported against the canonical lock path. `with_crontab_lock` now records the contended path in `CRONTAB_LOCK_CONFLICT_FILE`, and the install, deploy and update messages (and their fuser hint) name that path.

Docs: none — operator-message wording fix in deploy scripts; no documented behaviour changes.
