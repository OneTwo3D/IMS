### Allocated Inventory closing: backorders shipped the same day, and clearer warnings (accounting)

- An order whose backordered goods arrived and shipped on the same day could keep a balance on Allocated Inventory for good, because that night's allocation journal was still waiting in the sync queue. The last shipment now closes it. This applies to every order, refunded or not.
- A second allocation of the same order (goods for a backorder, an added line) now values the new units from stock the order does not already hold, instead of at the first units' cost.
- The warning for a balance already below zero states the amount after the day's journal, is not repeated for the same amount, and says to ignore it if the correction has been made.
- Where an order finishes but the allocation journal is not proved to have posted, the activity log now says what is left and what to post by hand.
- A refund that finishes an order with an old order-level unearned revenue reversal no longer closes the balance, matching the daily batch.
