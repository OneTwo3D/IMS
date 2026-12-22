### Fixed
- Stock adjustments, bulk adjustments and quick moves now write their Activity log entry together with the booking, so it can no longer be lost if the process stops just after saving.
- Unpaid-order correction script: with `--limit`, blocked orders are listed but no longer count towards the limit, so repeated runs make progress.
