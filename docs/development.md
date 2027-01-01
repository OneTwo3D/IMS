# Development Workflow

## Branch and PR Workflow

Use `development` as the integration branch for implementation work. Feature branches should be based on `development`, and pull requests should target `development` unless a human explicitly says otherwise. Do not use `main` as the implementation branch.

Before opening a PR, run:

```bash
npm run validate
```

`npm run validate` (`scripts/validate-local.sh`) runs every step even after a failure and prints a per-step summary: `prisma generate`, lint, type-check, the `check:*` guards (decimal boundaries, connector fetch, migration conventions, changelog fragments, docs-required, documented env vars, WC sync row predicates, fulfillment requirement seam, ledger standing readers, producer census, shadow readers, WMS connector boundary, server-action guards, system-import capability), unit tests, the workflow-docs check, the archive-sealed check and the Prisma schema scope check against `origin/development`.

For schema, migration, Prisma, or database behavior changes, also run:

```bash
npm run validate:db
```

For workflow or UI behavior changes, run the relevant Playwright coverage. Use the selector helper first when choosing focused e2e coverage:

```bash
npm run e2e:select
```

For GitHub Actions trigger or gating changes, validate both the static workflow checks and the event-specific behavior being changed. `npm run docs:workflows:check` does not simulate GitHub event payloads; push-trigger changes need either a real CI push run or focused tests that assert push and pull request event paths use the intended refs.

Inventory and accounting behavior changes must include focused tests. Keep server actions thin: use them for auth, input parsing, adapter work, revalidation, and redirects; put reusable business rules in `lib/domain/**` or `lib/jobs/**`. Do not commit secrets, credentials, OAuth tokens, webhook secrets, or private keys.

## Cut a release

Every stage or production deploy cuts a version. Before deploying, open a small PR against `development` that:

1. Moves every fragment in `changelog.d/` (one file per merged PR, see `changelog.d/README.md`) into the `## Unreleased` section of `CHANGELOG.md` in merge order and deletes the fragment files. It then turns that section into `## x.y.z - YYYY-MM-DD` and leaves a fresh empty `## Unreleased` above it. Choose the version by the scheme in the changelog header: `x` for a breaking change (anything an operator must act on), `y` for user-facing non-breaking changes, `z` for backend-only changes. For a release with an operator step, add a short `### Operator actions` list directly under the heading (`### Operator actions (breaking)` only when the release is major).
2. Adds a `RELEASES[0]` entry in `lib/releases.ts` (version, date, title, summary, `userMessage`, `userHighlights`, `technicalHighlights`), following the previous entry's shape. Say "built, switched off" for anything behind a flag. Keep customer names and other personal data out of the notes.
3. Sets the same version in `package.json` and in both places in `package-lock.json` (the top-level `version` and `packages[""].version`), by hand rather than with `npm install`.

Name the release branch `release/x.y.z`. Immediately before merging, merge `origin/development` into it again and collect any fragments that arrived meanwhile; `npm run check:changelog-fragments` (part of `check:all`) fails a `release/*` branch while any fragment remains in `changelog.d/`. Run `npx tsx --test tests/ops/releases.test.ts tests/ops/readiness-gate-docs.test.ts` with the usual gates, merge, then deploy that merged commit. System > Releases reads `RELEASES`, so the new version shows there after the deploy.

## Changelog entries

A PR records its changelog entry as a new file in `changelog.d/`, not as an edit to `CHANGELOG.md`. Open PRs then never conflict on the changelog. The release cut collects the fragments (see `changelog.d/README.md`).

## Quoting upstream response bodies in errors

An error message can reach the error tracker (GlitchTip) as free text, and an upstream reply may hold customer or product text or a credential in a form the scrubber does not list. Never interpolate a response body into a thrown error, a stored `lastError` or a returned `error` string directly: use `describeUpstreamBody(body, { max })` from `lib/observability/upstream-body.ts`, which collapses whitespace, runs the shared scrubber and caps the length (200 characters by default). Keep the HTTP status in the message beside the excerpt. As a backstop, `scrubEvent` caps the event message and every exception value at 1000 characters.

## Documentation Updates

Documentation updates are **mandatory** in the same PR as the code change they describe, and CI enforces it. Code is the source of truth: where a doc and the code disagree, fix the doc. If the code looks wrong, do not document the wrong behaviour as intended; file a bead for the code instead.

When changing a feature, check the affected documentation surfaces and update every one that would become stale:

- `README.md` for high-level setup, feature, or support-entry changes
- `docs/development.md` for validation, branch workflow, guardrails, and agent workflow rules
- `docs/architecture.md` for model, invariant, accounting, inventory, WMS, connector, or transaction-boundary changes
- `docs/installation.md` and `.env.example` for configuration, deployment, secrets, storage, and connector setup changes
- connector/runbook docs such as `docs/woocommerce.md`, `docs/xero-sync.md`, `docs/woocommerce-live-runbook.md`, and WMS/Mintsoft docs for integration behavior changes
- `docs/workflows.md` and `npm run docs:workflows` when workflow state transitions change
- `help-docs/` when user-facing screens, labels, available actions, or support workflows change. A flagged feature that is switched off is documented as built and switched off, not as live.

### The docs-required check

`npm run check:docs-required` (`scripts/check-docs-required.mjs`) fails a PR that changes a behaviour-bearing path unless the same PR also changes a documentation path, or adds a reasoned opt-out. It runs ungated in `.github/workflows/static-guards.yml` (job `docs-required`), in `npm run validate` and at the end of `npm run check:all`.

It compares `merge-base(base, HEAD)..HEAD`, like `check:migration-conventions`: a pull request against `origin/<base branch>`, a push against the event's `before` SHA (`DOCS_REQUIRED_BASE_REF`, or the first argument). Changes that landed on the base after the branch forked do not count either way. In CI an empty range fails rather than passing on nothing: a base equal to the head, or a head that is an ancestor of the base (a backwards force push, where `merge-base == HEAD`). On a push whose `before` SHA is not in the clone (a force push dropped it) the check compares `HEAD^` instead, with a warning. Locally the default base is `origin/development`, so `git fetch origin` first; a local run (outside CI, no head given) also includes the **uncommitted working tree** (`git diff <merge-base>` plus untracked files outside `.gitignore`), and when the base is missing or the clone is shallow it prints a warning and skips (exit 0) instead of failing `check:all`. In CI those cases still fail.

**Hardening of the gate, and what it does not cover.** On `pull_request` the checkout is the PR's merge ref, so everything repo-controlled is the PR's. The `docs-required` job therefore does not use npm (`npm run` would put the PR's `node_modules/.bin` first on `PATH` and honour the PR's `.npmrc`). After `setup-node` it resolves absolute `node` and `git` paths, extracts the base branch's copy of the script (`git show origin/<base>:scripts/check-docs-required.mjs` into `$RUNNER_TEMP/cdr.mjs`; on a push, the checked-out copy), and runs it with `NODE_OPTIONS` unset and `DOCS_REQUIRED_GIT_BIN` set. The script imports only `node:` built-ins and reads the PR's diff through git, so no repo file is loaded by the guard (it is not `pull_request_target`). `tests/scripts/check-docs-required.test.ts` pins this shape; `check:docs-required` is allowlisted in `ci-guard-coverage` for that reason. Because a PR touching the gate would otherwise go unnoticed, it must add `Gate change: <what changed and why it does not weaken the gate>` to its new changelog.d fragment. That marker is acknowledgement only: it makes the change visible in review and enforces nothing.

**Known open hole.** The workflow YAML itself still comes from the PR on `pull_request`, so a PR can edit `static-guards.yml` to skip the guard. `.github/CODEOWNERS` names the workflows and `scripts/check-*.mjs`, but the only code owner is the account that opens the PRs, so it cannot become a binding second review. The hole stays open until a second reviewer identity or a ruleset-required workflow (run from the base branch) exists.

**Tests whose subject is Markdown.** The Production Readiness classifier skips `npm run validate` (and so `test:unit`) for a diff that touches only Markdown, `docs/*` or `.gitignore`. A unit test that reads `docs/`, `help-docs/` or a `*.md` file and asserts on it would therefore never run for the one kind of diff that can break it. `scripts/docs-subject-tests.mjs` finds those tests by scanning `tests/` (anything but `tests/concurrency/` that reads a Markdown or docs path), and the ungated `docs-subject-tests` job in `.github/workflows/static-guards.yml` runs them (`node scripts/docs-subject-tests.mjs --run`; `node scripts/docs-subject-tests.mjs` alone lists them). A new docs-asserting test is covered without a list to edit. They are also still part of `test:unit`. `tests/scripts/docs-subject-tests.test.ts` pins the detector and the job.

`Docs: none — revert of #<n>` is accepted only when a commit in the change has a body line `This reverts commit <sha>` whose sha resolves to a commit that is an ancestor of the base (`git cat-file -e` and `git merge-base --is-ancestor`); `git revert` and GitHub's Revert button write that line. A `Revert` subject or title alone is not evidence. On a push the range starts at the event's `before` SHA (all examined commits, not only the tip); an all-zero `before` falls back to `HEAD^`.

Behaviour-bearing paths:

- `app/**`, `lib/**`, `components/**`
- `prisma/schema.prisma`, `prisma/migrations/**`
- `scripts/**` (the operator CLIs, install/update/deploy and one-off scripts that ship), except the tooling listed below
- `deploy/**`
- `proxy.ts`, `next.config.ts`, `instrumentation.ts`, `instrumentation-client.ts`, `sentry.*.config.ts`, `prisma.config.ts`
- `prisma/seed.ts` and `Dockerfile`

Excluded from those (nothing else is): test files (`*.test.*`, `*.spec.*`, `__tests__/`, `__mocks__/`, `deploy/tests/`), type-only declarations (`*.d.ts`), a `README.md` or a page under a `docs/` directory next to code (other Markdown under a behaviour path counts as behaviour, since it may be read at run time), `lib/releases.ts` (release notes data only, written by the release cut; the notification code that reads it is `lib/release-notifications.ts`, which counts as behaviour), and repo tooling under `scripts/`: the CI-only guards listed in `CI_ONLY_GUARDS` in `scripts/check-docs-required.mjs` (each backs a `check:*` script that a workflow runs, and no shipped shell script references it), guard declaration tables (`scripts/*-declarations.ts|mjs`), guard data files (`decimal-boundary-targets.json`, `documented-env-var-allowlist.json`, `archive-sealed-manifest.tsv`), e2e fixtures (`scripts/*-e2e-fixture.ts`), `validate-local.sh`, `validate-db.sh` and `e2e-select.mjs`. Every other `scripts/check-*` file is behaviour, because it ships: `check-db-writers.mjs`, `check-app-db-object-access.mjs`, `check-prisma-drift.mjs` and `check-wms-push-state-enum.mjs` run on hosts from `deploy.sh`, `update.sh` or `install.sh`, `check-so.ts` and `check-bom-recipe-consistency.ts` are operator CLIs, and a new `check-*` script is behaviour until it is added to the list. `tests/scripts/check-docs-required.test.ts` derives the CI-only list from `package.json`, the workflows and the shipped shell scripts (`scripts/{deploy,update,install}.sh`, `deploy/**`), and fails if it drifts or if any excluded `scripts/` file is referenced by a shipped shell script. Paths outside the list (`tests/`, `e2e/`, `.github/`, `package.json`, `types/`, `public/`) never need docs, so a dependency bump passes.

Documentation paths: `docs/**`, `help-docs/**`, `README.md`, `deploy/README.md` and `.env.example`. Plans and notes do not count: `docs/scratch/`, `docs/todo/`, `docs/completed/` and `docs/archive/`. `CLAUDE.md`, `AGENTS.md` and `CHANGELOG.md` do not count either.

