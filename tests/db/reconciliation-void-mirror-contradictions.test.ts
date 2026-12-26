import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import test, { type TestContext } from 'node:test'
import { config } from 'dotenv'

import {
  DEFAULT_RECONCILIATION_LOOKBACK_DAYS,
  MAX_RECONCILIATION_FINDINGS_PER_RUN,
  MAX_RECONCILIATION_LIST_RUNS,
  MAX_VOID_MIRROR_CONTRADICTIONS,
  COLLATION_PIN,
  collectAccountingReconciliationRows,
  evaluateAccountingReconciliationRows,
  listAccountingReconciliationRuns,
  persistAccountingReconciliationReport,
  reconciliationLookbackDate,
  ECMASCRIPT_BLANK_PATTERN,
  type AccountingReconciliationFinding,
  type AccountingReconciliationTruncation,
} from '../../lib/domain/accounting/reconciliation'
import { mirroredAccountingEventIdempotencyKeys } from '../../lib/domain/accounting/accounting-event-mirror'
import { buildAccountingEventIdempotencyKey } from '../../lib/domain/accounting/accounting-event-builder'

/**
 * o3d-11rf r4 (Codex r4, HIGH) — THE CAP APPLIED BEFORE THE QUESTION.
 *
 * WHAT CODEX FOUND. The unclassified-VOID warning paired events against sync rows in memory, over two
 * general pages the report already loads. Both are `ORDER BY <date> DESC LIMIT 10,000`: a bound
 * imposed on a broad load, with the filter that decides relevance applied afterwards. On a mature
 * install the event page is dominated by pre-column cancellation VOIDs, which compete for those
 * 10,000 slots with the rows the warning exists to find — and those rows are OLD BY DEFINITION. The
 * mechanism built to surface abandoned documents preferentially discarded the most abandoned ones.
 *
 * WHY THIS SUITE IS DATABASE-BACKED AND NOT A FIXTURE. The rule is now a JOIN, so what is being
 * asserted is WHICH ROWS A SQL STATEMENT SELECTS — a property of PostgreSQL, not of anything IMS
 * computes. A double could show the shape of a string handed to Prisma; it could not show what the
 * join does to a row. The evaluator deliberately does not re-apply the rule to what comes back (a
 * second filter there would mask a widened predicate here), so this file is the only place the rule
 * is proved at all.
 *
 * THE CENTRAL TEST is `an OLD contradiction sitting beyond the previous 10,000-row page is reported`.
 * It asserts its own precondition first — that the page the old code would have loaded really does
 * NOT contain the victim — so it cannot pass by accident against a version that never fixed anything.
 *
 * ROLLED BACK, ALWAYS. Every test runs inside a transaction that aborts, and the last one re-reads
 * from outside to prove it, so pointing RUN_DB_RETENTION_TESTS at a database with real rows in it
 * cannot leave anything behind.
 *
 * Gated behind RUN_DB_RETENTION_TESTS=1 (`npm run test:unit` has no database), against a database
 * built from `prisma migrate deploy`. The variable's name is about a different suite; see below for
 * why this file reads it anyway. Imports are RELATIVE for the same reason as the rest of
 * tests/db/*.
 */

/**
 * o3d-11rf r13 (Codex r13, HIGH) — THE GATE THAT REMOVED THE WHOLE SUITE AND SAID NOTHING.
 *
 * Every test below is `{ skip }`, and `skip` was true whenever `RUN_DB_MIGRATION_TESTS` was unset —
 * which, until r13, was EVERY environment that exists, because no checked-in workflow set it and no
 * npm script passed it. `npm run test:unit`'s glob (`tests/**` + `*.test.ts`) COLLECTS this file on
 * every CI run, so the gate reported every test in this file as skipped inside a green suite (fifteen
 * of them at the time; sixteen now). Five rounds of
 * evidence — the ownership join, the truncation containment, the fold parity, the Turkish locale —
 * were checked in in a form that never ran, and a reader of the CI log had nothing to tell them so.
 *
 * WHAT IS DIFFERENT NOW (o3d-n3yt, and the landing of this file on development). `npm run test:db`
 * runs `tests/db/**`, and the `db-backed-regressions-part` jobs in `.github/workflows/schema-guardrails.yml`
 * run that script against a freshly migrated database. But the script sets exactly ONE pair:
 * `RUN_DB_RETENTION_TESTS=1 REQUIRE_DB_RETENTION_TESTS=1`. This file was written on a branch whose
 * `test:db` also set `RUN_DB_MIGRATION_TESTS`/`REQUIRE_DB_MIGRATION_TESTS`; that pair never reached
 * development (its other reader, the void-basis backfill test, was dropped with the backfill), so
 * gated on it this file would have reported sixteen `# SKIP`s inside a green `test:db` — the r13
 * finding again, one merge later, and measured so rather than supposed. It therefore reads the pair
 * the script ACTUALLY sets. The pair is named for the retention suite; what it means in practice is
 * "this invocation promised a migrated database", which is the only thing either file asks of it.
 *
 * THE TRIPWIRE. `REQUIRE_DB_RETENTION_TESTS=1` says "this environment PROMISED a database", so a
 * `RUN_DB_RETENTION_TESTS` that is not also `1` is a wiring defect and the module refuses to load
 * rather than skipping sixteen tests under it — an edit that drops the first variable from `test:db`
 * fails loudly.
 *
 * ON ITS OWN IT COVERS EXACTLY ONE EDIT SHAPE, and the other shapes are not exotic. (They are now caught by the
 * skip census that `npm run test:db` ends with - scripts/db-tier-census.mjs; what follows is why the census exists.) The tripwire can only fire
 * once something has set the `REQUIRE_` half, so it sees an edit that drops the `RUN_` half alone.
 * An edit that drops BOTH halves from `test:db`, or RENAMES the pair, or re-gates this file onto a
 * variable that script does not set, puts all sixteen tests back into `# SKIP` inside a green
 * `db-backed-regressions-part` job with nothing raised anywhere — and a RENAME is, bit for bit, the defect
 * this pair exists to repair. So do not read an unset pair as merely "an ordinary local run": locally
 * it is exactly that, but it is also what such a `package.json` edit leaves behind, and there it is a
 * green tick over an unexecuted suite. Nothing here can catch that shape, because a file that skips
 * cannot police its own invocation; the runtime census now does (every file the runner collected must
 * have executed at least one test and reported no skips).
 *
 * r13 did add a CI job and a standing guard (`tests/db-suite-ci-wiring.test.ts`) that read the
 * workflow to prove the job invoked the script, on the sound principle that a test which skips
 * cannot police its own invocation. Rounds 14, 15 and 16 each found the guard green over a state in
 * which these suites never ran — the last of them five separate ways at once, all in its shell
 * parser and its TypeScript comment stripper. Both were withdrawn: a guard that reports an
 * enforcement it does not have is worse than no guard, because the gated-but-unwired state at least
 * tells the truth. o3d-n3yt carries the whole attempt, including Codex's recommendation to prove the
 * tripwire BEHAVIOURALLY (import this file in a child process with REQUIRE set and RUN unset, and
 * require a fatal exit) rather than by parsing anything.
 */
const skip = process.env.RUN_DB_RETENTION_TESTS !== '1'

if (skip && process.env.REQUIRE_DB_RETENTION_TESTS === '1') {
  throw new Error(
    'REQUIRE_DB_RETENTION_TESTS=1 but RUN_DB_RETENTION_TESTS is not 1, so every test in '
    + 'tests/db/reconciliation-void-mirror-contradictions.test.ts would have been skipped in an '
    + 'environment that promised a migrated database. Fix the invocation (npm run test:db) rather '
    + 'than this check: a silent skip here is the o3d-11rf r13 finding.',
  )
}

/** The cap the OLD code loaded its event page under. Restated here because the point is to exceed it. */
const PREVIOUS_EVENT_PAGE_CAP = 10_000

const CONTRADICTION = 'void_mirror_basis_unknown_with_live_sync_row'
const TRUNCATED = 'void_mirror_basis_unknown_contradictions_truncated'

function loadEnv() {
  config({ path: '.env.local', quiet: true })
  config({ quiet: true })
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is required when RUN_DB_RETENTION_TESTS=1')
  }
}

/** Thrown to roll the probe transaction back. Nothing else may throw it. */
class RollbackProbe extends Error {}

type Tx = {
  $queryRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]>
  $queryRawUnsafe(sql: string, ...values: unknown[]): Promise<unknown[]>
  $executeRawUnsafe(sql: string, ...values: unknown[]): Promise<number>
  accountingEvent: { create(args: unknown): Promise<unknown>; findMany(args: unknown): Promise<Array<{ id: string }>> }
  accountingSyncLog: { create(args: unknown): Promise<unknown> }
}

/**
 * The over-cap fixture, shared by the r4 collector test and the r5 persistence test below.
 *
 * o3d-11rf r9: every event here carries the key ITS OWN sync row derives. These rows have no payload,
 * so that is the `accounting-sync-log:<connector>:<syncLogId>` form, built in SQL because the rows are
 * built in SQL — and then checked against the mirror's own builder before a single one is trusted, so
 * a bulk fixture cannot quietly go on agreeing with a rule that has changed.
 */
async function insertContradictions(tx: Tx, prefix: string, count: number) {
  const firstSyncLogId = `${prefix}${String(1).padStart(5, '0')}-s`
  assert.equal(
    `accounting-sync-log:xero:${firstSyncLogId.toLowerCase()}`,
    mirrorKeyFor({ syncLogId: firstSyncLogId, referenceId: 'unused-by-this-key-form' }),
    'the bulk fixture builds the same key the mirror would',
  )
  // WRITTEN IN THE OPPOSITE ORDER TO THEIR IDS: `lpad($2 + 1 - g)` means the first row on disk
  // carries the HIGHEST id. That removes the cheapest way for a fixture to agree with the query by
  // accident.
  await tx.$executeRawUnsafe(
    `INSERT INTO "accounting_events" (
       "id", "type", "sourceEntityType", "sourceEntityId", "businessDate", "status",
       "idempotencyKey", "linesJson", "currency", "externalSystem", "voidBasis", "createdAt", "updatedAt"
     )
     SELECT
       $1 || lpad(($2::int + 1 - g)::text, 5, '0'), 'SALES_INVOICE', 'SalesOrder',
       $1 || lpad(($2::int + 1 - g)::text, 5, '0'),
       TIMESTAMP '2026-06-01 00:00:00', 'VOID',
       'accounting-sync-log:xero:' || lower($1 || lpad(($2::int + 1 - g)::text, 5, '0') || '-s'),
       '[]'::jsonb, 'GBP', 'xero', NULL, now(), now()
     FROM generate_series(1, $2::int) g`,
    prefix,
    count,
  )
  await tx.$executeRawUnsafe(
    `INSERT INTO "accounting_sync_logs" (
       "id", "connector", "type", "status", "referenceType", "referenceId",
       "externalTransactionId", "createdAt"
     )
     SELECT
       $1 || lpad(($2::int + 1 - g)::text, 5, '0') || '-s', 'xero', 'SALES_INVOICE'::"AccountingSyncType",
       'PENDING'::"AccountingSyncStatus", 'SalesOrder', $1 || lpad(($2::int + 1 - g)::text, 5, '0'),
       NULL, now()
     FROM generate_series(1, $2::int) g`,
    prefix,
    count,
  )
}

async function withRollback<T>(fn: (tx: Tx) => Promise<T>, timeout = 180_000): Promise<T> {
  loadEnv()
  const { db } = await import('../../lib/db')
  let captured: T | undefined
  try {
    await db.$transaction(async (tx: unknown) => {
      captured = await fn(tx as Tx)
      throw new RollbackProbe()
    }, { timeout, maxWait: 30_000 })
  } catch (error) {
    if (!(error instanceof RollbackProbe)) throw error
  }
  return captured as T
}

type EventShape = {
  id: string
  reference: string
  status?: string
  voidBasis?: string | null
  externalSystem?: string | null
  type?: string
  sourceEntityType?: string
  businessDate?: Date
  /**
   * o3d-11rf r9 — THE KEY IS THE MIRROR'S IDENTITY, so a fixture that wants to be OWNED by a sync row
   * has to carry the key that row derives. Fixtures used to default to `<id>-key`, an id-shaped
   * string no row could ever produce, and the join paired them anyway because it matched on the four
   * scope columns alone. That is the r9 defect, and it is why these fixtures could not have caught it.
   */
  idempotencyKey?: string
}

async function makeEvent(tx: Tx, shape: EventShape) {
  await tx.accountingEvent.create({
    data: {
      id: shape.id,
      type: shape.type ?? 'SALES_INVOICE',
      sourceEntityType: shape.sourceEntityType ?? 'SalesOrder',
      sourceEntityId: shape.reference,
      businessDate: shape.businessDate ?? new Date('2026-01-01T00:00:00Z'),
      status: shape.status ?? 'VOID',
      idempotencyKey: shape.idempotencyKey ?? `${shape.id}-key`,
      linesJson: [],
      currency: 'GBP',
      externalSystem: shape.externalSystem === undefined ? 'xero' : shape.externalSystem,
      voidBasis: shape.voidBasis ?? null,
    },
  })
}

type SyncShape = {
  id: string
  reference: string
  status?: string
  externalTransactionId?: string | null
  connector?: string
  type?: string
  referenceType?: string
  /** What the row was going to send. The mirror key is derived from it, so it is identity here. */
  payload?: unknown
}

async function makeSyncLog(tx: Tx, shape: SyncShape) {
  await tx.accountingSyncLog.create({
    data: {
      id: shape.id,
      connector: shape.connector ?? 'xero',
      type: shape.type ?? 'SALES_INVOICE',
      status: shape.status ?? 'PENDING',
      referenceType: shape.referenceType ?? 'SalesOrder',
      referenceId: shape.reference,
      externalTransactionId: shape.externalTransactionId ?? null,
      payload: shape.payload === undefined ? undefined : (shape.payload as never),
    },
  })
}

/**
 * The key the mirror would give a row of this shape — asked of the PRODUCTION function, never spelled
 * out here. A fixture that hand-built the string would agree with a SQL derivation that had drifted
 * from the TypeScript one, which is the failure this whole file now exists to make impossible.
 */
function mirrorKeyFor(params: {
  syncLogId?: string
  connector?: string
  type?: string
  referenceType?: string
  referenceId: string
  payload?: unknown
}): string {
  const keys = mirroredAccountingEventIdempotencyKeys({
    syncLogId: params.syncLogId,
    connector: params.connector ?? 'xero',
    type: params.type ?? 'SALES_INVOICE',
    referenceType: params.referenceType ?? 'SalesOrder',
    referenceId: params.referenceId,
    payload: params.payload ?? null,
  })
  assert.ok(keys.length > 0, 'the fixture asked for a key the mirror does not derive')
  return keys[0]
}

/** The whole path a cron run takes: collect (which issues the join) then evaluate. */
async function reportFindings(tx: Tx) {
  const rows = await collectAccountingReconciliationRows(
    tx as unknown as Parameters<typeof collectAccountingReconciliationRows>[0],
  )
  return {
    rows,
    findings: evaluateAccountingReconciliationRows(rows),
  }
}

// ---------------------------------------------------------------------------------------------
// THE RULE, IN THE DATABASE
// ---------------------------------------------------------------------------------------------

