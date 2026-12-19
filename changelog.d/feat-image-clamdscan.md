### Runtime image can scan uploads through the host clamd (ops)

- The runtime Docker image now includes the ClamAV client `clamdscan` and `/etc/clamav/clamd.conf` (`LocalSocket /var/run/clamav/clamd.ctl`). The daemon and signatures stay on the host.
- `deploy/bin/lib.sh` bind-mounts the host's `/var/run/clamav` read-only into each slot when that directory exists (override with `IMS_CLAMAV_SOCKET_DIR`); hosts without clamd deploy as before. Scanning stays off until `FILE_SCAN_MODE=command` is set.
- Docs: `deploy/README.md` and `docs/ops/invoice-pdf-malware-scanning.md` cover host install, socket permissions for the container user, env lines and an EICAR check.
