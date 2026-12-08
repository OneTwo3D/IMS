Fixed: the nightly check for a lost store-credit allocation no longer lets an earlier invoice's settlement, outcome entry or resolved Exceptions row on the same order hide a later lost allocation. Each posted invoice is now judged on its own (matched by its invoice number), and the check records which allocation it flagged. It still only reads and raises Exceptions rows; nothing is sent to Xero, and the store-credit settlement switch is unchanged (off).

Docs: help-docs/xero-sync.md (the nightly lost-allocation check now judges each invoice on its own).