/**
 * Every shape is its own document — a distinct `referenceId` — so nothing here can be reported by
 * matching something else's row. The shapes that must NOT be reported are what stop this suite
 * passing against a join that simply pairs every VOID with every sync row.
 */
type Shape = {
  label: string
  event: Omit<EventShape, 'id' | 'reference'>
  syncLogs: Array<Omit<SyncShape, 'id' | 'reference'>>
  reported: boolean
  /** When reported, the sync-row suffixes expected in the finding, in order. */
  expectSyncSuffixes?: number[]
  /**
   * o3d-11rf r9 — WHICH KEY FORM MAKES THIS SHAPE'S EVENT THE ROW'S OWN MIRROR.
   *
   * 'row'     — no payload; the key is `accounting-sync-log:<connector>:<syncLogId>`, so exactly ONE
   *             row can own the event.
   * 'payload' — the row carries an `_idempotencyKey`, and the key is derived from it. ONE live row
   *             only, and that is the DATABASE's rule rather than a choice made here:
   *             `accounting_sync_logs_idempotency_key_uq` is UNIQUE on
   *             (connector, type, referenceType, referenceId, payload->>'_idempotencyKey') for
   *             PENDING/PROCESSING/SYNCED, so two LIVE rows in one scope cannot share that token.
   * 'legacy'  — every sync log carries the same `date` and no `_idempotencyKey`, so all of them derive
   *             the SAME legacy `accounting-sync:<connector>:<type>:<ref>:<date>` key and all of them
   *             own the event. The unique index above does not reach these (its predicate needs the
   *             key to be PRESENT), so this — not 'payload' — is how several live rows legitimately
   *             share one mirror, and it is the form the r9 recommendation named by hand.
   */
  ownership?: 'row' | 'payload' | 'legacy'
}

const SHAPES: Shape[] = [
  {
    label: 'an unexplained VOID with a PENDING row that holds no document id — the whole subject',
    event: {},
    syncLogs: [{ status: 'PENDING' }],
    reported: true,
    expectSyncSuffixes: [0],
    ownership: 'row',
  },
  {
    label: 'PROCESSING is live work too',
    event: {},
    syncLogs: [{ status: 'PROCESSING' }],
    reported: true,
    expectSyncSuffixes: [0],
    ownership: 'row',
  },
  {
    label: 'every contradicting row is named, on ONE finding — the shared LEGACY key',
    event: {},
    syncLogs: [{ status: 'PENDING' }, { status: 'PROCESSING' }],
    reported: true,
    expectSyncSuffixes: [0, 1],
    ownership: 'legacy',
  },
  {
    label: 'a blank document id is no document id, so the row is still work owed',
    event: {},
    syncLogs: [{ status: 'PENDING', externalTransactionId: '   ' }],
    reported: true,
    expectSyncSuffixes: [0],
  },
  {
    // o3d-11rf r10 — AND BLANK MEANS WHAT `.trim()` MEANS. Every TypeScript reader of this column
    // asks `externalTransactionId?.trim()`; this statement asked `btrim(text)`, which strips ordinary
    // spaces only. A tab-and-NBSP id therefore described a DOCUMENT THAT EXISTS to the join alone,
    // and the row it belongs to was dropped out of the live set — the same defect Codex found on the
    // payload token, twenty-five lines further down the same statement.
    label: 'a document id of a TAB and an NBSP is blank too, whatever btrim(text) makes of it',
    event: {},
    syncLogs: [{ status: 'PENDING', externalTransactionId: '\u0009\u00a0' }],
    reported: true,
    expectSyncSuffixes: [0],
  },
  {
    label: 'SYNCED ON ITS OWN is excluded: it has already done its posting, whatever id it kept',
    event: {},
    syncLogs: [{ status: 'SYNCED' }],
    reported: false,
  },
  {
    label: 'a FAILED row is terminal, so no VOID mirror is preventing it',
    event: {},
    syncLogs: [{ status: 'FAILED' }],
    reported: false,
  },
  {
    label: 'and neither is a CANCELLED one',
    event: {},
    syncLogs: [{ status: 'CANCELLED' }],
    reported: false,
  },
  {
    label: 'a live row carrying a document id describes a document that EXISTS (o3d-ju8t)',
    event: {},
    syncLogs: [{ status: 'PENDING', externalTransactionId: 'INV-8' }],
    reported: false,
  },
  {
    label: 'a void a writer explained as a cancellation is not unclassified',
    event: { voidBasis: 'source_cancelled' },
    syncLogs: [{ status: 'PENDING' }],
    reported: false,
  },
  {
    label: 'nor is one explained as a settled attempt — the column is the whole point',
    event: { voidBasis: 'attempt_settled_not_posted' },
    syncLogs: [{ status: 'PENDING' }],
    reported: false,
  },
  {
    label: 'a PENDING event is not a VOID mirror at all',
    event: { status: 'PENDING' },
    syncLogs: [{ status: 'PENDING' }],
    reported: false,
  },
  {
    label: 'a POSTED event is not either',
    event: { status: 'POSTED' },
    syncLogs: [{ status: 'PENDING' }],
    reported: false,
  },
  {
    label: 'a different CONNECTOR is a different document',
    event: {},
    syncLogs: [{ status: 'PENDING', connector: 'retired-ledger' }],
    reported: false,
  },
  {
    label: 'a different TYPE is a different document',
    event: {},
    syncLogs: [{ status: 'PENDING', type: 'CREDIT_NOTE' }],
    reported: false,
  },
  {
    label: 'a different REFERENCE TYPE is a different document',
    event: { sourceEntityType: 'Shipment' },
    syncLogs: [{ status: 'PENDING', referenceType: 'SalesOrder' }],
    reported: false,
  },
  {
    label: 'an event with NO external system matches nothing: SQL equality never matches a NULL',
    event: { externalSystem: null },
    syncLogs: [{ status: 'PENDING' }],
    reported: false,
  },
]

test('o3d-11rf r4: which pairs the contradiction join selects, and which it refuses', { skip }, async () => {
  const run = randomUUID().slice(0, 8)

  const findings = await withRollback(async (tx) => {
    for (const [index, shape] of SHAPES.entries()) {
      const reference = `11rf4-${run}-o${index}`
      const syncLogId = (n: number) => `11rf4-${run}-s${index}-${n}`

      // o3d-11rf r9 — the event carries the key its OWNER derives, asked of the mirror's own builder.
      // A shape that gets this wrong is not a shape the join can report, however its scope reads.
      const ownership = shape.ownership ?? 'payload'
      const payload =
        ownership === 'payload' ? { _idempotencyKey: `11rf4-${run}-doc${index}` }
        : ownership === 'legacy' ? { date: '2026-01-02' }
        : undefined
      if (ownership !== 'legacy') {
        assert.equal(shape.syncLogs.length, 1,
          `${shape.label} — only the legacy key form can be owned by more than one live row`)
      }

      await makeEvent(tx, {
        ...shape.event,
        id: `11rf4-${run}-e${index}`,
        reference,
        // 'row' passes the sync-log id so the PRIMARY key is the row form; 'legacy' withholds it so
        // the primary IS the legacy form. Neither spells a key out.
        idempotencyKey: mirrorKeyFor({
          referenceId: reference,
          payload,
          ...(ownership === 'row' ? { syncLogId: syncLogId(0) } : {}),
        }),
      })
      for (const [n, log] of shape.syncLogs.entries()) {
        await makeSyncLog(tx, { ...log, id: syncLogId(n), reference, payload })
      }
    }
    return (await reportFindings(tx)).findings
  })

  const byEvent = new Map(
    findings.filter((f) => f.code === CONTRADICTION).map((f) => [f.accountingEventId, f]),
  )

  for (const [index, shape] of SHAPES.entries()) {
    const finding = byEvent.get(`11rf4-${run}-e${index}`)
    assert.equal(Boolean(finding), shape.reported, shape.label)
    if (!finding || !shape.expectSyncSuffixes) continue
    assert.deepEqual(
      (finding.details as { syncLogIds: string[] }).syncLogIds,
      shape.expectSyncSuffixes.map((n) => `11rf4-${run}-s${index}-${n}`),
      `${shape.label} — and it names every row whose work the void is blocking`,
    )
  }

  // NOT VACUOUS in either direction: a join that matched everything, or nothing, fails here.
  const expected = SHAPES.filter((shape) => shape.reported).length
  assert.equal(byEvent.size, expected, `exactly ${expected} of the ${SHAPES.length} shapes are contradictions`)
  assert.ok(expected > 0 && expected < SHAPES.length, 'and the fixture really does contain both kinds')

  // A complete list carries no truncation finding; that is what makes a short list mean something.
  assert.equal(findings.some((f) => f.code === TRUNCATED), false)
})

// ---------------------------------------------------------------------------------------------
// THE FINDING ITSELF — the over-cap case Codex asked for by name
// ---------------------------------------------------------------------------------------------

test('o3d-11rf r4: an OLD contradiction beyond the previous 10,000-row page IS reported', { skip }, async () => {
  // THE REGRESSION. The victim's business date is older than every one of the decoys, and there are
  // more decoys than the page the old code loaded. Under `businessDate DESC LIMIT 10,000` the victim
  // is not in the page at all, so the in-memory pairing could never have seen it however correct the
  // pairing was. The decoys are the exact shape Codex named: pre-column cancellation VOIDs, which are
  // non-POSTED and so occupy the page unconditionally, with nothing live beside them.
  const run = randomUUID().slice(0, 8)
  const decoys = PREVIOUS_EVENT_PAGE_CAP + 50

  const { findings, pagedEventIds } = await withRollback(async (tx) => {
    await tx.$executeRawUnsafe(
      `INSERT INTO "accounting_events" (
         "id", "type", "sourceEntityType", "sourceEntityId", "businessDate", "status",
         "idempotencyKey", "linesJson", "currency", "externalSystem", "voidBasis", "createdAt", "updatedAt"
       )
       SELECT
         $1 || g, 'SALES_INVOICE', 'SalesOrder', $1 || g,
         TIMESTAMP '2026-06-01 00:00:00' + (g * INTERVAL '1 second'),
         'VOID', $1 || g || '-key', '[]'::jsonb, 'GBP', 'xero', NULL, now(), now()
       FROM generate_series(1, $2::int) g`,
      `11rf4-decoy-${run}-`,
      decoys,
    )

    // The victim: older than every decoy, unexplained, with live unposted work against it.
    const reference = `11rf4-victim-${run}`
    await makeEvent(tx, {
      id: `11rf4-victim-e-${run}`,
      reference,
      businessDate: new Date('2019-03-04T00:00:00Z'),
      idempotencyKey: mirrorKeyFor({ syncLogId: `11rf4-victim-s-${run}`, referenceId: reference }),
    })
    await makeSyncLog(tx, { id: `11rf4-victim-s-${run}`, reference, status: 'PENDING' })

    // THE PRECONDITION, ASSERTED RATHER THAN ASSUMED: the page the old code loaded, spelled exactly
    // as it spelled it. If the victim were inside this, the test would pass against the unfixed
    // code and would be proving nothing.
    const paged = await tx.accountingEvent.findMany({
      where: {
        OR: [
          { businessDate: { gte: reconciliationLookbackDate(DEFAULT_RECONCILIATION_LOOKBACK_DAYS) } },
          { status: { not: 'POSTED' } },
        ],
      },
      orderBy: { businessDate: 'desc' },
      take: PREVIOUS_EVENT_PAGE_CAP,
      select: { id: true },
    })

    return { findings: (await reportFindings(tx)).findings, pagedEventIds: paged.map((row) => row.id) }
  })

  assert.equal(pagedEventIds.length, PREVIOUS_EVENT_PAGE_CAP, 'the old page really did fill up')
  assert.equal(
    pagedEventIds.includes(`11rf4-victim-e-${run}`),
    false,
    'and the victim is NOT in it — which is the defect, stated as a fact about this fixture',
  )

  const reported = findings.filter((f) => f.code === CONTRADICTION)
  assert.deepEqual(
    reported.map((f) => f.accountingEventId),
    [`11rf4-victim-e-${run}`],
    'the join finds it anyway: the filter is the query, and only what survives it is bounded',
  )
  assert.deepEqual((reported[0].details as { syncLogIds: string[] }).syncLogIds, [`11rf4-victim-s-${run}`])
  assert.equal(findings.some((f) => f.code === TRUNCATED), false, 'one contradiction is not a truncated list')
})

test('o3d-11rf r4: over the bound, the list says how much of it is missing', { skip }, async () => {
  // THE BOUND, AND WHAT HAPPENS AT IT. A silently short list is the original defect one level up, so
  // the operator is told the exact number found — a count taken by the same statement, over the same
  // snapshot, as the page it describes.
  const run = randomUUID().slice(0, 8)
  const over = MAX_VOID_MIRROR_CONTRADICTIONS + 5

  const { findings, surviving } = await withRollback(async (tx) => {
    // The fixture writes its rows in the opposite order to their ids; see `insertContradictions`.
    //
    // IT IS STILL NOT A PROOF THAT THE STATEMENT ORDERS, and the comment says so rather than
    // implying otherwise: deleting the `ORDER BY` from the query leaves this test green either way,
    // because the grouped plan emits its rows in group-key order all on its own. That is a property
    // of one planner on one row count, not of the query, so the ORDER BY is asserted where it can
    // be asserted — on the STATEMENT, in the sibling unit suite. What this test proves is the other
    // half: WHICH 500 of the 505 come back.
    await insertContradictions(tx, `11rf4-many-${run}-`, over)

    const { rows, findings: all } = await reportFindings(tx)
    return { findings: all, surviving: rows.voidMirrorContradictions }
  })

  const reported = findings.filter((f) => f.code === CONTRADICTION)
  assert.equal(reported.length, MAX_VOID_MIRROR_CONTRADICTIONS, 'the page is exactly the bound, not more')
  assert.equal(surviving?.total, over, 'and the count is of what EXISTS, not of what fitted')

  const truncated = findings.filter((f) => f.code === TRUNCATED)
  assert.equal(truncated.length, 1, 'the truncation is said once, as a finding of its own')
  assert.deepEqual(truncated[0].details, {
    reported: MAX_VOID_MIRROR_CONTRADICTIONS,
    total: over,
    limit: MAX_VOID_MIRROR_CONTRADICTIONS,
  })
  assert.match(truncated[0].message, new RegExp(String(over)), 'the number is where an operator reads it')

  // THE PAGE IS THE FIRST bound-many BY ID, not an arbitrary bound-many — asserted over the WHOLE
  // page rather than its ends, so a page that is the right size but the wrong 500 fails. (That the
  // STATEMENT is what orders it, rather than the plan, is asserted in the unit suite; see the note
  // on the fixture above.)
  assert.deepEqual(
    reported.map((f) => f.accountingEventId),
    Array.from(
      { length: MAX_VOID_MIRROR_CONTRADICTIONS },
      (_unused, i) => `11rf4-many-${run}-${String(i + 1).padStart(5, '0')}`,
    ),
    'the first 500 by id, in id order — the same 500 every run',
  )
})

