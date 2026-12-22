### Test rigs that fail for the right reason (testing)

- A real-database lock test now shows the retired-ASN credit fold queues instead of deadlocking.
- The built-server test says when `CRON_SECRET` (32 characters or more) is what stopped the server, and `docs/development.md` lists it as a condition of that test.
- The archive-import guard also covers repository-root modules, `e2e/` and `tests/`.
- The held-session test helpers refuse a time limit above Node's timer maximum, and a timed-out test no longer leaves its stand-in process holding the test runner open.
