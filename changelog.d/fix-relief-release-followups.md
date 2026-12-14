### Resolve relief release follow-ups (accounting)
- A refund's note now keeps every prior-refund and order-level reversal reason (one per refund or reversal), not only the last. A reversal cancelled without proof is no longer hidden by a later operator-settled one, so the release refuses and leaves the note untouched.
- Notes written before the end-of-reasons marker are judged conservatively: more than one reason, or anything after the first reason other than the standard figures and remedy text, makes the note not releasable. An operator-only legacy note still releases.
- A reason counts as operator-settled only when it carries the exact wording IMS writes (not the word "operator" anywhere), and a multi-attempt reason only when every attempt it lists is the operator-settled one.
- The release clears only the blocking reasons; the assumed-relief and cap findings after them stay on the note.
- A Group B journal that was unproved at staging and later confirms is re-checked (credits the account, covers the recorded share, current connector and account) before its relief is netted; a failed check keeps the refund withheld.
- A POSTED decision is no longer reported as an under-credit error when the release zeroed the journal because IMS proved it never posted.
- Not done: releasing an earlier refund's unproved reversal by an administrator decision (Resolve relief covers Group B relief journals only); noted in the help doc.