/**
 * o3d-11rf r5 (Codex r4, HIGH) — THE HALF THE r4 TEST ABOVE COULD NOT REACH.
 *
 * The test above stops at the evaluator's array, where all 501 findings exist. An operator never sees
 * that array. They see a PERSISTED run read back through `listAccountingReconciliationRuns`, which
 * returns at most `MAX_RECONCILIATION_FINDINGS_PER_RUN` findings — so the truncation warning, being
 * the 501st, is the row that need not come back, and a test that stopped at the collector would pass
 * against code where it never does.
 *
 * WHY THE REMEDY COULD NOT BE AN ORDERING, PROVED HERE RATHER THAN ASSERTED. The findings of a run
 * are written by one `createMany` inside one transaction, and `createdAt` defaults to
 * CURRENT_TIMESTAMP — transaction start time in PostgreSQL. This test counts the DISTINCT `createdAt`
 * values of a 501-row run and finds ONE. The reader's `ORDER BY "createdAt" ASC LIMIT 500` therefore
 * has nothing to order by, and which 500 come back is whatever the plan emits: prioritising the
 * sentinel by ordering is not available without a new priority column and an ORDER BY on it. Given a
 * migration either way, the fact belongs on the run, where no page can drop it.
 *
 * So this test deliberately asserts NOTHING about whether the warning is in the returned page. That
 * is unspecified, and a test that pinned it would be pinning one plan.
 */
test('o3d-11rf r5: a PERSISTED over-cap run still tells an operator the list is short', { skip }, async () => {
  const run = randomUUID().slice(0, 8)
  const over = MAX_VOID_MIRROR_CONTRADICTIONS + 5

  const observed = await withRollback(async (tx) => {
    await insertContradictions(tx, `11rf5-many-${run}-`, over)

    const { findings } = await reportFindings(tx)
    const report = {
      checkedAt: '2026-09-08T12:00:00.000Z',
      fromDate: '2026-06-10T12:00:00.000Z',
      toDate: '2026-09-08T12:00:00.000Z',
      findings,
      summary: {
        total: findings.length,
        warning: findings.filter((finding: AccountingReconciliationFinding) => finding.severity === 'warning').length,
        critical: findings.filter((finding: AccountingReconciliationFinding) => finding.severity === 'critical').length,
      },
    }

    // The real writer and the real reader, against real PostgreSQL — the two steps between the
    // evaluator and the operator, and the only place the warning can go missing.
    const persisted = await persistAccountingReconciliationReport(report, tx as never)
    const runs = await listAccountingReconciliationRuns(tx as never, {
      limit: MAX_RECONCILIATION_LIST_RUNS,
      includeFindings: true,
    })
    const distinct = await tx.$queryRaw`
      SELECT count(DISTINCT "createdAt")::int AS "distinctCreatedAt"
      FROM "accounting_reconciliation_findings"
      WHERE "runId" = ${persisted.runId}
    ` as Array<{ distinctCreatedAt: number }>

    return {
      evaluated: findings.length,
      runId: persisted.runId,
      reloaded: runs.find((entry) => entry.id === persisted.runId),
      distinctCreatedAt: distinct[0]?.distinctCreatedAt,
    }
  })

  // THE PREMISE, ASSERTED BEFORE ANYTHING IS CONCLUDED FROM IT.
  assert.equal(observed.evaluated, MAX_RECONCILIATION_FINDINGS_PER_RUN + 1,
    'the run overflows the reader by exactly the truncation warning — without that there is nothing to lose')

  const reloaded = observed.reloaded
  assert.ok(reloaded, 'the run was persisted and read back')
  assert.equal(reloaded.findings?.length, MAX_RECONCILIATION_FINDINGS_PER_RUN, 'the reader hands back a capped page')
  assert.equal(reloaded._count?.findings, MAX_RECONCILIATION_FINDINGS_PER_RUN + 1, 'and one written row is not on it')

  // WHY ORDERING WAS NEVER AN OPTION.
  assert.equal(observed.distinctCreatedAt, 1,
    'every finding of a run shares one createdAt, so the reader\'s ORDER BY cannot prefer the sentinel')

  // AND WHAT THE OPERATOR CAN STILL READ, whichever 500 the plan chose.
  const truncations = reloaded.truncations as AccountingReconciliationTruncation[]
  assert.equal(truncations.length, 1, 'the run itself names what was truncated')
  assert.equal(truncations[0].code, TRUNCATED)
  assert.deepEqual(truncations[0].details, {
    reported: MAX_VOID_MIRROR_CONTRADICTIONS,
    total: over,
    limit: MAX_VOID_MIRROR_CONTRADICTIONS,
  }, 'with the exact count taken by the statement that produced the page')
  assert.match(truncations[0].message, new RegExp(String(over)))

  // The run this test wrote must not outlive the probe transaction either.
  loadEnv()
  const { db } = await import('../../lib/db')
  assert.equal(await db.accountingReconciliationRun.count({ where: { id: observed.runId } }), 0,
    'the persisted run rolled back with everything else')
})

/**
 * THE OTHER LEG OF THE SAME COLUMN, AGAINST REAL POSTGRESQL.
 *
 * The test above proves that a run which truncated says so on the run row. It says nothing about the
 * state the whole design rests on: that a run which truncated NOTHING writes `[]` and not SQL NULL,
 * because NULL is reserved for "no writer spoke" — a row from before the column, or from a
 * predecessor binary serving across the deploy. Read `[]` as NULL and a complete run looks unknown;
 * read NULL as `[]` and an unknown run looks complete, which is the failure the column exists to
 * prevent. Only one of those two mistakes is caught by a double, because a double cannot show what
 * PostgreSQL actually stored: `[]::jsonb` and NULL are different rows, and `IS NOT NULL` is the only
 * question that tells them apart. So it is asked here, of the real writer and the real column.
 */
test('o3d-11rf r5: a run with nothing truncated records [] and NOT SQL NULL', { skip }, async () => {
  const observed = await withRollback(async (tx) => {
    const { findings } = await reportFindings(tx)
    const truncating = findings.filter((finding: AccountingReconciliationFinding) => finding.code === TRUNCATED)
    const report = {
      checkedAt: '2026-09-08T12:00:00.000Z',
      fromDate: '2026-06-10T12:00:00.000Z',
      toDate: '2026-09-08T12:00:00.000Z',
      findings,
      summary: {
        total: findings.length,
        warning: findings.filter((finding: AccountingReconciliationFinding) => finding.severity === 'warning').length,
        critical: findings.filter((finding: AccountingReconciliationFinding) => finding.severity === 'critical').length,
      },
    }
    const persisted = await persistAccountingReconciliationReport(report, tx as never)
    const runs = await listAccountingReconciliationRuns(tx as never, {
      limit: MAX_RECONCILIATION_LIST_RUNS,
      includeFindings: false,
    })
    // The column itself, not the reader's rendering of it. `IS NOT NULL` is the whole point.
    const raw = await tx.$queryRaw`
      SELECT "truncations" IS NOT NULL AS "recorded",
             "truncations"::text       AS "payload"
      FROM "accounting_reconciliation_runs"
      WHERE "id" = ${persisted.runId}
    ` as Array<{ recorded: boolean; payload: string | null }>

    return {
      truncatingFindings: truncating.length,
      runId: persisted.runId,
      reloaded: runs.find((entry) => entry.id === persisted.runId),
      recorded: raw[0]?.recorded,
      payload: raw[0]?.payload,
    }
  })

  // THE PRECONDITION, ASSERTED: this run really had nothing to report as truncated, so `[]` below is
  // the recorded-and-complete state and not an accident of a fixture that truncated after all.
  assert.equal(observed.truncatingFindings, 0,
    'the probe transaction produced no truncation finding, which is what makes [] the state under test')

  assert.equal(observed.recorded, true, 'the writer recorded a verdict: the column is NOT NULL')
  assert.equal(observed.payload, '[]', 'and the verdict it recorded is the empty list')
  assert.deepEqual(observed.reloaded?.truncations, [],
    'which is what the reader hands the list view — [] is "recorded, nothing truncated", never unknown')

  loadEnv()
  const { db } = await import('../../lib/db')
  assert.equal(await db.accountingReconciliationRun.count({ where: { id: observed.runId } }), 0,
    'the persisted run rolled back with everything else')
})

// ---------------------------------------------------------------------------------------------
// o3d-11rf r9 (Codex r9, HIGH) — A SHARED SCOPE IS NOT OWNERSHIP OF THE SAME MIRROR
// ---------------------------------------------------------------------------------------------

/**
 * THE DECISIVE TEST, and the one the r4 suite above could not be: every fixture there gave a document
 * ONE sync row and ONE event, so "the event this row owns" and "an event about this row's document"
 * were the same set and no test could tell the two rules apart.
 *
 * WHAT PRODUCTION LOOKS LIKE INSTEAD. A settled attempt and its replacement share all four scope
 * columns, and the database ALLOWS that: `accounting_sync_logs_idempotency_key_uq` only forbids two
 * LIVE rows sharing a payload `_idempotencyKey`, and a CANCELLED row is outside its predicate
 * entirely. Each attempt derives its own mirror key, so the settled one's unexplained VOID says
 * nothing whatever about the live one — whose own mirror is sitting there PENDING and healthy.
 *
 * IT ASSERTS ITS OWN PRECONDITION BY RUNNING THE OLD RULE. The scope-only join is spelled out below
 * and must PAIR them; if it did not, this fixture would never have reached the defect and the test
 * would pass against the unfixed code for the wrong reason.
 */
test('o3d-11rf r9: a VOID mirror is NOT reported against a live row that owns a different mirror', { skip }, async () => {
  const run = randomUUID().slice(0, 8)
  const shared = `11rf9-shared-${run}`
  const other = `11rf9-other-${run}`
  const settledRow = `11rf9-s-settled-${run}`
  const liveRow = `11rf9-s-live-${run}`
  const victimRow = `11rf9-s-victim-${run}`

  const { findings, scopeOnlyPairs, scopes } = await withRollback(async (tx) => {
    // ONE document, TWO attempts. The settled attempt's mirror is VOID and nobody recorded why.
    await makeSyncLog(tx, { id: settledRow, reference: shared, status: 'CANCELLED' })
    await makeEvent(tx, {
      id: `11rf9-e-void-${run}`,
      reference: shared,
      status: 'VOID',
      voidBasis: null,
      idempotencyKey: mirrorKeyFor({ syncLogId: settledRow, referenceId: shared }),
    })

    // The replacement, live and unposted — and its OWN mirror, PENDING and perfectly healthy.
    await makeSyncLog(tx, { id: liveRow, reference: shared, status: 'PENDING' })
    await makeEvent(tx, {
      id: `11rf9-e-live-${run}`,
      reference: shared,
      status: 'PENDING',
      idempotencyKey: mirrorKeyFor({ syncLogId: liveRow, referenceId: shared }),
    })

    // A POSITIVE CONTROL on a different document, so "nothing reported" cannot pass by the query
    // having been narrowed into uselessness.
    await makeSyncLog(tx, { id: victimRow, reference: other, status: 'PENDING' })
    await makeEvent(tx, {
      id: `11rf9-e-victim-${run}`,
      reference: other,
      status: 'VOID',
      voidBasis: null,
      idempotencyKey: mirrorKeyFor({ syncLogId: victimRow, referenceId: other }),
    })

    // THE PRECONDITION: the rule this replaced, spelled as it was spelled, against these very rows.
    const scopeOnly = await tx.$queryRaw`
      SELECT e."id" AS "eventId", l."id" AS "syncLogId"
      FROM "accounting_events" e
      JOIN "accounting_sync_logs" l
        ON l."connector"     = e."externalSystem"
       AND l."type"::text    = e."type"
       AND l."referenceType" = e."sourceEntityType"
       AND l."referenceId"   = e."sourceEntityId"
      WHERE e."status" = 'VOID'
        AND e."voidBasis" IS NULL
        AND l."status"::text = ANY(ARRAY['PENDING', 'PROCESSING']::text[])
        AND (l."externalTransactionId" IS NULL OR btrim(l."externalTransactionId") = '')
        AND e."id" LIKE ${`11rf9-e-%-${run}`}
      ORDER BY e."id", l."id"
    ` as Array<{ eventId: string; syncLogId: string }>

    // And that the two attempts really do share every one of the four columns.
    const scopes = await tx.$queryRaw`
      SELECT "id", "connector", "type"::text AS "type", "referenceType", "referenceId"
      FROM "accounting_sync_logs"
      WHERE "id" IN (${settledRow}, ${liveRow})
      ORDER BY "id"
    ` as Array<Record<string, string>>

    return { findings: (await reportFindings(tx)).findings, scopeOnlyPairs: scopeOnly, scopes }
  })

  assert.equal(scopes.length, 2, 'both attempts exist')
  assert.deepEqual(
    { ...scopes[0], id: undefined },
    { ...scopes[1], id: undefined },
    'the two attempts share all four scope columns — which is what made the old join pair them',
  )
  assert.deepEqual(
    scopeOnlyPairs,
    [
      { eventId: `11rf9-e-victim-${run}`, syncLogId: victimRow },
      { eventId: `11rf9-e-void-${run}`, syncLogId: liveRow },
    ],
    'the OLD scope-only rule pairs the settled attempt’s VOID with the LIVE row it does not own — '
    + 'the false finding, reproduced here so its disappearance below means something',
  )

  const reported = findings.filter((f) => f.code === CONTRADICTION)
  assert.deepEqual(
    reported.map((f) => f.accountingEventId),
    [`11rf9-e-victim-${run}`],
    'ownership reports only the document whose OWN mirror is an unexplained VOID',
  )
  assert.deepEqual(
    (reported[0].details as { syncLogIds: string[] }).syncLogIds,
    [victimRow],
    'and names that document’s own row, not a stranger sharing its scope',
  )
})

/**
 * THE DERIVATION ITSELF, CHECKED AGAINST THE FUNCTION IT REIMPLEMENTS.
 *
 * The join builds mirror keys in SQL because it has to: the pairing must BE the filter, or the bound
 * lands before the question again (see the r4 note at the top of this file). The cost of that is two
 * implementations of one rule, and the only honest mitigation is to make them prove they agree — over
 * every branch `mirroredAccountingEventIdempotencyKeys` has, including the two payload shapes that
 * LOOK like a key and are not one, and the type that is not mirrored at all.
 *
 * EACH SHAPE IS ASSERTED IN BOTH DIRECTIONS: an event carrying a key the function derives IS reported,
 * and an event in the SAME SCOPE carrying a sibling attempt’s key is NOT. Without the negative half
 * every one of these would pass against the scope-only join this replaced.
 */
