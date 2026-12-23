### Saved column choices no longer raise a page error (Lists)

- Reloading the purchase order, sales order, customer or product profitability list with a saved column choice no longer raises a page error.
- The page now arrives with your chosen columns already in place, on these lists, the product list and the purchase order's lines. A choice saved before this change is picked up once, just after the page loads, and is in place from then on. The choice is still kept in your browser only (it is now also held in a cookie there).

### A crontab maintained by hand is said to be so (Settings)

- On a server where the app is not allowed to change the crontab, Settings > System > Scheduler and the Public App URL now say the crontab is maintained by hand, instead of showing a "Permission denied" message and asking for **Save & Apply**. The buttons there read **Save**.
- The jobs switched on in IMS are listed, with their times, so the server administrator can check the crontab against them. The app cannot read that crontab, so the list is not a list of missing jobs.
