### Test clusters no longer survive a SIGKILLed test runner (tests)
- A throwaway Postgres cluster started by a unit test is now watched by a small detached process that stops that cluster and removes its directory if the runner that started it is killed without a chance to clean up (for example by the out-of-memory killer). Previously such clusters ran on indefinitely, held RAM-disk space and fed the next out-of-memory kill. A new regression test kills a real runner with SIGKILL and checks that its cluster is gone, and that a live runner's cluster is left alone.

Docs: updated the test-cleanup paragraph in docs/development.md.
