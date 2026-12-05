### Mintsoft cancel classification (WMS order push)

- Mintsoft cancel of a withdrawn order: an answered refusal (a direct HTTP 4xx other than 401/408/429, or a 200 with `Success:false` and a message) is now a definite refusal (`NOT_CANCELLABLE`, or `ALREADY_CANCELLED` when the text says so) that is settled at once with an operator notice, instead of being retried as a transient failure and counted toward the systemic-failure breaker. 5xx, timeouts, transport errors, held writes and 401/408/429 stay transient.
- A not-found answer to the verified-then-withdrawn cancel or hold is no longer recorded as a cancellation or hold. It goes through the same merge check as the cancel pass; the link is kept live and an operator is told.
