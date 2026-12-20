### Reconciliation pack keeps the instance role and the cron heartbeat settings (reconciliation)

- A pack run with vendor reads dropped `IMS_INSTANCE_ROLE` from its reduced environment, so on production the Xero tenant guard saw an undeclared, unguarded instance and refused the stored connection. Items R12 and R16 were then always inconclusive with XERO_CONNECTION_UNUSABLE. The role is now kept for vendor-reads runs (manual and scheduled), and only for those.
- A pack run also dropped `IMS_CRON_HEARTBEATS` and `IMS_CRON_HEARTBEATS_PREFIX`, so the read-sync status check expected plain cron lines and reported every heartbeat-wrapped job as unscheduled, which made R12 and R13 always STALE_BASIS. Both are now kept by every run, with or without vendor reads.

Docs: docs/installation.md lists the variables a vendor-reads pack run keeps.