const PAYLOAD_SHAPES: Array<{ label: string; payload: unknown; keys: number; type?: string }> = [
  { label: 'no payload at all: the sync-log id form, and only that', payload: null, keys: 1 },
  { label: 'a payload key, normalised the way the builder normalises it', payload: { _idempotencyKey: 'Doc/42' }, keys: 1 },
  { label: 'a date and no key: the row form AND the legacy form beside it', payload: { date: '2026-01-02' }, keys: 2 },
  { label: 'a key beats a date, and is then the only key', payload: { _idempotencyKey: 'K1', date: '2026-01-02' }, keys: 1 },
  { label: 'a NUMERIC _idempotencyKey is not a string, so it is not a key', payload: { _idempotencyKey: 77, date: '2026-01-03' }, keys: 2 },
  { label: 'a blank _idempotencyKey is not a key either', payload: { _idempotencyKey: '   ', date: '2026-01-04' }, keys: 2 },
  { label: 'a payload that is not a record at all reads as an empty one', payload: [1, 2], keys: 1 },

  // o3d-11rf r10 (Codex r10, HIGH) — THE SHAPES THIS BATTERY WAS MISSING, AND WHY IT MISSED THEM.
  //
  // Every case above spells "blank" with ORDINARY SPACES, which is the one whitespace character
  // `btrim(text)` happens to strip. So the battery agreed with a SQL derivation that agreed with
  // JavaScript on spaces alone. Each token below is BLANK to `.trim()` and NOT blank to `btrim`: the
  // statement used to read it as a PRESENT payload key, disable both fallback arms, and then
  // normalise the token itself away — deriving NO KEY AT ALL where TypeScript derives two, and
  // dropping a live row out of reconciliation entirely.
  //
  // Each carries a `date` as well, so both fallback forms are asserted: the row key AND the legacy
  // one, which is what Codex asked for by name.
  { label: 'a TAB-only _idempotencyKey is blank, so the row form and the legacy form both stand', payload: { _idempotencyKey: '\u0009', date: '2026-01-05' }, keys: 2 },
  { label: 'a NEWLINE-only one likewise', payload: { _idempotencyKey: '\u000a', date: '2026-01-06' }, keys: 2 },
  { label: 'a CARRIAGE RETURN, and the CRLF pair a pasted value carries', payload: { _idempotencyKey: '\u000d\u000a', date: '2026-01-07' }, keys: 2 },
  { label: 'a VERTICAL TAB and a FORM FEED', payload: { _idempotencyKey: '\u000b\u000c', date: '2026-01-08' }, keys: 2 },
  { label: 'a NON-BREAKING SPACE, which this database\u2019s own ctype class does NOT call whitespace', payload: { _idempotencyKey: '\u00a0', date: '2026-01-09' }, keys: 2 },
  { label: 'a BYTE ORDER MARK, which JavaScript trims and Unicode does not call a space', payload: { _idempotencyKey: '\ufeff', date: '2026-01-10' }, keys: 2 },
  { label: 'an EN QUAD, a Unicode space separator', payload: { _idempotencyKey: '\u2000', date: '2026-01-11' }, keys: 2 },
  { label: 'a LINE SEPARATOR, which is a LineTerminator rather than a space', payload: { _idempotencyKey: '\u2028', date: '2026-01-12' }, keys: 2 },
  { label: 'an IDEOGRAPHIC SPACE', payload: { _idempotencyKey: '\u3000', date: '2026-01-13' }, keys: 2 },
  { label: 'a MIXED RUN of them, leading, trailing and in between', payload: { _idempotencyKey: '\u0009\u000a \u00a0\ufeff\u3000\u000d', date: '2026-01-14' }, keys: 2 },

  // THE OTHER HALF OF THE RULE, AND IT IS A DIFFERENT RULE. Trimming decides whether the token is
  // THERE; the normaliser then COLLAPSES every run of characters outside `[a-z0-9._:-]` to one `-`
  // wherever it sits. A token with whitespace in the middle is PRESENT, so the payload key is the
  // only key — and it is the collapsed form, which is what these two prove.
  { label: 'INTERIOR whitespace is collapsed, not trimmed: the token is present and is the only key', payload: { _idempotencyKey: 'Doc\u000943', date: '2026-01-15' }, keys: 1 },
  { label: 'LEADING and TRAILING whitespace around a real token comes off, and the token stays', payload: { _idempotencyKey: '\u00a0 Doc/44\u000a', date: '2026-01-16' }, keys: 1 },

  // A BLANK DATE, for completeness of the branch rather than for discrimination: this shape cannot
  // tell the two spellings apart, because a date that normalises away drops its key either way (the
  // legacy arm is enabled and then yields NULL). Stated so nobody reads it as evidence it is not.
  { label: 'a whitespace-only date is no date, so the row form stands alone', payload: { date: '\u000b' }, keys: 1 },
]

test('o3d-11rf r9: the SQL key derivation is the TypeScript one, branch for branch', { skip }, async () => {
  const run = randomUUID().slice(0, 8)

  // NOT VACUOUS: the battery must actually exercise the two-key case, or the legacy form is untested.
  assert.ok(PAYLOAD_SHAPES.some((shape) => shape.keys === 2), 'the battery covers a row with two keys')

  const expected: string[] = []
  const findings = await withRollback(async (tx) => {
    for (const [index, shape] of PAYLOAD_SHAPES.entries()) {
      const reference = `11rf9-k-${run}-o${index}`
      const rowId = `11rf9-k-${run}-s${index}`
      const keys = mirroredAccountingEventIdempotencyKeys({
        syncLogId: rowId,
        connector: 'xero',
        type: 'SALES_INVOICE',
        referenceType: 'SalesOrder',
        referenceId: reference,
        payload: shape.payload,
      })
      assert.equal(keys.length, shape.keys, `${shape.label} — the builder yields the stated number of keys`)

      await makeSyncLog(tx, { id: rowId, reference, status: 'PENDING', payload: shape.payload })
      for (const [k, key] of keys.entries()) {
        const eventId = `11rf9-k-${run}-e${index}-${k}`
        await makeEvent(tx, { id: eventId, reference, status: 'VOID', voidBasis: null, idempotencyKey: key })
        expected.push(eventId)
      }
      // The negative half: a sibling attempt's mirror, same document, same four columns, not owned.
      await makeEvent(tx, {
        id: `11rf9-k-${run}-e${index}-ghost`,
        reference,
        status: 'VOID',
        voidBasis: null,
        idempotencyKey: mirrorKeyFor({ syncLogId: `${rowId}-ghost`, referenceId: reference }),
      })
    }

    // A TYPE THAT IS NOT MIRRORED HAS NO MIRROR TO OWN. INVOICE_PAYMENT is a real sync type and it is
    // not in MIRRORED_ACCOUNTING_SYNC_TYPES, so the builder returns nothing for it and neither may the
    // join — even though an event sharing its four columns is sitting right there.
    const unmirroredRef = `11rf9-k-${run}-unmirrored`
    assert.deepEqual(
      mirroredAccountingEventIdempotencyKeys({
        syncLogId: `${unmirroredRef}-s`, connector: 'xero', type: 'INVOICE_PAYMENT',
        referenceType: 'SalesOrder', referenceId: unmirroredRef, payload: null,
      }),
      [], 'the builder mirrors nothing for an unmirrored type',
    )
    await makeSyncLog(tx, { id: `${unmirroredRef}-s`, reference: unmirroredRef, status: 'PENDING', type: 'INVOICE_PAYMENT' })
    await makeEvent(tx, {
      id: `${unmirroredRef}-e`, reference: unmirroredRef, status: 'VOID', voidBasis: null,
      type: 'INVOICE_PAYMENT', idempotencyKey: `accounting-sync-log:xero:${unmirroredRef}-s`,
    })

    // A KEY THE BUILDER CANNOT BUILD. Every part of '!!!' is stripped by the normaliser, so TypeScript
    // THROWS rather than returning a key; SQL yields no key instead, which is the safe direction and
    // the one deliberate divergence between the two. Either way this row owns nothing.
    //
    // o3d-11rf r10 — U+0085 NEL and U+200B ZWSP join it, and they are the NEAR MISSES rather than more
    // of the same. JavaScript does NOT trim either, so both are PRESENT tokens that normalise away,
    // exactly like '!!!'. They are what separates the blank test the statement now asks from the two
    // plausible wrong ones: a `btrim(v, characters)` set built from the trimmable characters holds the
    // bytes C2 and 85, so it eats NEL outright — every database in this estate being SQL_ASCII, where
    // character operations are BYTE operations — and PostgreSQL's ctype-driven `[[:space:]]` calls NEL
    // whitespace wherever the database ctype is a glibc UTF-8 one. Either mistake reads these rows as
    // having no payload key, falls through to the row form, and reports the fallthrough event below.
    const unbuildable = [
      { suffix: 'junk', token: '!!!' },
      { suffix: 'nel', token: '\u0085' },
      { suffix: 'zwsp', token: '\u200b' },
    ]
    for (const [index, { suffix, token }] of unbuildable.entries()) {
      const junkRef = `11rf9-k-${run}-${suffix}`
      assert.throws(() => mirroredAccountingEventIdempotencyKeys({
        syncLogId: `${junkRef}-s`, connector: 'xero', type: 'SALES_INVOICE',
        referenceType: 'SalesOrder', referenceId: junkRef, payload: { _idempotencyKey: token },
      }), /must not be blank/, `a part that normalises away is refused, not silently skipped (${suffix})`)
      // AND IT IS REFUSED FOR THE RIGHT REASON: the token is PRESENT and normalises to nothing, not
      // absent. Without this the NEL and ZWSP rows would prove nothing that '!!!' does not.
      assert.notEqual(token.trim(), '', `${suffix} is not blank to JavaScript — which is what makes it a near miss`)
      await makeSyncLog(tx, { id: `${junkRef}-s`, reference: junkRef, status: 'PENDING', payload: { _idempotencyKey: token } })
      // The two keys a WRONG derivation would reach for, sitting in the row's own scope so that
      // either mistake is a reported finding rather than a silent difference:
      //   • the empty-part key, which is what dropping the blank-part guard produces;
      //   • the sync-log id key, which is what branching on the NORMALISED payload key rather than on
      //     the raw one produces — and what reading the token as BLANK produces too.
      // The builder above throws for every one of these rows, so the right answer is that they own
      // neither. The empty-part key is written once because it has no scope in it to differ by, and
      // `accounting_events.idempotencyKey` is UNIQUE.
      if (index === 0) {
        await makeEvent(tx, {
          id: `${junkRef}-e-empty`, reference: junkRef, status: 'VOID', voidBasis: null,
          idempotencyKey: 'accounting-sync:xero:sales_invoice:',
        })
      }
      await makeEvent(tx, {
        id: `${junkRef}-e-fallthrough`, reference: junkRef, status: 'VOID', voidBasis: null,
        idempotencyKey: `accounting-sync-log:xero:${junkRef}-s`,
      })
    }

    return (await reportFindings(tx)).findings
  })

  assert.deepEqual(
    findings.filter((f) => f.code === CONTRADICTION).map((f) => f.accountingEventId).sort(),
    [...expected].sort(),
    'every key the builder derives is joined on, no key it does not derive is, and the two unbuildable '
    + 'rows own nothing',
  )
})

/**
 * o3d-11rf r10 (Codex r10, HIGH) — THE DECISIVE CASE, AND IT CANNOT BE SEEN FROM TYPESCRIPT.
 *
 * `stringValue` asks JavaScript `.trim()`; the statement asked PostgreSQL `btrim(text)`, which strips
 * ORDINARY SPACES AND NOTHING ELSE. So `_idempotencyKey: "\t"` was ABSENT to TypeScript and PRESENT to
 * SQL. TypeScript fell through to the row key with the legacy date key beside it; SQL took the payload
 * branch, disabled both fallback arms, and then normalised the tab away to NULL — so the row derived
 * NO KEY AT ALL and its unexplained VOID mirror vanished from the report.
 *
 * COMPARING TWO STRINGS IN NODE COULD NOT HAVE SHOWN THIS. The second derivation is a SQL statement,
 * and what it does with a tab is a fact about PostgreSQL. So both sides are asserted here: the keys
 * the production TypeScript function returns, and the events the production statement reports for a
 * row carrying exactly that payload.
 *
 * IT ASSERTS ITS OWN PRECONDITION by running BOTH spellings of "blank" against the token, in the
 * database, and showing they disagree. Without that this fixture might never have reached the defect.
 */
test('o3d-11rf r10: a TAB _idempotencyKey derives the SAME keys in SQL as in TypeScript', { skip }, async () => {
  const run = randomUUID().slice(0, 8)
  const reference = `11rf10-${run}-o`
  const rowId = `11rf10-${run}-s`
  const payload = { _idempotencyKey: '\u0009', date: '2026-02-03' }

  // THE TYPESCRIPT SIDE, from the production function and spelled out so a drift in either is loud.
  const keys = mirroredAccountingEventIdempotencyKeys({
    syncLogId: rowId,
    connector: 'xero',
    type: 'SALES_INVOICE',
    referenceType: 'SalesOrder',
    referenceId: reference,
    payload,
  })
  assert.deepEqual(keys, [
    `accounting-sync-log:xero:${rowId}`,
    `accounting-sync:xero:sales_invoice:salesorder:${reference}:2026-02-03`,
  ], 'a tab is blank to .trim(), so the token is absent and BOTH fallback forms stand')

  const { findings, blankness } = await withRollback(async (tx) => {
    // THE PRECONDITION: the two spellings really do disagree about this token.
    const [row] = await tx.$queryRaw`
      SELECT btrim(${payload._idempotencyKey}::text) = '' AS "blankToBtrim",
             ${payload._idempotencyKey}::text ~ ${ECMASCRIPT_BLANK_PATTERN} AS "blankToJavaScript"
    ` as Array<{ blankToBtrim: boolean; blankToJavaScript: boolean }>

    await makeSyncLog(tx, { id: rowId, reference, status: 'PENDING', payload })
    for (const [n, key] of keys.entries()) {
      await makeEvent(tx, {
        id: `11rf10-${run}-e${n}`, reference, status: 'VOID', voidBasis: null, idempotencyKey: key,
      })
    }
    return { findings: (await reportFindings(tx)).findings, blankness: row }
  })

  assert.equal(blankness.blankToBtrim, false,
    'btrim(text) reads a lone tab as a PRESENT token — the defect, stated as a fact about this fixture')
  assert.equal(blankness.blankToJavaScript, true, 'and the statement now reads it the way .trim() does')

  assert.deepEqual(
    findings.filter((f) => f.code === CONTRADICTION).map((f) => f.accountingEventId).sort(),
    [`11rf10-${run}-e0`, `11rf10-${run}-e1`],
    'SQL derives the same two keys TypeScript does; before r10 it derived none and both rows vanished',
  )
})

/**
 * o3d-11rf r10 — THE WHOLE SET, AND THE NEAR MISSES EITHER SIDE OF IT.
 *
 * The lesson of r10 is that a parity battery proves parity only over the shapes it contains, so this
 * one does not choose shapes at all: it takes EVERY character `String.prototype.trim` strips, from the
 * running engine, and asks PostgreSQL about each one — as raw text and through a jsonb round trip,
 * because the production predicate reads its value out of a jsonb payload.
 *
 * THE DECOYS ARE THE POINT AS MUCH AS THE SET IS. U+0085 NEL and U+200B ZWSP are NOT trimmed by
 * JavaScript, and U+201A is an ordinary punctuation mark. Each is a character one of the plausible
 * wrong spellings gets wrong: `btrim(v, characters)` — the obvious fix — chews NEL and U+201A to
 * nothing, because every database in this estate is SQL_ASCII and its character sets are BYTE sets;
 * and `[[:space:]]` calls NEL whitespace under a UTF-8 ctype while missing NBSP, the BOM and every
 * space separator under this one. That is why the predicate is an alternation of whole characters.
 */
