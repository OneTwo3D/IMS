### App shell review fixes (search, status pills, company settings)
- **Needs action** pill now opens the dashboard (its Needs attention card lists everything the pill counts), not the exception inbox. It still turns grey at 0. The help text is updated.
- **Search**: results from an earlier query are hidden and cannot be opened while a new query is debounced or loading, and the "Searching..." state can no longer stick when the query drops below 3 characters. The help text now says three characters.
- **Customers search**: `%` and `_` typed in the search box are matched literally; four trigram indexes (first name, last name, company, e-mail) are built CONCURRENTLY, one migration each; the search API is limited to 120 requests a minute per user.
- **Customers list** opens pre-filtered when reached from the top-bar search ("see all" and Enter keep your query via `?search=`).
- **Company settings**: the time-zone list and the numbering preview date are read after the page loads, which removes the hydration mismatch.
- Tests: search view state, LIKE escaping, "see all" link, `?search=` parsing, status pill link.
