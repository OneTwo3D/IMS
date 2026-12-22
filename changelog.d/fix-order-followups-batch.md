### Fixed

- After a transfer dispatch releases reserved units, the released and other waiting orders are allocated from stock in other warehouses straight away (oldest first) instead of waiting for the reallocation sweep. Orders held by an open "Stock moved" task are left alone and are no longer logged as allocation failures.
- "Awaiting payment" now shows on an order with several shop links when any imported link exists, matching the refusal to fulfil it.
- Clicking "Needs action" while already on the dashboard refreshes the page first, so the Needs attention card is there and up to date.
