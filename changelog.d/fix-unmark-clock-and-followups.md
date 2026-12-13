### Unmark of a handled posting: no clock decides it, and follow-ups
- **Unmark no longer compares clocks.** The mark now records which accounting sync rows existed when it was made, and the unmark treats any row not in that set as having come after it. A payment that began before the mark and waited for it to finish could previously be read as old history (inviting a duplicate hand payment) or be cancelled for good (a lost payment).
- **Unmark never cancels a queued row.** Any queued or in-flight row on the posting refuses the unmark and is named; so is any later row that may have reached the ledger (cancelled without proof it was never sent, or settled as not posted by an operator).
- **A "Unmark" that can never work is greyed out** with the reason beside it, instead of failing after the confirmation.
- **Deleting a refund also closes the "post the reclass by hand" item an unmark reopened**, unless a person has since taken it for hand posting.
- Migration: one nullable column on the posting refusals table (no backfill; a mark made before it fails closed).
