### Fixed (P1 read-sync)
- The WMS order-status sweep no longer attempts (and shadows) a storefront status push per order while the outbound-write hold keeps it: it asks the hold once per sweep, skips the pushes and logs one "N storefront status updates held" line. The status read and its last-success stamp are unchanged.
- The installer's bootstrap crontab now includes `wms-watchdog` and `read-sync-liveness`, so the liveness alarm runs on a fresh install before the scheduler is synced.
