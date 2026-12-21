### Qoblex delta sync: dry-run classification of changes after the opening-stock cut-off (inventory)
- New read-only command `npm run qoblex-delta-sync` reads every Qoblex stock adjustment, goods receipt, new purchase order and transfer created or changed after the opening-stock cut-off (from IMS, or `--since`) and classifies each one: would be applied, report only (with the reason) or ignored as a sale or integration movement. It writes a JSON and a CSV report. Only GET requests are ever sent to Qoblex and nothing is written to IMS. Applying the changes comes in a later change.

Docs: docs/first-load-apply.md (Qoblex delta sync dry run).
