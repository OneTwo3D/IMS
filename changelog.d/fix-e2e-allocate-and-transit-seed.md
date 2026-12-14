### Full-chain e2e harness drift, allocate button and transit seed (tests)
- The harness allocate step also accepts a plain "Allocate" button, so orders reach ALLOCATED again.
- The transit reconciliation seed writes the balance snapshot with the chart real account 632 id and the connected Xero tenant, and its cleanup deletes only the rows it seeded.

Docs: none — test-harness only change, no product behaviour or documented feature affected.
