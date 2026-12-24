### A failed restock on a refund is no longer lost

- If booking the returned stock of a refund failed (for example a deadlock or a timeout), a later accounting retry reported success and posted the cost back to Inventory although no stock had been booked. The stock is now booked together with the refund's accounting reversals: if it fails, nothing is queued and **Retry Accounting** books both. A refund with no reversals to stage is not recorded at all when its stock cannot be booked.
- Retry Accounting also books the missing stock of a refund left in that state by an earlier build and still waiting. If the warehouse has restocked the returned goods in the meantime, they are not booked twice.
- A refund that was already released without its stock is not repaired automatically. The accounting invariant report now lists it as `refund_return_stock_not_booked`.
- Booking a refund's returned stock no longer deadlocks against a dispatch or transfer from the same warehouse.
- Goods the warehouse restocks between the refund being saved and its stock being booked are not booked twice. If only part of them has arrived, the stock and reversals are held (the credit note can still be queued) until the rest arrives and Retry Accounting succeeds. Goods restocked before the refund are treated as before, including the known double count when returns in transit is off.
- A Retry Accounting run while a refund is still being recorded no longer books its stock a second time.
- A WooCommerce refund sync and a hand-recorded parked refund now say when the returned goods are not in stock yet, instead of reporting them as restocked.
