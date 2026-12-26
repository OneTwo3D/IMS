### The sync after an Edit by CSV keeps to its batch size (products)

- The scheduled job that sends edited products to the shop and the warehouse could, depending on how the database chose to run its query, take more products in one run than its limit of 25. It now always takes no more than the limit.

Docs: none — the documented limit of 25 products per run is unchanged; the job now keeps to it.
