### Reverse-charge hold release sweep gaps (Xero sync)
- The scheduled number-release check now decides whether a held invoice needs the reverse-charge sales tax type from the rates its goods lines actually resolved to (WooCommerce rate, product category or order default), not only from mapped WooCommerce rates. A hold whose reverse-charge rate came from the category or the order default is no longer released on its taxable code.
- A reverse-charge rate that is only on the shipping or on a no-tax line no longer makes the check ask for the setting.
- Saving a refused reverse-charge sales tax type now says to connect or reconnect Xero when no organisation is connected or the stored list belongs to another one, instead of "refreshes hourly".
