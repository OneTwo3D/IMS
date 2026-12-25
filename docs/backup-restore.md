# Backup & Restore

The backup system creates full snapshots of your database that can be stored locally, uploaded to remote storage, or used to restore the system to a previous state.

**This is the application's own backup area, and it is not the same thing as the cutover dump.** The
directory described on this page is `BACKUP_DIR` in `APP_DIR/.env` — under the state directory, owned
by the service account, written by the application. `scripts/update.sh` also takes a **pre-migration
dump** immediately before it moves the schema; that one is written **by root**, its directory is
`IMS_BACKUP_DIR` (default `/var/backups/<app>`), and since o3d-noka every component of that path must
be a real directory owned by root and writable by nobody else or the cutover refuses. Pointing
`IMS_BACKUP_DIR` at the directory on this page is therefore a refusal, deliberately — the two
variables have the same name and opposite ownership requirements. See *[Where the pre-update dump may
go](installation.md#where-the-pre-update-dump-may-go)* in the installation guide.

## Creating a Backup

Creating a backup, uploading one to S3/SFTP and saving the backup target (S3 endpoint, SFTP server, credentials, encryption switch) each ask for a fresh sign-in ("Confirm it's you"), the same step-up as restore and delete. Changing the S3 endpoint/bucket or the SFTP host/port/user also requires re-entering the credential in the same save, so a stored secret is never sent to a new destination. A stored secret key, password or private key is never sent back to the browser, not even in part: the field shows a fixed `****`, and saving it unchanged keeps the stored value.

Click **Create Backup** to generate a full PostgreSQL dump of your database. The backup file is:

- **Downloaded automatically** to your browser
- **Saved on the server** for future use

Each backup is written as a pair of files:

- **`<name>.sql`** — the PostgreSQL dump itself.
- **`<name>.sql.manifest.json`** — a sidecar manifest recording the schema version (Prisma migration id), source database name, app version, byte length, and SHA256 checksum of the `.sql` file.

The restore flow verifies the manifest matches the `.sql` before applying it. A backup whose manifest is missing or whose checksum doesn't match the file is rejected with `backup_manifest_invalid` and cannot be restored from the UI — re-upload a clean pair or delete and recreate. This protects against partial uploads, truncated files, and accidental edits.

### Backup file-size cap

Server-side restore and upload endpoints enforce a per-file cap controlled by the `DATABASE_RESTORE_MAX_FILE_BYTES` environment variable (default 50 MB). Files above the cap are rejected with HTTP 413. Increase the limit only when your dump genuinely exceeds it; the cap protects the server from accidental OOM during restore.

### Disk-space preflight

Before creating a backup, the system checks free disk space on the backup directory's filesystem. If estimated free space drops below 2× the expected dump size, the backup is aborted with a `backup_disk_space_low` activity-log entry rather than risking a partial dump. Free space is also checked before restore — a restore needs roughly 1.5× the dump's size in temp space.

## Backup List

The backup list shows all backups stored on the server, with:

- **File name**
- **File size**
- **Date created**
- **Actions** available for each backup

## Restoring from a Backup

You can restore from:

- **An existing backup** in the list — click the restore action next to it
- **An uploaded file** — upload a previously downloaded `.sql` backup file and its matching `.manifest.json` sidecar

Restoring overwrites all current data. To confirm, you must type **RESTORE** into the confirmation field. This safeguard prevents accidental restores.

The restore API also enforces this confirmation server-side, requires a short-lived one-time confirmation code emailed to the authenticated admin address, requires a fresh admin login, and only accepts plain `.sql` files from the configured backup directory or an uploaded `.sql` file for that request. The confirmation code expires after two minutes and is bound to the issuing session and verifiable client IP; by default the fresh-login window is 15 minutes (`FRESH_AUTH_MAX_AGE_SECONDS`), so admins may need to sign in again and request a new code if either window expires.

The confirmation token is **bound to the requesting admin's session ID and IP address**: a token issued to admin A from network X cannot be replayed by admin B, by admin A from network Y, or by any unauthenticated caller. Replay attempts are logged with `restore_token_binding_mismatch`.

When `NODE_ENV=production`, restore is disabled unless `ALLOW_DATABASE_RESTORE=true` is set for a supervised restore window. Restoring from a server-side backup only requires that base flag; restoring from an uploaded SQL file also requires `ALLOW_DATABASE_RESTORE_UPLOAD=true`. Leave both flags unset or `false` during normal operation. Non-production environments bypass these kill switches, so staging restore drills should run with `NODE_ENV=production` if they need to exercise production restore gating.

Restore uploads default to a 50 MiB SQL-file cap. Override with `DATABASE_RESTORE_MAX_FILE_BYTES` when a supervised restore drill needs a larger dump. The restore preflight also checks available disk space against a conservative estimate: approximately 10x the SQL file size or 1.25x the database size recorded in the manifest, whichever is larger.

Every generated backup has a `.manifest.json` sidecar containing the manifest schema version, backup filename, database size, critical IMS table names, and advisory post-dump row counts. Stored and uploaded restores reject manifests missing FIFO, COGS, stock movement, accounting sync, payment, shipment, or audit-log critical tables. Row counts are an operator diagnostic and are not a snapshot-consistent equality check against the dump.

### What the restore refuses in the SQL file

Before anything is locked or spawned, the uploaded (or stored) `.sql` file is lexed. The replay runs
under `psql --single-transaction --set ON_ERROR_STOP=1`, so a failure anywhere in a well-formed dump
rolls the whole restore back — but only if the file cannot end that transaction itself. A restore is
therefore refused when the file contains:

- **top-level transaction control** — `BEGIN`, `COMMIT`, `ROLLBACK`, `END`, `ABORT`,
  `START TRANSACTION`, `SAVEPOINT`, `RELEASE`, `PREPARE TRANSACTION`. Accepting one of these would
  split the replay into several transactions, so a later failure would leave the database
  **partially restored** while the endpoint reported the restore as failed;
- **psql metacommands**, other than the `\restrict` / `\unrestrict` pair that `pg_dump` 17.6+ emits
  around every plain dump. A `\connect`, for example, would move the replay to another database
  entirely;
- **anything the lexer cannot fully account for** — a file ending inside a string, a dollar-quoted
  block, a comment or a `COPY … FROM stdin` data block, a file that turns
  `standard_conforming_strings` off, one containing `U&'…'` literals, or a plain literal containing
  a backslash-escaped quote (`'a\''`), where the two escaping modes disagree about where the
  literal ends. Ambiguity is refused rather than replayed.

`BEGIN`/`COMMIT` **inside** a PL/pgSQL function body, a string literal, a comment or COPY data are
normal in a `pg_dump` file and are accepted — the check understands SQL structure rather than
matching lines. A backup produced by this application always passes.

Two classes of transaction control cannot be detected by reading the file: one executed indirectly
(a procedure whose body commits) and a statement that cannot run inside a transaction block at all.
Neither can produce a partial restore — PostgreSQL raises an error for both under
`--single-transaction`, and `ON_ERROR_STOP=1` turns that into a clean rollback.

### Concurrency during a restore

For its whole duration a restore holds the accounting connector-selection advisory lock on a
dedicated PostgreSQL session, so a connector switch or an orphaned-sync-row cancellation cannot
interleave with the replay. If the lock cannot be taken within 60 seconds the restore fails
immediately, having changed nothing, and says another restore or connector change is in progress.

The lock-holding session must be able to show that it reaches PostgreSQL **directly**. A session
advisory lock lives on one backend session, and pooling destroys the affinity between the IMS client
and that session; what then happens to the lock is per pooler -- reset/released with the server
connection (measured: **Odyssey 1.5.3-rc1** in transaction-pooling mode released it), or left attached
to a backend handed to another client. Behind a transaction pooler the restore fence is therefore
either held by nobody while the replay ran, or held on a session that is no longer this one. The
holder connection is therefore refused unless the backend names this process's own socket as its
peer; if `DATABASE_URL` points at a pooler, set `DATABASE_SESSION_LOCK_URL` to a direct, non-pooled
URL for the same database and schema (see `docs/installation.md`). A transaction-pooling proxy in
front of `DATABASE_URL` is **not a supported deployment** in the first place, and that is not planned;
the override keeps the restore fence correct where one is nonetheless interposed, and does not make
the deployment supported. That override is not trusted
because it agrees on names: the lock connection takes an advisory lock through it and
requires a `DATABASE_URL` connection to be blocked by the same key, so an override pointing at a
restored clone or a staging server -- which carries the same database name, schema, OID and system
identifier as production -- is refused rather than used (o3d-2k5r r26). That measurement is repeated
for every lock acquisition rather than cached for the life of the process, and the probe itself is
bounded (5s per connect, 5s per statement, 20s overall) so a pooler that accepts a socket and then
stops answering refuses the restore instead of hanging it (o3d-2k5r r27). Obtaining the lock
connection is bounded on the same terms whether or not an override is set -- 5s for the directness
proof and a 30s backstop over the whole acquisition, with the connection's socket destroyed on
expiry (o3d-2k5r r28) -- so a restore that cannot take its fence is refused rather than left
waiting. The refusal happens before
the restore starts, so nothing is half-applied by it.

What none of that claims: it detects an override that reaches a different PostgreSQL from the data
path. It does not make a session advisory lock a sufficient exclusion on its own -- the lock still
ends with its connection, and any check is a sample taken before the thing it licenses (o3d-ic9a).

The lock has no expiry: it is released when the restore finishes, not on a timer. If `psql` overruns
its five-minute ceiling it is killed, its database backend is terminated from the lock-holding
session, and only then is the lock released — so "the restore has stopped writing" is observed
rather than assumed. The lock is bound to the holder's session, so a dropped connection or a
database restart still releases it while `psql` runs on. Nothing else covers that window: see
"What maintenance mode does and does not stop" below.

The backend is identified by `(pid, backend_start)`, captured from `pg_stat_activity` immediately
after `psql` is spawned and **before any of the dump is streamed to it**. Neither value can be
changed by SQL, so a dump that sets its own `application_name` cannot make itself invisible to the
termination check. If the backend cannot be identified in that window — it never appears, or two
sessions answer to the same name — the restore is refused before a single byte is replayed, so
nothing has been changed.

### What maintenance mode does and does not stop

A restore enables maintenance mode for its duration. Maintenance mode is **not an application-wide
write fence**. It is consulted by:

- the scheduled-job endpoints under `/api/cron/*`,
- the WooCommerce webhook entry point, and
- the Mintsoft ASN booked-in webhook.

It is **not** consulted by interactive server actions, by the
accounting OAuth callback, by any other API route, or by anything holding a direct database
connection. Ordinary dashboard writes continue during a restore.

#### Warehouse callbacks refused during the window

A booked-in callback that arrives while maintenance mode is on gets a `503` with `Retry-After: 300`
and **no row is written** — the fence runs before the signature is verified, and anything written
into the window is being replayed over. Recovery is by re-checking the ASNs afterwards, which
reconstructs the trigger and applies only what is still outstanding (an ASN with nothing owed books
nothing in):

- **Automatically.** Ending a maintenance window stamps `wms_booked_in_recheck_due_since`, and the
  Mintsoft webhook sweeper (every five minutes, enabled by default) drains that stamp by re-checking
  every open ASN — purchase-order and stock-transfer alike.
- **On demand.** *Sync → Exceptions → Maintenance window → Run the re-check now*, for an
  installation whose sweeper cron is disabled or whose scheduler is down. It refuses while
  maintenance mode is still on, because a re-check issued into the window is stopped at the same
  gate the callbacks were.
- **Per ASN.** The **Re-check** button on the ASN table of the purchase order or the stock transfer.

A re-check pass **stops if a restore starts while it is running.** The gate is re-read before the
pass, before each ASN, and again — under a row lock, together with "is this still the marker we
drained" — before the stamp is cleared. A pass stopped that way keeps the stamp and reports
`window_reopened`, so the next tick after the window closes repeats it; a stamp that a *newer*
window restamped mid-pass is left alone (`recheck_marker_moved`) because that window is owed a
re-check this pass established nothing about. Being told "0 attempted" is never ambiguous: a refusal
is always named.

#### When a restore times out and the backend cannot be confirmed gone

The endpoint keeps the connector-selection lock rather than releasing it, leaves maintenance mode on,
and records a **maintenance hold** naming the backend's pid and `backend_start`. The hold appears in
*Sync → Exceptions → Maintenance window* and in the exception count on the Integrations page.
Recovery, in this order:

1. **Take the application out of service.** Interactive writes are not fenced by anything, and this
   is the only way to stop them.
2. Check `pg_stat_activity` for the pid and `backend_start` named in the hold, and
   `pg_terminate_backend` it if it is still there.
3. **Only then restart.** Restarting earlier drops the lock-holding session, which releases the
   advisory lock while the restore backend may still be replaying.
4. **End the hold from the exception inbox.** It re-reads the flag and the hold record under a row
   lock, re-checks that the named backend is gone from `pg_stat_activity` at that moment, and
   refuses — naming which precondition failed — if any of them has moved. Ending it there also
   stamps the booked-in re-check described above.

The action ends **the hold the page showed you**, not whichever hold happens to be recorded when the
click lands. The button carries the record's pid, `backend_start` and `heldAt`, and the transition
refuses with *hold_superseded* if the row under the lock is a different restore's — reload the inbox
and read the new hold before ending it. A **starting restore deletes any hold recorded by the
previous window**, in the same transaction that turns the flag on, so a second restore beginning
between the render and the click turns the click into *no_hold_recorded* (the refusal that means "a
restore is still running") rather than into an unfenced database.

Do **not** clear the `system_maintenance_mode` row by hand. It ends the window without scheduling the
re-check, so any callbacks refused during it are left to the WMS watchdog's days-scale alert. The
inbox action is the supported clear; the raw row exists only as a fallback if the hold record was
lost with the restore's rollback, in which case use the per-ASN **Re-check** button.

The backend check proves the restore backend has **detached**, not that the application is quiet —
step 1 is still yours.

Denied restore attempts are written to the activity log as `WARNING` entries with action `backup_restore_denied` and a machine-readable `metadata.reason`, such as `production_restore_disabled`, `production_upload_restore_disabled`, or `cross_origin_restore_request`.

## Files that a database backup does not contain

A database backup (the `.sql` file and its manifest) holds rows only. Files that IMS stores on disk are **not** in it and must be in your file backup, restored together with the database:

- **Order attachments** (supporting documents on purchase and sales orders): `$UPLOAD_STORAGE_DIR/order-attachments/`. Each row in `order_attachments` names its file by a random stored name and carries the file's SHA-256 and size, so a restore of the rows without the files is detectable (the download fails) but not recoverable. Files that an erasure deleted stay deleted: after any restore, repeat the erasures made since that backup (see [Personal-data erasure](erasure.md)).
- The stored customer invoice PDFs (`INVOICE_PDF_STORAGE_DIR`) and the supplier invoice uploads (`$UPLOAD_STORAGE_DIR/invoices/`).

**The IMS container (CT 115) storage is not backed up** at the moment (see the backup topology note: the Proxmox backups cover other guests). Until that changes, order attachments held there are not backed up either, and a loss of the container's disk loses them. The upload directory therefore has to be a mounted persistent volume that is in the backup set, or the container backed up, before attachments are relied on in production.

## Remote Storage

Backups can be uploaded to remote storage for off-site protection. Two storage types are supported.

### S3-Compatible Storage

Works with any S3-compatible service:

- AWS S3
- MinIO
- Backblaze B2
- Cloudflare R2
- DigitalOcean Spaces

Configure the following:

| Field | Description |
|---|---|
| **Endpoint** | The service endpoint URL |
| **Region** | The storage region (e.g. `eu-west-2`) |
| **Bucket** | The target bucket name |
| **Access key** | Your access key ID |
| **Secret key** | Your secret access key |
| **Path prefix** | Optional folder path within the bucket |

### SFTP

Upload backups to a remote server via SFTP:

| Field | Description |
|---|---|
| **Host** | The server hostname or IP address |
| **Port** | The SSH port (default 22) |
| **Username** | The login username |
| **Password** | Password authentication (if used) |
| **Private key** | PEM-format private key for certificate-based authentication |
| **Host fingerprint** | Required SSH host fingerprint used to pin the SFTP server identity |
| **Remote path** | The directory on the remote server where backups are stored |

Both password and private key (PEM format) authentication are supported for SFTP connections. Host fingerprint pinning is required; uploads fail if the server presents a different SSH host key.

## Per-Backup Actions

Each backup in the list offers the following actions:

- **Upload to S3** — push the backup to your configured S3 storage
- **Upload via SFTP** — push the backup to your configured SFTP server
- **Restore** — restore the system from this backup
- **Delete** — remove the backup from the server. Delete is a labelled button, set apart from Restore. It opens a confirmation that names the file, its size and date, says whether it is the newest backup, and requires you to type the backup file name before **Delete backup** enables. The server action refuses the call unless it carries that confirmation and the typed name matches, so a stale page or a direct call cannot delete a backup without it. Copies already uploaded to S3 or SFTP are not touched.

Remote upload and delete actions apply to both the SQL backup and the `.manifest.json` sidecar. If a remote manifest upload fails after the SQL file uploaded, IMS attempts to delete the orphan SQL artifact and logs the cleanup result.

## Scheduled Backups

Automate your backup routine by enabling scheduled backups:

- **Enable/disable** the schedule
- **Retention days** — automatically delete backups older than this many days (whole number, minimum 1)
- **Max backup count** — limit the total number of backups kept on the server (whole number, minimum 1)

Both counts are refused below 1, and a stored value that is not a positive whole number is read as
the default (30 days / 10 backups) rather than acted on. A `0` used to be taken literally: the purge
cutoff became "now" and the count limit matched every file, so a scheduled run deleted the entire
backup set moments after taking one.
- **Auto-upload** — optionally upload each scheduled backup to S3 or SFTP automatically

The switch shows, and sets, what the scheduler will actually do. Two rows have historically answered
"are scheduled backups on?" — `cron_backup_enabled` (what the crontab is built from) and
`backup_schedule_enabled` (what the backup route checks before doing any work) — and on an
installation where they disagree the result was silent in both directions: a cron line that fired and
returned "disabled", or a screen showing ON over a job with no cron line. Every reader now resolves
them the same way (canonical row first, legacy row as a fallback, registry default last), and every
save writes both, so the first save from either screen collapses the pair for good. No migration is
needed.

Saving this panel rewrites the managed crontab. The enable switch is the same enablement the
**Database Backup** job uses in Settings → System → Scheduled Jobs, so the two screens cannot
disagree: whichever one you save writes both the scheduler's row (`cron_backup_enabled`) and the row
the backup route checks before it does any work (`backup_schedule_enabled`). Choose the *time* the
backup runs on the Scheduled Jobs page — this panel does not set it.

If the crontab cannot be written, the panel reports the values as saved and warns that the scheduler
is behind, rather than reporting a failed save over values that are stored. Recover with **Save &
Apply** on the Scheduled Jobs page.

## Cron Endpoint

Scheduled backups are triggered via a cron endpoint:

```
/api/cron/backup
```

Configure your server's cron scheduler to call this endpoint at your preferred time. Cron endpoints require the `CRON_SECRET` bearer header in production, and production startup fails fast if `CRON_SECRET` is unset, blank, or shorter than 32 characters. Localhost bypass is available outside production only when no `CRON_SECRET` is configured; production never accepts localhost cron requests without the bearer header. Rotating `CRON_SECRET` requires updating both `.env` and any external cron scheduler invocations in the same maintenance window because the application reads the environment value on restart. The installer and the Scheduler page already write the right line for you. If you must write one by hand, do not put the secret in curl's arguments (`curl -H "Authorization: Bearer $CRON_SECRET"` shows it to every local account in `ps` while the job runs); hand it over on standard input as a curl config line. For example, to run backups daily at 02:00:

```
0 2 * * * echo "header = \"Authorization: Bearer $CRON_SECRET\"" | curl -s -K - http://localhost:3000/api/cron/backup
```

(`CRON_SECRET` must be set in the crontab or read from `.env` first, as the installer's lines do; and `%` must never appear unescaped in a crontab line.)

## Activity Log

All backup operations — creation, restore, upload, deletion, and scheduled runs — are recorded in the system activity log for full auditability.

## Encrypted remote backups

Settings > Backup & Restore > Storage has **Encrypt backups before upload** (off by default). When on, the `.sql` is encrypted on the server (AES-256-GCM, per-file key derived with HKDF) before it is sent to S3 or SFTP, scheduled or manual, and stored as `<name>.sql.enc`. The manifest stays plain JSON. Local copies are not encrypted.

The key comes from the server environment only and is never stored with a backup: `BACKUP_ENCRYPTION_KEY` (preferred; 32 bytes as base64, 64-char hex or raw) or, if unset, `SETTINGS_ENCRYPTION_KEY`. If the switch is on and no key is available the upload fails before anything is sent. **Keep a copy of the key in your secret store (Vaultwarden): without it an encrypted backup cannot be restored, and IMS cannot recover it.**

To restore from an encrypted copy, download the `.sql.enc` and its manifest, then decrypt (the output is only written once the authentication tag verifies):

    BACKUP_ENCRYPTION_KEY=<key> npx tsx scripts/decrypt-backup.ts backup-<ts>.sql.enc backup-<ts>.sql

Then use the restored `.sql` with its `.sql.manifest.json` through **Restore from File** as usual.
