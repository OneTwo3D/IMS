# Deployment — systemd units

## Units

| Unit | Purpose | Status |
|------|---------|--------|
| `systemd/ims-stage.service` | **Stage in production mode**: `next build` + `next start` as `ims` from `/opt/ims/onetwo3d-ims`, port 3000, `HOSTNAME=0.0.0.0` (the ingress proxy reaches the host over the LAN), `ProtectSystem=strict`, `NODE_ENV=production`. Installed by `scripts/install-stage-service.sh` | **Current target for stage** (owner ruling: `next dev` grew to ~6 GB in ~10 days) |
| `systemd/ims-stage-dev.service` | The previous stage unit: hardened `next dev` (hot reload) as `ims`, `HOSTNAME=0.0.0.0`. Installed by `scripts/install-stage-dev-service.sh`. Now the **rollback** unit; the two units share port 3000, so exactly one is enabled | Rollback only once stage is cut over |
| `systemd/ims-e2e-dev.service` | Full-chain E2E rig: `next start` as `ims` on port 3002 with its own database; see [`docs/ops/full-chain-e2e-runbook.md`](../docs/ops/full-chain-e2e-runbook.md) | Current |

`ims-stage.service` already existed as the hardened production-build unit that stage had not moved to (it bound `127.0.0.1`, which the LAN ingress proxy cannot reach). It is now the stage unit: the bind is `0.0.0.0` as in the dev unit, and `HOME`/`NPM_CONFIG_CACHE` point at the private `/tmp` so `npm run start` has a writable cache under `ProtectSystem=strict`. `next start` writes only `.next/cache` (image optimisation, fetch cache) at run time, which is inside the unit's `ReadWritePaths=.../.next`. The dev unit (`next dev`, `NODE_ENV=development`) shows stack traces and source to clients and its memory grows without bound, which is why stage leaves it.

Behaviour differences to expect after the cutover: no hot reload (every code change needs a build and a restart, below); and stage keeps the host crontab out of the app's reach: `ims-stage.service` carries `SupplementaryGroups=crontab`, but the cutover script writes `/etc/systemd/system/ims-stage.service.d/no-crontab.conf` (`SupplementaryGroups=` empty, which resets the list), so the in-app Scheduler still cannot write the stage crontab, as under the dev unit. Stage drives LIVE Mintsoft and its crontab is set by hand with the order push OFF; remove that drop-in only on an owner decision.

## Stage cutover: `next dev` to production mode

Do this once, as root on the stage host, with the tree at the commit to serve. The tree is served live, so use a quiet window: stage is down from the stop of the dev server until the new unit is healthy. The dev server is stopped *before* the build because `next dev` and `next build` both use `.next`.

```bash
cd /opt/ims/onetwo3d-ims
# Nothing else may be running tsc, `next build` or the test gates: check  pgrep -af "next build|tsc"
sudo systemctl stop ims-stage-dev
E='env HOME=/tmp/ims-home NPM_CONFIG_CACHE=/tmp/ims-npm'
sudo -u ims $E npm ci
sudo -u ims $E npx prisma generate
sudo -u ims $E NODE_OPTIONS=--max-old-space-size=8192 npm run build
# Swap units: installs ims-stage.service + a MemoryHigh=3G/MemoryMax=4G drop-in, disables ims-stage-dev,
# enables and starts ims-stage. Refuses if .next is not a production build (nothing is changed then).
sudo bash scripts/install-stage-service.sh
# Verify
systemctl is-active ims-stage; curl -sf http://127.0.0.1:3000/api/health && echo OK
```

If the build fails, nothing has been swapped: `sudo systemctl start ims-stage-dev` restores the old server (its `.next` is rebuilt on demand).

The same, by hand (what the script does):

```bash
sudo install -m 0644 deploy/systemd/ims-stage.service /etc/systemd/system/ims-stage.service
sudo install -d /etc/systemd/system/ims-stage.service.d
printf '[Service]\nMemoryHigh=3G\nMemoryMax=4G\n' | sudo tee /etc/systemd/system/ims-stage.service.d/memory.conf
printf '[Service]\nSupplementaryGroups=\n' | sudo tee /etc/systemd/system/ims-stage.service.d/no-crontab.conf
sudo systemctl daemon-reload
sudo systemctl disable --now ims-stage-dev
sudo systemctl enable --now ims-stage
```

The dev unit's existing `MemoryHigh`/`MemoryMax` drop-in (6G/7G, under `ims-stage-dev.service.d`) is **not** carried over by name; a production `next start` normally sits well under 2 GB, so 3G/4G is a ceiling that catches a leak early. If `systemctl show ims-stage -p MemoryCurrent` approaches `MemoryHigh` during normal use, raise it rather than removing it. Do not set `MemoryDenyWriteExecute`.

**Rollback to the dev unit** (any time; needs no build):

```bash
cd /opt/ims/onetwo3d-ims
sudo bash scripts/install-stage-service.sh --rollback
# by hand:  sudo systemctl disable --now ims-stage && sudo systemctl enable --now ims-stage-dev
```

## Stage update procedure (production mode)

`next start` serves the `.next` directory it was started on, and `next build` rewrites that directory. A build run while the server is up can leave it serving chunk ids that no longer exist (500s on pages, broken client bundles) and a build that fails part-way leaves `.next` unusable. So on stage the sequence is **stop, build, migrate, start**, which `scripts/deploy.sh` implements (`build -> validate -> stop and drain every writer -> migrate -> verify -> start`; it builds first with the old server still up, which is acceptable for it because it re-verifies the build id it started). Use it as the default:

```bash
sudo -u ims git -C /opt/ims/onetwo3d-ims pull --ff-only        # never git as root in this tree
cd /opt/ims/onetwo3d-ims
sudo IMS_SERVICE_UNIT=ims-stage.service IMS_BUILD_MAX_OLD_SPACE_MB=8192 bash scripts/deploy.sh --dry-run   # read the plan
sudo IMS_SERVICE_UNIT=ims-stage.service IMS_BUILD_MAX_OLD_SPACE_MB=8192 bash scripts/deploy.sh
```

`scripts/deploy.sh` needs `DEPLOY_ADMIN_DATABASE_URL` when a migration is pending (its header lists the flags). The manual equivalent, when it cannot be used:

```bash
cd /opt/ims/onetwo3d-ims
sudo -u ims git pull --ff-only
sudo systemctl stop ims-stage                                   # old server must not run during build or migration
E='env HOME=/tmp/ims-home NPM_CONFIG_CACHE=/tmp/ims-npm'
sudo -u ims $E npm ci
sudo -u ims $E npx prisma generate
sudo -u ims $E npx prisma migrate deploy                        # only when the schema changed
sudo -u ims $E NODE_OPTIONS=--max-old-space-size=8192 npm run build
sudo systemctl start ims-stage
curl -sf http://127.0.0.1:3000/api/health && echo OK
```

