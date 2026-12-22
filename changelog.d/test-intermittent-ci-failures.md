### Intermittent CI test failures (tests)
- The Xero unrecorded-write test now runs the re-drive on a virtual clock and asserts the exact number of attempts, so a slow runner can no longer leave it with a single attempt.
