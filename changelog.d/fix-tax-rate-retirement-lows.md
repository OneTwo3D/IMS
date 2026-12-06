### Tax-rate master: retirement follow-ups

- A queued tax-rate push retired by the "tax rates are mastered in the accounting system" rule is now worded as outcome unknown, on the row and in the activity line, when the row shows an earlier attempt by either its attempt stamp or its retry count (it used to look only at the stamp). A row with no earlier attempt still says nothing was sent. No tax rate is ever written to the accounting system.
- The accounting enqueue facades (pooled and in-transaction) refuse a tax-rate push outright and record nothing.
- The producer census no longer exempts the settings actions or the connector registry from the Xero-egress boundary; the census and its tests are tightened (the Xero direct-write check names its declaration and has a green control, the retirement structure test pins the fenced retirement).
- Known limit: the earlier data-only retirement of refused tax-rate pushes closed every open one by type, including any already claimed for hand posting, and left no activity line. Those rows are already closed (resolution "not_open") and the tax-rate write no longer exists, so there is nothing to reopen or post; no new migration was added.

Docs: help-docs/xero-sync.md (retired tax-rate push wording).
