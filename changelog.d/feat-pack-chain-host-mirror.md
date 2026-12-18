### The readiness gate can read the reconciliation pack chain on a container host (a root-made mirror)

- Operations: `deploy/bin/readiness-snapshot.mjs` takes a new `--pack-mirror <dir>` option (and `--pack-mirror-account <name>`, default `ims`). It copies the pack's report chain out of the serving container with `docker cp`, refuses the whole copy on a symlink, a non-regular or hard-linked file, a run directory or file name the pack never writes, or a deeper tree, makes it `root:<ims group>` (directories 0750, files 0640), writes a `MIRROR.json` stamp (copy time, slot, release, source) and swaps it into place. Argument parsing is now strict.
- The readiness gate reads a directory that carries a `MIRROR.json` only if the stamp is root-owned, well-formed and under 10 minutes old; otherwise every pack item is unreadable with a fixed message. The chain verifier is unchanged and now also accepts a root-owned 0750 run directory (an `ims`-owned one must still be 0700). A directory without a stamp, which is every stage-host and checkout run, is read exactly as before.
- This removes the "known limit" that made the gate NO-GO at every phase on a container host because uid 1001's private chain was unreadable to `ims`.

#### Operator actions

Production container host only; the stage host needs nothing. Re-run `deploy/bin/host-bootstrap.sh` from a checkout at the merged sha (it installs the new helper), then as root `/usr/bin/node /usr/local/lib/ims-deploy/readiness-snapshot.mjs --out /var/lib/ims-readiness/deployment.json --pack-mirror /var/lib/ims-readiness/reconciliation-pack-reports`, then as `ims` `npm run readiness:gate -- --phase <P> --database-url-file <file> --pack-report-dir /var/lib/ims-readiness/reconciliation-pack-reports`. Repeat the root step immediately before every gate run (the mirror is believed for 10 minutes). Check once that `docker cp` from the bind-mounted state path produces the expected run directories.

Docs: docs/installation.md and deploy/README.md updated; no help-docs change, the gate is operator-only.
