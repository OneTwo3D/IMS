### Report date filters labelled and measured in London days (analytics)
- The From / To / As of inputs on the analytics reports said "(UTC)" although the periods are already London business days; they now say "(London)", and the Stock Position as-of default is today's London day.
- Inventory Aging and Dead Stock: a date-only As of date now means the end of that London day (22:59:59.999Z in summer), matching as-of valuation, instead of the end of the UTC day.
- Tests: summer-time and winter quarter boundaries, non-UK zone day rollover, as-of end-of-day.

Docs: analytics.md and help-docs/analytics.md updated.
