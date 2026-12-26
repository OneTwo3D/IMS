### Norway's NOK 3,000 VOEC limit is judged per item (tax, accounting)

- A Norwegian order is now over the limit when its dearest item (unit price after discounts, excluding VAT) is over NOK 3,000, as the store checkout charges it, not when the whole order is. Example: 2 x NOK 2,000 is VOEC. The EUR 150 limit of the EU is unchanged and still applies to the whole consignment.
- When IMS adopts the storefront plugin's decision it reads both older records (the order's goods sum) and per-item records (marked `_o3d_ioss_threshold_basis` = `item`). An unknown marker is refused. This version must be live before the plugin that writes the marker is deployed.
- A Norwegian order with a priced line that has no positive quantity is refused for a person to check, where the per-item price is needed.
