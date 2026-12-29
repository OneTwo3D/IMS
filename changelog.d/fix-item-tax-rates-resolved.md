### A second tax rate on a WooCommerce line is no longer reported as unmapped

- An invoice was refused with "WooCommerce tax rate N has no mapping to an IMS tax rate" although the rate was mapped, when it was only the second tax rate on an item or fee line and neither the order's tax summary nor the shipping named it (for example a 0% "Taxes & Duties" rate on an order with free shipping). Every rate the check reads is now looked up.
- A rate that moved money and is unmapped or mapped to an inactive IMS rate is still refused. Which rate the order, its shipping and each line post on is unchanged.
- A held invoice refused for this reason is judged again, and released, when its order is next delivered from WooCommerce. An invoice that was queued and then refused (a failed row on /sync) keeps its recorded reason: Retry sends the same document.
