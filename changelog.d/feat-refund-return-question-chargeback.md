### Changed

- Refund dialog: on a partly shipped order no return warehouse is chosen for you. Answer "Did the goods come back?" (Yes with a warehouse, or No) before the refund can be submitted. The server refuses a refund of such an order without an answer.
- Chargeback on a partly shipped order: the unsent units are no longer expected from a warehouse dispatch, and a chargeback whose unsent units are backordered now books instead of failing its accounting.
