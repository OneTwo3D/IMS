### Tighter access to customer-data exports, notifications and sensitive settings (security)

- Exports that hold customer personal data (customers, sales orders, and the customer-named sales, COGS and finance CSVs) now need a new export permission held by Administrator and Manager (Finance keeps the Sales Statistics Invoices and Aging, AR Aging and FX Gain/Loss files), ask for a recent sign-in, and are recorded in the Activity Log with the user, the export and the row count. Other roles no longer see those export buttons.
- Supplier logins receive, and can mark as read, only notifications addressed to them.
- Saving the mail server, the Public App URL, the TrackShip API key or activity-log retention now asks for a recent sign-in, as the backup target already does.
