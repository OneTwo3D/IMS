### Deployment scripts: update.sh and deploy.sh now refuse a symlinked state root before changing anything (installation)
- `scripts/update.sh` and `scripts/deploy.sh` now run the same symlinked-root pre-flight gate `scripts/install.sh` already ran. In their pre-flight, before the cutover lock is taken or anything is written, they refuse a symbolic link at the application, data or cutover state directory (or at any directory on the way to it) and stop with "nothing has been changed".
- The gate is now defined once, in `scripts/lib/cutover-namespace.sh`, and no entrypoint carries its own copy of it or of the refusal text.
- A cutover state directory override must name a directory whose parent already exists.

Docs: docs/installation.md (the root-gate paragraph under the symlink-proof writes) updated.
