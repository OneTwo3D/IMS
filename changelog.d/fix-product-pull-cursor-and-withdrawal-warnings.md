### Product pull position and withdrawal warnings (WooCommerce)

- A SKU added to the never-create list during a product pull and removed again before the pull ended could stay behind the pull's position. The pull now checks every SKU it skipped before saving its position.
- The warning that a withdrawn shop order was not imported is written once when the webhook and the sweep run together, is no longer repeated after activity-log retention (its entry is now kept), and treats `pending-wdraw` and `wc-pending-wdraw` as the same status.