- **Memory**: `next build` runs a TypeScript pass whose heap outgrows Node's default limit. `--max-old-space-size=8192` suits the 24 GB stage host. Measured on this host (idle, 24 GB): `next build` took 102 s and its largest process peaked at about 5.2 GB RSS; do not go below 6144.
- **Never run the build concurrently with `tsc`, `next build` in a worktree, or the test gates** on the same host (they are each several GB; the build is OOM-killed first). Check `pgrep -af "next build|tsc"` first.
- **Downtime** of the manual sequence is the build plus the start, because the server is stopped for the build. `scripts/deploy.sh` keeps the old server up while it builds and stops it only for the migration and start.
- **Roll back a bad deploy**: put the tree on the previous commit and rebuild, then restart; a rebuilt `.next` is the only artefact (`next start` cannot serve an older build from a newer tree).
  ```bash
  cd /opt/ims/onetwo3d-ims
  sudo -u ims git log --oneline -5                  # pick the last good commit
  sudo systemctl stop ims-stage
  sudo -u ims git checkout <good-sha>               # detached is fine; `git switch development` afterwards
  # then: npm ci, prisma generate, npm run build as above, and  systemctl start ims-stage
  ```
  A **schema** migration is not undone by this: roll the code back only across commits with no migration between them, or restore the database from backup (see the migration's own notes). To fall back to hot-reload serving instead of rebuilding, use the dev-unit rollback above.

## First-time install of `ims-stage.service` on a new host

1. **Create the service user** (no login shell, no home):
   ```bash
   sudo useradd --system --no-create-home --shell /usr/sbin/nologin ims
   ```

2. **Relocate the app out of `/root`** (a non-root user cannot read under `/root`):
   ```bash
   sudo mkdir -p /opt/ims
   sudo git clone git@github.com:OneTwo3D/IMS.git /opt/ims/IMS   # or move existing tree
   sudo ln -s /opt/ims/IMS/onetwo3d-ims /opt/ims/onetwo3d-ims    # if using the subdir layout
   sudo chown -R ims:ims /opt/ims
   ```

3. **Install deps and build a production bundle** (as the service user):
   ```bash
   sudo -u ims bash -lc 'cd /opt/ims/onetwo3d-ims && npm ci && npm run build'
   ```
   `next start` requires the `.next` build output; the unit's `ExecStartPre`
   asserts it exists and refuses to start otherwise.

4. **Environment**: place the real `.env` at `/opt/ims/onetwo3d-ims/.env`, owned
   `ims:ims`, mode `600`. It must set a strong `AUTH_SECRET`
   (`openssl rand -base64 32` — see `onetwo3d-ims-ey8j`) and
   `SETTINGS_ENCRYPTION_KEY`. `BACKUP_DIR` is pointed at the managed
   `StateDirectory` by the unit. Xero tokens are encrypted in Postgres, not on
   disk, so nothing under `StateDirectory` needs to be scoped around them
   (o3d-esha).

5. **Confirm the reverse proxy** terminates TLS for the public hostname and
   forwards to the app on port 3000. The unit binds `0.0.0.0` (LAN proxy); on a host with a local proxy change `HOSTNAME` and `--hostname` in the unit to `127.0.0.1`.

6. **Cut over**: `sudo bash scripts/install-stage-service.sh` (see "Stage cutover" above).

7. **Verify** login and `/api/health` recover after a restart:
   ```bash
   sudo systemctl restart ims-stage
   curl -sf http://127.0.0.1:3000/api/health && echo OK
   ```

## Redeploying after code changes

On stage follow "Stage update procedure" above. For another host running this unit:

```bash
sudo -u ims bash -lc 'cd /opt/ims/onetwo3d-ims && git pull && npm ci && npm run build'
sudo systemctl restart ims-stage
```

`npm run build` is plain `next build` and applies no migration. When the schema changed, run `scripts/deploy.sh` (build, stop and drain every writer, migrate, verify, start) instead of these two commands.

The `restart` is not optional and `start` will not do: a running process is not
replaced by a `start`, so a rebuilt tree with the old process still up leaves
that process on whatever crontab lock path the *old* build derived — while
anything that reconciles the crontab afterwards (a scheduler save, or
`scripts/install.sh`) locks the new one. Two locks that do not exclude each
other silently lose one side's managed block. A hand-deploy must not skip it.

`scripts/install.sh` reaches the same end by a different route and needs no
`restart` of its own: it **stops** the service before the migration and refuses
to continue while the port is still bound, so its later `start` acts on a
stopped unit. It then *proves* the result rather than assuming it — it fetches
`/_next/static/<BUILD_ID>/`, a route only the process whose own build id is that
one serves, and aborts before the crontab section if anything else answers.
Nothing here does that for you, which is why the `restart` above is the whole
guarantee.

## Tuning notes

- **Writable paths**: `ProtectSystem=strict` makes everything read-only except the
  `.next` cache and the uploads dirs listed in the unit. If you relocate uploads
  via `UPLOAD_STORAGE_DIR` / `PUBLIC_UPLOAD_STORAGE_DIR`, update `ReadWritePaths`
  (or add another `StateDirectory`) to match.
- **`StateDirectory` is load-bearing beyond backups**: the crontab reconciliation
  lock lives at `$STATE_DIRECTORY/locks/.crontab-reconcile.lock`
  (`lib/crontab-reconcile-lock.ts`, and the matching `flock` in
  `scripts/install.sh`). The `locks/` directory and the file in it are
  `root:root` on an installed host — the service opens the lock read-only,
  because `flock(2)` ignores the access mode, and so nothing root writes there
  sits on a path the service user could replace with a symlink. systemd creates the directory, owns it to `User=`, and
  adds it to `ReadWritePaths` implicitly, so it is the only path both the
  application and the installer can derive *and* write under
  `ProtectSystem=strict` — a lock beside the app cannot be created at all.
  Dropping `StateDirectory=` from the unit does not fail at deploy time; it fails
  at the first scheduler save, which then refuses and reports that the scheduler
  may be behind.
- **The Scheduler needs the `crontab` group, and `NoNewPrivileges` can stay**:
  `/usr/bin/crontab` is setgid `crontab` and the spool is `drwx-wx--T root:crontab`,
  so the binary reaches the spool only through that group. `NoNewPrivileges=true`
  makes the kernel ignore setuid/setgid bits on exec, so without help the service
  user runs `crontab` as plain `User=`/`Group=` and gets `Permission denied` on
  both `crontab -l` and `crontab -`. The unit therefore carries
  `SupplementaryGroups=crontab` and `ReadWritePaths=/var/spool/cron/crontabs`.
  A supplementary group is *granted* by systemd before the exec rather than
  *gained* by it, which is why `NoNewPrivileges=true` stays — it is not the thing
  being relaxed. What is conceded is that the service can create files in the
  shared cron spool; it still cannot read or replace another user's crontab (no
  `r` on the directory, and it is sticky), and Debian cron refuses a spool file
  whose owner does not match the user it is named for. Remove both lines on an
  install that does not use Settings → System → Scheduler and let
  `scripts/install.sh` own the crontab instead.
- **Sandbox validation**: `systemd-analyze security ims-stage` scores the unit;
  aim to keep it in the "OK"/"exposed" range or better.
- Do **not** add `MemoryDenyWriteExecute=true` — it breaks the V8 JIT and the
  process will crash on start.

## Error tracking (GlitchTip)

IMS reports unhandled errors to the self-hosted GlitchTip (Sentry-compatible) through
`@sentry/nextjs`. The SDK is **disabled unless a DSN is set**, so CI, tests, local dev and any
unit without the variables behave exactly as before. Errors only (5% trace sampling; `dataCollection` in `lib/observability/data-collection.ts` turns off user info, cookies, bodies and all but an allowlist of harmless headers, the v11 form of `sendDefaultPii: false`); no session
replay, profiling or feedback widget.

| Variable | Used by | Notes |
|----------|---------|-------|
| `SENTRY_DSN` | server + edge runtime | read at runtime from the unit's environment |
| `NEXT_PUBLIC_SENTRY_DSN` | browser | read at runtime (the value is sent to browsers), or inlined at build time; its https origin is added to the CSP `connect-src` |
| `SENTRY_ENVIRONMENT` / `NEXT_PUBLIC_SENTRY_ENVIRONMENT` | server / browser | `stage` or `production`; defaults to `dev` |
| `SENTRY_RELEASE` / `NEXT_PUBLIC_SENTRY_RELEASE` | server / browser | optional; unset means no release |

The DSN is copied from the GlitchTip project settings (onetwo3D org, project `ims`) into the
unit's environment file; it never goes in the repository. Use one environment name per deployment
(`stage`, `production`) so events can be filtered. The three `NEXT_PUBLIC_SENTRY_*` values can be
set at runtime, which is how a prebuilt container image gets them: add them to `ims.env` and redeploy. The
server passes them to the browser with each page, so no rebuild is needed. They can also still be given at
build time (`docker build --build-arg NEXT_PUBLIC_SENTRY_DSN=...`, or in the environment of `next build`);
a runtime value takes precedence. Server-side `SENTRY_*` stay runtime env.

The Content-Security-Policy allows the browser to connect to the origin of every DSN the server knows
(`SENTRY_DSN`, and `NEXT_PUBLIC_SENTRY_DSN` from the runtime environment or the build).

## Content-Security-Policy

The policy is **enforced by default**. `CSP_MODE=report-only` makes the browser log violations without
blocking anything, `CSP_MODE=off` sends no policy, and any other value enforces. It is read at runtime.
The production preflight warns (it does not fail) while the policy is not enforced. If a page stops working
after an upgrade, look for a CSP violation in the browser console before opting out, and check for scripts
that a proxy or CDN in front of the application adds to pages: they carry no nonce and are blocked.

