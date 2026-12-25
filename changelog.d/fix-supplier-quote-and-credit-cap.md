### Supplier quotes must price every item (purchasing, supplier portal)

- A supplier quote is refused unless it names every line of the request exactly once. Missing, repeated and unknown lines were previously accepted or silently skipped.
- A unit price must be above 0 unless the supplier ticks "Free of charge" for that line, so a forgotten price can no longer overwrite the buyer's cost with 0.00. Price boxes on the portal now start empty.

### A supplier bill can no longer be over-credited (purchasing)

- Recording a supplier credit note re-checks the room left on the bill under the purchase order lock, so two people recording at once cannot exceed it.
- Posting a draft now checks the bill too, against the credit already posted. A refused draft stays a draft and nothing is queued to accounting.
- Editing a bill below the credit already posted against it is refused.