test('o3d-11rf r10: PostgreSQL agrees with JavaScript trim() on every character, and on the near misses', { skip }, async () => {
  const trimmable: string[] = []
  for (let point = 0; point <= 0x10ffff; point++) {
    if (point >= 0xd800 && point <= 0xdfff) continue
    const character = String.fromCodePoint(point)
    if (character.trim() === '') trimmable.push(character)
  }
  assert.ok(trimmable.length > 6, 'the trimmable set reaches well past the ASCII controls')

  const decoys = [
    '\u0085', '\u200b', '\u201a', '\u180e', '!!!', 'a b', 'x', ' x ', '\u3000x', '',
    '\u0009\u000a\u00a0\ufeff', ' \u0009 ',
  ]
  const cases = [...trimmable, ...decoys]

  const observed = await withRollback(async (tx) => await tx.$queryRaw`
    SELECT v,
           (v ~ ${ECMASCRIPT_BLANK_PATTERN}) AS "blankAsText",
           ((jsonb_build_object('_idempotencyKey', v) ->> '_idempotencyKey') ~ ${ECMASCRIPT_BLANK_PATTERN})
             AS "blankViaJsonb",
           ((jsonb_build_object('_idempotencyKey', v) ->> '_idempotencyKey') IS NOT DISTINCT FROM v)
             AS "survivesJsonb",
           (btrim(v) = '') AS "blankToBtrim"
    FROM unnest(${cases}::text[]) AS v
  ` as Array<{ v: string; blankAsText: boolean; blankViaJsonb: boolean; survivesJsonb: boolean; blankToBtrim: boolean }>)

  assert.equal(observed.length, cases.length, 'every case came back')
  const disagreements = observed
    .filter((row) => {
      const blankToJavaScript = row.v.trim() === ''
      return row.blankAsText !== blankToJavaScript || row.blankViaJsonb !== blankToJavaScript || !row.survivesJsonb
    })
    .map((row) => JSON.stringify(row.v))
  assert.deepEqual(disagreements, [],
    'PostgreSQL and JavaScript agree on every one, through jsonb as well as raw text')

  // NOT VACUOUS. The spelling this replaced disagrees with JavaScript on most of these, so a fixture
  // that had reached none of them would show up here as a number that is too small.
  const btrimWrong = observed.filter((row) => row.blankToBtrim !== (row.v.trim() === ''))
  assert.ok(btrimWrong.length >= 20,
    `btrim(text) is wrong on ${btrimWrong.length} of these — the battery really does reach the defect`)
  assert.ok(btrimWrong.some((row) => row.v === '\u0009'), 'a lone tab among them, the character Codex named')
})

/**
 * o3d-11rf r11 (Codex r11, HIGH) — THE SAME DEFECT AS r10, WEARING CASE INSTEAD OF WHITESPACE.
 *
 * `buildAccountingEventIdempotencyKey` lowercases with JavaScript `toLowerCase()`, which is Unicode
 * case mapping. The statement lowercased with PostgreSQL `lower()`, which on this estate's SQL_ASCII
 * / C-ctype databases folds `A`-`Z` and leaves every other byte alone. Almost all of that difference
 * is invisible, because the normaliser then collapses everything outside `[a-z0-9._:-]` to `-` and
 * `á` and `Á` collapse alike. It survives for exactly two characters — the two whose lowercase form
 * contains an ASCII LETTER:
 *
 *   • U+212A KELVIN SIGN, lowercase `k`.
 *   • U+0130 LATIN CAPITAL LETTER I WITH DOT ABOVE, lowercase `i` + U+0307.
 *
 * AND THE CONSEQUENCE IS THE ONE A DETECTOR MAY NOT HAVE. A part of `İ` alone normalises to `i` in
 * TypeScript and to NOTHING in SQL, so `nullif` made the whole key NULL and the row derived no key at
 * all: its unexplained VOID mirror owned nothing, paired with nothing, and vanished from the report.
 * A false NEGATIVE, silently removing exactly the stranded accounting row this reconciliation exists
 * to find.
 *
 * BOTH FORMS ARE HERE because they fail differently. STANDALONE (the whole part is the character) is
 * the key that disappears; EMBEDDED (`a<char>b` inside a referenceId) is the key that comes out
 * DIFFERENT — `a-b` instead of `akb` — and quietly pairs with nothing while its sibling row key still
 * pairs, which is the form that leaves the report looking healthy.
 *
 * IT ASSERTS ITS OWN PRECONDITIONS, in the database, before it concludes anything: that the fold the
 * statement performs leaves these characters alone, and that the spelling WITHOUT the substitutions
 * really does produce a different key — or no key at all — for these exact tokens. Without those, a
 * fixture like this one can pass while reaching nothing.
 *
 * o3d-11rf r13 — AND THE PRECONDITION MUST BE CHOSEN SO THAT IT IS NOT ABOUT THIS ESTATE.
 *
 * An earlier version of this test took its premise from the UNPINNED `lower()` — the pre-r11 spelling
 * — and asserted it leaves U+212A exactly as it found it. That is a fact about the DATABASE'S ctype,
 * not about the statement, and CI proved it: on GitHub's stock `postgres:16` (UTF8, a UTF-8 ctype)
 * unpinned `lower()` folds U+212A to `k` on its own, the premise is false, and the suite went RED for
 * a reason that has nothing to do with the query. `install.sh` creates the application database with
 * a bare `CREATE DATABASE`, so it inherits `template1` — SQL_ASCII/C on this estate, UTF8 with a
 * UTF-8 ctype on a stock Debian initdb — which means the old premise was a coin toss on the host.
 *
 * WHAT WAS MEASURED, four scratch databases, every one of the 1,112,063 code points, in all four
 * positions, PRODUCTION spelling against the TypeScript builder:
 *
 *   SQL_ASCII, libc C/C                  0 divergences
 *   UTF8, libc C.utf8/C.utf8             0 divergences
 *   UTF8, builtin C.UTF-8                0 divergences
 *   UTF8, ICU en-US                      0 divergences
 *
 * So the CONCLUSION is ctype-independent, and `lower(x COLLATE "C")` returned both of these
 * characters unchanged on all four — the pin really does decide the case mapping and not merely the
 * comparison. What varies is only which RIVAL spelling can still demonstrate the old defect:
 *
 *   pre-r11, UNPINNED        SQL_ASCII/C: both characters · UTF8 libc or builtin: U+0130 only ·
 *                            ICU: NEITHER (its `lower()` matches JavaScript on both)
 *   pinned, UNSUBSTITUTED    EXACTLY these two characters on ALL FOUR databases
 *
 * The preconditions below therefore use the second: the production fold with the pin kept and the
 * substitutions removed. That rival fails identically whatever the ctype is, so the fixture's
 * non-vacuity stops depending on the host — and the pre-r11 spelling is still measured, but as a
 * REPORT with a subset assertion, announced loudly when this database cannot demonstrate it, rather
 * than as a premise that can turn a green query red.
 */
const CASE_FOLD_CHARACTERS = [
  { suffix: 'kelvin', character: 'K', label: 'U+212A KELVIN SIGN' },
  { suffix: 'dotted', character: 'İ', label: 'U+0130 LATIN CAPITAL LETTER I WITH DOT ABOVE' },
] as const

/**
 * THE PER-PART NORMALISATION, IN THE TWO HALVES THE STATEMENT SPELLS IT IN — restated here so it can
 * be run over a character the statement itself would never be handed, and PINNED to the production
 * text below so a restatement that has drifted fails instead of quietly measuring the wrong thing.
 * `$2`..`$5` are the four fold substitutions; `$1` is the array of characters being swept.
 */
const FOLD_EXPRESSION = (value: string) =>
  `lower(replace(replace(${value}, $2, $3), $4, $5) ${COLLATION_PIN})`
const COLLAPSE_EXPRESSION = (value: string) =>
  `nullif(regexp_replace(regexp_replace(${value} ${COLLATION_PIN}, '[^a-z0-9._:-]+', '-', 'g'), '^-+|-+$', '', 'g'), '')`

/** The normalisation the statement performed BEFORE r11 — restated so the defect can be measured. */
const UNSUBSTITUTED_NORMALISATION = (value: string) => COLLAPSE_EXPRESSION(`lower(${value})`)

/**
 * o3d-11rf r13 — THE RIVAL WHOSE FAILURE IS THE SAME ON EVERY DATABASE.
 *
 * The production fold with the PIN KEPT and the two substitutions REMOVED. Derived from
 * FOLD_EXPRESSION by deleting its `replace()` pair rather than typed out, and both halves of that
 * deletion are asserted, so a fold whose shape has moved fails here instead of measuring a spelling
 * the statement never had.
 *
 * WHY THIS ONE. Under the pin, `lower()` folds `A`-`Z` and nothing else on ANY encoding, collation
 * provider or ctype — measured on four databases, see the block above CASE_FOLD_CHARACTERS. So this
 * rival gets EXACTLY the two substituted characters wrong everywhere, which makes it a premise about
 * the statement rather than about the host the database was created on.
 */
const PINNED_UNSUBSTITUTED_FOLD = (value: string) => {
  const stripped = FOLD_EXPRESSION(value).replace(`replace(replace(${value}, $2, $3), $4, $5)`, value)
  // A string `.replace` whose pattern is absent changes nothing, and a fold that substituted by other
  // means (`translate`, say) would then pass the two checks below with its substitutions still in it.
  assert.notEqual(stripped, FOLD_EXPRESSION(value),
    `the substitution pair to strip was not found in the fold, which reads: ${stripped}`)
  assert.ok(!stripped.includes('replace('),
    `the substitutions really were stripped from the fold, leaving: ${stripped}`)
  assert.ok(stripped.includes(COLLATION_PIN),
    `and the collation pin really was kept, leaving: ${stripped}`)
  return stripped
}
const PINNED_UNSUBSTITUTED_NORMALISATION = (value: string) =>
  COLLAPSE_EXPRESSION(PINNED_UNSUBSTITUTED_FOLD(value))

/** How this database was created, for the messages that report which branch of the fold ran. */
async function caseMappingContext(tx: Tx) {
  const rows = await tx.$queryRaw`
    SELECT pg_encoding_to_char(encoding) AS "encoding",
           datcollate                    AS "collate",
           datctype                      AS "ctype",
           datlocprovider::text          AS "provider"
    FROM pg_database WHERE datname = current_database()
  ` as Array<{ encoding: string; collate: string; ctype: string; provider: string }>
  const row = rows[0]
  assert.ok(row, 'the database describes its own encoding and ctype')
  return `${row.encoding}, collate ${row.collate}, ctype ${row.ctype}, provider ${row.provider}`
}

/**
 * o3d-11rf r13 — AN UNDEMONSTRABLE HISTORICAL DEFECT IS ANNOUNCED, NOT SKIPPED AND NOT FAILED.
 *
 * PER CHARACTER, so that a part that cannot be demonstrated is announced too: on a UTF-8 ctype the old
 * spelling is still wrong about U+0130 and no longer about U+212A.
 *
 * On an ICU database the pre-r11 spelling agrees with JavaScript on both characters, so there is no
 * old defect left to measure there. That must not fail (the query is fine and is proved fine by the
 * pinned-unsubstituted rival above) and it must not pass in silence either, because a reader of a
 * green log would otherwise believe the historical evidence was collected. Same three channels as
 * `skipUnprovenLocaleHalf`, without the skip: the test goes on to prove the property that does hold.
 */
function announceUndemonstrable(what: string, characters: readonly string[], context: string) {
  if (characters.length === 0) return
  const labels = CASE_FOLD_CHARACTERS.filter((c) => characters.includes(c.character)).map((c) => c.label)
  what = `${what} on ${labels.join(' and ')}`
  const message = `${what} cannot be demonstrated on this database (${context}): its own lower() `
    + 'already agrees with JavaScript on those characters. The pinned-but-unsubstituted rival was '
    + 'used instead, which fails identically on every ctype, so the property IS proved here — only '
    + 'the historical measurement is unavailable.'
  process.stderr.write(`\n!! NOT MEASURED HERE: ${message}\n`)
  if (process.env.GITHUB_ACTIONS === 'true') {
    process.stdout.write(`::warning title=o3d-11rf r11 historical rival not demonstrable::${message}\n`)
  }
  const summary = process.env.GITHUB_STEP_SUMMARY
  if (summary) {
    try {
      appendFileSync(summary, `- **NOT MEASURED HERE (o3d-11rf r11 historical rival):** ${message}\n`)
    } catch {
      // A summary file that cannot be written must not fail the suite; stderr above already said it.
    }
  }
}

/**
 * o3d-11rf r12 — THE FOLD AS IT WAS SPELLED BEFORE THE COLLATION PIN, and the pin PUT IN THE WRONG
 * PLACE. Both are restated from FOLD_EXPRESSION rather than typed out, so a fold that has moved on
 * cannot leave these two measuring a spelling nothing ever had.
 *
 * UNPINNED is r12's defect: `lower()` resolves the DATABASE'S collation, so the locale decides.
 * MISPLACED is the trap that makes the fix worth asserting: `lower(x) COLLATE "C"` parses, warns
 * about nothing, and labels the collation of the RESULT — the fold has already happened.
 */
const UNPINNED_FOLD = (value: string) => FOLD_EXPRESSION(value).replace(` ${COLLATION_PIN})`, ')')
const MISPLACED_PIN_FOLD = (value: string) => `${UNPINNED_FOLD(value)} ${COLLATION_PIN}`

/** Whitespace is not meaning in SQL, and the production statement is wrapped and indented. */
const squash = (sql: string) => sql.replace(/\s+/g, ' ').trim()

/** The one statement the report issues, captured rather than rebuilt. */
async function captureStatement() {
  const captured: { strings?: TemplateStringsArray; values?: unknown[] } = {}
  const client = {
    salesOrder: { async findMany() { return [] } },
    shipment: { async findMany() { return [] } },
    salesOrderRefund: { async findMany() { return [] } },
    accountingSyncLog: { async findMany() { return [] } },
    accountingEvent: { async findMany() { return [] } },
    accountingEventLog: { async findMany() { return [] } },
    // o3d-bnp6: the report issues more than one raw statement now, so this keeps the one that
    // DEFINES the contradiction CTE rather than whichever happened to be called last.
    async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]) {
      if (/\bcontradiction AS \(/.test(strings.join('?'))) {
        assert.equal(captured.strings, undefined, 'the contradiction query is issued once')
        captured.strings = strings
        captured.values = values
      }
      return []
    },
  }
  await collectAccountingReconciliationRows(
    client as unknown as Parameters<typeof collectAccountingReconciliationRows>[0],
  )
  assert.ok(captured.strings, 'the contradiction query is issued at all')
  return { sql: captured.strings.join('?'), values: captured.values ?? [] }
}

/**
 * The part TypeScript builds, from the PRODUCTION builder and never a copy of it. A part that
 * normalises to blank makes that function THROW; the statement yields no part instead, and `nullif`
 * turns the whole key NULL. That is the one deliberate divergence between the two derivations, and
 * mapping the throw onto NULL here is how this sweep states it rather than stepping around it.
 */
function typescriptPart(value: string): string | null {
  try {
    return buildAccountingEventIdempotencyKey([value])
  } catch {
    return null
  }
}

