### Cron heartbeat configuration is parsed one way and refused when wrong (ops)
- `IMS_CRON_HEARTBEATS` accepts `1`/`true`/`yes` (on) and `0`/`false`/`no`/empty (off) in both the app and `deploy/bin/lib.sh`; any other value refuses the crontab write with a clear error instead of being read as off.
- An invalid `IMS_CRON_HEARTBEATS_PREFIX` while heartbeats are on is a configuration error: the in-app writer and the host cron install refuse, instead of installing plain unwrapped lines.
- `render-managed-crontab --print-heartbeat-checks` falls back to `IMS_CRON_HEARTBEATS_PREFIX` from the environment when `--heartbeat-prefix` is not given, so a custom prefix produces the checks the jobs ping.

Docs: deploy/README.md (heartbeats section) updated.
