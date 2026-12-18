### Review follow-ups: Re-activate dialog wording, quarantine type constant, snapshot decoding

- The Re-activate binding confirmation shows the stock sync mode by its usual name (Disabled, Notification Only, Align To WMS) and no longer claims a Disabled mode was set when the binding was deactivated (a binding created inactive is Disabled too).
- The sales order return dialogs use the shared quarantine warehouse type helper instead of repeated literals. No behaviour change.
- The Qoblex snapshot reads the tax-rate, FX-rate and non-stock files with the same strict UTF-8 decoding as the exclusions file and prepare, so a file with invalid bytes is refused at snapshot time.

Docs: none — the wording change only restates names the help page already uses; the snapshot decoding is covered by docs/first-load-input-spec.md as is.