Every event, breadcrumb and transaction passes through `lib/observability/scrub.ts` first: values
under keys like password/secret/token/auth/api-key/cookie/dsn/session/credential become
`[Filtered]`, inline credentials (`auth=`, `Bearer`, `user:pw@host`) are removed, emails become
`[email]`, and request cookies, `user.email` and `user.ip_address` are dropped.

To verify on stage: set the variables, restart, trigger a test error (for example throw from a
temporary server action or route), and confirm it appears in GlitchTip under the right environment
with no secrets, cookies or email addresses in the payload.

## Container image

A CI-built, production-shaped image of IMS. It is built by `.github/workflows/image.yml`
from the repo-root `Dockerfile` and published to GHCR on every push to `development` and
`main` (pull requests build and smoke-test but never push). Nothing about the existing
`next start` unit or the stage host changes: `next.config.ts` only emits a standalone
bundle when `NEXT_OUTPUT=standalone`, and only the Dockerfile's build stage sets it.

| Image | Dockerfile target | Tags |
|-------|-------------------|------|
| `ghcr.io/onetwo3d/ims` | `runtime` (default) | `<full-git-sha>`, `development` or `main` |
| `ghcr.io/onetwo3d/ims-migrate` | `migrate` | `<full-git-sha>`, `development` or `main` |

Deploy by the full-SHA tag; the moving tags exist for convenience only.

### What is in each target

- **`runtime`**: Next.js standalone server (`node server.js`) on `0.0.0.0:3000`, running as
  non-root uid/gid 1001 `ims`, base `node:26-bookworm-slim`. It does **not** carry the full
  `node_modules`: only what Next's file tracing put in `.next/standalone`. Prisma 7 has no
  query-engine binary, and `pg` / `@prisma/adapter-pg` are pure JS, so nothing native is needed
  for the database. `HEALTHCHECK` is `GET /login` expecting 200 (done with `node`; there is no
  `curl`). Persistent state lives under `/var/lib/onetwoinventory/{backups,uploads,public-uploads,invoice-pdfs,reconciliation-pack-reports}`
  (a declared `VOLUME`, pre-owned by uid 1001; the matching `*_DIR` variables default to these). **A persistent mount there is
  REQUIRED**: see "Persistent state" below.
- **`migrate`**: the Prisma CLI (version taken from `package-lock.json`), `dotenv`, `prisma/`
  and `prisma.config.ts`, plus `openssl` for the schema engine. Its default command is
  `prisma migrate deploy`. Run it against the target database **before** starting the new
  runtime image.

Copied into `runtime` by hand because tracing cannot see them (dynamic paths):

| Path | Why |
|------|-----|
| `.next/static`, `public/` | By design not part of standalone output |
| `help-docs/` | `app/actions/help.ts` reads it via `process.cwd()` |
| `lib/connectors/woocommerce/wp-plugin/` | `app/api/woocommerce/helper-plugin/route.ts` serves it via `process.cwd()` |
| `node_modules/pdfkit/js/data/` | pdfkit reads its built-in font metrics with `__dirname + '/data/*.afm'` |
| `dist-scripts/*.mjs` | Built in the build stage with esbuild (see below); not traced because they are started as child processes |