**Opt-out.** If a change truly needs no documentation (an internal refactor, a pure bug fix that restores documented behaviour), add one line to the PR's `changelog.d` fragment:

```markdown
Docs: none — internal refactor of the FIFO consumer, no behaviour or UI change
```

The separator may be an em dash, an en dash, `-`, `--` or `:`, and the line may be a list item. `Docs: none` must be followed by a separator or the end of the line to be a marker, so prose such as "Docs: none of the help pages changed" is not read as one. The reason must be at least 20 characters and three words, not a placeholder (`n/a`, `none`, `tbd`, `<reason>`) and not a run of one repeated character (`xxxxx`, `.....`). Only a `changelog.d/*.md` fragment the PR **adds** counts (a line added to an older fragment does not), so a marker cannot be slipped into an old fragment. A renamed or copied fragment also shows as a new file, so its marker counts; the reviewer then sees the whole file, marker included, as added in the diff. A malformed marker (`Docs: none` with no reason) fails the check even when docs did change. **Reverts:** a revert needs a marker like any other change (a commit subject proves nothing): `Docs: none — revert of #1234` is accepted whatever its length. The check prints every reason it accepted, the reviewer sees the line in the diff, and the release cut carries it into `CHANGELOG.md`, so each opt-out stays auditable. The opt-out is in the fragment rather than the PR body because it then travels with the commit, is reviewed in the diff, and the check gives the same answer locally and in CI.

## Test Commands

Unit and security tests run through Node's test runner with `tsx`:

```bash
npm run test:unit
```

Focused tests can also be run directly:

```bash
npx tsx --test tests/<relevant-file>.test.ts
```

