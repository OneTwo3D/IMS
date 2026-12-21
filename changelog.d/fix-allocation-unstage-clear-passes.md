### Un-staging an order's inventory allocation debit now clears its pass history too (accounting)
- Three places that un-stage an order's recorded allocation debit (the allocation rewrite, the blanket reset, and the over-allocation rebalancer) cleared the recorded amount but left the per-pass history behind. They now clear amount, history and journal attribution together through one shared helper, so the history can no longer disagree with the figure it must sum to. Not reachable today (these paths only run when the recorded debit is zero); this removes a latent trap. One consequence: the order delete guard no longer sees journal ids from passes cleared this way.

Docs: none — internal consistency fix on paths that only run when the recorded debit is zero; no operator-visible behaviour.
