### Bundles show what can be built, and reorder planning orders their parts (Inventory, Reorder Planning)

- The product list, variant table, product page, order form and sales order show for a bundle (Kit) the whole bundles that can be built from its parts, warehouse by warehouse, over the warehouses that are available for sale. They showed 0 before. Such a figure is marked "from parts" and is not added to stock totals.
- The product CSV export has a new column, `bundleAvailable`, after `category`. Files read by column position need the new column taken into account.
- Reorder Planning no longer lists bundles or drafts orders for them. Past sales recorded on a bundle count as demand for its parts, split with the bundle's current recipe, and the part's "Needed for" names the bundle. A notice names bundles that cannot be split.
- The demand chart and the stock forecast follow the same rule. The forecast no longer has rows for bundles.
