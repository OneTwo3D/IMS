### Deploy tooling: instance-role and env-file reading fixes (operations)
- The stage and e2e systemd role gates now compare the role case-insensitively, as the application does, so `Stage` is no longer refused by the unit while the app accepts it.
- The container deploy's env-file reader (`deploy/bin/lib.sh`) now reads CRLF files and a BOM-prefixed first line the way `docker --env-file` does, including in the connector-release-variable check and for `DATABASE_URL`; a line led by an NBSP (or any other non-ASCII or control character) is refused, because the host cannot read it the way docker does.
- The bare-metal `scripts/install.sh`, `scripts/update.sh` and `scripts/deploy.sh` are marked retired (production deploys only as containers).
- Tests: the heartbeat-flag probe table is now one shared file read by both the shell and TypeScript suites; new CRLF/NBSP (refused)/BOM cases.