test('o3d-11rf r11: a KELVIN SIGN and a DOTTED CAPITAL I derive the SAME keys in SQL as in TypeScript', { skip }, async () => {
  const run = randomUUID().slice(0, 8)

  // THE TYPESCRIPT SIDE, from the production builder, for every fixture this test is about to write.
  const fixtures = CASE_FOLD_CHARACTERS.flatMap(({ suffix, character, label }) => {
    const standaloneRef = `11rf11-${run}-${suffix}-alone`
    const embeddedRef = `11rf11-${run}-${suffix}-a${character}b`
    return [
      {
        label: `${label}, STANDALONE as the payload token`,
        character,
        rowId: `${standaloneRef}-s`,
        reference: standaloneRef,
        payload: { _idempotencyKey: character },
        // The token the two foldings disagree about, as the statement sees it.
        token: character,
      },
      {
        label: `${label}, EMBEDDED in the referenceId of a legacy-key row`,
        character,
        rowId: `${embeddedRef}-s`,
        reference: embeddedRef,
        payload: { date: '2026-02-03' },
        token: embeddedRef,
      },
    ]
  }).map((fixture) => ({
    ...fixture,
    keys: mirroredAccountingEventIdempotencyKeys({
      syncLogId: fixture.rowId,
      connector: 'xero',
      type: 'SALES_INVOICE',
      referenceType: 'SalesOrder',
      referenceId: fixture.reference,
      payload: fixture.payload,
    }),
  }))

  // NOT VACUOUS: the standalone fixtures must yield the ONE payload key, the embedded ones the row key
  // WITH the legacy key beside it — the second of which is the only one the referenceId reaches.
  assert.deepEqual(fixtures.map((f) => f.keys.length), [1, 2, 1, 2],
    'the builder yields the key forms this fixture is built to exercise')
  assert.deepEqual(
    fixtures.filter((f) => f.keys.length === 1).map((f) => f.keys[0]),
    ['accounting-sync:xero:sales_invoice:k', 'accounting-sync:xero:sales_invoice:i'],
    'a standalone KELVIN SIGN lowercases to k and a standalone dotted capital I to i — in JavaScript',
  )

  const expected = fixtures.flatMap((f) => f.keys.map((_, k) => `${f.rowId}-e${k}`))

  const { findings, folds, derivations, context } = await withRollback(async (tx) => {
    const context = await caseMappingContext(tx)

    // PRECONDITION 1 — THE FOLD THE STATEMENT PERFORMS LEAVES THESE CHARACTERS ALONE, which is why
    // they have to be substituted before it runs. Asked of PostgreSQL, in the statement's own pinned
    // spelling, so the answer is about the query and not about the ctype this database was made with.
    // `lower(v)` beside it is the pre-r11 spelling, measured for the report below, asserted nowhere.
    const folds = await tx.$queryRawUnsafe(
      `SELECT v, lower(v ${COLLATION_PIN}) AS "pinnedFold", lower(v) AS "unpinnedFold"
         FROM unnest($1::text[]) AS v`,
      CASE_FOLD_CHARACTERS.map((c) => c.character),
    ) as Array<{ v: string; pinnedFold: string; unpinnedFold: string }>

    // PRECONDITION 2 — AND IT REACHES THE KEY. Both rivals are run against each fixture's own token,
    // so the difference is measured on the strings this test actually uses: the pinned-unsubstituted
    // spelling (which fails on every ctype) and the pre-r11 unpinned one (which may not).
    const derivations = await tx.$queryRawUnsafe(
      `SELECT v, ${PINNED_UNSUBSTITUTED_NORMALISATION('v')} AS "unsubstituted",
                 ${UNSUBSTITUTED_NORMALISATION('v')} AS "before"
         FROM unnest($1::text[]) AS v`,
      fixtures.map((f) => f.token),
    ) as Array<{ v: string; unsubstituted: string | null; before: string | null }>

    for (const fixture of fixtures) {
      await makeSyncLog(tx, {
        id: fixture.rowId, reference: fixture.reference, status: 'PENDING', payload: fixture.payload,
      })
      for (const [k, key] of fixture.keys.entries()) {
        await makeEvent(tx, {
          id: `${fixture.rowId}-e${k}`, reference: fixture.reference,
          status: 'VOID', voidBasis: null, idempotencyKey: key,
        })
      }
    }

    return { findings: (await reportFindings(tx)).findings, folds, derivations, context }
  })

  for (const { character, label } of CASE_FOLD_CHARACTERS) {
    const observed = folds.find((row) => row.v === character)
    assert.ok(observed, `${label} survived the round trip`)
    assert.equal(observed.pinnedFold, character,
      `${label} — the fold this statement performs, lower(x ${COLLATION_PIN}), leaves it exactly as it `
      + `found it on ${context}, which is why it has to be substituted BEFORE the fold runs`)
    assert.notEqual(character.toLowerCase(), character,
      `${label} — JavaScript toLowerCase() does not. THAT is the disagreement, stated before it is used`)
  }

  // And the disagreement changes the KEY, not merely the character: WITHOUT the substitutions the
  // statement's own pinned fold produces something OTHER than TypeScript for every one of these four
  // tokens. This holds on every encoding and ctype (see the block above), so it is asserted.
  for (const fixture of fixtures) {
    const measured = derivations.find((row) => row.v === fixture.token)
    assert.ok(measured, `${fixture.label} — the unsubstituted derivation was measured`)
    const typescriptPart = fixture.token.trim().toLowerCase()
      .replace(/[^a-z0-9._:-]+/g, '-').replace(/^-+|-+$/g, '')
    assert.notEqual(measured.unsubstituted, typescriptPart,
      `${fixture.label} — the same fold without the substitutions gives `
      + `${JSON.stringify(measured.unsubstituted)} where TypeScript gives `
      + `${JSON.stringify(typescriptPart)} (${context})`)
  }
  assert.ok(derivations.some((row) => row.unsubstituted === null || row.unsubstituted === ''),
    'and for a standalone one it gives NO PART AT ALL, which is how the whole key went NULL — the '
    + 'shape of the false negative, measured rather than described')

  // THE PRE-r11 SPELLING, REPORTED RATHER THAN REQUIRED. Whether the UNPINNED fold can still show the
  // defect depends on this database's ctype: on SQL_ASCII/C it misses both characters, on a UTF-8
  // ctype only U+0130, and on ICU neither. So what is asserted is the CLOSURE — it can never be wrong
  // about anything outside the substituted table — and the announcement carries the rest.
  const historicallyWrong = fixtures.filter((fixture) => {
    const measured = derivations.find((row) => row.v === fixture.token)
    const typescriptPart = fixture.token.trim().toLowerCase()
      .replace(/[^a-z0-9._:-]+/g, '-').replace(/^-+|-+$/g, '')
    return measured?.before !== typescriptPart
  })
  for (const { character, label } of CASE_FOLD_CHARACTERS) {
    const observed = folds.find((row) => row.v === character)
    assert.ok(observed && typeof observed.unpinnedFold === 'string',
      `${label} — what the unpinned fold does here was measured`)
  }
  // AND IT IS WRONG ONLY THROUGH THAT ONE CHARACTER. Each fixture's old derivation must be exactly what
  // follows from what the unpinned fold was measured to do to the fixture's own substituted character,
  // with everything else in the token (already lower case ASCII) left alone and then collapsed.
  for (const fixture of fixtures) {
    const folded = folds.find((row) => row.v === fixture.character)!.unpinnedFold
    const explained = fixture.token.split(fixture.character).join(folded)
      .replace(/[^a-z0-9._:-]+/g, '-').replace(/^-+|-+$/g, '') || null
    assert.equal(derivations.find((row) => row.v === fixture.token)?.before, explained,
      `${fixture.label} — the pre-r11 spelling derives something its lower() of the substituted `
      + `character does not account for (${context})`)
  }
  announceUndemonstrable(
    'the pre-r11 unpinned fold defect',
    CASE_FOLD_CHARACTERS.map((c) => c.character)
      .filter((character) => !historicallyWrong.some((fixture) => fixture.character === character)),
    context,
  )

  assert.deepEqual(
    findings.filter((f) => f.code === CONTRADICTION).map((f) => f.accountingEventId).sort(),
    [...expected].sort(),
    'every key the TypeScript builder derives for these rows is joined on by the production statement',
  )
})

/**
 * o3d-11rf r11 — THE WHOLE PER-PART NORMALISER, OVER THE WHOLE OF UNICODE.
 *
 * Rounds 9, 10 and 11 were all one shape: a SQL reimplementation of a TypeScript function drifting
 * from it — scope, then blankness, then case. Patching the third instance leaves the shape. So this
 * does not test the fold: it runs the ENTIRE per-part normalisation the production statement
 * performs — substitute, fold, collapse, strip, `nullif` — against the PRODUCTION TypeScript builder,
 * for every code point of the running engine, standalone and embedded.
 *
 * Standalone and embedded are different questions and both are asked. Standalone is where a
 * difference EMPTIES the part, and an empty part makes the whole key NULL and the row own nothing —
 * the false negative. Embedded is where it merely yields a DIFFERENT key, which is worse to read,
 * because the row's sibling key still pairs and the report looks healthy.
 *
 * THE RESTATED EXPRESSION IS PINNED TO THE STATEMENT. A test that spells the normalisation out a
 * second time proves parity with its own copy, which is the exact failure this file exists to
 * prevent. So the halves are asserted PRESENT, character for character (whitespace aside), in the
 * statement production actually issues, before a single character is swept through them.
 *
 * U+0000 IS THE ONE EXCLUSION AND IT IS NOT A GAP: PostgreSQL `text` cannot carry a NUL byte and
 * `jsonb` rejects the escape that would produce one, so no key part can ever contain it.
 */
/**
 * THE POSITIONS EACH CHARACTER IS SWEPT IN, and the list is what it is because a shorter one was
 * MEASURED AND FOUND WANTING. With only `v` and `a<v>b`, dropping `-` from the collapse alphabet — a
 * genuine defect, and the exact next-instance shape this sweep exists to catch — survived: a single
 * hyphen is REPLACED BY A HYPHEN, so it reads the same either way, and a run of two never occurred.
 * `a<v><v>b` makes the run; `-<v>-` puts the character against the leading/trailing strip.
 */
const FORMS = [
  { label: 'alone', sql: (v: string) => v, js: (v: string) => v },
  { label: 'embedded', sql: (v: string) => `'a' || ${v} || 'b'`, js: (v: string) => `a${v}b` },
  { label: 'doubled', sql: (v: string) => `'a' || ${v} || ${v} || 'b'`, js: (v: string) => `a${v}${v}b` },
  { label: 'against the strip', sql: (v: string) => `'-' || ${v} || '-'`, js: (v: string) => `-${v}-` },
] as const

/**
 * THE PIN, AND THE FOUR SUBSTITUTION PARAMETERS, read off the statement production actually issues.
 * Extracted so the r11 sweep (this estate's ctype) and the r12 sweep (a Turkish one) prove parity
 * against the SAME restatement, and a fold that has drifted fails BOTH rather than one quietly
 * measuring a spelling the statement no longer has.
 */
async function pinnedNormalisation() {
  const { sql, values } = await captureStatement()
  const production = squash(sql)
  const foldHalf = squash(FOLD_EXPRESSION('part.value').replace(/\$\d/g, '?'))
  const collapseHalf = squash(COLLAPSE_EXPRESSION('folded.value'))
  assert.ok(production.includes(foldHalf),
    `the restated fold is the statement's own: ${foldHalf}`)
  assert.ok(production.includes(collapseHalf),
    `the restated collapse is the statement's own: ${collapseHalf}`)

  // The four substitution parameters come from the statement too, not from a constant beside it.
  const substitutions = values.slice(2, 6) as string[]
  assert.equal(substitutions.length, 4, 'four substitution parameters, read off the real capture')
  assert.ok(substitutions.every((value) => typeof value === 'string'))
  return { production, substitutions }
}

/** Every code point of the running engine, minus the surrogates and U+0000 (see the block above). */
function everyCodePoint(): string[] {
  const characters: string[] = []
  for (let point = 1; point <= 0x10ffff; point++) {
    if (point >= 0xd800 && point <= 0xdfff) continue
    characters.push(String.fromCodePoint(point))
  }
  assert.ok(characters.length > 1_000_000, 'every code point, not a sample')
  return characters
}

/** What a sweep runs its SQL through: a rolled-back transaction here, a scratch database in r12. */
type SweepRunner = (sql: string, params: unknown[]) => Promise<Array<Record<string, string | null> & { v: string }>>

/**
 * Sweep every code point through the PINNED normalisation and through a RIVAL spelling, both in all
 * four FORMS, comparing each with the production TypeScript builder.
 *
 * IT RETURNS WHAT DISAGREED RATHER THAN ASSERTING, because what a rival SHOULD get wrong is the
 * caller's question and the answer is different for each: on this estate's C-ctype database the
 * unsubstituted fold misses exactly the two CASE_FOLD_CHARACTERS, and on a tr-TR database the
 * unpinned fold misses exactly ASCII `I`. A sweep that asserted either number would be wrong on the
 * other database — and the point of r12 is that there IS another database.
 */
async function sweepEveryCodePoint(
  run: SweepRunner,
  substitutions: string[],
  rival: (value: string) => string,
) {
  const characters = everyCodePoint()
  const disagreements: string[] = []
  const rivalWrong: string[] = []
  for (let at = 0; at < characters.length; at += 100_000) {
    const chunk = characters.slice(at, at + 100_000)
    const rows = await run(
      `SELECT v,
              ${FORMS.map(({ sql }, index) => `${COLLAPSE_EXPRESSION(FOLD_EXPRESSION(sql('v')))} AS "f${index}"`).join(',\n              ')},
              ${FORMS.map(({ sql }, index) => `${rival(sql('v'))} AS "r${index}"`).join(',\n              ')}
       FROM unnest($1::text[]) AS v`,
      [chunk, ...substitutions],
    )
    assert.equal(rows.length, chunk.length, 'every character in the chunk came back')
    for (const row of rows) {
      for (const [index, form] of FORMS.entries()) {
        const expected = typescriptPart(form.js(row.v))
        if (row[`f${index}`] !== expected) disagreements.push(`${JSON.stringify(row.v)} ${form.label}`)
        if (row[`r${index}`] !== expected) rivalWrong.push(`${JSON.stringify(row.v)} ${form.label}`)
      }
    }
  }
  const rivalCharacters = [...new Set(rivalWrong.map((entry) => entry.split(' ')[0]))].sort()
  return { disagreements, rivalWrong, rivalCharacters, swept: characters.length }
}

