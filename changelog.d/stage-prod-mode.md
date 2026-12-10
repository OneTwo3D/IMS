### Stage runs in production mode (ops)
- `deploy/systemd/ims-stage.service` is now the stage unit: `next start`, `NODE_ENV=production`, bound to `0.0.0.0:3000` for the LAN ingress proxy, with a private-tmp `HOME`/npm cache so it runs under `ProtectSystem=strict`. `ims-stage-dev.service` stays as the rollback unit.
- New `scripts/install-stage-service.sh` performs the cutover from the dev unit (and `--rollback` back), with a `MemoryHigh=3G`/`MemoryMax=4G` drop-in.
- `deploy/README.md` documents the cutover, the stage update procedure (stop, build with a sized heap, migrate, start; or `scripts/deploy.sh`) and the rollback.

Docs: deploy/README.md and CLAUDE.md describe the production-mode stage procedure.
