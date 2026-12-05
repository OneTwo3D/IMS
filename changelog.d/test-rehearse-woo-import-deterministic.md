### Rehearsal teardown tolerates a slow host (tests)
- The rehearsal teardown now gives a just-stopped postmaster a bounded moment to finish exiting before reporting it as an orphan, and retries removing the run directory when a just-exited child's last file lands during removal. A persistent failure is still reported exactly as before.
- The WooCommerce import rehearsal GREEN test now prints the exit code, interruption, teardown record and notes when the verdict is RED with every step passed, so a rare CI failure names its cause.
- Docs: none — internal teardown robustness of a throwaway-cluster rehearsal and a test message; no operator-visible behaviour or documented command changes.
