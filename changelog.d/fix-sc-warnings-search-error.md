### Store-credit warning detail, time zone, and search error state (sync, search)
- A store-credit allocation warning that was marked handled and then reopened starts with fresh detail, so invoices already handled are not listed again.
- The Store-credit warnings page shows dates in the organisation time zone and names the zone.
- The top-bar search error is announced once, a busy answer is amber, "Try again" is a button (also Enter, and automatically after the Retry-After wait), and a 401 says you are signed out or need to finish signing in, with a Sign in link.
- docs/development.md: the index repair line says re-running the build migration applies only when the build migration itself failed.

Docs: none — a detail-text fix on a warning row, a date format on one page, and an error message in the top-bar search; the repair line in docs/development.md is corrected.
