### Error pages: working "Try again", honest actions, global fallback (ui)
- "Try again" on an error page now re-fetches the page data and clears the error, so the page renders again once the cause is gone (before, the error screen could stay up).
- The error page no longer offers "Go to Login" and no longer guesses an expired session from words in the error message (a Xero "token" error used to bounce users to login in development). Its actions are "Try again" and "Back to dashboard"; sign-in redirects are still done by the server.
- The error page shows a short Reference code for support, never the raw error message.
- New: a fallback page for failures of the whole app shell, a branded "Page not found" page, and error pages for Sync, sales-order detail and purchase-order detail so a failure there stays inside that area with a way back.

Docs: help-docs/troubleshooting.md "An error page says Something went wrong".
