### Unmark handled: follow-ups from review (accounting, refunds)

- A refund delete and an unmark of its reclass task now take the same posting-key lock, and the unmark refuses when the refund is already deleted, so a deleted refund's "post the reclass by hand" task is never reopened, whichever order they commit in.
- A successful unmark now names the rows the mark saw that were cancelled without proof, or settled as not posted, in its message and activity entry, so the operator checks the ledger before posting again.
- Tests: the unmark-versus-claim DB test reaches the live-row refusal and fails if a cancel is reintroduced (plus a deterministic case); the refund-delete test drives the real claim, mark and unmark, with an unmark-after-delete case, a race, and a deterministic interleaving.
- Tidy: removed a detached comment block in the exception inbox actions.