The build stage also asserts that `@img/sharp-linux-*` (sharp's native binary) was traced into
the bundle. `public/uploads` is deliberately excluded (see `.dockerignore`): uploads are
runtime state, supplied through the volume above.

### External programs the server starts

Every `child_process` call in `app/` and `lib/` was checked:

| Program | Used by | In the image? |
|---------|---------|---------------|
| `pg_dump` | manual backup (`/api/backup/create`) and scheduled backup (`/api/cron/backup`) | Yes: `postgresql-client-17` from the PGDG apt repository (bookworm's own client is 15 and `pg_dump` must be at least the server's version; production runs 17). The build fails if `pg_dump --version` is not 17. |
| `psql` | backup restore (`/api/backup/restore`) | Yes, same package |
| `flock` | the crontab/reconcile lock helper | Yes: `util-linux`, part of the base image |
| `crontab` | in-app Scheduler reconciliation (`lib/crontab-reconcile*.ts`) | No: there is no cron daemon in the container. Schedule the cron endpoints externally with `CRON_SECRET` |
| `clamdscan` (ClamAV client only) | `lib/security/file-scan.ts`, only when `FILE_SCAN_MODE=command` and `FILE_SCAN_COMMAND_ARGV` names it | Yes: Debian `clamdscan` package, plus `/etc/clamav/clamd.conf` pointing at `/var/run/clamav/clamd.ctl`. No daemon and no signatures in the image: it scans through the HOST's `clamd` (see "Upload malware scanning" below). Scanning stays off until the env lines are set |
| `git` | `lib/ops/build-identity.ts`, used only by the operator readiness-gate commands | No: those commands are not run from the container |
| `docker` | `deploy/bin/readiness-snapshot.mjs` (installed root-owned to `/usr/local/lib/ims-deploy/` by host-bootstrap.sh, run by root under a root-owned `node`: `/usr/bin/node /usr/local/lib/ims-deploy/readiness-snapshot.mjs --out /var/lib/ims-readiness/deployment.json`, a root-owned non-sticky directory host-bootstrap creates): inspects the serving slot's container and reads `/app/RELEASE_SHA`, `/app/.next/BUILD_ID` and its listed environment keys into a root-owned snapshot file; with `--pack-mirror <dir>` it also `docker cp`s the reconciliation pack chain into a root-owned, stamped mirror for the gate | No: run on the host (see docs/installation.md, "How it feeds the go/no-go gate"). The image carries `/app/RELEASE_SHA` (build argument `IMS_RELEASE_SHA`, passed by image.yml) |
| `npm` / `tsx` | the readiness-gate commands, and the reconciliation pack child (below) | No: replaced by pre-bundled scripts where the server needs them |

### Scripts the server starts as children

`/api/cron/reconciliation-pack` normally runs `npm run reconcile:pack` (`tsx scripts/reconciliation-pack.ts`), and that
command in turn runs `npm run read-sync:status`. The image has no `scripts/` tree and no `tsx`, so the build stage bundles those
two entry points, plus `render-managed-crontab` (used by host cron setup, not a child process), with esbuild into self-contained files, `/app/dist-scripts/reconciliation-pack.mjs`, `/app/dist-scripts/read-sync-status.mjs` and `/app/dist-scripts/render-managed-crontab.mjs`. `lib/ops/readiness-gate-collect.ts` (`bundledScriptPath`) runs `node <bundle>` when
`<cwd>/dist-scripts/<file>` exists for one of those two scripts, and `npm run <script>` otherwise, so the stage host and
checkouts are unchanged. `/app` is owned by the `ims` user because the pack only runs when the running uid is root or owns the
checkout root. Its reports go to `/var/lib/onetwoinventory/reconciliation-pack-reports` inside the container (`RECONCILIATION_PACK_REPORT_DIR`,
set in the image and in `ims.env`), on the state volume, so the report chain (the carried settling state) survives replacing the container;
a checkout or the stage host, where the variable is unset, keeps `/var/tmp/ims-reconciliation-pack-reports` (the image also sets `IMS_RUNTIME=container`, which makes production preflight require the directory to be under the state volume; the stage unit does not set it). The container smoke test runs the pack through the cron route.

### Cron runs on the host, not in the container

The container never runs its own scheduler: it has no cron daemon and no `crontab` binary, and a blue/green deploy briefly runs two
containers, which would fire every job twice. The host's cron calls the cron endpoints with `CRON_SECRET`; installing it is the
host's responsibility. The in-app Scheduler's "Save & Apply" therefore has nothing to write to.

**Production layout: one file, `/etc/cron.d/onetwo3d-ims`.** The rendered block is installed directly as the file host cron reads
(cron.d layout, with a user field), and the IMS container mounts that same host file read-only, so the state the status reader sees
IS the installed cron config; there is no separate copy. Requirements for the file: owned by `root:root`, mode `0644`, and a name
with no dots (cron ignores `cron.d` files whose names contain a dot; the reader refuses such a name too).

The read-sync status and the reconciliation pack need to know that the host really schedules the jobs, because an unreadable
scheduler makes every reconciliation item inconclusive. They read the cron text from a file when told to:

| Variable | Meaning |
|----------|---------|
| `IMS_SCHEDULER_CRONTAB_FILE` | Absolute path, inside the container, of the installed host file. Set: the file is the only source, and a missing, unreadable, oversized or relative-path file is a failure (the scheduler reads as unreadable), never an empty crontab. Unset: `crontab -l` is used exactly as before (stage hosts, checkouts). |
| `IMS_SCHEDULER_CRONTAB_FORMAT` | `cron.d` for production: the file is read as cron reads it, `m h dom mon dow USER command`. The user field is removed before the managed block is checked; a job line with no valid user field is dropped (cron would run the first word of the command as the user), so it reads as unscheduled; a file name cron would ignore is refused, and so is a file cron itself would ignore (not a regular file with one link, not owned by root, or writable by group or others; the container sees the host's own owner and mode bits through the mount). `user` (the default) is the text `crontab -l` prints and is for stage hosts and checkouts. |

The block must be the one the in-app scheduler writes (`# --- OTI CRON START ---` ... `END`), byte for byte, because a job counts as
scheduled only if the exact generated lines are present. The image ships the generator, so the file can be produced without a
checkout. It reads the SAVED scheduler settings (which jobs are enabled and their schedules, from Settings > System > Scheduler)
from the database with the app's own reader, so it needs `DATABASE_URL`; a job with no saved row uses its registry default, exactly
as the in-app writer does. The output starts with a comment line saying where the values came from.

Install (render to a temporary file, validate it, then install it atomically). This renders the plain (no heartbeat) form; production's
`install_host_cron` adds `--heartbeats` itself when `ims.env` asks for it (see *Healthchecks heartbeats* below), so a manual render is for one-off inspection:

```bash
tmp=$(mktemp) && docker run --rm --network <db-network> -e DATABASE_URL --entrypoint node ghcr.io/onetwo3d/ims:<sha> \
  /app/dist-scripts/render-managed-crontab.mjs --format cron.d --cron-user root \
  --base-url http://127.0.0.1:3000 --secret-file /etc/ims/cron.env --log-path /var/log/ims/cron.log > "$tmp" \
  && [ "$(grep -c '^# --- OTI CRON \(START\|END\) ---$' "$tmp")" = 2 ] \
  && install -m 0644 -o root -g root "$tmp" /etc/cron.d/.onetwo3d-ims.new && mv -f /etc/cron.d/.onetwo3d-ims.new /etc/cron.d/onetwo3d-ims && rm -f "$tmp"
```

Never `install` straight onto the live path: write the dotted temp file (cron ignores names with a dot) and `mv -f` it over, which is atomic.
Mount the DIRECTORY, not the file: the `mv` replaces the file (a new inode), and a single-file bind mount keeps pointing at the old
one. Mounting `/etc/cron.d` read-only at, say, `/host-cron.d` and setting
`IMS_SCHEDULER_CRONTAB_FILE=/host-cron.d/onetwo3d-ims` `IMS_SCHEDULER_CRONTAB_FORMAT=cron.d` sees every reinstall at once.

**In container mode, Save only records the settings.** The Scheduler page's Save & Apply (and every other save that used to rewrite
the crontab) cannot change host cron: it commits the settings, runs no `crontab`, and reports a warning, never a success: "Host cron
update pending: the host must re-render and install /etc/cron.d/onetwo3d-ims". The Scheduler page says that cron runs on the host. The host applies a change by re-rendering and
installing the file with the command below. On the production host the `ims-cron-render` timer (see "Production host: blue/green deploy")
does this every 5 minutes, replacing the file only when the rendered output changed; elsewhere it is manual. Container mode is `IMS_SCHEDULER_CRONTAB_FILE` set together
with `IMS_SCHEDULER_CRONTAB_FORMAT=cron.d`; on a stage host (the `user` layout, `crontab -l`) Save & Apply still rewrites the crontab as
before. Schedules are validated against the real cron field ranges (minute 0-59, hour 0-23, day of month 1-31, month 1-12, day of week 0-7; `*`, lists, ranges and steps, no names or macros): Save refuses an invalid one, the renderer refuses to render a saved one (naming the job and field), and the reader treats an installed line with one as unreadable, because cron silently ignores such a line.
A check that compares the installed host file with the saved settings (and shows "in sync" or "out of date" on the Scheduler page)
is deliberately not part of this change; it is in a separate follow-up pull request. Until it lands, re-render after every change and
treat the installed file as unverified against Settings.

**Re-render and reinstall after ANY scheduler change in Settings (a job switched on or off, a schedule edited), and after every
deploy** (a new image can register new jobs), using the command above. Until you do, host cron keeps firing the old schedule and the
status reader reports the changed jobs as unscheduled. `--defaults-only` renders every job on at its registry default WITHOUT reading
the database (for a host that has no database yet); its output says `DEFAULTS ONLY` on the first line and will not follow Settings
once anything is saved. For a stage host or any account crontab, omit `--format` (the `user` layout, the text `crontab -l`
prints) and install it with `crontab`.

Each rendered line reads `CRON_SECRET=` from the secret file named by `--secret-file` when it fires. Requirements for that file on
the host:

- path: the one passed to `--secret-file` (convention: `/etc/ims/cron.env`), containing a line `CRON_SECRET=<the app's CRON_SECRET>`;
- mode `0600`, owned by the account whose crontab (or `cron.d` entry) runs the jobs;
- check, run as that account: `test -r /etc/ims/cron.env && grep -q '^CRON_SECRET=.\{32,\}' /etc/ims/cron.env && echo ok`.

A missing or unreadable file does not send an unauthenticated request: the job sends nothing, `grep` reports the error on stderr
(cron mails it) and the job log gets `cron-auth: CRON_SECRET is missing or unusable ... was not run`. The job's exit status is still
0, so watch the job log (or the Read-Sync Liveness Alarm), not the exit status. The container smoke test executes a rendered line
with the secret file present (the backup runs) and absent (it is refused with that output), and runs a real Debian cron daemon
over the installed `/etc/cron.d/onetwo3d-ims` (a saved every-minute schedule) and asserts the daemon fired the job and the endpoint
completed it.

Not available inside the container: the in-app Scheduler's `crontab` reconciliation (see above).

#### Healthchecks heartbeats for the cron jobs (opt-in)

Every managed job line can be wrapped with `/usr/local/bin/o3d-hc` (the host heartbeat wrapper, which pings Healthchecks at start and
with the exit code, never fails the job, and passes stdin through) so a job that stops firing or fails is noticed. **Default off: the
rendered text is byte-identical to the unwrapped form unless you enable it.** The app never calls Healthchecks; you create the checks.

A wrapped line is `<schedule>  [user  ]/usr/local/bin/o3d-hc <check-slug> -- sh -c '<the unchanged job command>'`. The command inside
is exactly the one rendered without heartbeats, so `echo "header = ..." | curl -K -` and the `CRON_SECRET` handling are as before.
The check slug is `ims-<job slug>` on production and `ims-stage-<job slug>` on stage (lowercase, `[a-z0-9-]`, at most 50 characters;
a longer name ends in a hash so two long names never collide).

| Where | How to enable |
|-------|---------------|
| Production | set `IMS_CRON_HEARTBEATS=1` (and optionally `IMS_CRON_HEARTBEATS_PREFIX=<p->`, default `ims-`) in the host's `/etc/ims/ims.env`. That file is the single switch: `install_host_cron` (deploy, rollback and the 5-minute `ims-cron-render` timer) adds `--heartbeats` / `--heartbeat-prefix` to the renderer when it says so, and the app containers read the same file through `--env-file`, so the renderer and the status reader cannot disagree. A manual `render-managed-crontab.mjs --heartbeats` render is only for one-off inspection; the next timer run would replace it with what ims.env says. |
| Stage (in-app crontab writer on the host) | set `IMS_CRON_HEARTBEATS=1` in the app's environment (prefix `ims-stage-`, or `IMS_CRON_HEARTBEATS_PREFIX`), restart, then Save & Apply on the Scheduler page. |

`IMS_CRON_HEARTBEATS` is read the same way by the host scripts and the app (one accepted set, tested): `1`, `true` or `yes` turn heartbeats on; `0`, `false`, `no`, empty or unset leave them off (trimmed, any case). Any other value is a configuration error: `install_host_cron` and the in-app stage writer refuse to write the crontab and say why (the host log quotes the offending value). Whitespace here means ASCII whitespace only (a non-breaking space or BOM is not trimmed, in the host scripts and the app alike), and the host scripts read `ims.env` the way docker does: leading whitespace on a line and a BOM at the start of the file are ignored. The same applies to an invalid `IMS_CRON_HEARTBEATS_PREFIX` while heartbeats are on (lowercase letters, digits and hyphens, ending in a hyphen, at most 20 characters); it is ignored while they are off. The app reads the variable at start, so restart the slot after editing `ims.env`.

With heartbeats on, `install_host_cron` refuses to replace the live crontab (deploy exits 4, the timer retries); the in-app stage writer refuses the same way and shows the error on the Scheduler page while `/usr/local/bin/o3d-hc` is missing or not executable, because every wrapped job would otherwise stop.

A wrapped job that is refused because `CRON_SECRET` is missing or unusable exits 1, so the check reports a failure (the unwrapped line keeps its documented exit 0).

`/usr/local/bin/o3d-hc` and `HC_PING_BASE` (environment or `/etc/o3d/hc.env`) must exist on the host. Without a ping base the job still
runs and the wrapper writes a warning to stderr.

**Drift.** A job counts as scheduled only in the form the current settings produce: a wrapped line with heartbeats off, an unwrapped
line with heartbeats on, or a different check slug all read as drift (the job shows as unscheduled). After switching the setting,
re-render and reinstall (production) or Save & Apply (stage); in between, the half-applied state reads as drift, as intended.

**Create the checks.** List `(slug, schedule, tz)` for the enabled jobs and create matching Healthchecks checks from it (tz is the
zone the host's cron uses; the default is `UTC`):

```bash
docker run --rm --network <db-network> -e DATABASE_URL --entrypoint node ghcr.io/onetwo3d/ims:<sha> \
  /app/dist-scripts/render-managed-crontab.mjs --print-heartbeat-checks --heartbeat-prefix <the prefix the jobs ping, e.g. ims-> --format cron.d [--heartbeat-tz Europe/London] [--defaults-only]
```

The prefix is `--heartbeat-prefix`, else `IMS_CRON_HEARTBEATS_PREFIX` from the environment (pass `-e IMS_CRON_HEARTBEATS_PREFIX=<p->` if you rely on it), else the layout's default. Do not `source` or `export` from `/etc/ims/ims.env`: it is a docker env-file (literal values, no shell quoting), not shell syntax, so read the `IMS_CRON_HEARTBEATS_PREFIX` line from it and pass that value explicitly. Use the same prefix the jobs ping, or the checks you create will never be pinged. The prefix is only validated when it is used (with `--heartbeats` or `--print-heartbeat-checks`); a stale invalid value is ignored for a plain render, as the app ignores it while heartbeats are off.

The output is `{"checks": [{"slug", "schedule", "tz", "job"}, ...]}`. Use `--format user` (the default) for stage's `ims-stage-` slugs.

### Production host: blue/green deploy

Production runs on one Proxmox container (CT 115, Debian 13) with PostgreSQL 17 installed natively (127.0.0.1:5432). Releases are the
CI-built images above, deployed by full commit SHA with the scripts in `deploy/bin`:

- `host-bootstrap.sh`: one-time, re-runnable host setup (Docker from Debian's `docker.io` plus the separate `docker-cli` package where it exists (Debian 13 ships the CLI separately), checked with `docker info`, `/srv/ims/state`, `/etc/ims`, the nginx
  site on :3000 replacing the `ims-holding` page, the scripts under `/usr/local/lib/ims-deploy`, the cron-render timer, the `nodejs` package (best-effort, after an `apt-get update`; a root-owned `/usr/bin/node` for `readiness-snapshot.mjs`; a failed install or a missing or non-root-owned `/usr/bin/node` only logs a warning and disables that helper, the bootstrap still finishes), and `/var/lib/ims-readiness`, a root-owned non-sticky directory (0755) for the readiness snapshot). It never
  touches PostgreSQL, OpenLiteSpeed, `ims.env` or `cron.env`. The images are public: no `docker login` and no token.
- `deploy.sh [--allow-contract-migration --maintenance] <full-sha>`, `rollback.sh [--force-schema-mismatch]`, `cron-render.sh`.

**Layout.** Two slots, `ims-blue` on 127.0.0.1:3101 and `ims-green` on 127.0.0.1:3102, both `docker run --network host` with `PORT` and
`HOSTNAME=127.0.0.1` set per slot. nginx on :3000 proxies to the active slot through `/etc/nginx/ims-upstream.conf`, which also defines the value of the `X-IMS-Slot`
response header (`blue`, `green` or `none`). The scripts ask the RUNNING nginx which slot it serves (`curl -sI http://127.0.0.1:3000/login`),
not the file: a switch interrupted between the file write and the reload leaves the file ahead of nginx, and the next run puts the file
back to the serving slot before doing anything else (and stops if it cannot). No slot nginx serves from is ever removed or stopped; the OpenLiteSpeed
vhost `ims.onetwo3d.co.uk` proxies to `10.0.3.15:3000` and is never touched. A switch rewrites the upstream file atomically (temp file in
the same directory, then `mv`), runs `nginx -t` (a failure restores the old file) and reloads gracefully. The state directory
`/srv/ims/state` (uid:gid 1001:1001, 0750) is a bind mount on `/var/lib/onetwoinventory`, the SAME directory for both slots, never an
anonymous volume. `/etc/cron.d` is mounted read-only at `/host-cron.d` with `IMS_SCHEDULER_CRONTAB_FILE=/host-cron.d/onetwo3d-ims` and
`IMS_SCHEDULER_CRONTAB_FORMAT=cron.d`.

**Secrets.** `/etc/ims/ims.env` (root, 0600) is the runtime environment, passed with `--env-file` and never on a command line;
`deploy/host/ims.env.template` lists what it must hold. `/etc/ims/cron.env` (root, 0600) holds `CRON_SECRET=<value>` for the host cron
lines. Both are rendered from the password manager by a separate step; the bootstrap does not create them. The deploy refuses a file that
is not 0600/0400.

**Storage variables and the backup set.** `ims.env` must set `BACKUP_DIR`, `UPLOAD_STORAGE_DIR`, `PUBLIC_UPLOAD_STORAGE_DIR`,
`INVOICE_PDF_STORAGE_DIR` and `FILE_SCAN_MODE` explicitly (production preflight fails without them; the template carries the values). The
four paths are container paths under `/var/lib/onetwoinventory`, the mount of the host's `/srv/ims/state`; `host-bootstrap.sh` creates
`backups`, `uploads`, `public-uploads`, `invoice-pdfs` and `reconciliation-pack-reports` there (1001:1001, 0750), because the bind mount hides the directories the image
creates. The template sets `FILE_SCAN_MODE=command`, so the host must run `clamd` before the first deploy (see "Upload malware scanning"). **`INVOICE_PDF_STORAGE_DIR` (host path `/srv/ims/state/invoice-pdfs`)
must be in the backup set**: stored invoice PDFs are retained for 6 years, and a database backup does not contain them.

### Tools checkout on the production host

Production runs the application from the image, but operators run scripts (`npm run ...`, hand-installed cron jobs) from a separate
checkout, `/opt/ims/IMS`, owned by `ims`. A release does not update the image and that checkout together: move the checkout after
each release. The Prisma client in `app/generated/prisma` is generated, not committed, so moving the commit leaves the old client in
place, and a script that uses a new model fails with `Cannot read properties of undefined (reading 'findMany')`.

Pick a time when no script is running from the checkout (`npm ci` replaces `node_modules`). Everything runs as `ims`, never as root:
files that root creates in the checkout stop `ims` from updating it later.

```bash
cd /opt/ims/IMS
sha=$(cut -d' ' -f1 /srv/ims/deploy/current)                  # the released commit
E='env HOME=/tmp/ims-home NPM_CONFIG_CACHE=/tmp/ims-npm'
old=$(runuser -u ims -- $E git rev-parse HEAD)
runuser -u ims -- $E git fetch origin
runuser -u ims -- $E git checkout --detach "$sha"
runuser -u ims -- $E git diff --quiet "$old" HEAD -- package-lock.json || runuser -u ims -- $E npm ci
runuser -u ims -- $E npx prisma generate                       # always, also after npm ci
```

If `npm ci` fails or is interrupted, run it again by hand: a repeat of the block sees no lockfile change and skips it.

Check (the commit matches, every model has its generated file, and nothing generated belongs to root; only the commit line prints
when all is well):

```bash
[ "$(runuser -u ims -- $E git rev-parse HEAD)" = "$sha" ] && echo "at $sha"
for m in $(grep -oP '^model \K\w+' prisma/schema.prisma); do [ -f "app/generated/prisma/models/$m.ts" ] || echo "stale client: $m is missing"; done
find app/generated/prisma node_modules -user root | head
```

To go back, repeat the block with the previous commit in `sha`.

### Upload malware scanning (host clamd)

The runtime image carries only the ClamAV client `clamdscan`. The daemon and the signature database live on the host, and `run_slot` in
`deploy/bin/lib.sh` bind-mounts the host socket directory `/var/run/clamav` read-only at the same path in the container, **only when that
directory exists on the host** (so a host without clamd still deploys; override the host path with `IMS_CLAMAV_SOCKET_DIR`). The image's
`/etc/clamav/clamd.conf` sets `LocalSocket /var/run/clamav/clamd.ctl`. With `--fdpass` the client opens the file and hands the descriptor to
clamd, so clamd needs no access to the container filesystem. Connecting to a socket works through a read-only mount.

1. On the host: `apt-get install -y clamav-daemon clamav-freshclam`, confirm signatures exist (`ls /var/lib/clamav/*.c[lv]d`), then
   `systemctl enable --now clamav-daemon`.
2. Check the socket is usable by the container user (uid 1001, not in any host group): `ls -l /var/run/clamav/clamd.ctl`. Debian's default
   is `LocalSocketMode 666`, which works. If the socket is 0660 `clamav:clamav`, the container user cannot connect; set
   `LocalSocketMode 666` in `/etc/clamav/clamd.conf` on the host and restart clamd, or add `--group-add` to `run_slot` for the clamav gid.
   Test as that uid: `setpriv --reuid 1001 --regid 1001 --clear-groups clamdscan --ping 3` should print `PONG`.
3. In `/etc/ims/ims.env` set `FILE_SCAN_MODE=command`, `FILE_SCAN_COMMAND_ARGV=["clamdscan","--no-summary","--fdpass","{file}"]` (no surrounding quotes: `docker run --env-file` keeps them as part of the value) and
   `FILE_SCAN_NAME=clamav`. `deploy/host/ims.env.template` already carries these lines, so a new install only needs steps 1 and 2
   before its first deploy; an existing `ims.env` is never changed for you.
4. Redeploy (the new mount only applies to a freshly started slot). `deploy.sh` and `rollback.sh` read `FILE_SCAN_MODE` from the new container; if it cannot be read (`docker exec` fails) the slot is stopped and the previous release keeps serving, also on hosts without a scanner. Unset or empty means disabled, as in the app. When it is `command`, they probe the scanner INSIDE the new container after its health check and BEFORE switching nginx: `scanner_probe` in `deploy/bin/lib.sh` reads the mode from the running container, runs `FILE_SCAN_COMMAND_ARGV` (`{file}` replaced) on a small clean temp file as the container user, and needs exit 0 (within the app's scan timeout: `FILE_SCAN_TIMEOUT_MS`, 30 s when unset or invalid; only the exit status is logged). A missing or unmounted socket directory, a socket the container user cannot connect to, a missing scanner, or an unset `FILE_SCAN_COMMAND_ARGV` (the legacy `FILE_SCAN_COMMAND` string form is not probed and is refused) stops the new slot and the previous release keeps serving. Then prove it:
   `docker exec ims-<slot> clamdscan --ping 3` prints `PONG`, the production preflight reports the scanner healthy, and an EICAR upload is
   rejected (steps in `docs/ops/invoice-pdf-malware-scanning.md`).

**The instance role is mandatory.** `deploy.sh` and `rollback.sh` refuse to start a release unless `ims.env` sets `IMS_INSTANCE_ROLE` to one of `production`, `stage`, `development` or `e2e` (the production host sets `production`; `deploy/host/ims.env.template` carries the line). An undeclared instance fails closed in the application: the production preflight fails and the Xero tenant guard treats it as non-production. Set it in every environment's env file BEFORE deploying a release that includes this check.

**On the systemd (non-container) units the env file wins over the unit.** systemd applies `EnvironmentFile=` after `Environment=`, so the `Environment=IMS_INSTANCE_ROLE=stage` in `ims-stage.service`, `ims-stage-dev.service` and `ims-e2e-dev.service` is only a default: an `IMS_INSTANCE_ROLE=production` line in the `.env` beside them (a copied production `.env`, or one made from an older `.env.example`) takes over and the instance reads as production. Each of those units therefore has an `ExecStartPre` that compares the EFFECTIVE role with the unit's own and refuses to start on a mismatch (the journal line says what it found; the comparison is case-insensitive, as the application lowercases the role, but it does NOT trim: a padded value such as a quoted `"stage "` is refused although the application would read it as `stage`. That is deliberate and fails safe); fix or delete the role line in that `.env`. The units are COPIES in `/etc/systemd/system`: after changing one in the repo, re-copy it and run `systemctl daemon-reload`. `.env.example` no longer ships an active role line for the same reason.

**Retired bare-metal scripts.** `scripts/install.sh`, `scripts/update.sh` and `scripts/deploy.sh` are not used by the container deploy (production deploys only as blue/green containers through `deploy/bin/`); they carry a "retired" header, are not maintained, and have no role gate. The deploy scripts read `ims.env` the way `docker --env-file` does (CRLF line endings and a BOM on the first line included). A line that starts, after any ASCII whitespace, with a non-ASCII or control character (for example a non-breaking space) is refused outright: docker trims those characters but the deploy scripts do not try to mirror that.

**Connector writers are held by default.** `deploy.sh` and `rollback.sh` refuse to start a release unless `ims.env` sets
`PRODUCER_HOLD_ENFORCED_DESTINATIONS` to exactly `all` (surrounding whitespace trimmed, case-sensitive). A partial list such as `xero`
would leave Mintsoft and WooCommerce writing, so it is refused too. There is deliberately NO override flag: releasing connectors belongs
to the first-load plan's single enforced writer switch (a later task), which will change this gate. The slots are started with the
trimmed value passed explicitly.

`all` alone does not prove writes are held: a connector's grant plus a live-from instant in the past makes that destination's work live
even when enforcement is `all`. So the deploy ALSO refuses to start a slot if `ims.env` contains any of the six variables that release a
connector, naming the variable: `WC_WRITEBACK_ALLOWED_ORIGIN`, `MINTSOFT_WRITE_ALLOWED`, `XERO_WRITE_ALLOWED_TENANT`,
`WC_WRITES_LIVE_FROM`, `MINTSOFT_WRITES_LIVE_FROM` and `XERO_WRITES_LIVE_FROM` (from the producer seam and the outbound-write grant
code). Both the grants and the live-from instants are environment-only in the application; neither is read from a settings row or the
database. The container's environment is the env file plus the flags the scripts set, so this check covers every source.

**What `deploy.sh` does**, in order: pull both images; check the pending migrations; run the migrate image (host network, env file);
start the new image in the idle slot; wait up to 120 s for `http://127.0.0.1:<slot port>/login` = 200 (otherwise stop the new slot, keep
the old one serving, exit non-zero); switch the upstream; check `http://127.0.0.1:3000/login` = 200 through nginx (otherwise switch
back); wait until no nginx worker is left in the "shutting down" state (those still carry in-flight requests to the old slot; bounded by the
site's `proxy_read_timeout` from `nginx -T`, 600 s if absent, plus 15 s, after which it logs a warning and goes on), then stop with
`docker stop -t 30`, but do not remove, the previous slot; record `/srv/ims/deploy/previous` then `current` (`<sha> <slot>`, written
atomically, only after a successful switch); re-render and install the host crontab. It takes a lock, so a second deploy, a rollback and
the cron timer cannot overlap. When `/usr/local/bin/o3d-hc` exists the run is wrapped in it (`ims-deploy`; the cron timer uses
`ims-cron-render`); without it nothing changes.

**Expand-only migrations.** The old release keeps serving while the new one migrates, so a migration that runs under a normal deploy
must work with the OLD code. Mark such a migration by making the FIRST line of its `migration.sql` the comment `-- expand-only`
(additive: new nullable columns, new tables, new indexes, constraints added `NOT VALID`). `deploy.sh` lists the migrations the new image
would apply (the image's `prisma/migrations` against `_prisma_migrations`, read only) and exits with status 3 BEFORE migrating if any
pending one lacks the marker. CI catches this earlier: `npm run check:migration-conventions` applies the same recogniser (it reads the pattern from `LIST_MIGRATIONS_SCRIPT` in `deploy/bin/lib.sh`) to every migration a PR adds, and accepts `-- contract-migration: <reason>` for a deliberate contract migration. A contract (destructive) migration ships on its own, after the release that needed the old shape is
retired: `deploy.sh --allow-contract-migration --maintenance <sha>` stops the slots first, migrates, and starts the new release,
accepting the downtime. The order is: nginx is switched to a maintenance response (503 with `Retry-After`, the holding page), which is
verified through nginx; the nginx workers still proxying to the running slot are drained with the same wait and bound as a slot switch
(if they outlive the bound nothing is stopped or migrated, the deploy exits 5 and nginx stays in maintenance); then EVERY app slot (blue and green) is stopped and verified stopped before the migration runs, so a slot left
running by an earlier failed switch-back cannot serve the old code against the new schema. The ordinary verified switch to the new slot
leaves maintenance. After any failure in this mode nginx stays in maintenance and the log prints how to resume (rerun the same
command) or abort (`deploy.sh <previous sha>`; `rollback.sh` cannot be used while nginx serves no slot) (if the new release then fails its health check the old slot is NOT restarted, because the schema may no longer
fit it). `--allow-contract-migration` without `--maintenance` is a usage error. A genuine first install is exempt: nginx reports no slot, NO slot container exists in any state (`docker ps -a`; a stopped one
with a restart policy may come back) and `/srv/ims/deploy/current` does not exist. Then pending migrations run without the expand-only
rule, whether the migration history is empty or an earlier first-install attempt already applied part of it. If the upstream file or
`deploy/current` exists but is unreadable (or `deploy/current` is empty), or docker cannot list the containers, the host state is unknown
and the deploy exits 3 at once, even with the override flags. The refusal names which condition blocked it. An empty history while a
release is serving or running means `DATABASE_URL` points at the wrong database, and the deploy refuses (status 3) unless the
maintenance flags are given. `rollback.sh` refuses when any migration applied since `previous` lacks the marker; `--force-schema-mismatch`
overrides. `deploy.sh` applies the same rule to an OLDER target image: any already-applied migration the target does not ship must be
marked expand-only (looked up in the serving release), otherwise it exits 3 before migrating or starting anything; the same
`--force-schema-mismatch` overrides. Both scripts call one shared function, `absent_unsafe_migrations`.

**Failures never take down the slot nginx serves.** Every failure path stops a slot only after the X-IMS-Slot header confirms nginx is
not serving from it. If a switch-back fails and nginx still serves the new slot, both slots are left running, nothing is recorded in the
state files that is not true, and the script exits non-zero with `MANUAL ATTENTION` in the log.

**Draining and exit code 5.** After the switch the old slot is stopped only when no nginx worker is left shutting down. If workers are
still draining when the bound expires (`proxy_read_timeout` bounds the gap between reads, not a whole streamed download), the old slot is
NOT stopped: `deploy.sh` and `rollback.sh` log "deploy complete, cleanup pending", finish (state recorded, host cron installed) and exit
with status **5** ("deployed, cleanup incomplete"). Run `cleanup-old-slot.sh` later: it re-checks for draining workers and stops the
non-served slot only when none remain. Until then a further deploy or rollback is refused up front, and `run_slot` itself refuses to
replace a slot while workers drain. Exit codes of `deploy.sh`: 0 deployed; 1 failed; 2 usage; 3 refused by the pre-migration check;
4 deployed but the crontab could not be re-rendered; 5 deployed, old slot kept running for draining workers (or its `docker stop` failed,
which is verified with `docker inspect`). A FAILED deploy or rollback (exit 1) stops the slot it attempted through the same drain logic:
if workers still drain after the switch-back, that slot is kept running and the log says "deploy FAILED; cleanup pending"; the result
is still a failure, and `cleanup-old-slot.sh` stops it later.

**Records.** `previous` then `current` are written as soon as nginx is verified serving the new slot (the X-IMS-Slot header names it),
BEFORE the drain wait, so a crash while draining cannot leave them naming the old release. If they still disagree with what nginx
serves (an older interrupted run), `rollback.sh` trusts the served slot when its container is running and its image tag is a full sha,
and otherwise refuses with a repair hint; the cron renderer also uses the served release. `DATABASE_URL` must use the `public` schema:
a `schema=` other than `public`, or any `options=`, is refused (per-tenant schemas are not supported by this deploy path).

**Rollback.** `rollback.sh` always RE-CREATES the previous slot from the recorded release image with the CURRENT, re-validated `ims.env`
(a stopped container would keep the environment it was made with, stale after a credential rotation; `docker start` is never used; a
missing image is pulled or the rollback refuses), health-checks it, probes the upload scanner when `FILE_SCAN_MODE=command` (same probe as deploy; a failure stops the slot and the current release keeps serving),
switches nginx back, stops the current slot (kept) and swaps `current` and `previous`.

**Host cron.** The jobs append to `/var/log/one-two-inventory/cron.log` (the renderer's default, passed explicitly); `host-bootstrap.sh`
creates that directory (root, 0750) with a logrotate entry, checks it is writable, and the crontab is not installed without it.
After a deploy or rollback, and every 5 minutes from `ims-cron-render.timer`, the host renders the crontab with the
current release's own renderer (`--format cron.d --cron-user root --base-url http://127.0.0.1:3000 --secret-file /etc/ims/cron.env`;
only `DATABASE_URL` reaches the renderer), checks the START/END markers, writes `/etc/cron.d/.onetwo3d-ims.new` (root:root 0644) and
`mv -f`s it onto `/etc/cron.d/onetwo3d-ims`. The timer replaces the file only when the content changed; that is what applies a scheduler
change saved in the app.

**Tests.** `deploy/tests/run.sh` runs the scripts against stub `docker`, `curl`, `nginx` and `sleep` (`deploy/tests/stubs`); CI runs
it, with shellcheck, in `.github/workflows/deploy-scripts.yml`. Paths, ports and timeouts the scripts read (`IMS_ENV_FILE`,
`IMS_UPSTREAM_FILE`, `IMS_CROND_DIR`, `IMS_HEALTH_TIMEOUT_S`, ...) are defined at the top of `deploy/bin/lib.sh`; production uses the defaults.

**Docker in the LXC container.** Docker runs inside CT 115 with `features: nesting=1,keyctl=1` (already set). Both slots use the host
network, which avoids the bridge/iptables and `net.ipv4.ip_unprivileged_port_start` failures that Docker's default network can hit in
an unprivileged container. If `docker run` still fails with an AppArmor, sysctl or cgroup permission error, the usual remedies are on the
Proxmox host (for CT 115: `lxc.apparmor.profile: unconfined` or a profile that allows Docker, and a `docker.io`/`runc` version known to
work in LXC); change those under supervision, not from a deploy script. `docker info` is checked by the bootstrap.

### Required runtime environment

All supplied at `docker run` / compose time. The image contains no secrets and no `.env`.

| Variable | Notes |
|----------|-------|
| `DATABASE_URL` | PostgreSQL connection string (also needed by the `migrate` image) |
| `AUTH_SECRET` | Session signing secret |
| `AUTH_URL`, `NEXT_PUBLIC_APP_URL` | Public origin; the two must share an origin |
| `SETTINGS_ENCRYPTION_KEY` | AES-256 key (32 raw bytes, base64 of 32 bytes, or 64 hex chars) |
| `CRON_SECRET` | At least 32 characters; the server refuses to start in production without it |

Everything else in `.env.example` is optional and applies as it does elsewhere. Connector
credentials (WooCommerce, Mintsoft, Xero) are normally entered in the app and stored encrypted in
Postgres. A fresh install should also set `PRODUCER_HOLD_ENFORCED_DESTINATIONS=all` until the
connectors are deliberately released (see `lib/security/producer-seam.ts`); the outbound-write
hold already refuses every write by default.

### Persistent state: a mount on `/var/lib/onetwoinventory` is REQUIRED

Backups, uploads, public uploads and invoice PDFs live under `/var/lib/onetwoinventory`. The image declares it as a `VOLUME`, so a
`docker run` without a `-v` for it gets an ANONYMOUS volume: it survives `docker stop` / `start` of that one container, but a
replacement container (every deploy, rollback or `docker rm` + `docker run`) gets a NEW empty anonymous volume, and the old one is
orphaned under a random name. Backups and uploads then look lost after a redeploy. So every `docker run` and compose file for the
runtime image MUST mount that path from something that outlives the container, one of:

```bash
# A. a named volume (Docker creates it owned by the image's directory, uid:gid 1001:1001, on first use)
docker run -d --name ims -v ims-state:/var/lib/onetwoinventory ... ghcr.io/onetwo3d/ims:<sha>

# B. a host bind mount: create it first, owned by the container user (1001:1001), mode 0750
install -d -o 1001 -g 1001 -m 0750 /srv/ims/state
docker run -d --name ims -v /srv/ims/state:/var/lib/onetwoinventory ... ghcr.io/onetwo3d/ims:<sha>
```

```yaml
# compose
services:
  ims:
    image: ghcr.io/onetwo3d/ims:<sha>
    volumes:
      - ims-state:/var/lib/onetwoinventory   # or /srv/ims/state:/var/lib/onetwoinventory
volumes:
  ims-state:
```

Replace the container by starting the new one on the SAME volume or directory. The container cannot reliably tell a named volume from
an anonymous one (both are plain mounts to it, and the naming Docker uses for anonymous volumes is not a contract), so there is no
startup warning; the mount is the operator's responsibility. The container smoke test proves persistence: it takes a backup and
writes an upload on a named volume, removes the container, starts a new one on the same volume and checks both are still there and
readable by uid 1001. The reconciliation pack's reports are on this mount too
(`/var/lib/onetwoinventory/reconciliation-pack-reports`, host path `/srv/ims/state/reconciliation-pack-reports`), so replacing the
container keeps the chain and recurring differences keep maturing across deploys. The readiness gate run on the host cannot read this
chain directly: the directory and its files are private to uid 1001 (0750/0700/0600), the gate refuses root, and the host `ims` account is a system account with another uid (not 1001).
It reads a root-made mirror instead: `/usr/bin/node /usr/local/lib/ims-deploy/readiness-snapshot.mjs --out /var/lib/ims-readiness/deployment.json --pack-mirror /var/lib/ims-readiness/reconciliation-pack-reports`
probes the source in the container first (it must exist, resolve to itself with no symlink in its path and stay under the byte cap, 512 MiB by default; only a source that does not exist yet is an empty mirror), copies the chain out with `docker cp` (own 180 s timeout; a copy over the byte cap (512 MiB) or the entry cap (25,000), or one that holds the pack's `.run.lock`, which the pack holds for its whole run, is refused at once: re-run after the pack finishes; the container needs `test`, `readlink` and `du`), refuses it whole on a symlink, hard link or unexpected name inside a run (lock files, unpublished runs and leftover temporaries are left out), only replaces an existing mirror directory that is empty or a root-owned previous mirror (stamp present), and only under a root-controlled, non-world-writable parent, makes it `root:ims` 0750/0640 and stamps it (`MIRROR.json`, valid 10 minutes; the gate also requires the stamp's slot and release to be the serving deployment's and reads the mirror under a root-only trust policy). The caps can be changed in the helper's environment with `IMS_PACK_MIRROR_MAX_BYTES` and `IMS_PACK_MIRROR_MAX_ENTRIES` (plain positive integers; a bad value is a refusal): raise the byte cap if the chain is genuinely larger (the reader accepts evidence files of up to 128 MB). Pass them through the privilege step, because `sudo` resets the environment: `sudo IMS_PACK_MIRROR_MAX_BYTES=2147483648 /usr/bin/node /usr/local/lib/ims-deploy/readiness-snapshot.mjs --out /var/lib/ims-readiness/deployment.json --pack-mirror /var/lib/ims-readiness/reconciliation-pack-reports` (or `sudo env IMS_PACK_MIRROR_MAX_BYTES=... /usr/bin/node ...`; a root cron line or systemd unit sets them with `Environment=` or a `VAR=value` prefix). Only one helper run works on a mirror at a time: the deployment snapshot is written first (it does not touch the mirror), then a root-only lock file `.pack-mirror.lock` in the mirror's parent covers the whole refresh and removal, and a run that cannot get it stops without touching the mirror and exits 3 (the log line starts "Busy:"; details in docs/installation.md, "The pack chain mirror"; nothing else in the helper's exit codes is 3: 1 is a refusal, 2 is usage, not root or a foreign node, so a unit or cron line that treats a non-zero exit as failure may want to retry on 3), so it also does NOT remove the previous mirror (the run holding the lock owns it; the mirror still expires by its 10-minute stamp). A lock whose process is gone (pid and start time both checked) is taken over, as is an unparseable one (its content is not `<pid> <start time>`) older than 30 minutes; delete the file by hand if it names a live process that is not this helper. The lock's own leftover `.pack-mirror.lock.tmp-*` and `.pack-mirror.lock.stale-*` files are swept only once they are six hours old (the staging directories: half an hour), and the sweep never fails a refresh (a directory that cannot be listed is a warning). When the lock's temporary file keeps vanishing before it can be linked, the Busy line says so (with the error code) rather than blaming another run. A refused refresh removes the previous mirror so an older green report cannot outlive it; a cleanup problem after a successful swap is only a warning (exit 0). The gate is run with
`--pack-report-dir /var/lib/ims-readiness/reconciliation-pack-reports` (docs/installation.md, "The pack chain mirror"). Without the mirror the pack items are `unreadable` and the gate is NO-GO at every phase.
The full host invocation runs as the host `ims` account (never root), from the checkout, with the database URL given as a file and the scheduler environment of the production cron.d file:
`IMS_SCHEDULER_CRONTAB_FILE=/etc/cron.d/onetwo3d-ims IMS_SCHEDULER_CRONTAB_FORMAT=cron.d IMS_CRON_HEARTBEATS=<same value as the production env file> <gate command> --database-url-file <file> --rehearsal-dir <dir> --pack-report-dir /var/lib/ims-readiness/reconciliation-pack-reports --deployment-snapshot /var/lib/ims-readiness/deployment.json`
(add `IMS_CRON_HEARTBEATS_PREFIX=<value>` too if the env file sets it). The heartbeat variables must match the env file: the cron.d file is rendered with heartbeats on (lines wrapped by `o3d-hc`), and the `read-sync:status` child the gate starts resolves the heartbeat setting from its own environment (the gate passes both variables on); with heartbeats resolved off it expects plain lines, finds every job unscheduled and exits 6, which makes the read-sync-liveness check unreadable (blocking). `DATABASE_URL` must NOT also be in the environment when `--database-url-file` is given: the gate refuses.
`docker exec <slot> ls /var/lib/onetwoinventory/reconciliation-pack-reports` only lets you inspect the files; it does not feed the gate. The pack creates the directory itself if it is
missing. The readiness gate's own reports and the
first-load apply reports are not on the volume: those commands run from a checkout on the host, never in the container, and the gate
judges the newest state each run rather than carrying history. Reports left in the old `/var/tmp` location of a container are not migrated (none are known).

### Smoke test

```bash
docker build --target migrate -t ims-migrate:local .
docker build --target runtime -t ims:local .
scripts/container-smoke.sh ims:local ims-migrate:local
```

The script starts `postgres:17` on a private network, runs the migrate image against it, starts
the runtime image with the minimal environment above (throwaway generated secrets, no connector
credentials, `PRODUCER_HOLD_ENFORCED_DESTINATIONS=all`), and polls `http://127.0.0.1:3000/login`
for 90 s (`SMOKE_PORT`, `SMOKE_TIMEOUT_S` override). Once `/login` answers 200 it also runs a scheduled backup through
`/api/cron/backup` (asserting a non-empty `pg_dump` file in the backup directory and restoring it with the image's `psql` into a
scratch database), and the reconciliation pack through `/api/cron/reconciliation-pack` (asserting the child ran and ended with a
closed outcome, not a start failure); it needs `jq` on the host. It exits 0 only if all of that holds, always removes
what it created, and prints the runtime container's logs on failure. CI also runs it against
`busybox:latest` and requires that run to fail, so the test cannot pass vacuously.

### Secrets are never baked in

The repository is public. `.dockerignore` keeps `.env*`, key material, `.git`, tests, docs,
archives and upload/backup directories out of the build context, and the Dockerfile has no
secret-bearing `ENV` or `ARG`. The one placeholder `DATABASE_URL` used during `next build` is an
inline dummy on that single `RUN` and is not present in the image.
