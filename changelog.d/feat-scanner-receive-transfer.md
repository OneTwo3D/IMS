### Scanner API: receive a transfer (mobile)

- Scanner API: receive an in-transit transfer into a warehouse the IMS runs itself (`GET /transfers/expected`, `GET /transfers/:id`, `POST /transfers/:id/receive`), and `transfers` in `GET /meta`. A quantity above what is outstanding books nothing; the transfers page's partial receipt is unchanged.
