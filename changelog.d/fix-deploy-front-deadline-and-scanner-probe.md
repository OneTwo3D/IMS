### Fixed

- `deploy.sh` and `rollback.sh` hold the 30 s limit for nginx to serve the new release, or the holding page, in elapsed time. Probes that timed out could stretch it to about 110 s.
- The deploy-time upload scanner probe fails when `FILE_SCAN_MODE` cannot be read from the new container, instead of being skipped. This also applies on hosts without a scanner.
- The scanner probe uses the app's scan timeout (`FILE_SCAN_TIMEOUT_MS`, 30 s when unset or invalid) instead of a fixed 30 s.
