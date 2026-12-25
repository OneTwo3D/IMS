### Fix stock adjustment editing, adjustment history access and production order status changes (stock control, manufacturing)

- The adjustment history no longer lets a movement that belongs to another document (a supplier return, a stock-count variance, a warehouse sync align-down) be edited. The pencil is greyed out on those rows with the place to correct them, and the server refuses the edit whatever the settings. Plain adjustments are edited as before.
- The Stock Adjustments page and its history read now need the stock control permission, as the sidebar already did. Finance and Read-only logins can no longer open the page by its address.
- A production order can only be started, completed or cancelled. A request for any other status is refused, so a completed order can no longer be put back to Draft and completed again. A cancellation that arrives after the order was completed or cancelled by another request is now refused instead of reporting success.
