### TOTP concurrency regression test no longer flakes at a 30 second step boundary (tests)
- The "concurrent submissions of one code" database test minted its code and verified it in separate instants; a run landing on a step boundary (:00 / :30) legitimately saw every submission as `invalid`. The test now waits out the boundary before minting. No production code changed: verification pins its clock per call and the unique-key claim already lets exactly one concurrent submission win.

Docs: none — test-only change, no behaviour or operator-visible change.
