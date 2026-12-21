### Accounting reconciliation now reports a duplicate external reference even when its sync logs fall on different sides of the 10,000-row page (accounting)
- The duplicate-reference check read only the newest 10,000 sync-log rows and needed both members of a pair on that page, so a real duplicate document with one member off the page produced no finding. The check now walks the whole eligible set in pages ordered by the reference and carries an open group across page boundaries, keeping the existing create-plus-revision exemption unchanged.

Docs: none — the finding already exists and is documented; only the rows it can see change.
