### Mintsoft foreign-order reader reads AtNewDate (switchover evidence)

- The foreign-order reader now reads the order creation time from `AtNewDate`, the field live Mintsoft `Order/List` rows actually carry. Before, every row was undated and counted foreign, which would turn `writers:check` red from step M. Fractions beyond milliseconds (Mintsoft sends 7 digits) are truncated before parsing.

Docs: runbook "Stage proof" item 10 records the live field name and that the reader reads it.
