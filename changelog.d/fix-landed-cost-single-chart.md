### Landed-cost recalculation resolves one accounting chart per run (accounting)

- A landed-cost recalculation now resolves the accounting chart once (the caller's, else a single read) and uses it for every propagation walk, every root-shipment refresh and the adjustment journals, so a connector change mid-recalculation can no longer route the root and downstream COGS reversals, or the journals, to different connectors. Behaviour is unchanged when the connector does not change.

Docs: none — internal chart-resolution fix with no operator-visible behaviour change.
