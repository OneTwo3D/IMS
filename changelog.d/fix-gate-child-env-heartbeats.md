### Readiness gate passes the cron heartbeat settings to its children (ops)

- The readiness gate's child environment whitelist now includes `IMS_CRON_HEARTBEATS` and `IMS_CRON_HEARTBEATS_PREFIX`. Before, the `read-sync:status` child resolved heartbeats off on a host whose cron.d file is rendered with heartbeats on, found every job unscheduled and exited 6, so the read-sync-liveness check was unreadable on every run.
- `deploy/README.md` documents the full host invocation of the gate (`--database-url-file`, pack mirror, deployment snapshot, scheduler and heartbeat environment).

Docs: none — the deploy README change is the documentation; no docs/ or help-docs/ page describes this variable.
