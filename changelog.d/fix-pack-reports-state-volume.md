### Reconciliation pack reports now live on the container's state volume

- Operations: in the container image the reconciliation pack's report chain is written to `/var/lib/onetwoinventory/reconciliation-pack-reports` (new `RECONCILIATION_PACK_REPORT_DIR`, set in the Dockerfile and in `deploy/host/ims.env.template`), on the persistent state volume. Before, it was under `/var/tmp` inside the container, so replacing the container lost the chain: carried settling state reset and a recurring difference restarted as a first observation on every deploy, so it could never mature into a failure.
- The CLI default, the scheduled run's child environment and report verifier, and the readiness gate's `--pack-report-dir` default all resolve the directory the same way: `RECONCILIATION_PACK_REPORT_DIR` (normalised) when set to an absolute path, otherwise the old `/var/tmp/ims-reconciliation-pack-reports` when it is unset. A checkout or the non-container stage host, where the variable is unset, is unchanged. A variable that is set but blank, relative or `/` is refused (CLI code `REPORT_DIR_ENV_INVALID`, recorded as a fault by the scheduled run) instead of quietly falling back to `/var/tmp`. `--report-dir` / `--pack-report-dir` still win.
- Production preflight has a new `pack-report-dir` check: the variable must be a valid absolute path, and under `/var/lib/onetwoinventory` when `BACKUP_DIR` shows the container layout.
- `host-bootstrap.sh` creates `/srv/ims/state/reconciliation-pack-reports` (1001:1001, 0750) beside the other state directories. The readiness-gate and first-load-apply report directories stay under `/var/tmp`: those commands run from a checkout on the host, not in the container, and a gate run judges the current state rather than carrying history.

#### Operator actions

On an existing container host, add `RECONCILIATION_PACK_REPORT_DIR=/var/lib/onetwoinventory/reconciliation-pack-reports` to `/etc/ims/ims.env` (the image sets the same default, and production preflight now fails if the value is invalid or outside the state volume) and re-run `deploy/bin/host-bootstrap.sh` so `/srv/ims/state/reconciliation-pack-reports` exists with the right owner (1001:1001, 0750); the pack creates the directory itself if it is missing. No stage-host change.

Known limit: the readiness gate run on the host cannot read the container's chain (it is private to uid 1001 and the gate refuses root), so its reconciliation-pack check reports no usable report on a container host; inspect the chain with `docker exec`. Not a regression: the chain was never readable from the host before.

Docs: deploy/README.md, docs/installation.md and docs/development.md updated; no help-docs change, the pack is operator-only.
