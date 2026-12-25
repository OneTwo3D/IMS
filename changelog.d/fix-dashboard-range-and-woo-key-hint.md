### Dashboard custom range is limited, and managers see no part of the WooCommerce keys (Dashboard, Integrations)

- The dashboard's **Custom Range** now refuses a date that is not valid (or before 1900), a start date after the end date, and a range longer than 5 years, with a message saying which. The server applies the same rules before it reads anything.
- The dashboard now reads only the orders inside the periods it shows, so a short range from long ago no longer loads everything since. The figures are unchanged.
- A slower, earlier selection no longer overwrites a newer one, and if a period cannot be loaded the comparison selector goes back to the one the figures use.
- WooCommerce consumer keys and secrets that a store quotes back in an error are removed before the connection test message or the sync error is kept.
- Only an administrator now receives any part of the stored WooCommerce consumer key and secret. A Manager sees **Configured** or **Not set** for each, still sees the store URL, and keeps the same sync pages and actions.
