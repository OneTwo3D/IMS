### Stricter guard tests (development)

- Tests only: the writable-setting-key, cron cadence and reversal-detector scope guards now catch cases they passed over, the test database clusters are removed when their stopped server is left unreaped, and warehouse fixtures no longer truncate codes to a width that does not exist.