test('o3d-11rf r11: the SQL per-part normalisation IS the TypeScript one, on every code point', { skip }, async () => {
  const { substitutions } = await pinnedNormalisation()

  const { disagreements, unsubstituted, historical, context, swept } = await withRollback(
    async (tx) => {
      const run: SweepRunner = (sql, params) => tx.$queryRawUnsafe(sql, ...params) as ReturnType<SweepRunner>
      // THE RIVAL THAT FAILS THE SAME WAY EVERYWHERE (r13): the statement's own pinned fold with the
      // substitutions removed. This is the sweep the non-vacuity claim rests on.
      const unsubstituted = await sweepEveryCodePoint(run, substitutions, PINNED_UNSUBSTITUTED_NORMALISATION)
      // AND THE PRE-r11 SPELLING, swept for the report rather than for a premise.
      const historical = await sweepEveryCodePoint(run, substitutions, UNSUBSTITUTED_NORMALISATION)
      return {
        disagreements: unsubstituted.disagreements,
        unsubstituted,
        historical,
        context: await caseMappingContext(tx),
        swept: unsubstituted.swept,
      }
    },
    1_800_000,
  )

  assert.deepEqual(disagreements.slice(0, 20), [],
    'the statement derives the same part TypeScript does, for every character, in both positions')
  assert.ok(swept > 1_000_000, 'every code point, not a sample')

  // NOT VACUOUS, AND THE CLAIM IS NOW CTYPE-INDEPENDENT (r13). Drop the substitutions from the fold
  // the statement actually performs and it is wrong about EXACTLY the two substituted characters —
  // measured as such on SQL_ASCII/C, UTF8 libc C.utf8, UTF8 builtin C.UTF-8 and UTF8 ICU alike,
  // because under the pin `lower()` is an ASCII operation on every one of them.
  assert.deepEqual(
    unsubstituted.rivalCharacters,
    [...CASE_FOLD_CHARACTERS.map((c) => JSON.stringify(c.character))].sort(),
    'the fold without its substitutions disagrees on exactly the substituted characters and no others '
    + `— the whole set, and the sweep reaches every one (${context}): `
    + `${unsubstituted.rivalWrong.slice(0, 8).join(', ')}`,
  )
  assert.equal(unsubstituted.rivalWrong.length, CASE_FOLD_CHARACTERS.length * FORMS.length,
    'in every one of the four positions — alone, embedded, doubled and against the strip')

  // THE PRE-r11 SPELLING: a CLOSURE assertion, not an equality. Which of the two it still gets wrong
  // depends on this database's ctype (SQL_ASCII/C both, a UTF-8 ctype only U+0130, ICU neither), and
  // that is exactly why it cannot be a premise — CI's stock postgres:16 is the UTF-8 case.
  const substituted = CASE_FOLD_CHARACTERS.map((c) => JSON.stringify(c.character))
  for (const character of historical.rivalCharacters) {
    assert.ok(substituted.includes(character),
      `the pre-r11 spelling is wrong only about the substituted characters, never about ${character} `
      + `(${context})`)
  }
  announceUndemonstrable(
    'the pre-r11 unpinned fold defect',
    CASE_FOLD_CHARACTERS.map((c) => c.character)
      .filter((character) => !historical.rivalCharacters.includes(JSON.stringify(character))),
    context,
  )

  for (const { character, label } of CASE_FOLD_CHARACTERS) {
    const [alone] = await Promise.resolve([typescriptPart(character)])
    assert.ok(alone, `${label} builds a part in TypeScript — which is what the old spelling lost`)
  }
})

/**
 * o3d-11rf r12 (Codex r12, HIGH) — AND THE CLOSURE ABOVE WAS UNDER ONE LOCALE.
 *
 * r11 walked all 1,112,063 code points and proved the SQL per-part normalisation IS the TypeScript
 * one. It walked them on THIS estate's database. `lower()` resolves the COLLATION of its argument,
 * which for a bare column is whatever the database was created with, so the proof was conditional on
 * a property of the installation that nothing in IMS enforced — and the r11 tests above used to SAY
 * so, until r13 replaced their premise with one that holds on any ctype (see the block above
 * CASE_FOLD_CHARACTERS, and the four-database measurement in it).
 *
 * WHAT THAT COSTS ON A DATABASE THAT IS NOT THIS ESTATE'S. On PostgreSQL created
 * `LOCALE_PROVIDER icu ICU_LOCALE 'tr-TR'`, `lower('I')` is `ı` U+0131 DOTLESS I. `ı` is outside
 * `[a-z0-9._:-]`, so the collapse eats it: `INV-101` derives `-nv-101` in SQL and `inv-101` in
 * TypeScript. That is not two exotic characters — it is EVERY key containing a capital `I`, i.e.
 * whole FAMILIES of mirrors the detector then cannot pair and silently does not report.
 *
 * SO THIS FILE NOW WALKS LOCALES TOO, and it does it on a REAL Turkish database rather than by
 * describing one: a scratch database is created with the ICU `tr-TR` locale, migrated with the
 * repository's own `prisma migrate deploy`, swept, run, and DROPPED in a `finally`.
 *
 * IT ASSERTS ITS PRECONDITIONS BEFORE IT CONCLUDES ANYTHING, and there are three, because without
 * them a green run here would prove only that a database exists:
 *
 *   1. THE DATABASE REALLY IS TURKISH — `lower('I')` on it is `ı`, and on the suite's own database
 *      it is `i`. The difference under test is the LOCALE and not the fixture.
 *   2. WITHOUT THE FIX IT REALLY IS WRONG — the fold as it was spelled before r12, run on that
 *      database over these exact tokens, derives something OTHER than TypeScript does.
 *   3. AND THE PIN HAS TO BE WHERE IT IS — `lower(x) COLLATE "C"`, the spelling a reader reaches for
 *      first, is measured and is STILL WRONG, because it labels the collation of the result after
 *      the fold has already happened.
 *
 * SKIPPED, LOUDLY, where the server cannot make one: a PostgreSQL without ICU has no `tr-TR` to ask
 * about. The skip message says so rather than letting an absent proof read as a passing one.
 */
const TURKISH_ICU_LOCALE = 'tr-TR'

/** `postgres` on the same server as DATABASE_URL, with the same credentials. */
function maintenanceUrl(databaseUrl: string): string {
  const url = new URL(databaseUrl)
  url.pathname = '/postgres'
  url.search = ''
  return url.toString()
}

function scratchUrl(databaseUrl: string, name: string): string {
  const url = new URL(databaseUrl)
  url.pathname = `/${name}`
  return url.toString()
}

type Sql = (sql: string, params?: unknown[]) => Promise<Array<Record<string, never>>>

/**
 * Create a `tr-TR` database, migrate it with THIS worktree's migrations, hand it to `fn`, drop it.
 * Returns `null` — and the caller skips — when the server has no ICU `tr-TR` to create one with.
 */
