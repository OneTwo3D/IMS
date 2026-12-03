### docs-required gate hardening (infra)
- On pull requests the `docs-required` job runs the base branch's copy of the guard script, so a PR cannot weaken the gate that judges it; `.github/CODEOWNERS` covers the workflow and the guard scripts.
- A change to the gate itself needs a `Gate change:` line; `Docs: none - revert of #N` needs revert evidence in the commits or title.

Gate change: this PR adds the base-copy execution step and the gate-change and revert-evidence checks to the guard.
Docs: see docs/development.md, "The docs-required check".
