### Daily-batch recreate tests: legacy A2 probe tests can now fail (accounting)

- Two legacy A2 recreate tests asserted only an empty `created` list, which was empty whether the wide derived-digest probe found a live log or the row was refused as unattributed. They now assert the returned refusals too and carry a positive control (no live log, or a log on another date, yields a refusal).

Docs: none — test-only change, no behaviour or operator-visible change.
