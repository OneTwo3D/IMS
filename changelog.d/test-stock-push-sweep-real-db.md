### WooCommerce stock push: real-database test for the parked-row sweep

- Test only, no behaviour change. A real-Postgres test (concurrency tier) now covers the parked stock push sweep: an expired-lease PROCESSING row with no newer generation gets exactly one forced next-generation row and one warning under two concurrent sweeps; a row that already has a newer generation, and a row on a live lease, are left alone.
- Docs: none (no operator-visible change).
