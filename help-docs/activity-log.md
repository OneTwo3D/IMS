# Activity Log

## Overview

Every action in the system is recorded in the activity log with a timestamp, the user who performed it, a description, and structured metadata. The activity log provides a complete audit trail of all operations.


## Viewing the Activity Log

Open **Activity** in the sidebar (`/activity`). It is available to Administrators and Managers.

### Filtering by Level

Use the level tabs at the top of the page to filter entries:

- **All** — every log entry
- **Info** — routine operations (order created, stock adjusted, etc.)
- **Warning** — events that may need attention
- **Error** — failures and issues requiring investigation

### Filtering by Tag

Click the tag filter buttons to show only entries from a specific area:

| Tag | Covers |
|---|---|
| sales | Orders, allocation, shipments, dispatch, refunds, payments, stock reservations |
| purchase | Purchase orders, receiving, returns, invoicing |
| inventory | Product creation and updates, bulk operations, component changes |
| stock | Adjustments, transfers (dispatch and receive), manufacturing production in/out, reservations |
| sync | WooCommerce, Xero and warehouse synchronisation events |
| settings | All configuration changes |
| security | Exports of customer personal data |
| auth | Sign-ins and refused sign-in attempts, profile updates, password changes and resets, user changes, passkey registration and deletion |
| import | CSV imports with record counts |
| manufacturing | Production orders and assembly operations |
| system | Database reset, backup create/restore/upload/delete, scheduled tasks |

### Search

Search the activity log by description, action, entity ID, or user name using the search field.

### Expanding Entries

Click on any row to expand it and view additional details:

- **Entity type** — the type of record affected (e.g. SalesOrder, Product)
- **Entity ID** — the unique identifier of the affected record
- **Action** — the specific action performed (e.g. CREATE, UPDATE, DELETE)
- **Metadata** — full JSON metadata showing exactly what changed

### Pagination

The activity log displays 50 entries per page. Use the pagination controls to navigate through older entries.


## What Gets Logged

### Sales
- Order creation and status changes
- Stock allocation and auto-allocation (when stock arrives, an order gets an **Auto-allocated** entry only if the run changed its allocation, so repeating the same booking adds none)
- Shipment creation, status progression, and tracking
- Dispatch and shipping
- Refunds and credit notes
- Payment recording
- Stock reservation changes

### Purchasing
- Purchase order creation and updates
- Goods receiving
- Returns to suppliers
- Supplier invoice recording

### Inventory
- Product creation and updates
- Bulk operations
- Component additions and changes

### Stock
- Stock adjustments (add/remove with reason)
- Transfer dispatch and receipt
- Manufacturing production in and production out
- Stock reservations

### Settings
- All configuration changes across every settings section

### Auth
- Profile updates (name, email, avatar)
- Password changes
- Sign-ins (password, authenticator code, passkey), and refused or rate-limited attempts including failed re-authentication (see [Sign-in Records](user-management.md#sign-in-records))
- Passkey registration and deletion
- Password reset requested, and password reset completed via the emailed link
- User creation, update, and deletion (admin)
- Role changes

### Import
- CSV imports with counts of records created, updated, and skipped

### Security
- Exports of customer personal data: who downloaded which export and how many rows (tag `security`, level Warning). If the entry cannot be written, nothing is downloaded

### System
- Database reset
- Backup creation, restoration, upload, and deletion
- Scheduled task execution (including each scheduled reconciliation-pack run, refusal and failure)
- Scheduled check results: the daily invariant check findings, read-sync liveness and warehouse watchdog alerts (the same problems also notify administrators through the bell icon)
- Erasure of personal data (the erasure record itself is on **Settings > Erasure records**; log rows about the erased person are themselves erased, see [Personal-data erasure](erasure.md))
- Cost-layer snapshot revaluation events (when retrospective landed costs rewrite historical FIFO layers)
- Connection-test fingerprint events (a SHA256 fingerprint of credentials, recorded each time a "Test Connection" is run for WC/Xero/Mintsoft — useful for spotting silent credential rotation)
- Cron rate-limit hits (when a per-route cron quota is exceeded, the rejection is logged so you can spot misconfigured schedules)


## Redaction of Sensitive Fields

The activity log redacts sensitive values **at write time** — they never reach the database in cleartext, so there is no way to retrieve the original value from the log after the fact. Redacted fields include:

- Passwords and password hashes
- TOTP secrets and recovery codes
- Webhook signing secrets
- OAuth client secrets, refresh tokens, and bearer tokens
- API keys for WooCommerce, Xero, Mintsoft, and SMTP
- Connection-test credential payloads (the SHA256 fingerprint is logged, never the credential itself)

In metadata, these values are replaced with `[REDACTED]` plus a length hint where useful (e.g. `[REDACTED:32]`). If you see a redacted value where you expected real data, check the underlying setting page directly — the activity log is intentionally a one-way audit trail for secrets.


## Retention

Activity log retention is configurable per level on **Settings > System > Data Retention** (Activity Log Retention). Entries older than the configured period are automatically deleted.

| Level | Default Retention |
|---|---|
| Info | 30 days |
| Warning | 60 days |
| Error | 90 days |

Set the retention period to **0** for any level to keep those entries indefinitely.

### Entries retention never deletes

A few entries are not history — they are **state**, and something else has to clear them. Deleting one
of those does not age out a record, it silently discharges an obligation, so the cleanup skips them
whatever the configured period says:

| Entry | Why it is kept | What clears it |
|---|---|---|
| Direct-create fulfilment markers | An order entered fulfilment and its allocation coverage has not been verified | The reallocation sweep, on every outcome |
| `xero_posted_document_unrecorded` | The only record that a document was accepted by the ledger and could not be linked back | A person reconciling the duplicate in the ledger |
| `wc_refund_park_recovered` | The only surviving evidence that a parked WooCommerce refund was recovered | Nothing — it is a join target for a later correctness check |
| `wc_withdrawal_order_not_imported` | The record that you were already told a withdrawn shop order was not imported; without it the warning repeats | Nothing — one entry per order and withdrawal status |
| **Withheld payment-reversal markers** | The marker **is** the work queue: it is what brings a reversal IMS could not decide back in front of the poller | The recheck closing it, after which the whole document's markers expire normally |

The last one is kept **conditionally**, not for ever: only each still-open document's *current* marker
survives, so a document reconsidered hourly does not accumulate. Once the disagreement is settled, the
marker expires on the ordinary schedule and its closure follows on the next sweep. Nothing here is
affected by the retention period you set.


## Automatic Cleanup

A daily scheduled job (**Activity Log Cleanup**, `/api/cron/activity-cleanup`, 03:00 by default, on **Settings > System > Scheduler**) purges entries that have exceeded their retention period. No manual intervention is required.
