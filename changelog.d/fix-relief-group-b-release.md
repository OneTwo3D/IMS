### Resolve relief releases a refund withheld only on a Group B relief journal (accounting)
- A full refund whose only blocker is an unknown Group B relief journal (cancelled without proof, shadow, asserted not posted, or no longer on record) is now selected by Resolve relief, the exit release and the scheduled re-check, under the same gate as the other withheld refunds (every journal confirmed, proven not posted or decided; never twice; no over-credit path). Before, the dialog said "No refund was withheld on it" and the refund stayed withheld for good.
- The refusal text for that case carries a stable marker so selection no longer depends on the word "operator".
- A decision taken when no refund is withheld now writes a journal-level activity-log row, and the dialog says so.
- The contradicted-decision error now says whether any order was actually released on the decision (no over-credit claim when nothing was released) and also fires when a document id is typed against a journal decided NOT_POSTED.
- Stale comments claiming an asserted not-posted journal is zeroed by itself corrected.
