### Built-server startup test waits for the complete log (tests)
- `askBuiltServer()` in the startup-option verdict test no longer snapshots the server log after a fixed 500 ms sleep. It stops the server and waits for the child to close, so both pipes are at end-of-file, before returning the log. The negative assertion on the log can no longer pass on a partial log.

Docs: none — test-only change to a test helper, no operator-visible behaviour.
