### Production-order cancellation locking, and two profit-exclusion flags (Manufacturing, Dashboard, Customer Mix)

- Cancelling a draft production order now locks the order before deleting its cost lines, so a cost edit saved at the same moment can no longer leave cost lines on a cancelled order. If the order is started or completed while the cancel is waiting, the cancel is refused.
- The Cash Bridge **Excluded (no cost recorded)** step is now marked `≤` (or `?`) when the excluded orders carry refund credit that could not be subtracted.
- In the Customer Mix export, a customer whose orders are all historical now reads `costEvidence=excluded` instead of `complete` beside a withheld profit.
