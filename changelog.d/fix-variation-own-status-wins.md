### A variation's stricter own status wins over its parent's

- A variation set to Archived is Archived whatever its parent is. Under an End of life parent, a variation set to Draft or Component stays Draft or Component. Before, all of these showed the parent's status, so an Archived or Component variation of an End of life product could be sold again.
- The shop is told to switch off a variation whose own Archived or Component status applies (made private), also while its parent is not Active. A variation is still only published again under an Active parent.
- The automatic archive leaves a sold-out End of life product alone while one of its variations is set to Draft or Component.
- Data already saved is corrected by `scripts/rederive-variation-statuses.ts --apply` (dry run by default; not run by a deploy).