**No test may reach the network (o3d-bhvu).** `test:unit`, `test:concurrency` and `test:db` all load
`tests/no-outbound-network.cjs` with `--import`. A test that drives a connector must mock
`@/lib/security/connector-fetch` (or the connector's API functions) rather than rely on the trap, which is
the backstop against a missing stub hitting a LIVE API such as Mintsoft. A focused run started with plain
`npx tsx --test` does NOT load the trap; add `--import ./tests/no-outbound-network.cjs` to get it.

The trap is a per-process patch, so what it covers is worth stating exactly rather than as "no test may
reach the network" (round 3, review M-a — a worker thread, a spawned `node` and a spawned `curl` all
reached a listener on this machine's own routable address while that sentence was in this file):

| | |
| --- | --- |
| **this process** | `net.Socket.prototype.connect` is wrapped, which is where every TCP/TLS client in Node ends up — `http`/`https` (so `connectorFetch`), `fetch` (undici), `tls`, `http2`, WebSocket, database drivers. A non-loopback IP literal is refused with `OutboundNetworkBlockedError` before anything is sent; a NAME — including `localhost` and `*.localhost` — is resolved first, through the caller's own `lookup` where it has one so `connectorFetch`'s SSRF refusals still surface as themselves, and refused if it resolves to a non-loopback address. Loopback and unix sockets (the local Postgres, a test's own `http.createServer`) are allowed, and so is the declared database endpoint — see the exemption row below. |
| **a Node child process** | covered. `--require <the trap>` is appended to `process.env.NODE_OPTIONS`, and `node:child_process` is wrapped so a child launched with a replacement environment (`{ PATH: … }`) or with `NODE_OPTIONS` cleared gets it back at the spawn boundary. |
| **a worker thread** | covered, by `--require` in the worker's `execArgv`. A worker is a fresh realm with its own `net`; `--import` and `NODE_OPTIONS` install nothing there (measured on Node 22.23). This is why the trap is CommonJS: `--require` cannot load ESM before Node 22.12, and a `.ts` trap would need `tsx` resolvable in every child. |
| **NOT covered: a worker started from a true-ESM module that destructures the constructor** | a `.mjs` doing `import { Worker } from 'node:worker_threads'` under `tsx`. A builtin's ESM facade snapshots its named exports when first imported, and `tsx` imports `node:worker_threads` for its own hook thread before any `--import` preload — so that snapshot is the unguarded constructor. Every test here is TypeScript transpiled to CommonJS, so the suite reads the patched module property (the worker test asserts that by marker), and `node:child_process` has no facade yet when the trap loads, so its named imports ARE patched (both measured). A `.mjs` that wants a guarded worker passes `execArgv: ['--require', './tests/no-outbound-network.cjs']` itself. |
| **a child that is a known network client** | `curl`, `wget`, `nc`, `telnet`, `ssh`, `rsync` and similar, and `git fetch`/`pull`/`push`/`clone`/`ls-remote`, are refused at the spawn boundary — nothing can be installed inside a binary that is not Node. |
| **NOT covered: any other non-Node child** | `psql -h <remote>`, `bash -c 'exec 3<>/dev/tcp/…'`, or a binary the denylist does not name. This is the honest residual. |
| **NOT covered: an environment rebuilt outside `node:child_process`** | a shell that unsets `NODE_OPTIONS` and then execs Node. `tests/no-outbound-network.test.ts` does exactly that as its negative control, so the "the listener saw nothing" assertions in that file are known not to be vacuous. |
| **The ONE exemption: the DECLARED database endpoint** | The suite is *configured* with a database, and in CI that database is a service container on a Docker **bridge** address, not loopback — each `db-backed-regressions-part` job re-points `DATABASE_URL` at it and each `concurrency-regressions-part` job re-points `DATABASE_SESSION_LOCK_URL` at it. The trap parses the postgres URLs the environment declares (`DATABASE_URL`, `DIRECT_URL`, `SHADOW_DATABASE_URL`, `DEPLOY_ADMIN_DATABASE_URL`, `DATABASE_SESSION_LOCK_URL`, `UNIX_SOCKET_DATABASE_URL`) **once, at load**, and permits exactly the `(host, port)` pairs they name. Nothing else: a different port on the same declared host is refused, and an **absent** URL permits **nothing** — "no `DATABASE_URL`" can never become "allow everything". It is not a heuristic (`port === 5432`) and not a hardcoded bridge range; change the configured host and the permitted host moves with it, which `tests/no-outbound-network.test.ts` asserts by doing exactly that. Round 9 wired the trap into the two DB tiers without this and turned two CI jobs red (o3d-bhvu round 10). |
| **NOT covered: UDP and raw `dgram`** | DNS lookups still resolve — a lookup sends a name, not our data. |
| **Why it is `.cjs`, and why it carries an `eslint-disable`** | `--require` is the only thing that installs anything in a worker thread, it cannot load ESM on the Node versions `package.json` allows, and a `.ts` trap would need `tsx` resolvable in every child — so the file is CommonJS and uses `require`. It is the only `.cjs` file in the repository, so rather than exempting `**/*.cjs` in `eslint.config.mjs` it carries a file-scoped `eslint-disable @typescript-eslint/no-require-imports` with the reason. Without it `npm run lint` — and therefore `npm run validate` and CI's `validate` job — is RED on five errors (o3d-bhvu round 10; it had been red since the trap was added, because rounds 2-9 ran `check:all` and `build` but never `validate`). |
| **Known wart** | a refused IP literal is destroyed on the next tick rather than synchronously (throwing would break every caller that handles `'error'`), so `http2.connect()` emits one spurious `'connect'` on the session before the error. Nothing is sent. |

### Database-backed tiers

Two tiers want a real, migrated PostgreSQL. These are the invocations that run them, and **neither one
provides the database**: they set gate variables and start the test runner, without creating, migrating
or stamping anything. Before running either, make a scratch database, migrate it, stamp and declare it,
and point `DATABASE_URL` at it: the commands are further down, after "Point `DATABASE_URL` at a scratch
database you created for the run". Against a missing or unmigrated database the tier fails, and that
says nothing about the code.

```bash
npm run test:concurrency   # scripts/run-db-tier.mjs concurrency: RUN_DB_CONCURRENCY_TESTS=1 + skip census -> tests/concurrency/**
npm run test:db            # scripts/run-db-tier.mjs: tests/db/** + the skip census (RUN_/REQUIRE_DB_RETENTION_TESTS=1)
```

`tests/db/outbound-shadow-retention.test.ts` refuses to run (it throws on load of its first test) unless the connected database carries the disposable stamp for its own name and is declared (the concurrency tier's two facts; not its empty-database probe, because the other files of this tier have already written rows): `npm run db:stamp-scratch -- <name>` after migrating, then `IMS_CONCURRENCY_SCRATCH_DB=<name> npm run test:db`. It runs the whole-table shadow compaction (which clears the live-since stamp of every destination that is not live under the test environment) and seeds every writer confirmation, neither of which can be scoped to its probe rows. The files that call `clearOrphanedXeroJobs` (below), and its own test, refuse an unstamped or undeclared database the same way. CI stamps `ims_ci` for the job.

`npm run test:db` also runs ONE FILE AT A TIME (`--test-concurrency=1`). The files in `tests/db/` share
one database and several mutate rows no file owns (the `settings` plugin and account-mapping rows, tax rates,
the xero token row) inside transactions that roll back at the end. Run in parallel they take those row locks
in different orders and fail each other with `40P01 deadlock detected`, with a fingerprint test seeing another
file's write, and with the reset tests' `pg_terminate_backend` signalling a connection a neighbour was using.
Measured on a scratch cluster over the 15 settings-writing files at concurrency 15: 12 failures in 5 runs;
serial, none. `tests/db-tier-serial.test.ts` pins the flag.

**CI runs both tiers in parts: `tests/db/` in three, `tests/concurrency/` in five.** `DB_TIER_SHARD=k/n`
(1 <= k <= n) makes `scripts/run-db-tier.mjs` run only part `k` of `n` of the tier it was started for; unset
runs the whole tier. A malformed value, or a part with no files, exits 1 before anything runs. Within a part the
files still run one at a time. To run one part locally, on a scratch database prepared as described below:

```bash
DB_TIER_SHARD=2/3 npm run test:db
DB_TIER_SHARD=2/5 npm run test:concurrency   # with IMS_CONCURRENCY_SCRATCH_DB, as for the whole tier
```

The split (`shardFiles` in `scripts/db-tier-census.mjs`) puts each file in exactly one part. The slow files
listed with their measured seconds in `SLOW_FILE_SECONDS` are dealt heaviest first into the part with the
fewest listed seconds. Every other file goes to the part given by the sha1 of its repository-relative path,
modulo n. Editing, adding or removing an unlisted file therefore moves no other file, a new file needs no
entry, and a stale entry costs only balance. The parts are only roughly equal; changing the list or the
number of parts moves files between parts.

Files of one part share a database, so a test must not depend on what another file left behind. The files
that drain the Xero queue and then look for their own job call `clearOrphanedXeroJobs`
(`tests/helpers/xero-orphan-jobs.ts`) before their first write: it deletes the still-claimable
`xero/accounting.post` jobs whose sync row is gone, which would otherwise fill the bounded drain. The same
rule holds for `tests/concurrency/`: each file must stand on its own, on a freshly migrated database.

A third, **opt-in and explicitly invoked** file lives outside every glob: `tests/manual/`. Nothing
collects it, so it can drive real server actions against a real database without making `test:unit`
need one.

```bash
# o3d-zjsb5.9 — proves a migrated BOM recipe is USABLE, not merely present: both representations
# written by one import, the drift check going red and green again, the refusals (unknown component,
# cycle, row cap), and a production order completed against the migrated Bom.
BOM_VERIFY_SCRATCH_DB=<your scratch db> npx tsx --test --experimental-test-module-mocks \
  tests/manual/bom-recipe-import-e2e.ts
```

It refuses to start unless the connected database is named in `BOM_VERIFY_SCRATCH_DB`, carries the
`db:stamp-scratch` disposability comment for that name, and is not `onetwo3d_ims_dev` — all three
checked on a read-only query before anything writes.

`npm run check:bom-recipes` is the read-only half of the same thing, runnable against any database:
it reports every disagreement between `product_components` and `bom_items` and exits non-zero when
it finds one. It is deliberately NOT in `check:all`, which must run with no database at all.

Readers of the recipe tables are classified in `tests/products/claimed-bom-reader-census.test.ts`.
A planning reader (replenishment demand, reorder build orders, the component shortage report) reads only
the CLAIMED recipe, through `lib/products/claimed-bom.ts`; a history reader (production variance) reads
the `componentSnapshot` frozen on the order; the few readers that deliberately see every row (cycle
checks, drift, export, repair) are listed there with the reason. A new file that reads `boms` or
`bom_items` fails that test until it is classified.

`npm run repair:duplicate-bom` is the WRITE half, and the only supported way to clear a duplicate
active recipe. IMS refuses to write a product's recipe while a second *active* `Bom` holds recipe
lines for the same product, because a second active recipe is ambiguous (planning itself now counts only the claimed recipe, but
the drift check and the cycle walk still see both) — so
without this the refusal blocks that product's import, component edit and build orders with no
in-application remedy, which is what round 9 of PR #714 caught.

```bash
npm run repair:duplicate-bom -- --list                # what is duplicated, and the id to pass
npm run repair:duplicate-bom -- --bom <id> --dry-run  # what would happen; writes nothing
npm run repair:duplicate-bom -- --bom <id> --expect-db <name>   # deactivate it; LINES ARE KEPT
```

**A write must confirm the target database.** Pass `--expect-db <name>`, or run it on a TTY and type the
name when prompted. With neither — non-interactive and no flag — it refuses with **exit 3** and writes
nothing, rather than reading consent into the absence of a human. `--list` and `--dry-run` need no
confirmation because they write nothing.

**Naming the database is mandatory, and name/host/port cannot establish which server you are on.**

* `--expect-db` is **required** for any non-interactive write. Its absence is a usage error (**exit 1**),
  raised before anything connects. Pinning only `--expect-host` or `--expect-port` never says *which*
  database was meant, and the in-transaction check compares the server against its own preflight reading,
  so it cannot catch an initially wrong target.
* A write then requires **either** `--expect-system-id` **or** `--accept-name-only`. Nothing else
  satisfies it.

The reason is that **name, host and port are all clone-invariant**: a restored copy reached at the same
address, with the same name, on the same port has identical values for all three. So none of them
distinguishes the clone, and *more* of them is not *stronger* — two clone-invariant pins establish exactly
what one does. `system_identifier` is the only field in the composite that differs for a logical restore,
and therefore the only one whose presence changes what has been established.

**Do not "improve" this by accepting host + port as sufficient.** That was the bypass: adding
`--expect-host` with a value copied off the printed banner discharged the acknowledgement and wrote
`acceptedNameOnly: false` into the audit row, so the record asserted no acknowledgement was needed at a
moment when nothing had identified the target.

The audit row records `identityRoute` (`system-identifier`, `name-only-acknowledged` or `typed-at-tty`)
alongside the pinned field names, so what was actually established is recoverable afterwards.

**A pin that cannot be verified is refused, not skipped.** If you pass `--expect-system-id` and the field
comes back `unavailable`, the command refuses (**exit 3**) rather than accepting the pin and quietly not
checking it. The lenient "an unavailable identifier is not a mismatch" rule applies ONLY to the unpinned
path, where the expected value is merely what the preflight observed; an operator who pins the strongest
field and is told nothing when it goes unchecked is worse off than one who never pinned it.

That is not belt-and-braces over the banner: a **clone of the database holds the same BOM ids**, so the id
you pass cannot tell two servers apart, and a `--dry-run` in one shell constrains nothing about where a
later write lands. The expectation is therefore **checked again inside the mutation transaction** — a check
made before the transaction can be defeated by anything that changes which server the connection reaches in
between, and a mismatch there aborts the transaction so the write is discarded.

**What identity is actually compared, and what it cannot prove.** `--expect-db` asserts the database
**name**, and a restored copy *keeps its name* — so on its own it proves "this database is called X", not
"this is the server I meant". The composite Postgres can actually supply is compared instead:
`current_database()`, `inet_server_addr()`, `inet_server_port()` and
`pg_control_system().system_identifier`. Pin the stronger parts when you can:

```bash
npm run repair:duplicate-bom -- --bom <id> --expect-db <name> --expect-system-id <n>
```

The residual limits, stated rather than implied:

* a **logical** restore (`pg_dump` into a fresh `initdb`) gets a new `system_identifier`, so it **is**
  distinguished — this is the common "someone restored a copy of production" case;
* a **physical** clone (`pg_basebackup`, a streaming replica, a snapshot restore) **copies** the
  `system_identifier`. Same name, same identifier: only host and port distinguish it, and behind a proxy on
  the same address and port, **nothing here distinguishes it**;
* A role **denied `EXECUTE`** on `pg_control_system()` can still use the command. Two things make that
  work, and they are belt and braces: availability is settled **before** the mutation transaction opens, so
  the optional query never runs inside one; and the query is wrapped in a **savepoint**, so even a mid-run
  revocation degrades instead of poisoning. Catching the JavaScript error is not enough on its own —
  PostgreSQL aborts the whole transaction on any error, so a bare `try`/`catch` leaves state `25P02` and
  every later statement fails with "current transaction is aborted". `tests/concurrency` covers this with a
  real role whose `EXECUTE` is revoked, not a stub.
* `pg_control_system()` **is readable by an ordinary role** on PostgreSQL 17 — verified with a plain
  `CREATE ROLE ... LOGIN` holding no grants — so the identifier is normally available and the composite is
  normally at full strength. The `unavailable` path is **defensive and the exception**, not the expected
  case: `EXECUTE` can be revoked, and a managed provider may restrict these functions. Where that happens
  the field reads `unavailable`, the composite degrades to name plus address, and the banner says so. An
  `unavailable` identifier is never treated as a mismatch — absence of evidence is not evidence.

**Every argument is validated before anything connects.** An unknown flag, a flag missing its value, a
repeated flag, `--flag=value`, or conflicting modes is a usage error (**exit 1**) raised before the database
module is imported. That is load-bearing rather than tidiness: exempting `--dry-run` from confirmation is
only safe if `--dry-run` cannot be misspelled into a write, and under a lenient parser `--dryrun` was
silently dropped and the run wrote.

It **deactivates, never deletes** — `manufacturing-analytics.ts` values completed production orders
through `order.bom.items`, so deleting would rewrite history. It **refuses (exit 2)** when the BOM is
a product's claimed recipe, or is the last active recipe of another BOM-typed product, because
deactivating in either case makes that product silently unplannable. It takes the component-graph
lock, logs itself to `activity_logs` (including which database it ran against), and is safe to re-run.

Before it writes anything it prints the target database from the **server's own** `current_database()`,
with host, port, user, and whether the database carries the `db:stamp-scratch` disposability comment:

```
TARGET DATABASE: onetwo3d_ims_dev  (host 127.0.0.1/32:5432, user ims)
  This database is NOT stamped disposable. Treat it as REAL DATA.
```

It reports the server's answer rather than echoing `DATABASE_URL`, because the URL is the part that can
lie — a socket-form URL that loses its `?host=` silently retargets the shared cluster. It does not refuse
an unstamped database (repairing real data is the point); it is loud so an operator who sees the wrong
name can stop before the write.

**Point `DATABASE_URL` at a scratch database you created for the run, never at a shared one.** The
concurrency tier seeds fixture rows — and several of its files install DDL or disable triggers — into
whatever database the URL reaches. So EVERY file in the tier refuses to start (o3d-yvn8), before it is
even loaded, unless `tests/concurrency/scratch-database-guard.ts` gets a set of FACTS
from the server that together make an accidental run against a real database hard. None of them is
proof the database is disposable (see "WHAT A MARKER PROVES" below). All of these must hold:

* the database is STAMPED FOR ITS OWN NAME — a database comment applied by `npm run db:stamp-scratch`
  that contains the database's name, so a rename or a `pg_dump -C` restore under another name
  invalidates it (and renaming it BACK makes it valid again). The comment lives outside every schema,
  so it is not schema drift, and it survives `prisma migrate deploy`; AND
* the run DECLARES it — `IMS_CONCURRENCY_SCRATCH_DB` names the connected database exactly; AND
* the server says it is not a replica (`pg_is_in_recovery()`), not a template, and not the target of a
  logical-replication subscription it can see (an unreadable `pg_subscription` does not refuse here;
  the stamper, which issues the capability, does refuse on it); AND
* it has not been set up as an installed application — no row in any table named `users`,
  `organisations` or `currencies`, in any schema; AND
* it has no foreign tables at all (partitions included) — they are listed before any table is probed,
  because probing a local parent would read a foreign child or partition on another server; AND
* no table it probes has a row-level-security policy that applies to the connecting role — the check
  connects with `row_security=off`, so the server refuses such a probe instead of evaluating the policy
  (a policy is arbitrary code, and `USING (false)` would otherwise HIDE a `users` row). A superuser, or
  a role with BYPASSRLS, sees every row and never evaluates a policy, so it is not exposed to THAT — but
  it IS the worst case for the next bullet; AND
* every operator, cast and function in the check's SQL resolves in `pg_catalog` and nowhere else — the
  connections pin `search_path=pg_catalog` (which outranks `ALTER DATABASE/ROLE … SET search_path`) and
  the check asserts the pin before its first statement, and every operator/cast is written
  `OPERATOR(pg_catalog.=)` / `::pg_catalog.text` besides. Without this a database owner can plant a
  `=`/`!~` operator that the check would resolve to their own function (CVE-2018-1058); a SUPERUSER
  stamper is the worst case, because such a function runs with its privileges (e.g. `COPY … TO
  PROGRAM`). This is why the stamper should be run as the database's owning non-superuser role; AND
* the name is not obviously real — `onetwoinventory`, `onetwo3d…`, `postgres…`/`template…`/`pg_…`, or
  anything containing `prod`/`live`, are refused however they are stamped and declared.

**THE SAME STAMP GATES THE ONE PRODUCTION SWEEP THIS TIER DRIVES (o3d-1q28).** Some lanes have to run
a real production function that is a SWEEP over the globally oldest rows rather than over the caller's
fixtures, and `purgeExpiredActivityLogs` (`lib/activity-log-cleanup.ts`) takes no client and no
predicate at all: it is an unbounded oldest-first `DELETE FROM activity_logs` loop. Two things stop it
reaching a real database:

* `tests/concurrency/withheld-marker-durability.concurrent.test.ts` PROVISIONS ITS OWN DATABASE
  (`tests/helpers/throwaway-database.ts`), stamps it, points `DATABASE_URL` at it before `@/lib/db` is
  first imported, and drops it in a `finally` — so the sweep's "globally oldest rows" are the lane's own
  fixtures and nothing else; AND
* the sweep itself REFUSES, naming the database, when `RUN_DB_CONCURRENCY_TESTS=1` and the database it
  reached does not carry the stamp. Pointing a lane at its own database is configuration, and
  configuration being wrong was the whole defect. With the tier flag unset the check is one
  `process.env` comparison and no round trip, so a production retention cron is unaffected — a real
  database is never stamped, and a sweep that refused to run against production would be a worse
  defect than the one this closes.

The stamp text has ONE definition, `lib/disposable-database-marker.ts`, which the tier guard above and
the sweep both read.

**WHAT A MARKER PROVES, AND NOTHING MORE:** a marker is evidence that someone who owns the database
deliberately wrote this exact sentence naming this exact database — not that the stamper ran, and not
that the database was empty. The guard compares one string, the text is a constant in this repository,
and one `COMMENT ON DATABASE` statement written by hand is indistinguishable from the stamper's. The
stamper's checks below make an ACCIDENTAL stamp hard; they are not properties the guard can verify
afterwards. Writing the marker by hand and exporting the declaration is TWO deliberate acts and skips
the stamper's data check entirely; the guard's own checks above still apply to that database.

**A NAME IS NOT EVIDENCE, and neither is ownership.** This product's tenant databases are `ims_<slug>`
(`scripts/provision-ims-tenant.sh`) and its canonical database is `onetwoinventory` (`.env.example`),
so no naming convention separates a live database from a scratch one — and `provision-ims-tenant.sh`
hands each tenant database to the role in its own `DATABASE_URL`, so "only the owner can stamp it"
excludes nobody who can read a `.env`. What the stamp costs instead is that `npm run db:stamp-scratch`
**must be given the database name as an argument**, which must equal `current_database()`, and it
**refuses a database that holds application data** — rows in any table (or materialized view) other
than those a fresh `prisma migrate deploy` writes, and only in the application's own schema
(`<schema>._prisma_migrations`, `.migration_verification_passes`, `.settings`, `.shopping_status_mappings`, `.supplier_return_reasons`) — or that
has foreign tables at all, or a table whose row-level-security policy applies to the stamper's role, or
a session whose `search_path` is not pinned. A wrong `DATABASE_URL` supplies none of that. Both of its
connections pin `row_security=off` and `search_path=pg_catalog` and assert both before any statement,
and the writer re-reads the identity AND re-runs the data check inside a savepoint made read-only, so
NO catalog read runs read-write and the only read-write statements are `BEGIN`/`SAVEPOINT`/`SET
LOCAL`/`ROLLBACK`/`RELEASE` and the `COMMENT` (o3d-zzgp r10, r11).

**WHAT CI EXECUTES, AND WHAT IT DOES NOT** (o3d-zzgp r11, corrected in the follow-up). CI's
`concurrency-regressions-part` jobs connect as `postgres`, a superuser. In
`tests/concurrency/stamp-scratch-database.test.ts`:

* the two **row-level-security** cases SKIP there, and say why: a superuser (or a BYPASSRLS role) never
  evaluates a policy, so there is nothing to show. They run under a developer's ordinary role.
* the **search-path** cases — (a) a planted `!~` that would hide rows from the data check, (c) a
  planted `=` that would write on the stamper's writer, (d) a planted `=` that would hide a `users`
  row from the guard, and the case that shows the `search_path` pin holding ON ITS OWN against an
  unqualified statement — do NOT skip: the planting role is the connecting role, so they run in CI as
  `postgres` and locally as the developer's role.
* no automated case covers the superuser-only CONSEQUENCE of that vector — a planted operator running
  `COPY … TO PROGRAM` as the server's OS user. It was demonstrated by hand during review and is not
  automated, because demonstrating it means executing a program on the database host.

Indirect coverage that needs no database: `assertProbeSessionSafe` fails closed for any role whenever
`row_security` is not off or `search_path` is not `pg_catalog`; unit tests pin the option string, that
the assertion is the first statement each read path sends, the stamper's statement order (every
catalog read on its writing connection happens inside the read-only savepoint), and that every
operator, function, cast and relation in the SQL these modules send is `pg_catalog`-qualified.

```bash
createdb -O "$PGUSER" ims_scratch_$(date +%s)          # any name that is not refused above
export DATABASE_URL=postgresql://…@localhost:5432/ims_scratch_<suffix>
npx prisma migrate deploy
npm run db:stamp-scratch -- ims_scratch_<suffix>        # names the database; refuses one holding data
export IMS_CONCURRENCY_SCRATCH_DB=ims_scratch_<suffix>  # declare it, by exact name
npm run test:concurrency
npm run db:unstamp-scratch -- ims_scratch_<suffix>      # if you keep the database around
dropdb ims_scratch_<suffix>
```

**Cleanup of what a test starts, and the tsx compile cache.** A test that starts a throwaway Postgres cluster (`startCluster` in `tests/scripts/real-postgres-cluster.ts`, `startScratch` in `tests/first-load/apply-scratch.ts`) must stop it in `after()` / `finally`. As a backstop the cluster helper registers every running cluster: on process exit, and on SIGTERM / SIGINT / SIGHUP (the temp-dir sentinel runs the exit sequence on a signal, which Node otherwise skips), it stops survivors with `pg_ctl stop -m fast`, and the sentinel then removes their temp root. A cluster or a temp root still present at exit fails the run (`cluster leak` / `temp-dir leak`), so a missing explicit cleanup is visible. SIGKILL (the OOM killer's signal) cannot run any handler, so every cluster started in a test process also gets a tiny detached `sh` watchdog in its own session: once a second it checks that the runner that started the cluster is still the same process (pid and start time) and that the cluster's own `postmaster.pid` still exists; when the runner is gone and the cluster is not, it runs `pg_ctl -m fast stop` on that one data directory and removes `<root>/<name>` (data, socket, log). It names only the data directory the helper created, so another run's live cluster and any Postgres the tests did not start are never touched; a normal stop makes the watchdog exit within a second. A SIGKILLed run still leaves its `ims-unit-*` private directory and the empty scratch root it created, which are the sentinel's to remove and are not reclaimed. `tests/scripts/cluster-cleanup.test.ts` proves all of it against real children, including a SIGKILLed one. **Pruning the tsx compile cache:** tsx writes its transpile cache to `tsx-cache-<uid>` under `TMPDIR` (on the build host `/scratch/ram/tmp/tsx-cache-999`; tsx before 4.23 used `tsx-<uid>`, which a clone on the old version still fills) and does not keep it small; it reached 3.3 GB. The sentinel deliberately ignores it as toolchain output. When the scratch disk is above about 70%, delete those directories while no test run is in progress (`rm -rf "$TMPDIR/tsx-cache-$(id -u)" "$TMPDIR/tsx-$(id -u)"`); it is rebuilt on the next run at the cost of a slower first start.

**Scratch clusters and temp trees (`IMS_SCRATCH_ROOT`, then `TMPDIR`; never `/var/tmp`).** Tests, rehearsal tests and gate
scripts that start a throwaway Postgres cluster or need a trusted report directory create it under `scratchRoot()`
(`tests/helpers/scratch-root.ts`): the first of `IMS_SCRATCH_ROOT`, the `TMPDIR` the process started with (the unit-tier
temp-dir sentinel swaps `TMPDIR` for a private directory, so it records the original in `IMS_TEST_ORIGINAL_TMPDIR`), then
`os.tmpdir()` that names an existing writable directory. `/var/tmp` is on the SSD and is no longer a fallback: throwaway
clusters there wrote about 84 GB a day. On the build host `TMPDIR` and `IMS_SCRATCH_ROOT` are `/scratch/ram/tmp` (ext4 on
zram). The directory must be root-owned with the sticky bit (`1777`, as `/tmp` is): the report-directory trust checks
refuse an ancestor that another account could modify unless it is a root-owned sticky directory. **Keep the path short
(at most 48 bytes):** a Postgres unix-socket path is limited to about 107 bytes and the cluster lives below the root, so
`scratchRoot()` refuses a longer root with a message that names the fix (set `IMS_SCRATCH_ROOT` to a short directory) instead
of failing inside Postgres. The rehearsal tests (`tests/scripts/rehearse-*.test.ts`) use `scratchRoot()` too and pass it
as `parentDir` explicitly. A real rehearsal refuses a RAM-backed (`tmpfs`/`ramfs`) parent and has no waiver, so on a genuinely
tmpfs scratch root those tests cannot run; a disk-backed RAM disk (for example ext4 on zram) is accepted. Every test must
remove what it creates (the temp-dir sentinel fails a unit process that leaves its private `TMPDIR` non-empty).
`tests/helpers/no-var-tmp-scratch.test.ts` fails when a `/var/tmp` literal appears in test-reachable scratch code.

**Where `/var/tmp` is kept, on purpose.** Only real operator runs on a server, whose reports must survive a reboot, and
which tests never reach without an explicit directory: the `--root` (cluster parent) default of `first-load:apply --rehearse`
(`lib/first-load/apply/cli.ts`, `DEFAULT_ROOT`) and of `rehearse:first-install` / `rehearse:woo-import`; the report-directory
defaults `/var/tmp/ims-rehearsal-reports`, `/var/tmp/ims-first-load-apply-reports`,
`/var/tmp/ims-reconciliation-pack-reports` (overridden by `RECONCILIATION_PACK_REPORT_DIR`, which the container image points at its state volume) and `/var/tmp/ims-readiness-gate-reports`; and the gate's lock file
`/var/tmp/ims-gate-heavy.lock`. These are documented operator defaults (docs/installation.md, docs/first-load-apply.md);
override them with `--root` / `--report-dir` when you do not want a run on the SSD.

RESIDUALS, so nobody has to discover them:

* **the data check runs when the stamp is ISSUED, not every time it is used.** A database stamped while
  empty keeps the capability however full it later becomes, unless it acquires the marks of an
  installed application (rows in `users`, `organisations` or `currencies`), which the guard does
  check. It does not check more, because one run of this tier itself fills 23 tables (products, warehouses,
  stock, ASNs — measured), so rows there are not evidence of anything. For a stamped database that has
  merely gained such rows no data check refuses it; what remains is the declaration and the name and
  server-state rules.
* **a database with no rows outside the three seeded tables looks fresh.** That population is narrower
  than it sounds: an `install.sh`-provisioned tenant is NOT in it, because `prisma/seed.ts` writes
  organisations, warehouses, currencies and tax rates and the bootstrap writes a user — it is only
  databases that were migrated and never seeded or bootstrapped.

`npm run validate:db` runs this tier only when `IMS_CONCURRENCY_SCRATCH_DB` is set, and prints a
SKIPPED notice otherwise; CI (`concurrency-regressions-part` in `.github/workflows/schema-guardrails.yml`)
stamps and declares its own per-run `ims_ci` service database, so the tier is gated on every pull request that
is not documentation-only (o3d-fuls0 replaced that workflow's `paths:` allowlist with
`paths-ignore: ["**/*.md"]`; it used to be gated on a hand-picked list of subjects that the tier had
outgrown).

**HOW EVERY FILE IS COVERED (o3d-yvn8).** Until this change 31 of the 35 files the tier then had had no guard and
seeded whatever `DATABASE_URL` reached — measured before the fix on an unstamped, undeclared database:
1,678 row writes and 142 passing tests. The barrier is now structural, in two pieces:

* `npm run test:concurrency` loads `tests/concurrency/scratch-database-preload.mts` with `--import`. In
  every test-file process it loads `.env.local`/`.env` exactly as the files do, runs the guard, and
  only then lets Node load the file — a refusal fails the process before the file exists.
* every file's FIRST import is `tests/concurrency/scratch-database-setup.ts`, which throws at import if
  the tier is on (`RUN_DB_CONCURRENCY_TESTS=1`) but the preload did not verify the database in that
  process. So `tsx --test tests/concurrency/<file>.test.ts` with the flag exported refuses too; to run
  one file, pass `--import ./tests/concurrency/scratch-database-preload.mts` yourself.

Measured after the fix on the same kind of database: 0 rows written, all 35 files refused, and a direct
single-file run refused at import. `tests/concurrency-scratch-database-census.test.ts` (a `test:unit`
test, no database) fails if a tier file does not import the setup first, if the npm script drops the
preload, or if either piece stops refusing. Why not a call inside each file: this project compiles to
CommonJS, where top-level `await` is rejected, and a `before()` hook is not a barrier — node:test ran a
file's own root `before` while the guard hook was still awaiting, and ran it even when the guard
refused (both measured). `email-outbox-claim-fence` additionally creates its own database through
`tests/helpers/throwaway-database.ts`; the configured one must still pass the guard first.

**The tier runs ONE FILE AT A TIME (`--test-concurrency=1`, o3d-ohrk3).** node:test otherwise runs
`availableParallelism() - 1` files at once, all against the one scratch database, and several files
write rows no file owns — the plugin-selection settings (`plugin_xero_enabled`, `xero_sync_enabled`)
above all. `pinned-ledger-fence` deliberately switches the accounting plugin off for the length of its
race while `enqueue-collision-transaction`, `duplicate-reversal-enqueue` and others switch it on or
enqueue against it, so two files overlapping made each the other's flaky failure (measured under 8 CPU
burners: that pair failed 3 of 20 runs at the default concurrency on the old test files, 3 of 30 on the
new ones, and 0 of 30 with `--test-concurrency=1`). The cost is wall-clock only: a machine with two CPUs
already gets a default of 1. Within a file the race tests do not sleep
for a lock holder either: they hold until the other side is OBSERVED parked (`pg_blocking_pids`) via
`tests/helpers/lock-wait-observer.ts`, and fail loudly if it never parks.

**Neither tier is absent from `npm run test:unit`, and only one of the two is gated end to end.**
`test:unit`'s glob is `tests/**/*.test.ts`, so it collects `tests/concurrency/**` and `tests/db/**`
along with everything else. What they then DO under it differs, and the difference is what you need
in order to read a green `test:unit` log correctly:

* `tests/concurrency/**` — the tests that need the database gate on `RUN_DB_CONCURRENCY_TESTS`, so under
  `test:unit` they report `# SKIP`. Only the few database-free tests in the tier (source and fixture
  checks) execute.
* `tests/db/**` — mixed, by what each file gates on. Many files gate tests (some the whole file) on
  `RUN_DB_RETENTION_TESTS`; some open a connection only when `DATABASE_URL` is set and skip just those
  tests; a few need neither and run in full.

File and test counts are deliberately not quoted here or in the workflow: nothing recomputes them, and
every file added to either tier moves them. To learn what one file does without a database, run it on its
own with `DATABASE_URL` and the `RUN_DB_*` variables unset and read its skip count.

What matters is that both tiers are COLLECTED by `test:unit`, so every one of those skips is reported as
`# SKIP` inside a run that still exits 0.

**What refuses a would-be skip.** Three mechanisms, none of which applies under `test:unit`:

* **The skip census** (`npm run test:db` and `npm run test:concurrency`): any skip in any file of the tier,
  other than the ones listed by name in `ALLOWED_SKIPS` in `scripts/db-tier-census.mjs`, fails the run.
* **A load failure**: some files gated on `RUN_DB_RETENTION_TESTS`, such as
  `shopping-webhook-retention-evidence`, throw while loading when `REQUIRE_DB_RETENTION_TESTS=1` is set
  without `RUN_DB_RETENTION_TESTS=1`. `test:db` sets both.
* **`IMS_REQUIRE_BUILD_ARTIFACT=1`** turns every skip in `startup-option-verdict-across-bundles` into a
  failure. `test:db` does not set it; `.github/workflows/production-readiness.yml` does, in the step that
  runs that file after `npm run build`.

About `startup-option-verdict-across-bundles`, which needs a build as well as a database:

* Some of its tests need `.next/BUILD_ID`, and the built-server one needs `DATABASE_URL` too, so a
  checkout that has not run `npm run build` skips them. A `.next` that is present but STALE is a third
  state: the build-reading tests then execute and can fail.
* With a build present, the built-server test also needs a `CRON_SECRET` of at least 32 characters,
  exported or in `.env` / `.env.local`: it boots with `NODE_ENV=production`, which refuses to start
  without one. This one is a **failure**, not a skip, and the message names it.

`RUN_DB_RETENTION_TESTS` was invented by one file in `tests/db/` and set by nothing for as long as it
existed, so that file skipped inside a green CI job (Codex r18, HIGH). `npm run test:db` above is the
invocation that now sets it, and the `db-backed-regressions-part` jobs below are what run that invocation.
**Nothing mechanical stops the NEXT gate doing the same thing** — see the NOT ENFORCED list below,
and o3d-dzsd.

**Read a skip honestly.** A gate that nothing sets does not fail; it reports `# SKIP` inside a run
that still reads as green, which is precisely how the retention evidence went unexecuted. Both
database tiers are run in CI by `.github/workflows/schema-guardrails.yml`, each as a matrix job:
`npm run test:concurrency` (`tests/concurrency/**`) by `concurrency-regressions-part` in five parts, and
`npm run test:db` (`tests/db/**`) by `db-backed-regressions-part` in three. Each part stands up its own
`postgres:16` service, migrates it, and runs its part of the script against it. The jobs
`concurrency-regressions` and `db-backed-regressions` run no tests: each runs always and fails unless every
one of its parts succeeded, so these two are the results to require. Neither tier shares a database with
`fresh-db-drift`, whose own database is its subject.

WHAT THAT DOES AND DOES NOT BUY YOU. State it precisely, because the looser version of this sentence
("the job runs `tests/db/**`") was true of the glob and false of what executed:

* **ENFORCED.** A pull request runs `npm run test:db` against a freshly migrated database, and a
  failing suite turns the job red — proved by mutation, not by reading: set
  `PRESERVE_LEGACY_WC_ORDER_CURRENCY_EVIDENCE = false` in
  `lib/connectors/shopping-webhook-retention.ts` and `npm run test:db` exits non-zero. Since
  o3d-fuls0 the trigger is `paths-ignore: ["**/*.md"]` rather than an allowlist of subjects: the
  allowlist named the tests and a hand-picked seven of their subjects, and the two sets drifted —
  `lib/settings-store.ts` was absent while 22 of 38 concurrency files import it, and
  `lib/connectors/mintsoft/sync/booked-in-service.ts` was absent while three concurrency files exist only to pin
  it. A doc-only pull request still skips the job, because `paths-ignore` skips a run only when
  every changed file matches; a PR touching a doc **and** a line of code runs it.
* **ENFORCED: every file in `tests/db/` ran, and none was skipped (o3d-dzsd, o3d-7zes).** `test:db` is
  `node scripts/run-db-tier.mjs`, which runs the tier and then holds it to the **skip census**
  (`scripts/db-tier-census.mjs`, a node:test reporter): every `*.test.ts` file on disk under `tests/db`
  (with `DB_TIER_SHARD`, every file of that part; a file of another part that ran is a failure too)
  must have EXECUTED at least one test and reported NO skips, or the run exits non-zero. It asks a
  **runtime** question, so it does not care how a gate is spelled or where it is read: a pair renamed, BOTH
  halves of the pair dropped, a gate on a variable nobody sets, an `env` alias, a gate read in a helper, a
  file that registers no tests or fails to load - each leaves tests unexecuted and is caught for that, not
  for its text. The verdict is read back from a file the reporter writes, so a reporter that did not load
  is a failure too. `tests/scripts/db-tier-census.test.ts` drives it over fixtures of each shape.
  A census sees one part only. That every part is run is the workflow matrix, which the same test file
  pins to `1/3`, `2/3`, `3/3`, together with the final job accepting only `success`.
  **Two things it still does not do.** It does not prove the tests assert anything (see the last bullet),
  and three skips are allowed there, by exact test name with a per-file ceiling (`ALLOWED_SKIPS`), because the
  environment cannot run them: the two built-artifact legs of `startup-option-verdict-across-bundles` (no
  `.next` output here; the job that builds sets `IMS_REQUIRE_BUILD_ARTIFACT=1`, which turns them into
  failures) and the Unix-socket leg of `connection-schema-pinning` (CI's PostgreSQL is TCP-only; set
  `UNIX_SOCKET_DATABASE_URL` locally to run it). Any other skip, or a further skip in those files, fails. It is scoped to `test:db`: `test:unit` also globs `tests/db/**` with no database,
  where skips are the normal state, and never loads the reporter.
* **ENFORCED, in addition, for `RUN_DB_RETENTION_TESTS` ALONE.** `test:db` still sets it together with
  `REQUIRE_DB_RETENTION_TESTS`, and the files that carry the `REQUIRE_` tripwire throw on load if handed
  that half without their own. That is a second, narrower net under the census, not the only one.
* **ENFORCED: that the part job still calls `npm run test:db`.** `tests/scripts/db-tier-census.test.ts`
  asserts `package.json`'s `test:db` is exactly `node scripts/run-db-tier.mjs`, and reads the workflow: the
  matrix, the test step that runs `npm run test:db` with `DB_TIER_SHARD`, and the final job. It reads the
  YAML; it does not observe a run.
* **NOT ENFORCED: that the jobs really run the suites.** o3d-11rf r13 through r16 attempted that with a
  standing guard that read the workflow to prove the job really invoked the script; the guard was
  withdrawn, because it kept admitting deterministic states in which the job was green and the suites
  never ran. The check of the matrix and the final job above catches a dropped part or a deleted job, not
  every such state. **o3d-n3yt** carries this one. What IS enforced, since o3d-fuls0, is the trigger: the two
  tests in `tests/scripts/deploy-order.test.ts` named after that issue require both events to be
  `paths-ignore: ["**/*.md"]` and refuse any surviving `paths:` allowlist, because `paths` and
  `paths-ignore` on the same event make the workflow invalid and an invalid workflow does not run at
  all. That says nothing about the job inside it still doing anything.
* **ENFORCED: `tests/concurrency/**` runs under the same census.** `npm run test:concurrency` is
  `node scripts/run-db-tier.mjs concurrency`: the wrapper sets `RUN_DB_CONCURRENCY_TESTS=1`, loads the
  scratch-database preload, runs every `*.test.ts` on disk under `tests/concurrency`, and the same reporter
  fails the run if any file executed nothing or skipped a test (the one named exception is the two
  row-level-policy legs of `stamp-scratch-database.test.ts`, which skip under a superuser role such as CI's).
  Dropping the variable, renaming it, or losing the wrapper now fails the run instead of reporting skips
  inside a green job. `tests/scripts/db-tier-census.test.ts` asserts the script is exactly that string, and
  reads the workflows: the matrix is `1/5` to `5/5`, the final job accepts only `success`, and no other job
  runs the tier.
* **NOT ENFORCED: that a gated file's tests are non-vacuous.** Only a mutation proves the tests
  behind a gate assert anything.

The skip census (o3d-dzsd, o3d-7zes) is the replacement for the two withdrawn syntactic guards; the
remaining open hole is **o3d-n3yt**, that CI really runs the suites.

`test:db` still sets **`REQUIRE_DB_RETENTION_TESTS=1`** alongside `RUN_DB_RETENTION_TESTS=1`. A gated file
that finds the `REQUIRE_` half set and its own half not throws on load instead of skipping. Run by hand
with neither set, those files skip; run through `npm run test:db`, the census fails the run for it.

`tests/db/shopping-webhook-retention-evidence.test.ts` **seeds the two rows it probes** in a single
transaction and removes them afterwards through `tests/helpers/with-cleanup.ts`. It used to select them
from whatever the target database already held, which is why it could not be pointed at CI's empty one;
it then seeded them with two separate `create` calls before its `try`, so a seed that failed halfway
left the first row behind with nothing on any path to remove it (Codex r19). `withCleanup()` also keeps
a failing cleanup from REPLACING the assertion failure it follows — the run stayed red either way, but
it reported the cleanup and not the finding.

**The suites run against the service container's bridge address, not `127.0.0.1:5432`.** The live
session-lock tests in `tests/db/session-lock-affinity.test.ts` require `pgSessionLockConnectionConfig()`
to ADMIT a direct endpoint, and they build that endpoint out of `DATABASE_URL`. Under `services:` the
published port is behind docker-proxy, which that check refuses by design — so the job resolves the
container's own address the way `concurrency-regressions-part` does and gives it to the suite step.

To run either tier locally, point `DATABASE_URL` at a scratch database you do not mind writing to
and use the script rather than the glob — `npm run test:db` is what un-skips the `RUN_DB_*` files, and
`npx tsx --test "tests/db/**/*.test.ts"` on its own leaves them skipping (and does not run the census). The suites roll their
probes back, but they do write.

### Full-chain E2E tier

`e2e/full-chain/` is a separate, opt-in tier that originates a real order in the stage
WooCommerce store, lets Woo's own webhook deliver it to a **dedicated** IMS instance
(`ims-e2e-dev.service`, port 3002, its own `onetwo3d_ims_e2e` database), drives the real UI,
lets the real sync post to the **Xero Demo company**, and asserts against documents **read
back from the Xero API** — then voids them. It is the only tier that proves the whole chain;
the other Xero tests stop at IMS's own sync-log/UI rows and cannot see a wrong account code,
tax type, or amount.

It is excluded from CI (it crosses two external systems and takes a quiesce lock on the shared
stage store) and runs against the always-up rig, not a webServer started by Playwright:

```bash
npm run e2e:full-chain -- --grep "OC-01"   # from the rig worktree, HOME=the worktree
```

**Do not** add it to `npm run e2e:select` — that selector drives the local chromium suites,
whereas this tier runs against the dedicated instance under a quiesce lock with its own
config. See [`docs/ops/full-chain-e2e-runbook.md`](ops/full-chain-e2e-runbook.md) for rig
setup, the quiesce lock and its manual recovery, Demo reset/OAuth re-consent, and teardown.

## Invariant Preflight

Production-readiness CI runs the invariant reporters against a freshly migrated database as a code-correctness gate, not as tenant-data validation. The workflow first runs `npm run invariant-check:preflight:fixture`, which seeds a known reserved-source mismatch, asserts the preflight fails, removes the fixture rows, and asserts the clean database passes. It then runs `npm run invariant-check:preflight` against the clean migrated database.

The preflight command uses the same inventory, accounting, and sales invariant reporters as the scheduled cron but disables activity-log writes, admin notifications, and stored critical-finding hashes. It fails the build when any report fails or when any critical invariant finding is present. Tenant data still needs scheduled cron/operator runs against the tenant database, because CI's clean database cannot prove production data is healthy.

Warnings and info findings do not block deploy, but they should be reviewed before merge when they relate to financial, inventory, or sales-order state.

Remediation path:

1. Run `npm run invariant-check:preflight` locally against the target database, or trigger `/api/cron/invariant-check` with `CRON_SECRET` in an environment where activity logs and notifications are expected.
2. Use the printed `domain:code` and entity references to inspect the matching invariant reporter details.
3. Repair the underlying data or writer bug. Do not suppress the finding unless the invariant contract itself is wrong and the PR updates the invariant plus its regression tests.
4. Rerun the preflight command before merging.

This repository treats `prisma/schema.prisma` as the canonical application schema. Migrations, deployment scripts, and CI all assume the Prisma schema and the live database describe the same shape unless a difference is intentionally documented as unsupported by Prisma.

## Cron Routes

A route under `app/api/cron/` answers through `lib/ops/cron-response.ts`: `cronRunResponse` for a run wrapped in `runCronWithLogging`, `cronResultResponse` for one that is not. Never build a `NextResponse` there; the crontab wrapper runs `curl -sf`, so the status is the job's exit status and the Healthchecks heartbeat. A run is ok, skipped or held (2xx) or failed (500); held is a write the outbound-write hold refused and must not alarm. Add the route to `cronOutcomes` in `lib/ops/cron-outcomes.ts`, from the route's own result type, and answer with `cronOutcome('<slug>', result)` (logged runs pass `outcomeOf`); a result that is only a count needs the route to say which counts mean failure. Report a refused write as its hold text, with `held: true`, or in an `outboundHeld` count that is also in the failed count. A route's mapping takes its producer's real result type, and `tests/ops/cron-outcome-fields.test.ts` reads that type with the compiler: every property named like a failure (fail, error, dead, conflict, park, unresolved, reject, quarantine, incomplete, orphan, stuck, blocked, refus, unrecorded, unwritten, lost, missing, abandon, stale, skippedWithError, mismatch, drift, invalid, denied, timeout, unavailable, stoppedEarly, aborted, halted, interrupted, truncated, capped) must be declared in `lib/ops/cron-outcome-fields.ts` as consumed (probed), a `breakdownOf` a parent count (so it is not counted twice), or ignored with a reason (and a consumed field is probed again with the route's `skipState`, because a top-level skip must never mask a failure of a sweep that ran, and a third time against a busy successful run in which every progress counter of the result (stored, synced, processed, pushed, imported, updated, sent and the like, at any depth) is above zero, because partial progress must never mask a failure either; and every consumed error list is probed with a long run of held errors followed by one genuine one, because a list a producer cuts for display must never decide held-or-failed: a producer that caps a list returns whole-batch counts beside it, and the mapping reads the counts), so a new failure field fails CI until it is mapped or justified. A call whose return value carries a failure must not be thrown away either: `tests/ops/cron-discarded-results.test.ts` reads every cron route's module graph (two import levels) with the compiler and requires each expression statement that discards such a result to be folded into the result or listed with its reason; `tests/ops/cron-swallowed-catches.test.ts` does the same for catch clauses that log and carry on without reporting the failure (counted, assigned, pushed or rethrown). The contract is in `docs/installation.md` (Exit status of a cron job); `tests/ops/cron-response-census.test.ts` fails a route that builds its own response.

## Decimal Boundary Guard

Guarded domain and accounting integration paths must not import `decimalToNumber` from `@/lib/decimal` unless the file carries an explicit boundary rationale comment:

```ts
// decimal-boundary-ok: display-only (UI serialization)
```

The guard is a first-line check for direct `decimalToNumber` imports. It runs in `npm run validate` and in the `Decimal Boundary Guard` GitHub Actions workflow through:

```bash
npm run check:decimal-boundaries
```

Guarded targets live in `scripts/decimal-boundary-targets.json`. The check fails if any configured target path or glob stops matching source files, so moved connector/domain code must update that config in the same PR.

The leading rationale token must be one of:

- `display-only`: conversion only serializes values for UI or API display payloads.
- `report-only`: conversion only builds diagnostics, invariant findings, or other read-only reports.
- `server-action-boundary`: conversion validates or normalizes user input at a server-action boundary before Decimal-safe domain logic.
- `legacy-pre-stage-4`: temporary Stage 4 tech debt. Keep the parenthetical specific and remove or narrow this token when the Decimal refactor for that path lands.

The comment is file-scoped rather than line-scoped so import formatting changes do not break validation. One file should use one leading rationale token; if a file appears to need mixed rationales, split the boundary or choose the stricter temporary rationale and explain the narrower cases in the parenthetical. This guard does not catch every Decimal-to-number bypass, such as direct `.toNumber()` calls or `Number(decimalValue)` on Decimal-typed values; those require a future typed-AST lint rule.

## Rounding Policy

IMS uses Decimal `ROUND_HALF_UP` for explicit money, quantity, and journal-total rounding. Money amounts round to the relevant ISO 4217 minor units, defaulting to 2 decimal places when no special minor-unit rule exists. Inventory quantities and FIFO/COGS unit values round only at explicit storage, payload, or report boundaries; internal domain calculations should keep `Prisma.Decimal` values until one of those boundaries is reached.

`Decimal.ROUND_HALF_UP` rounds negative midpoints away from zero, so it differs from JavaScript `Math.round` for values such as `-0.5` (`Math.round(-0.5) === -0`, while Decimal `ROUND_HALF_UP` returns `-1`). Use `roundMoney`, `roundQuantity`, or `Decimal.toDecimalPlaces(..., ROUND_HALF_UP)` for domain rounding rather than hand-written `Math.round(value * scale) / scale`.

Do not introduce half-even/banker's rounding unless a connector contract explicitly requires it, and document that connector-specific exception next to the adapter boundary.

Known exception: landed-cost retrospective journal totals intentionally preserve
the legacy JavaScript `Math.round` midpoint behavior so existing negative
half-cent adjustment idempotency keys remain stable. The landed-cost event-key
context still uses `ROUND_HALF_UP`; do not normalize the journal-total helper
without a migration plan for historical landed-cost adjustment keys.

## Schema Workflow

See `docs/migration-conventions.md` for the required rollout patterns for
`NOT NULL` add-columns, `NOT VALID` constraints, column renames, large-table
indexes, and column drops.

When changing the schema:

1. Update `prisma/schema.prisma`.
2. Generate the migration from Prisma where possible.
3. If you must hand-edit migration SQL, keep `prisma/schema.prisma` aligned in the same PR.
4. If you add a database feature Prisma cannot model directly, isolate it in a dedicated manual migration and add an allowlist entry to `prisma/unsupported-schema-drift-allowlist.json`.
5. Run the drift check against a migrated database before merging.

Migrations are append-only once merged. Do not edit an applied historical migration for a live or data-bearing environment; ship a follow-up migration instead. If a not-live remediation intentionally edits a historical migration, document the checksum impact in the PR and migration comment. Ephemeral development databases should be reset or recreated and migrated from scratch. Data-bearing development or staging databases need an explicit recovery plan after DBA review, because manually changing `_prisma_migrations.checksum` or marking migrations resolved can mask real drift if done incorrectly.

For large or live tables, avoid unbounded backfills followed by immediate `ALTER COLUMN ... SET NOT NULL` unless the deployment has an explicit maintenance window and row-count estimate. Prefer:

1. Add the new nullable column or nullable state.
2. Backfill in bounded batches where practical.
3. Add a `CHECK (<column> IS NOT NULL) NOT VALID` constraint.
4. Run `VALIDATE CONSTRAINT` after the backfill has completed.
5. Set the column `NOT NULL` using the validated constraint as evidence.
6. Drop the temporary check constraint when the real `NOT NULL` is in place.

Historical migrations in not-live installs may use the simpler blocking form when the PR explains why the table size and environment make that acceptable.

Recommended local commands:

```bash
bash scripts/prisma-dev-db.sh generate
bash scripts/prisma-dev-db.sh deploy
bash scripts/prisma-dev-db.sh status
bash scripts/prisma-dev-db.sh diff
node scripts/check-prisma-drift.mjs
```

The helper script fills any variable you have not set from `.env.local` (or `.env` when there is no `.env.local`) and uses the repo's `prisma.config.ts` setup consistently. A variable already set in your environment always wins, so `DATABASE_URL=<scratch url> npm run db:migrate:deploy` runs against the scratch database; the script prints where the URL came from (environment or the env file) as host/database only, never the password. `IMS_SKIP_ENV_FILE=1` skips the env files entirely. `IMS_GENERATE_OUTPUT_DIR=<dir>` makes `generate` write the client into `<dir>` instead of `app/generated`.

## Stock Quantity Constraint Preflight

Migration `20260512100000_stock_quantity_check_constraints` fails fast when historical rows already violate the stock and FIFO quantity checks.

Interpret the preflight counters as follows:

- `negative_stock_quantity`:
  inventory invariant finding `stock_negative_quantity`
- `negative_stock_reserved`:
  inventory invariant finding `stock_negative_reserved_quantity`
- `negative_cost_layer_received`:
  inventory invariant finding `cost_layer_negative_received_quantity`
- `negative_cost_layer_remaining`:
  inventory invariant finding `cost_layer_negative_remaining_quantity`
- `cost_layer_remaining_over_received`:
  inventory invariant finding `cost_layer_remaining_exceeds_received`
- `negative_stock_movement_qty`:
  inventory invariant finding `stock_movement_negative_quantity`

Recommended response order:

1. Run the inventory invariant report to identify stock-level and cost-layer drift.
2. Query the raw tables behind any reported counts if you need row-level repair detail beyond the invariant report.
3. Repair the underlying rows before rerunning `prisma migrate deploy`.

## Sandbox Note

Prisma 7 schema-engine commands such as `migrate status`, `migrate diff`, `db pull`, and `db execute` open a real TCP connection to PostgreSQL. When they run inside a restricted sandbox, they can fail with `P1001: Can't reach database server` even if Postgres is healthy.

If `psql` and `prisma migrate deploy` work but `migrate status` or `db pull` report `P1001`, treat that as an execution-environment problem first, not a database outage. Run the helper script from a normal shell, or run the Prisma command outside the sandbox.

## Archive Seal

`archive/` holds retired connectors that #698 removed by *renaming*
their files under `archive/`. It is deliberately outside every other gate: excluded from
`tsconfig.json`, from `eslint.config.mjs`, from the `tests/**/*.test.ts` glob and from all four
`check:*` SCAN_ROOTS. That is what archiving means here, and it is also why a change to an archived
file is invisible to `tsc`, lint, every test tier and `npm run validate`.

Git's rename detection will merge a branch's edits to the *old* path into the *archived* copy with no
conflict marker. It happened twice in one day (o3d-c08y: +5/-10 in one file; o3d-j625: +178/-42 across
nine). `npm run check:archive-sealed` is the only gate that can see it.

**What it catches, and what it does not.** It catches an *accidental* re-hybridisation of `archive/` —
principally that silent rename-merge, and equally a stray edit, a stray file or an unresolved conflict
left inside `archive/`. It does **not** prevent a deliberate, committed modification of `archive/`:
the manifest of expected hashes (`scripts/archive-sealed-manifest.tsv`) lives in the same repository
as the files it describes, so a commit that changes an archived file can change the manifest in the
same breath and the seal will agree with itself. That is inherent to a self-hosted manifest.

**What it does about a deliberate change is make it declare itself.** A diff that changes both
`scripts/archive-sealed-manifest.tsv` and anything under `archive/` is refused unless a commit message
in that diff carries the trailer:

```
Archive-Seal-Rewrite: <what is being archived or unarchived, and why>
```

Two loci are examined: the tip commit (combined diff, so a merge is judged on what it contributed
rather than on everything it brought in) and the whole branch against its base
(`ARCHIVE_SEAL_BASE_REF`, default `origin/development` then `development`), which catches the same
change split across two commits. The branch locus is mandatory and has no opt-out: it needs a base that
resolves, a merge base with `HEAD`, and a branch diff that runs. If any is missing — typically a shallow
clone — the check exits **nonzero** naming what could not run (`git fetch origin development`, or
`git fetch --unshallow`, or set `ARCHIVE_SEAL_BASE_REF`). A failed `diff-tree`/`diff` is likewise a
refusal and never read as "no changed paths": an unreadable state is not an empty one.

**Subjects.** Every problem line names where it was found: `HEAD` (the committed tree), `INDEX`
(staged), `WORKTREE` (edited, not staged), `UNTRACKED`, `CONFLICT` (index stages 1/2/3), or `BRANCH`.
All are compared; HEAD alone is blind mid-merge (HEAD is still the pre-merge commit), and the index
alone is blind to a change that was committed and then restored there. `ARCHIVE_SEAL_REF` substitutes
another commit-ish for `HEAD` and does not switch the other subjects off.

**Regenerating the manifest** is an explicit act and never a side effect:

```bash
ARCHIVE_SEAL_REWRITE=1 node scripts/check-archive-sealed.mjs --write > scripts/archive-sealed-manifest.tsv
```

**Where it runs.** In `npm run check:all`, in `npm run validate`, and — unconditionally — in
`.github/workflows/archive-seal.yml`. That workflow has no `paths:` filter, no `paths-ignore:`, no
`needs:` and no job-level `if:`, because the Production Readiness change classifier marks a diff cheap
when every changed path matches `*.md`, `docs/*`, `.gitignore` or `CHANGELOG.md` and skips the
`validate` job — and `archive/` contains Markdown, so a diff that changed nothing but archived
Markdown skipped the seal entirely. `paths-ignore: ["**/*.md"]` is deliberately *not* used here for
the same reason.

## System-actor import capability boundary

The first-load apply runner loads the first data into an empty installation by calling the application's own CSV importers
(`importSuppliersCsv`, `importProductsCsv`, `importOpeningStockCsv`, `importPurchaseOrdersCsv`, `createPurchaseOrder`). A call that
carries a context minted by `lib/first-load/apply/system-import-capability.ts` skips the session permission check and
`revalidatePath`, does NOT queue the WooCommerce push or stock sync (the product ids it would have covered come back in the
result's `system.deferredEffects`), and records the run id and operator label in the activity log. A call without the context
behaves as it always did. `importTransfersCsv` accepts the context but refuses to apply under it.

The context carries a `symbol`, which a Server Action argument cannot transport, so a client cannot present it. The set of files
that may import the capability is a closed list, enforced by:

```bash
npm run check:system-import-capability
```

`mintSystemImportContext` may be imported only by `lib/first-load/apply/**`, `scripts/first-load-apply.ts`, `scripts/lib/first-load-rehearse.ts` (the rehearsal, which takes the command's constants and the rehearsal record and never the symbol) and tests. The three
importer modules may import only `SYSTEM_IMPORT` (they compare it inline, which is the only shape the Server Action guard scan credits),
`isSystemImportContext`, `withSystemActor`, `withSystemOutcome` and types. Type-only imports, namespace imports, re-exports,
dynamic `import()` and `require()` of anything under `lib/first-load/apply/` count as importing it. The guard prints how many files
import the module and fails on a missing module or a stale allowlist entry. It runs in `npm run check:all`, `npm run validate` and,
unconditionally, in `.github/workflows/static-guards.yml`.

## Producer Census

`lib/security/writer-ownership-map.ts` says, per destination (Xero, Mintsoft, WooCommerce, customer e-mail) and per operation, which writer owns it in each phase. `npm run check:producer-census` makes the set of IMS **producers** of those operations declared and complete: it reads every `.ts` and `.tsx` file under `app/`, `lib/`, `scripts/` and `components/` with the TypeScript parser and finds every call of a write primitive (the `PRIMITIVES` table in `scripts/producer-census.ts`: the sync-log and outbox enqueue functions, the `lib/shopping.ts` facade, the WooCommerce, Mintsoft and Xero write helpers, the operator buttons that re-arm or trigger a write, and customer e-mail). Each call site must have one line in `scripts/producer-census-declarations.ts` naming the `(destination, operation)` it produces, its mechanism, whether the work has a business-event time (`obligationTime`, which must equal the ownership map's) and a note. The check runs in `npm run check:all`, in `npm run validate` and, unconditionally, in the `Producer Census Guard` workflow (job `producer-census`). It prints how many sites it found, declared and excluded.

**Owner kinds.** A phase's owner is one of `IMS`, `xeroom`, `o3d-ioss-xero`, `woo-mintsoft-plugin`, `mintsoft-native`, `operator-manual` (a person doing it by hand in the destination's own screens), `qoblex-native` (Qoblex's own integration with the destination), `aelia` (the Aelia currency plugin), `woocommerce-native` (WooCommerce's own customer e-mails), `nobody` (no incumbent) and `unknown` (undecided). Only `IMS` can be LIVE in a phase; `producerDisposition` resolves every other owner to SHADOW (`ownerShadowReason`: `owner_unknown` for `unknown`, `not_ims_owned` for the rest), so an incumbent never has to be listed anywhere else for IMS to stay out of its way. As of the owner rulings of 2026-10-09 no operation-phase is `unknown`: `xero.tax-rate` has Xero as the master (an operator maintains rates by hand in Xero at P1; no component writes them at P2, so `nobody`; IMS only reads and syncs onward), and the customer e-mails are sent by WooCommerce at P1 and by IMS at P2. `tests/security/writer-ownership-map.test.ts` pins the unknown list as empty, so adding an `unknown` owner is a deliberate edit.

It fails when a site is found and not declared, when a declaration matches no site, when a declared operation is neither in the ownership map nor in `EXCLUDED_OPERATIONS` with a reason, when a map operation has neither a declared producer nor a `NO_PRODUCER` note, and when a `NO_PRODUCER` note is stale. It also covers the shadow evidence itself (`scripts/producer-census-shadow.ts`): every call of `recordOutboundShadow` or `attachShadowSyncLog` must sit in a function that calls `reportUnrecordedShadow` from a `catch` clause after it, so a failed shadow write is counted by `npm run outbound:status` (exit code 8, `shadow-unrecorded`), or be listed in `SHADOW_RECORD_DECLARATIONS` with the reason a failure there cannot lose evidence (today: the held-backlog retirement tool, whose shadow write shares the retirement transaction and rolls it back on failure). A new seam that holds writes must wire the call, not declare it.

**How to add a producer.** Write the call. The census fails and prints the site key (`<file>::<top-level declaration>::<primitive>#<ordinal>`) and the file to edit. Add one `d(...)` line for that key to `scripts/producer-census-declarations.ts`, in file order, naming the operation from the ownership map. If the operation does not exist, add it to `lib/security/writer-ownership-map.ts` first, with its owner per phase. If the call is not an outbound producer, give it an `EXCLUDED_OPERATIONS` pair with a reason. If you add a new write primitive (a new helper that queues or sends), add its name to `PRIMITIVES`. Delete the line when you delete the call.

**What it catches.** A call by name (`wcPost(...)`, `api.wcPost(...)`), a call through an alias (`import { x as y }`, `const { x: y } = ...`, `const y = x`), a literal element-access call (`facade['wcPost'](...)`), `.call` and `.apply`, a re-export, a bare reference that passes the function on, and the inner call of a local wrapper.

**What it does not catch.** It is syntactic and per file, so these are real blind spots: (1) a *caller* of a local wrapper is not a site, only the wrapper's inner call is; (2) a dynamic property call such as `facade[name](...)`; (3) `export * from` and functions fetched from a registry or map by key; (4) the method-style Mintsoft names (`pushOrder`, `updateOrder`, `cancelOrder`, `addOrderComment`, `upsertProduct`, `createAsn`, `createBundle`) are matched by member name alone, with no receiver type, so an unrelated object with a method of that name is a false positive (declared with the real reason) and a connector reached under another name is a false negative; (5) raw `fetch` and `connectorFetch` calls other than the named helpers (the transport hold's own census and `check:connector-fetch-boundaries` cover those); (6) SQL or shell that writes a queue or vendor table; (7) code outside the four roots, generated code and `archive/`. Closing these needs symbol-level (type-checker) analysis, tracked as a follow-up.

**The Mintsoft and WooCommerce transport scans (MINT-3, WOO-3).** They read a wider tree than the primitive census: `app/`, `lib/`, `scripts/`, `components/`, `prisma/`, `deploy/` and the repository-root files, as `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs` or `.cjs`. They find a transport call by what it is, not what it is called: `connectorFetch`, `fetch`, an alias (`const send = deps.fetchImpl ?? connectorFetch`), a parenthesised choice, or `.call` / `.apply` / `Reflect.apply` of one. A call is a vendor call when its `connectorName` names the vendor (trimmed and case-folded as `lib/security/outbound-write-grant.ts` reads it; a same-file constant, shorthand, quoted key or constant options bag is followed, and `satisfies` / `as` wrappers are unwrapped) or when its URL names the vendor (`*.mintsoft.co.uk`, `wp-json`), whatever name the caller gave itself. A transport call whose options the scan cannot read (a variable it cannot resolve, a spread, a conditional, a call result, a `connectorName` that is not a constant, an argument array it cannot see) in a file that mentions the vendor is UNKNOWN and red for Mintsoft (red for a WooCommerce write), never "no call": pass an inline options literal. A class method is named `Class.method` in site keys. Not covered: a wrapper whose options are built in another file, and a vendor URL assembled from a runtime value. There is no raw-transport census for Xero; its writes are the `xero-transport` primitives under SEAM-4.

## Guardrails

The repo now enforces six rules:

1. A PR that changes `prisma/migrations/` must also change `prisma/schema.prisma`, unless every changed `migration.sql` is schema-invisible DB-native SQL with an explicit lowercase SQL line-comment marker: `-- prisma-schema-scope-ok: db-native ...`.
2. CI deploys migrations into a fresh PostgreSQL instance and fails if the resulting database differs from `prisma/schema.prisma`.
3. Deployment scripts print the actual drift instead of failing silently.
4. Hand-written migration SQL is allowed only when reviewed explicitly and mirrored back into `prisma/schema.prisma`; unsupported DB-native features such as triggers and CHECK predicates that Prisma cannot represent must carry the schema-scope marker and drift allowlist rationale.
5. The PR template includes a schema checklist.
6. Unsupported database features must be isolated and recorded in `prisma/unsupported-schema-drift-allowlist.json`.

## Scripts

- `node scripts/check-prisma-schema-scope.mjs <base> <head>`
  Fails when migration files change without a matching `prisma/schema.prisma` update, except for migration SQL that explicitly documents a schema-invisible DB-native change with a lowercase `-- prisma-schema-scope-ok: db-native ...` line-comment marker. Non-SQL notes in migration directories are ignored by this guard.

- `node scripts/check-prisma-drift.mjs`
  Runs `prisma migrate diff` against the configured datasource, suppresses only explicitly allowlisted unsupported differences, and prints the full drift when validation fails.

- `npm run crm:identity-report` (`scripts/report-customer-identity.ts`, add `-- --json` for JSON)
  Read-only customer identity report: how the identity email key (lib/domain/crm/identity-key.ts) groups customers, how many groups hold two or more WooCommerce ids, and how customerless orders bucket (erased, no email, email matches a live customer). It runs every query in one `REPEATABLE READ` transaction set `READ ONLY`, reads in cursor batches of 1,000 and prints COUNTS and a sample of the clusters the resolver would form as CUSTOMER IDS ONLY, never an email or a name. Run it as `runuser -u ims -- env HOME=/tmp npm run crm:identity-report`. It writes nothing, and the owner has approved running it against production.

- `npm run crm:backfill-order-customer-id` (`scripts/crm-backfill-order-customer-id.ts`, add `-- --apply` to write)
  Fills `sales_orders.external_customer_id` from the WooCommerce order deliveries already stored in `shopping_webhook_events` (the FIRST delivery with a positive `customer_id`, one scan of the stored deliveries, for orders with a storefront link). Dry run by default (prints a count). It never calls WooCommerce, skips erased orders, never overwrites a stored id and does not raise `updatedAt` (raw SQL), so the warehouse push sweep sees no change. Run as `runuser -u ims -- env HOME=/tmp npm run crm:backfill-order-customer-id`.

- CRM customer identity (`lib/domain/crm/`)
  A cluster of customer records is computed on read (`cluster-resolver.ts`): equal folded email (`identity-key.ts`: NFC, trim of any white space, ASCII lower-case, `+tag`, Gmail dots) unless an anonymised record (storefront ids play no part: aliases of one mailbox are one person), overridden per pair by the newest OPERATOR row of the insert-only `customer_merge_events` table. AUTO_EMAIL rows are audit only and never read. `CUSTOMER_LOOSE_EMAIL_KEY_SQL` calls the SQL twin of the fold, the immutable function `crm_loose_identity_key` (NFC via `normalize`, the same white-space class, `lower() COLLATE "C"`), which index `customers_loose_identity_key_v2_idx` is built on; `tests/db/crm-identity.test.ts` holds the two equal on whitespace, NFC/NFD and non-ASCII samples. Changing the function body means rebuilding that index in the same migration. The importer matches email with `lower(btrim(email)) = lower(btrim($1))` (index `customers_email_lower_btrim_idx`), never Prisma's insensitive `equals` (an unescaped ILIKE). The cluster overlay is imported only by the CRM page/actions, the report, the backfill and the cluster erasure (`tests/domain/crm/overlay-boundary.test.ts`); the importer only writes the audit row. Erasure of a customer goes through `lib/domain/erasure/cluster-erasure.ts`: it snapshots the cluster under the global CRM identity lock (`lockCrmIdentity`, also taken by merge and unmerge; the importer takes the SHARED mode when it creates a customer), requires the member ids the operator was shown (`expectedMemberIds`, refused if missing or different), saves the member list on a `customer_cluster_erasures` row, and loops the per-customer core over that list (linking members late, the asked-for customer last); a re-run resumes from the saved list, the request is marked COMPLETE only after a re-resolve under the lock finds no new live member (new ones are erased first; the re-resolve also walks from members already erased, through SHA-256 digests of their pre-erasure identity keys saved in `customer_cluster_erasures.member_identity_keys`, emptied on completion or cancel). Before EACH member the request is re-read under the exclusive CRM lock in the same transaction as that member's erasure (the core takes the caller's transaction via `options.tx`; key locks come before the CRM lock, the importer's order), so a cancel or an exclude made while a run is in flight stops or skips the rest, a MANAGER/ADMIN can cancel a PENDING request or exclude a member (`cluster-erasure-control.ts`, fresh sign-in, reason, audit), and merge/unmerge refuse members of a PENDING request. The importer matches a storefront customer id only through `shopping_customer_links`; the id on an order is kept from the first delivery.

- CONCURRENTLY indexes and INVALID builds
  Also `20261121130000_wc_completion_refusal_open_index` (validated by `20261121131000_wc_completion_refusal_open_index_validate`; the repair steps are at the top of that validate migration).
  Also `20261129120000_transit_subledger_source_ref_idx` (validated by `20261129121000_transit_subledger_source_ref_idx_validate`; the repair steps are at the top of that validate migration).
  Also `20261222120000_sync_log_external_ref_keyset_idx` (validated by `20261222121000_sync_log_external_ref_keyset_idx_validate`; the repair steps are at the top of that validate migration).
  Also `20261215100000`-`20261215103000` (the four `customers_*_trgm_idx` trigram builds, one per file; already pushed, not edited), validated together by `20261215104000_customers_trgm_idx_validate`, which fails the deploy naming any missing or INVALID index. The full repair, including `npx prisma migrate resolve --rolled-back <migration>`, is at the top of that validate migration (the in-file comments of the four build migrations are shorter and omit the resolve step): `DROP INDEX CONCURRENTLY IF EXISTS "<index>";`, rebuild by hand (or, only when the build migration itself is the FAILED one, let it re-run; if the validate migration failed, the build is recorded as applied and will not re-run, so rebuild by hand), `migrate resolve --rolled-back <the failed migration>`, `migrate deploy`.
  The CRM indexes are built with `CREATE INDEX CONCURRENTLY IF NOT EXISTS` (migrations `20261119131100`, `140200`-`140400`; already pushed, not edited). An interrupted build leaves an INVALID index that `IF NOT EXISTS` then skips. Two guards follow: `20261119140500_crm_indexes_validate` (original) and `20261119141200_crm_invalid_indexes_drop` + rebuilds `141300`-`141600` + `20261119141700_crm_indexes_validate_v2` (drops an INVALID leftover, rebuilds, then asserts; `customers_identity_key_idx` is no longer checked and a later cleanup migration should drop it). Check by hand: `SELECT indexrelid::regclass, indisvalid FROM pg_index WHERE NOT indisvalid;`.
  Exact repair, by which migration failed (Prisma records a failed migration as FAILED and refuses every later `migrate deploy` with P3009 until it is resolved; `migrate resolve --rolled-back` is accepted ONLY for a migration in the failed state, so it names the migration that FAILED):
  1. An index build migration failed itself (interrupted): `psql "$DATABASE_URL" -c 'DROP INDEX CONCURRENTLY IF EXISTS "<index>";'`, `npx prisma migrate resolve --rolled-back <that build migration>`, `npx prisma migrate deploy`.
  2. A validate migration (`20261119140500_crm_indexes_validate` or `20261119141700_crm_indexes_validate_v2`) failed: it names the index. `DROP INDEX CONCURRENTLY IF EXISTS "<index>";`, run that index's `CREATE INDEX CONCURRENTLY` statement from its rebuild migration by hand (psql, outside a transaction), `npx prisma migrate resolve --rolled-back <the FAILED validate migration>`, `npx prisma migrate deploy`. Do NOT resolve the build migration: it is recorded as applied.
  If `20261119140500` is the failed one on a database whose index is INVALID, there are two routes. PREFERRED (self-healing): `npx prisma migrate resolve --applied 20261119140500_crm_indexes_validate`, then `npx prisma migrate deploy`: `141200` drops the INVALID leftover and `141300`-`141600` rebuild it, and `141700` validates. This does NOT cover `customers_identity_key_idx` (migration 131200): `140500` also checks it and `141200` does not touch it, so if THAT index is INVALID the manual route is required: `DROP INDEX CONCURRENTLY IF EXISTS "customers_identity_key_idx";` (nothing reads it any more; it need not be rebuilt), then `npx prisma migrate resolve --applied 20261119140500_crm_indexes_validate` and `npx prisma migrate deploy`. The other route (rebuild by hand, `migrate resolve --rolled-back 20261119140500_crm_indexes_validate`, deploy) also works; the later rebuild migrations then run as no-ops.
  `20261119141200_crm_invalid_indexes_drop` uses a plain `DROP INDEX` (ACCESS EXCLUSIVE on the table) with no `lock_timeout`, and it is already pushed so it is not edited. It only acts when an INVALID index exists. The deploy fence stops the app but not backups or psql sessions, so before deploying onto a database with an INVALID CRM index, check that no long transaction holds the table: `SELECT pid, state, xact_start, left(query, 80) FROM pg_stat_activity WHERE xact_start < now() - interval '1 minute';` (a `pg_dump` or report holds ACCESS SHARE and would queue the DROP, and every read and write behind it). Wait or end that session first.

## Auth Rate Limiting

TOTP verification and setup, step-up, password reset, passkey and supplier quote throttling use the shared rate-limit backend in `lib/security/rate-limit.ts`. Password sign-in is throttled separately by `lib/auth/login-throttle.ts`: per-account failure counters kept in the `one_time_tokens` table (so they are shared by every process and survive a restart), with no cooldown for the first 5 failures, then 1 s doubling to a 15 minute cap.

The top-bar search route (`POST /api/shell/search`; the query is in the body, so it is not in access logs) uses the same backend with a soft cap of 120 requests per 60 s per user, allowed all at once (a sliding window, not a smoothed rate). With the default in-memory backend the window is per process, so the effective cap is 120 times the number of Node processes (for example during a blue/green overlap), and a backend error lets the request through (fail-open). It is a cost guard, not a hard limit.

Local and single-process installs default to the in-memory backend:

```env
RATE_LIMIT_BACKEND=memory
```

Clustered deployments can use Redis without adding application code changes:

```env
RATE_LIMIT_BACKEND=redis
REDIS_URL=redis://localhost:6379/0
```

When Redis is selected, `REDIS_URL` must be configured. The Redis backend uses a single atomic sorted-set script for check-and-record decisions and clears buckets on successful authentication just like the memory backend.

If the configured backend fails, `checkRateLimit` fails open by default and writes a warning activity log. Callers that pass `failClosed: true` (TOTP verify and setup, step-up, password reset, passkey, profile) refuse instead, so a backend outage blocks those flows rather than removing their throttle. Fail-open callers stay available while the degraded protection is visible to operators.

## Allowlisted Unsupported Features

`prisma/unsupported-schema-drift-allowlist.json` must stay small and intentional.

Use it only when:

- the database feature cannot be represented in Prisma today
- the change is isolated in a dedicated manual migration
- the PR explains why the allowlist entry exists

Do not use the allowlist to hide ordinary schema drift.
