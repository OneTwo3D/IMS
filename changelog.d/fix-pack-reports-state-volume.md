### Reconciliation pack reports now live on the container's state volume

- Operations: in the container image the reconciliation pack's report chain is written to `/var/lib/onetwoinventory/reconciliation-pack-reports` (new `RECONCILIATION_PACK_REPORT_DIR`, set in the Dockerfile and in `deploy/host/ims.env.template`), on the persistent state volume. Before, it was under `/var/tmp` inside the container, so replacing the container lost the chain: carried settling state reset and a recurring difference restarted as a first observation on every deploy, so it could never mature into a failure.
- The CLI default, the scheduled run's child environment and report verifier, and the readiness gate's `--pack-report-dir` default all resolve the directory the same way: `RECONCILIATION_PACK_REPORT_DIR` when it is an absolute path, otherwise the old `/var/tmp/ims-reconciliation-pack-reports`. A checkout or the non-container stage host, where the variable is unset, is unchanged. `--report-dir` / `--pack-report-dir` still win.
- `host-bootstrap.sh` creates `/srv/ims/state/reconciliation-pack-reports` (1001:1001, 0750) beside the other state directories. The readiness-gate and first-load-apply report directories stay under `/var/tmp`: those commands run from a checkout on the host, not in the container, and a gate run judges the current state rather than carrying history.

#### Operator actions

on an existing container host, re-run `deploy/bin/host-bootstrap.sh` (or `install -d -o 1001 -g 1001 -m 0750 /srv/ims/state/reconciliation-pack-reports` as uid 1001) and add `RECONCILIATION_PACK_REPORT_DIR=/var/lib/onetwoinventory/reconciliation-pack-reports` to `/etc/ims/ims.env` before the next deploy; the image default covers it otherwise, but the directory must exist on the bind mount. Host-side gate runs must pass `--pack-report-dir /srv/ims/state/reconciliation-pack-reports` as the `ims` account. No stage-host change.

Docs: deploy/README.md, docs/installation.md and docs/development.md updated; no help-docs change, the pack is operator-only.
