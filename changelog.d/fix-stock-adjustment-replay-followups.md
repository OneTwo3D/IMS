### A repeated stock adjustment finishes lost follow-up work (stock control)

- If the server stopped after a stock adjustment was saved but before reservations were released or allocated and the store stock sync was queued, sending the same adjustment again now does that work, from current stock. It books nothing and writes no second Activity log entry for the adjustment. This covers the single adjustment and the stock write-off (Goods in and the scanner); the scanner's replies are unchanged.
