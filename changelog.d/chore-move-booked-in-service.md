### Move the Mintsoft booked-in processor into the Mintsoft connector (WMS)
- `booked-in-service.ts` now lives under `lib/connectors/mintsoft/sync/` instead of the generic `lib/domain/wms/` layer; importers repointed and its named-file entry removed from the WMS connector boundary allowlist. No behaviour change.
