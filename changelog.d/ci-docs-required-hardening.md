### docs-required gate hardening (infra)
- On pull requests the `docs-required` job runs the base branch's copy of the guard script from RUNNER_TEMP with absolute node and git paths and no npm, so a PR cannot edit or shadow the gate that judges it (a PR can still edit the workflow YAML; see docs/development.md).
- A change to the gate itself needs a `Gate change:` line (acknowledgement only); `Docs: none - revert of #N` needs a `This reverts commit <sha>` body naming a commit in the base history.

Gate change: runs the base copy of the guard directly and tightens revert evidence and gate-change acknowledgement.
Docs: see docs/development.md, "The docs-required check".
