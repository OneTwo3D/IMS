### Email outbox and WMS booked-in: two concurrent-write fixes
- When two workers both delivered an email after its outbox row had been parked, the second "DELIVERED after the park" note replaced the first. Both notes are now kept on the row.
- A Mintsoft booked-in run that failed after another run had already processed, held for review, dead-lettered or re-scheduled the same event could overwrite that outcome with its own retry state. A run now writes retry state only if the event is still as it found it. Two runs that fail side by side spend one retry attempt.

Docs: none — no screen, setting or operator step changes; only which concurrent write wins.
