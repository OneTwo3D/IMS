### Xero tax-rate read: the response envelope is validated
- The Xero tax-rate list read now checks the response's own `Id` (UUID), `ProviderName` and `DateTimeUTC` when present, as well as `Status`. A malformed envelope refuses the whole read with a logged reason; the previous good stored list is kept and nothing is partly overwritten.

Docs: none — internal read validation, no screen or setting changes for users
