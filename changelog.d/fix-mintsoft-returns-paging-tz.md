### Mintsoft returns sync: reads returns in pages and reads timestamps as London time (warehouse)
- The returns poll now requests Mintsoft returns page by page (100 at a time, up to 50 pages) instead of one unpaged request, and logs a warning if the page cap is reached.
- A return timestamp Mintsoft sends with no offset is now read as Europe/London time (BST in summer, GMT in winter) instead of the IMS server's zone, so a summer return is no longer an hour late.

Docs: docs/mintsoft.md.
