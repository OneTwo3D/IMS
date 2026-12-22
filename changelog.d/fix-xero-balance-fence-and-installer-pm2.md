### Xero balance snapshot, installer PM2 cleanup and snapshot rejections (accounting, install, inventory)

- The Xero balance snapshot no longer stores figures read from another organisation when Xero is disconnected and reconnected during the run.
- The installer now runs the old PM2 commands as the application user instead of root.
- A rejected inventory snapshot now says which database rule it broke and what to check.
