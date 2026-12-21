### Concurrency test tier can no longer silently skip (developer tooling)
- `npm run test:concurrency` now runs through the same skip census as `test:db`: if any concurrency test file executes nothing or skips a test (for example because the gate variable was dropped), the run fails instead of reporting skips in a green CI job. No operator-visible change.
