## Fixes

- Integrations > Mintsoft bindings table shows the stock sync mode as its label (Notification Only, Align To WMS) like the Re-activate dialog, instead of the raw enum value.
- The Qoblex snapshot reads `--zero-cost-skus` with the same strict UTF-8 decode as the other IMS files: an invalid-UTF-8 file is refused instead of being decoded to U+FFFD and hashed.

Docs: none — the help text does not name the raw enum values in the bindings table; the change is display-only.
