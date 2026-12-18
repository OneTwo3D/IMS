### The pack chain host mirror is harder to abuse and fails closed more often

- Operations: `deploy/bin/readiness-snapshot.mjs --pack-mirror` now probes the pack source inside the container before copying (it must exist, be a real directory with no symlink in its path, and be under 512 MiB by `du`): only a source that does not exist yet is an empty mirror, every other docker failure is a refusal (it used to map any "no such file or directory" to an empty mirror that replaced a good one). The copy has its own 180 s timeout, is refused over 512 MiB or 25,000 entries as measured on the host, and is repeated (three tries, then refused) when it contains the pack's `.run.lock`, so a mirror cannot hold a report the pack was still committing. A refused refresh now removes the previous stamped mirror (an older green could otherwise outlive a newer red for its 10 minutes); a cleanup failure after a successful swap is a warning with exit 0 instead of "mirror was not made"; leftover `.pack-mirror-*` directories are removed only when older than 30 minutes, so a concurrent run's live directory survives; a previous mirror whose stamp or run directories others can write is never replaced. The helper's `main` is exported for tests.
- The readiness gate reads a stamped mirror under a root-only trust policy (directory, ancestors, run directories and files must be root's, no hard-linked report file), and compares the stamp's slot and release with the serving deployment: another slot or release, or an unreadable deployment, makes every pack item unreadable.
- Tests: end to end as root (a real `root:group` 0750/0640 mirror read by another uid through the group bit), the failed-swap restore, the cleanup warning, and `main()` wiring and exit codes.

#### Operator actions

Production container host only: re-run `deploy/bin/host-bootstrap.sh` from a checkout at the merged sha so the new helper is installed. Nothing else changes in how the helper and the gate are run.

Docs: docs/installation.md and deploy/README.md updated; no help-docs change, the gate is operator-only.
