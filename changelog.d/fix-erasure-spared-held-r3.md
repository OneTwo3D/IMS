### Erasure: spared and held-back records, review round 3 (erasure)

- Edit order can no longer change the **email of an order** whose customer is a member of, spared by, or held back from an open person erasure (it would drop the address from what the storefront step protects while the shop keeps the old one). The order's customer-change check and this one now take the shared CRM identity lock before the order lock, so an erasure being planned at the same moment is always seen.
- A WordPress account with an empty account email is now identified by its **billing email**; an account with neither is refused with its own message ("IMS cannot identify the storefront account ... check it by hand"), not a connection message.
- The refusal wording now follows the cause: outage ("tried N times", safe to retry), a definite shop refusal (HTTP code, retry will not help) or an unreadable answer. "Tried 3 times" is only said when it happened.
- Shop reads in the Anonymise click are capped at 30 s in total and a timeout is retried once at most (was up to about 6 minutes).
- When earlier clicks erased records in IMS and this click also made the storefront erase more, the refusal and failure message report both.
