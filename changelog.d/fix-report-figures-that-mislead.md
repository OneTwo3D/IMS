### Fixed

- **Stock Adjustments report:** stock increases are no longer counted as write-offs. **Write-off value** is decreases only, **Increase value** is shown separately and **Net value change** is a tile. The CSV has `Write-off value` and `Increase value` columns in place of `totalValueBase`.
- **Customer Mix:** the Group token column is gone from the screen, the CSV (`groupToken`) and the notice. **Net revenue of costed orders** is withheld for the same customers as Gross profit, so both totals are the sum of the figures shown; with no customer costed they read Withheld instead of 0.
- **AR and AP Aging:** the bucket headings follow the limits you choose, on the screen and in the CSV (`bucket1` to `bucket4` are now headed like `1-30 days`).
