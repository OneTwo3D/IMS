### Report CSV exports no longer refused by the web server (reports)

- **Fixed: a CSV export with long metadata or many notices (the Reorder Planning export, for one) could answer 502 or 503.** The `X-IMS-Export-Metadata` and `X-IMS-Export-Notices` response headers were each allowed about 5.5 KB, more than the 4 KB a reverse proxy takes by default for all headers together. Each is now at most 1200 characters and is flagged as truncated past that; the `#` rows in the file (`?metadata=1`) always carry the complete metadata and notices.
- **Changed for API consumers:** the two headers are truncated sooner. A truncated metadata header keeps the essential keys and whatever other short keys still fit.
- The shipped nginx configurations now use 16 KB response header buffers. An nginx site installed earlier needs the two `proxy_buffer` lines added (or the host bootstrap run again).