async function withTurkishDatabase<T>(fn: (run: Sql, name: string) => Promise<T>): Promise<T | null> {
  loadEnv()
  const databaseUrl = process.env.DATABASE_URL as string
  const { Client } = await import('pg')
  const admin = new Client({ connectionString: maintenanceUrl(databaseUrl) })
  await admin.connect()
  const name = `ims_11rf12_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  let created = false
  try {
    // o3d-11rf r13 — THE PROBE WAS PINNED TO ONE POSTGRESQL MAJOR AND DID NOT SAY SO.
    //
    // `pg_collation.colllocale` is a PostgreSQL 17 COLUMN NAME. PostgreSQL 16 — which is what
    // `.github/workflows/schema-guardrails.yml` stands up for its own jobs, and the version this
    // suite is most likely to be pointed at on a runner — calls the same column `colliculocale`
    // (renamed in 17). The old spelling therefore did not return zero rows on a 16: it raised
    // `column "colllocale" does not exist`, so the four locale tests would have gone RED for a
    // reason that has nothing to do with the finding, the first time anyone ran them anywhere but
    // here. Reading the column out of `to_jsonb(c)` asks for a KEY rather than a column, so a name
    // that is absent is NULL instead of an error, and one statement answers on both versions.
    //
    // TWO COUNTS, NOT ONE, because the two ways this can come back empty are not the same fact:
    //   - no ICU collations AT ALL — the server was built without ICU, there is no `tr-TR` to ask
    //     for, and the honest outcome is a skip that says so (see `skipUnprovenLocaleHalf`);
    //   - ICU present but `tr-TR` absent — `tr` is core CLDR, so this is not an image without
    //     Turkish, it is THIS PROBE being wrong (a third column rename, a canonicalisation change).
    //     Skipping on it would silently retire the locale half, so it FAILS instead.
    const { rows } = await admin.query(
      `SELECT count(*) FILTER (
                WHERE coalesce(to_jsonb(c) ->> 'colllocale', to_jsonb(c) ->> 'colliculocale') = $1
              )::int AS "turkish",
              count(*)::int AS "icu"
         FROM pg_collation c
        WHERE c.collprovider = 'i'`,
      [TURKISH_ICU_LOCALE],
    )
    const available = (rows as Array<{ turkish: number; icu: number }>)[0]
    if (!available || available.icu === 0) return null
    assert.ok(available.turkish > 0,
      `this PostgreSQL has ${available.icu} ICU collations but none for ${TURKISH_ICU_LOCALE}. `
      + 'tr is a core CLDR locale, so this is this probe being wrong rather than a server without '
      + 'Turkish — fix the probe. Skipping here would retire the locale half of o3d-11rf r12 silently.')
    // LOCALE 'C' with an ICU locale beside it sets the libc side to C and leaves ICU deciding
    // `lower()` — which is the configuration under test. UTF8 because ICU refuses SQL_ASCII.
    await admin.query(
      `CREATE DATABASE "${name}" TEMPLATE template0 ENCODING UTF8`
      + ` LOCALE_PROVIDER icu ICU_LOCALE '${TURKISH_ICU_LOCALE}' LOCALE 'C'`,
    )
    created = true
    const url = scratchUrl(databaseUrl, name)
    const scratch = new Client({ connectionString: url })
    await scratch.connect()
    try {
      await scratch.query('CREATE EXTENSION IF NOT EXISTS pg_trgm')
      // The repository's own migrations, run by the repository's own CLI — not a hand-built schema,
      // which could differ from the one the statement is written against in exactly the way that
      // would make this test agree with itself.
      const { execFileSync } = await import('node:child_process')
      const root = new URL('../../', import.meta.url).pathname
      try {
        execFileSync(`${root}node_modules/.bin/prisma`, ['migrate', 'deploy'], {
          cwd: root, stdio: 'pipe', env: { ...process.env, DATABASE_URL: url },
        })
      } catch (error) {
        // stdio 'pipe' means the CLI's own diagnosis is on the error, not on the console — and a
        // migration that will not apply to a UTF8/ICU database is exactly what this test would
        // otherwise report as an unexplained failure.
        const { stdout, stderr } = error as { stdout?: Buffer; stderr?: Buffer }
        throw new Error(`prisma migrate deploy failed on the ${TURKISH_ICU_LOCALE} scratch database: `
          + `${stderr?.toString() ?? ''}${stdout?.toString() ?? ''}`)
      }
      const run: Sql = async (sql, params = []) => (await scratch.query(sql, params)).rows
      return await fn(run, name)
    } finally {
      await scratch.end()
    }
  } finally {
    if (created) await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
    await admin.end()
  }
}

/**
 * o3d-11rf r13 — AN ABSENT PROOF MUST NOT READ AS A PASSING ONE.
 *
 * `withTurkishDatabase` returns `null` on a PostgreSQL built without ICU, and the four locale tests
 * then skip. `t.skip()` alone is a line in a TAP stream nobody reads: on a green job it is
 * indistinguishable from a pass, which is the shape of the r13 finding one level down. So the skip
 * ALSO announces itself in the two places a CI reader actually looks:
 *
 *   - `$GITHUB_STEP_SUMMARY`, a file GitHub renders on the job page. This is the reliable one, it is
 *     an ordinary append, and it is what a reviewer sees without opening a log.
 *   - a `::warning::` line, which GitHub turns into a yellow annotation. Best effort — the test
 *     runner may wrap this file's stdout in TAP — so it is never the only channel.
 *   - stderr, unconditionally, so a local run says it too.
 *
 * WHICH HALF IS THEN PROTECTED, stated rather than implied: the eleven non-locale tests still ran
 * against the migrated database; the four `TURKISH-locale` ones did not run at all.
 */
function skipUnprovenLocaleHalf(t: TestContext, half: string) {
  const message = `this PostgreSQL was built without ICU, so no ${TURKISH_ICU_LOCALE} database could `
    + `be created and ${half} is NOT proved on this run. The other tests in this file DID run; the `
    + 'four TURKISH-locale ones did not.'
  process.stderr.write(`\n!! UNPROVEN: ${message}\n`)
  if (process.env.GITHUB_ACTIONS === 'true') {
    process.stdout.write(`::warning title=o3d-11rf locale half not proved::${message}\n`)
  }
  const summary = process.env.GITHUB_STEP_SUMMARY
  if (summary) {
    try {
      appendFileSync(summary, `- **UNPROVEN (o3d-11rf r12 locale half):** ${message}\n`)
    } catch {
      // A summary file that cannot be written must not fail the suite; stderr above already said it.
    }
  }
  t.skip(message)
}

/** `buildAccountingEventIdempotencyKey`'s per-part normalisation, in JavaScript, for one part. */
const typescriptNormalisation = (value: string) =>
  value.trim().toLowerCase().replace(/[^a-z0-9._:-]+/g, '-').replace(/^-+|-+$/g, '')

/**
 * The tokens this round is about, and they are DELIBERATELY ORDINARY: an ASCII capital `I`, standing
 * alone as a payload token and embedded in a referenceId that looks like every other referenceId.
 * r11's two characters were exotic enough to be argued about; these are not.
 */
const TURKISH_TOKENS = ['I', 'INV-101', 'invoice-I', 'ORDER-IIX'] as const

test('o3d-11rf r12: an ordinary ASCII I derives the SAME key on a TURKISH-locale database', { skip }, async (t) => {
  const { substitutions } = await pinnedNormalisation()
  const tokens = [...TURKISH_TOKENS]

  // PRECONDITION 1a, on the suite's OWN database: here `lower()` agrees with JavaScript on `I`.
  // Without this the test cannot say the Turkish result is about the LOCALE.
  const here = await withRollback(async (tx) => tx.$queryRaw`SELECT lower('I') AS "fold"`) as Array<{ fold: string }>
  assert.equal(here[0]?.fold, 'i', "the suite's own database folds I to i — so the difference below is the locale")

  const measured = await withTurkishDatabase(async (run) => {
    // PRECONDITION 1b — the scratch database really is Turkish, and the pin really does move it.
    const [fold] = await run(
      `SELECT lower('I') AS "unpinned", lower('I' ${COLLATION_PIN}) AS "pinned",
              lower('I') ${COLLATION_PIN} AS "misplaced"`,
    ) as unknown as Array<{ unpinned: string; pinned: string; misplaced: string }>

    // PRECONDITIONS 2 and 3, and the fix, over the same tokens in one statement so no fixture can
    // reach one spelling and miss another.
    const derived = await run(
      `SELECT v,
              ${COLLAPSE_EXPRESSION(FOLD_EXPRESSION('v'))}     AS "pinned",
              ${COLLAPSE_EXPRESSION(UNPINNED_FOLD('v'))}       AS "unpinned",
              ${COLLAPSE_EXPRESSION(MISPLACED_PIN_FOLD('v'))}  AS "misplaced"
       FROM unnest($1::text[]) AS v`,
      [tokens, ...substitutions],
    ) as unknown as Array<{ v: string; pinned: string | null; unpinned: string | null; misplaced: string | null }>
    return { fold, derived }
  })

  if (!measured) {
    skipUnprovenLocaleHalf(t, 'the locale half of o3d-11rf r12')
    return
  }
  const { fold, derived } = measured

  assert.equal(fold.unpinned, 'ı',
    'PRECONDITION: on a tr-TR database PostgreSQL folds ASCII I to DOTLESS ı — that is the finding')
  assert.equal(fold.pinned, 'i', `and ${COLLATION_PIN} on the ARGUMENT brings it back to i`)
  assert.equal(fold.misplaced, 'ı',
    `while ${COLLATION_PIN} on the RESULT does not: it labels a fold that has already happened`)

  assert.equal(derived.length, tokens.length, 'every token came back')
  for (const row of derived) {
    const expected = typescriptNormalisation(row.v)
    assert.equal(row.pinned, expected,
      `${JSON.stringify(row.v)} — the pinned statement derives what buildAccountingEventIdempotencyKey does`)
    assert.notEqual(row.unpinned, expected,
      `PRECONDITION: ${JSON.stringify(row.v)} — WITHOUT the pin this database derives `
      + `${JSON.stringify(row.unpinned)} where TypeScript derives ${JSON.stringify(expected)}`)
    assert.notEqual(row.misplaced, expected,
      `PRECONDITION: ${JSON.stringify(row.v)} — with the pin on the RESULT it is still wrong`)
  }
  // The standalone `I` is the shape that kills the WHOLE key: the part empties, `nullif` makes the
  // concatenation NULL, and the row owns no mirror at all.
  const alone = derived.find((row) => row.v === 'I')
  assert.ok(alone && (alone.unpinned === null || alone.unpinned === ''),
    'and a standalone I derived NO PART AT ALL without the pin — the false negative, measured')
})

test('o3d-11rf r12: the WHOLE production statement, run on a TURKISH-locale database', { skip }, async (t) => {
  const run = randomUUID().slice(0, 8)
  // Every fixture's referenceId carries an ordinary capital `I`; the standalone one puts it in the
  // payload token, where an emptied part takes the whole key with it.
  const fixtures = [
    { id: `11rf12-${run}-INV-a`, payload: { _idempotencyKey: 'I' } },
    { id: `11rf12-${run}-INV-b`, payload: { date: '2026-02-03' } },
    { id: `11rf12-${run}-ORDER-IIX`, payload: { date: '2026-02-03' } },
  ].map((fixture) => ({
    ...fixture,
    rowId: `${fixture.id}-s`,
    keys: mirroredAccountingEventIdempotencyKeys({
      syncLogId: `${fixture.id}-s`, connector: 'xero', type: 'SALES_INVOICE',
      referenceType: 'SalesOrder', referenceId: fixture.id, payload: fixture.payload,
    }),
  }))
  // NOT VACUOUS: the keys the builder derives must actually contain the folded `i` this is about.
  assert.ok(fixtures.every((f) => f.keys.length > 0), 'every fixture derives at least one key')
  assert.ok(fixtures.some((f) => f.keys.some((key) => key.endsWith(':i'))),
    'the standalone payload token folds to a bare i in TypeScript — the part that empties in SQL')
  const expected = fixtures.flatMap((f) => f.keys.map((_, k) => `${f.rowId}-e${k}`)).sort()

  const { substitutions } = await pinnedNormalisation()
  // The parts these fixtures' keys are actually built from, so the precondition below is measured on
  // the strings this test uses rather than on a stand-in.
  const tokens = [...new Set(fixtures.flatMap((f) => [f.id, ...Object.values(f.payload)]))]
  assert.ok(tokens.some((token) => /I/.test(token)), 'the fixtures really do carry a capital I')

  const measured = await withTurkishDatabase(async (sql) => {
    // PRECONDITION, ON THIS DATABASE, BEFORE ANYTHING IS CONCLUDED: without the collation pin these
    // exact parts derive something else here. Without it a green run below would prove only that
    // the join works, not that the locale was ever a problem.
    const derived = await sql(
      `SELECT v, ${COLLAPSE_EXPRESSION(UNPINNED_FOLD('v'))} AS "unpinned"
       FROM unnest($1::text[]) AS v`,
      [tokens, ...substitutions],
    ) as unknown as Array<{ v: string; unpinned: string | null }>

    for (const fixture of fixtures) {
      await sql(
        `INSERT INTO "accounting_sync_logs" ("id","connector","type","status","referenceType","referenceId","payload","createdAt")
         VALUES ($1,'xero','SALES_INVOICE'::"AccountingSyncType",'PENDING'::"AccountingSyncStatus",'SalesOrder',$2,$3::jsonb,now())`,
        [fixture.rowId, fixture.id, JSON.stringify(fixture.payload)],
      )
      for (const [k, key] of fixture.keys.entries()) {
        await sql(
          `INSERT INTO "accounting_events" ("id","type","sourceEntityType","sourceEntityId","businessDate","status",
             "idempotencyKey","linesJson","currency","externalSystem","voidBasis","createdAt","updatedAt")
           VALUES ($1,'SALES_INVOICE','SalesOrder',$2,TIMESTAMP '2026-01-01 00:00:00','VOID',$3,'[]'::jsonb,'GBP','xero',NULL,now(),now())`,
          [`${fixture.rowId}-e${k}`, fixture.id, key],
        )
      }
    }

    // THE PRODUCTION COLLECTOR, on that database. The Prisma-model reads are stubbed empty because
    // this test is about the one RAW statement; `$queryRaw` is real and goes to the Turkish server.
    const empty = { async findMany() { return [] } }
    const client = {
      salesOrder: empty, shipment: empty, salesOrderRefund: empty,
      accountingSyncLog: empty, accountingEvent: empty, accountingEventLog: empty,
      async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]) {
        const text = strings.reduce((acc, part, index) => acc + (index ? `$${index}` : '') + part, '')
        return sql(text, values) as unknown as unknown[]
      },
    }
    const rows = await collectAccountingReconciliationRows(
      client as unknown as Parameters<typeof collectAccountingReconciliationRows>[0],
    )
    const found = evaluateAccountingReconciliationRows(rows)
      .filter((finding) => finding.code === CONTRADICTION)
      .map((finding) => finding.accountingEventId)
    return { found, derived }
  })

  if (!measured) {
    skipUnprovenLocaleHalf(t, 'the locale half of o3d-11rf r12')
    return
  }
  const { found, derived } = measured

  // THE PRECONDITION, ASSERTED FIRST. At least one part of these keys derives DIFFERENTLY on this
  // database without the pin — otherwise the conclusion below is about nothing.
  const broken = derived.filter((row) => row.unpinned !== typescriptNormalisation(row.v))
  assert.ok(broken.length > 0,
    'PRECONDITION: without the collation pin this database derives a different part for at least one '
    + `of ${JSON.stringify(tokens)} — it derived ${JSON.stringify(derived)}`)
  assert.ok(broken.some((row) => row.unpinned === null || row.unpinned === ''),
    'and for at least one it derives NO PART AT ALL, which is what takes the whole key with it')

  assert.deepEqual([...found].sort(), expected,
    'on a Turkish-locale database the production statement still pairs every mirror the TypeScript '
    + 'builder\'s keys name — no family of capital-I keys goes missing')
})

/**
 * o3d-11rf r12 — THE OTHER COLLATION THE STATEMENT USED TO INHERIT, AND IT DOES NOT MIS-READ, IT
 * THROWS.
 *
 * The locale half above is about a column read WRONGLY. This is about a column that cannot be read
 * at all. `l."externalTransactionId"` is a text COLUMN, so a regular-expression match on it resolves
 * that COLUMN's collation — and a collation declared `deterministic = false` (an ordinary way to make
 * an identifier column case-insensitive) makes PostgreSQL REFUSE the match: "nondeterministic
 * collations are not supported for regular expressions". Unpinned, an installation that had done
 * that to this column would not lose one finding; the whole reconciliation run would raise.
 *
 * ITS PRECONDITION IS ASSERTED THE ONLY WAY IT CAN BE — by issuing the unpinned predicate against
 * that very column on that very database and requiring it to RAISE. Without that, a green run below
 * would only show that the statement still works on a column nothing had been done to.
 *
 * THE TWO jsonb BLANK TESTS ARE NOT PINNED and this test is why they need not be: they read through
 * `->>`, which yields the DATABASE DEFAULT collation whatever the column underneath is declared as,
 * and PostgreSQL will not let a database default be nondeterministic.
 */
test('o3d-11rf r12: a NONDETERMINISTIC collation on the document-id column does not break the run', { skip }, async (t) => {
  const run = randomUUID().slice(0, 8)
  const rowId = `11rf12-${run}-nd-s`
  const reference = `11rf12-${run}-nd`
  const keys = mirroredAccountingEventIdempotencyKeys({
    syncLogId: rowId, connector: 'xero', type: 'SALES_INVOICE',
    referenceType: 'SalesOrder', referenceId: reference, payload: null,
  })
  assert.equal(keys.length, 1, 'a payload-less row derives the one row key')

  const measured = await withTurkishDatabase(async (sql) => {
    await sql(`CREATE COLLATION "11rf12_nd" (provider = icu, locale = 'und-u-ks-level2', deterministic = false)`)
    // PostgreSQL refuses to retype a column a trigger's WHEN clause reads, so the one trigger that
    // reads this column is dropped and PUT BACK from its own definition — the schema this statement
    // runs against is the migrated one, minus nothing.
    const triggers = await sql(
      `SELECT t.tgname AS "name", pg_get_triggerdef(t.oid) AS "def"
         FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE c.relname = 'accounting_sync_logs' AND NOT t.tgisinternal
          AND pg_get_triggerdef(t.oid) LIKE '%externalTransactionId%'`,
    ) as unknown as Array<{ name: string; def: string }>
    assert.equal(triggers.length, 1, 'exactly one trigger reads this column, and it is put back below')
    await sql(`DROP TRIGGER "${triggers[0].name}" ON "accounting_sync_logs"`)
    await sql(`ALTER TABLE "accounting_sync_logs" ALTER COLUMN "externalTransactionId" TYPE text COLLATE "11rf12_nd"`)
    await sql(triggers[0].def)
    // A TAB document id — r10's case, and the one that makes this test bite: `~` is STRICT, so a
    // NULL externalTransactionId is never handed to the regex and a nondeterministic collation on
    // the column would go unnoticed. This row's id is non-NULL and blank, so the match really runs,
    // and the row is in the live set ONLY BECAUSE it ran and said "blank".
    await sql(
      `INSERT INTO "accounting_sync_logs" ("id","connector","type","status","referenceType","referenceId","externalTransactionId","createdAt")
       VALUES ($1,'xero','SALES_INVOICE'::"AccountingSyncType",'PENDING'::"AccountingSyncStatus",'SalesOrder',$2,E'\\t',now())`,
      [rowId, reference],
    )
    await sql(
      `INSERT INTO "accounting_events" ("id","type","sourceEntityType","sourceEntityId","businessDate","status",
         "idempotencyKey","linesJson","currency","externalSystem","voidBasis","createdAt","updatedAt")
       VALUES ($1,'SALES_INVOICE','SalesOrder',$2,TIMESTAMP '2026-01-01 00:00:00','VOID',$3,'[]'::jsonb,'GBP','xero',NULL,now(),now())`,
      [`${rowId}-e0`, reference, keys[0]],
    )

    // PRECONDITION: the UNPINNED predicate really is refused on this column, on this database.
    let refusal: string | null = null
    try {
      await sql(`SELECT l."externalTransactionId" ~ $1 AS "blank" FROM "accounting_sync_logs" l`, [ECMASCRIPT_BLANK_PATTERN])
    } catch (error) {
      refusal = (error as Error).message
    }
    // And the pinned one is not.
    const [pinned] = await sql(
      `SELECT count(*)::int AS "n" FROM "accounting_sync_logs" l
       WHERE l."externalTransactionId" IS NULL OR l."externalTransactionId" ${COLLATION_PIN} ~ $1`,
      [ECMASCRIPT_BLANK_PATTERN],
    ) as unknown as Array<{ n: number }>

    const empty = { async findMany() { return [] } }
    const client = {
      salesOrder: empty, shipment: empty, salesOrderRefund: empty,
      accountingSyncLog: empty, accountingEvent: empty, accountingEventLog: empty,
      async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]) {
        const text = strings.reduce((acc, part, index) => acc + (index ? `$${index}` : '') + part, '')
        return sql(text, values) as unknown as unknown[]
      },
    }
    const rows = await collectAccountingReconciliationRows(
      client as unknown as Parameters<typeof collectAccountingReconciliationRows>[0],
    )
    const found = evaluateAccountingReconciliationRows(rows)
      .filter((finding) => finding.code === CONTRADICTION)
      .map((finding) => finding.accountingEventId)
    return { refusal, pinned, found }
  })

  if (!measured) {
    skipUnprovenLocaleHalf(t, 'the nondeterministic-collation half of o3d-11rf r12')
    return
  }
  const { refusal, pinned, found } = measured

  assert.ok(refusal && /nondeterministic/i.test(refusal),
    `PRECONDITION: without the pin PostgreSQL refuses the blank test on this column outright — it said ${JSON.stringify(refusal)}`)
  assert.equal(pinned.n, 1, `and with ${COLLATION_PIN} the same predicate answers, and answers correctly`)
  assert.deepEqual(found, [`${rowId}-e0`],
    'so the whole production statement still runs, and still reports the contradiction')
})

test('o3d-11rf r12: every code point again, on a TURKISH-locale database', { skip }, async (t) => {
  const { substitutions } = await pinnedNormalisation()

  const measured = await withTurkishDatabase(async (run) => sweepEveryCodePoint(
    (sql, params) => run(sql, params) as unknown as ReturnType<SweepRunner>,
    substitutions,
    (value) => COLLAPSE_EXPRESSION(UNPINNED_FOLD(value)),
  ))

  if (!measured) {
    skipUnprovenLocaleHalf(t, 'the every-code-point locale half of o3d-11rf r12')
    return
  }
  const { disagreements, rivalWrong, rivalCharacters, swept } = measured

  assert.deepEqual(disagreements.slice(0, 20), [],
    'the pinned statement derives the same part TypeScript does on a tr-TR database too, for every '
    + 'code point, in all four positions')

  // NOT VACUOUS, AND IT IS ALSO THE CLOSURE. The unpinned fold on a Turkish database disagrees with
  // TypeScript on EXACTLY ONE code point — and it is `I`. That is the finding stated as a
  // measurement: r11's exceptions were two characters almost no key contains, and r12's is the
  // ninth letter of the alphabet, in every position a key part can put it.
  assert.deepEqual(rivalCharacters, [JSON.stringify('I')],
    `without the pin this database disagrees on exactly one character, and it is an ordinary ASCII `
    + `capital I: ${rivalWrong.slice(0, 8).join(', ')}`)
  assert.equal(rivalWrong.length, FORMS.length,
    'in every one of the four positions — alone, embedded, doubled and against the strip')
  assert.ok(swept > 1_000_000, 'every code point, not a sample')
})

test('o3d-11rf r4: the probes left the database as they found it', { skip }, async () => {
  loadEnv()
  const { db } = await import('../../lib/db')
  const survivors = await db.accountingEvent.count({ where: { id: { startsWith: '11rf4-' } } })
  assert.equal(survivors, 0, 'every probe above rolled back')
  const r5Survivors = await db.accountingEvent.count({ where: { id: { startsWith: '11rf5-' } } })
  assert.equal(r5Survivors, 0, 'the persistence probe too')
  const r9Survivors = await db.accountingEvent.count({ where: { id: { startsWith: '11rf9-' } } })
  assert.equal(r9Survivors, 0, 'and the ownership probes')
  const r9Rows = await db.accountingSyncLog.count({ where: { id: { startsWith: '11rf9-' } } })
  assert.equal(r9Rows, 0, 'sync rows included — these fixtures write both sides')
  const r10Survivors = await db.accountingEvent.count({ where: { id: { startsWith: '11rf10-' } } })
  assert.equal(r10Survivors, 0, 'and the r10 whitespace probes')
  const r10Rows = await db.accountingSyncLog.count({ where: { id: { startsWith: '11rf10-' } } })
  assert.equal(r10Rows, 0, 'both sides of those too')
  const r11Survivors = await db.accountingEvent.count({ where: { id: { startsWith: '11rf11-' } } })
  assert.equal(r11Survivors, 0, 'and the r11 case-folding probes')
  const r11Rows = await db.accountingSyncLog.count({ where: { id: { startsWith: '11rf11-' } } })
  assert.equal(r11Rows, 0, 'both sides of those as well')
})
