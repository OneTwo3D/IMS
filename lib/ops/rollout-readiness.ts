import { Prisma } from '@/app/generated/prisma/client'
import { db } from '@/lib/db'
import {
  HEALTH_NO_STORE_HEADERS,
  collectAdminHealth,
  type AdminHealthAuthorizer,
  type AdminHealthResponse,
  type HealthCheck,
  type LatestOperationHealthCheck,
} from '@/lib/ops/health'
import {
  runProductionPreflight,
  type PreflightCheck,
  type PreflightResult,
  type PreflightStatus,
} from '@/lib/ops/production-preflight'
import { getWmsDespatchDateReadiness, type WmsDespatchDateStatus } from '@/lib/domain/wms/despatch-flags'
import { checkDefaultReturnWarehouse, type DefaultReturnWarehouseVerdict } from '@/lib/domain/inventory/default-return-warehouse'
import {
  evaluateReconciliationProof,
  mergeTiedNewestRuns,
  type ReconciliationHistory,
  type ReconciliationProof,
} from '@/lib/ops/reconciliation-proof'

type JsonPrimitive = string | number | boolean | null
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue }

const ROLLOUT_READINESS_RESPONSE_VERSION = 1 as const
const DEFAULT_READINESS_TIMEOUT_MS = 10_000
const DEFAULT_READINESS_CACHE_TTL_MS = 30_000
const TERMINAL_ACCOUNTING_RECONCILIATION_RUN_STATUSES = ['COMPLETED', 'FAILED', 'PARTIAL'] as const
/**
 * o3d-6e4v — HOW OLD THE NEWEST RECONCILIATION RUN MAY BE BEFORE ITS ANSWER IS NOT TODAY'S ANSWER.
 *
 * Reconciliation is run by an operator (POST /api/admin/accounting/reconciliation), not on a schedule, so
 * there is no cadence to derive this from. Seven days is a CHOSEN default, stated here as one: it is the
 * longest a clean answer is read as current. A run older than this is a WARNING, not a blocker — the
 * remedy is simply to run reconciliation — and it is reported with its age so the choice is visible.
 */
export const ROLLOUT_RECONCILIATION_MAX_AGE_DAYS = 7
/**
 * How many recorded runs the completeness reader will evaluate after the oldest unresolved truncation.
 * Past it the history is reported as UNEVALUATED (a blocker) rather than read partially as clean.
 */
export const RECONCILIATION_HISTORY_READ_LIMIT = 5_000
const BLOCKING_CRON_JOBS = new Set([
  'account-balance-snapshot',
  'accounting-daily-batch',
  'accounting-sync',
  'invariant-check',
  'mintsoft-stock-sync',
  'mintsoft-webhook-sweeper',
  'shopping-webhook-inbox',
])

const SECRET_KEY_PATTERN = /(authorization|credential|database[_-]?url|password|secret|settings[_-]?encryption[_-]?key|token|api[_-]?key)/i
const SECRET_VALUE_PATTERNS = [
  /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s"'<>]+/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\b[A-Za-z0-9+/]{40,}={0,2}\b/g,
]

export type RolloutReadinessStatus = 'ready' | 'warning' | 'blocked'

export type RolloutReadinessSeverity = 'blocker' | 'warning'

export type RolloutReadinessFinding = {
  id: string
  severity: RolloutReadinessSeverity
  source: string
  message: string
  details?: Record<string, JsonValue>
}

/** The statuses this build writes. A run row may carry ANY string (RUNNING, QUEUED, a future status): everything but COMPLETED blocks. */
export type AccountingReconciliationRunStatus = string
export const KNOWN_ACCOUNTING_RECONCILIATION_RUN_STATUSES = TERMINAL_ACCOUNTING_RECONCILIATION_RUN_STATUSES

export type LatestAccountingReconciliationRun = {
  id: string
  status: AccountingReconciliationRunStatus
  totalCount: number
  warningCount: number
  criticalCount: number
  createdAt: string
  /**
   * o3d-6e4v: the run's interval and its RAW truncation record. The gate never reads `truncations` itself —
   * it hands it to evaluateReconciliationProof, which interprets it only through
   * readReconciliationCompleteness. Absent (undefined) is read as NULL: not recorded.
   */
  fromDate?: string | null
  toDate?: string | null
  truncations?: unknown
  /** Every run that shares this run's createdAt (it is the worst of them); more than one means the order is unprovable. */
  tiedRunIds?: string[]
}

export type RolloutReadinessResponse = {
  version: typeof ROLLOUT_READINESS_RESPONSE_VERSION
  ok: boolean
  status: RolloutReadinessStatus
  checkedAt: string
  staleAfter: string
  cache: {
    ttlMs: number
    hit: boolean
  }
  blockers: RolloutReadinessFinding[]
  warnings: RolloutReadinessFinding[]
  contract: {
    stable: readonly ['version', 'ok', 'status', 'blockers', 'warnings']
    supplementary: readonly ['checks']
  }
  checks: {
    preflight: {
      ok: boolean
      status: PreflightStatus
      checks: PreflightCheck[]
    }
    adminHealth: AdminHealthResponse
    latestAccountingReconciliationRun: LatestAccountingReconciliationRun | null
    /** o3d-6e4v: whether the reconciliation is PROVEN complete across its history, and if not, why. */
    accountingReconciliationProof: ReconciliationProof | null
  }
}

export type RolloutReadinessAdapters = {
  now: () => Date
  runPreflight: () => Promise<PreflightResult>
  collectAdminHealth: () => Promise<AdminHealthResponse>
  /**
   * o3d-6e4v: the newest run AND the history its completeness proof quantifies over, read in ONE consistent snapshot
   * (see getAccountingReconciliationSnapshot). Two separate reads let a reconciliation that lands between them
   * cover the run the first read called newest, which then reads as proven-incomplete with nothing to say why.
   */
  accountingReconciliationSnapshot: () => Promise<AccountingReconciliationSnapshot>
  /**
   * The warehouse despatch-date switch and the daily inventory snapshot cron it depends on. Optional: absent, nothing is judged. Switched on while the cron
   * is off, the switch does not take effect (see lib/domain/wms/despatch-flags.ts), and the report says so.
   */
  despatchDateStatus?: () => Promise<WmsDespatchDateStatus>
  /**
   * The default return warehouse: exactly one active warehouse flagged, ideally QUARANTINE or RESTOCK. Optional: absent, nothing is judged.
   * Without one, a refund with returned quantities restocks nothing and reverses no shipped cost of goods sold.
   */
  defaultReturnWarehouse?: () => Promise<DefaultReturnWarehouseVerdict>
}

export type CollectRolloutReadinessOptions = {
  timeoutMs?: number
  cacheTtlMs?: number
}

let cachedReadiness:
  | {
    expiresAtMs: number
    report: RolloutReadinessResponse
  }
  | null = null

export function createDefaultRolloutReadinessAdapters(): RolloutReadinessAdapters {
  return {
    now: () => new Date(),
    runPreflight: () => runProductionPreflight(),
    collectAdminHealth: () => collectAdminHealth(),
    accountingReconciliationSnapshot: () => getAccountingReconciliationSnapshot(),
    despatchDateStatus: () => getWmsDespatchDateReadiness(),
    defaultReturnWarehouse: () => checkDefaultReturnWarehouse(db),
  }
}

/** Exactly one active default return warehouse is a blocker when zero or several (or the one is inactive); a type other than QUARANTINE or RESTOCK is a warning. Exported for its test. */
export function classifyDefaultReturnWarehouse(verdict: DefaultReturnWarehouseVerdict): RolloutReadinessFinding[] {
  const source = 'default-return-warehouse'
  switch (verdict.status) {
    case 'none':
      return [{ id: 'default-return-warehouse:none', severity: 'blocker', source, message: verdict.message }]
    case 'multiple':
      return [{ id: 'default-return-warehouse:multiple', severity: 'blocker', source, message: verdict.message, details: { codes: verdict.codes } }]
    case 'inactive':
      return [{ id: 'default-return-warehouse:inactive', severity: 'blocker', source, message: verdict.message, details: { code: verdict.code } }]
    case 'ok':
      return [
        ...(verdict.sellableMessage ? [{ id: 'default-return-warehouse:sellable', severity: 'blocker' as const, source, message: verdict.sellableMessage, details: { code: verdict.warehouse.code, availableForSale: verdict.warehouse.availableForSale ?? false, syncToStore: verdict.warehouse.syncToStore ?? false } }] : []),
        ...(verdict.typeWarning ? [{ id: 'default-return-warehouse:type', severity: 'warning' as const, source, message: verdict.typeWarning, details: { code: verdict.warehouse.code, type: verdict.warehouse.type } }] : []),
        ...(verdict.conflictWarning ? [{ id: 'default-return-warehouse:condition-check-conflict', severity: 'warning' as const, source, message: verdict.conflictWarning, details: { code: verdict.warehouse.code } }] : []),
      ]
  }
}

/** A warning when `wms_despatch_date_enabled` is on but the daily inventory snapshot cron is off: the switch is then ignored. Exported for its test. */
export function classifyDespatchDatePrerequisite(status: WmsDespatchDateStatus | null): RolloutReadinessFinding[] {
  if (!status || !status.switchOn) return []
  if (status.snapshotCronEnabled) {
    const findings: RolloutReadinessFinding[] = []
    if (status.lockDateStale) {
      findings.push({
        id: 'wms-despatch-date:lock-date-stale',
        severity: 'warning',
        source: 'wms-despatch-date',
        message: 'wms_despatch_date_enabled is on but the stored accounting lock date is not trusted (it was last read more than 36 hours ago, has no read time, or does not parse), so warehouse despatches are NOT backdated (they are dated at the moment IMS applies them) until the daily accounting batch refreshes it. Check the last accounting batch and the Xero connection.',
        details: { lockDateStale: true },
      })
    }
    if (status.snapshotRunStale) {
      findings.push({
        id: 'wms-despatch-date:snapshot-stale',
        severity: 'warning',
        source: 'wms-despatch-date',
        message: 'wms_despatch_date_enabled is on and the Inventory Snapshot job is enabled, but the latest snapshot run is more than 26 hours old (or there is none). The job is failing or not running, so the despatch floor is an old day and backdated despatches may be moved forward to it. Check the Inventory Snapshot job history.',
        details: { snapshotRunStale: true, latestSnapshotRunAt: status.latestSnapshotRunAt ?? null },
      })
    }
    return findings
  }
  return [{
    id: 'wms-despatch-date:snapshot-cron-disabled',
    severity: 'warning',
    source: 'wms-despatch-date',
    message: 'wms_despatch_date_enabled is on but the daily inventory snapshot job is disabled, so the switch has NO EFFECT: warehouse despatches are dated at the moment IMS applies them. Enable the Inventory Snapshot scheduled job (its run rows bound how far a despatch may be backdated), or turn the switch off.',
    details: { switchOn: status.switchOn, snapshotCronEnabled: status.snapshotCronEnabled },
  }]
}

export async function collectCachedRolloutReadiness(
  adapters: RolloutReadinessAdapters = createDefaultRolloutReadinessAdapters(),
  options: CollectRolloutReadinessOptions = {},
): Promise<RolloutReadinessResponse> {
  const now = adapters.now()
  if (cachedReadiness && cachedReadiness.expiresAtMs > now.getTime()) {
    return {
      ...cachedReadiness.report,
      cache: {
        ...cachedReadiness.report.cache,
        hit: true,
      },
    }
  }

  const report = await collectRolloutReadiness(adapters, options)
  cachedReadiness = {
    expiresAtMs: new Date(report.staleAfter).getTime(),
    report,
  }
  return report
}

export function clearRolloutReadinessCache(): void {
  cachedReadiness = null
}

export async function collectRolloutReadiness(
  adapters: RolloutReadinessAdapters = createDefaultRolloutReadinessAdapters(),
  options: CollectRolloutReadinessOptions = {},
): Promise<RolloutReadinessResponse> {
  const now = adapters.now()
  const checkedAt = now.toISOString()
  const timeoutMs = options.timeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_READINESS_CACHE_TTL_MS
  const staleAfter = new Date(now.getTime() + cacheTtlMs).toISOString()
  const [preflightResult, adminHealthResult, reconciliation, despatchDateResult, returnWarehouseResult] = await Promise.all([
    settleReadinessAdapter('production-preflight', adapters.runPreflight(), timeoutMs),
    settleReadinessAdapter('admin-health', adapters.collectAdminHealth(), timeoutMs),
    collectAccountingReconciliationReadiness(adapters, now, timeoutMs),
    adapters.despatchDateStatus ? settleReadinessAdapter('wms-despatch-date', adapters.despatchDateStatus(), timeoutMs) : Promise.resolve(null),
    adapters.defaultReturnWarehouse ? settleReadinessAdapter('default-return-warehouse', adapters.defaultReturnWarehouse(), timeoutMs) : Promise.resolve(null),
  ])

  const blockers: RolloutReadinessFinding[] = []
  const warnings: RolloutReadinessFinding[] = []
  const preflight = preflightResult.ok
    ? preflightResult.value
    : failedPreflightResult(preflightResult.error)
  const adminHealth = adminHealthResult.ok
    ? adminHealthResult.value
    : unavailableAdminHealth(checkedAt, adminHealthResult.error)

  classifyPreflight(preflight, blockers, warnings)
  classifyAdminHealth(adminHealth, blockers, warnings)
  blockers.push(...reconciliation.blockers)
  warnings.push(...reconciliation.warnings)
  if (despatchDateResult) {
    if (despatchDateResult.ok) warnings.push(...classifyDespatchDatePrerequisite(despatchDateResult.value))
    else warnings.push({ id: 'wms-despatch-date:unreadable', severity: 'warning', source: 'wms-despatch-date', message: 'The despatch-date switch and the inventory snapshot job could not be read, so their prerequisite was not checked.' })
  }
  if (returnWarehouseResult) {
    if (returnWarehouseResult.ok) {
      for (const finding of classifyDefaultReturnWarehouse(returnWarehouseResult.value)) (finding.severity === 'blocker' ? blockers : warnings).push(finding)
    } else {
      blockers.push({ id: 'default-return-warehouse:unreadable', severity: 'blocker', source: 'default-return-warehouse', message: 'The default return warehouse could not be read, so it was not checked (a go-live needs exactly one active default return warehouse).' })
    }
  }
  const latestAccountingReconciliationRun = reconciliation.latest
  const accountingReconciliationProof = reconciliation.proof

  const status: RolloutReadinessStatus = blockers.length > 0
    ? 'blocked'
    : warnings.length > 0
      ? 'warning'
      : 'ready'

  return redactSecrets({
    version: ROLLOUT_READINESS_RESPONSE_VERSION,
    ok: status === 'ready',
    status,
    checkedAt,
    staleAfter,
    cache: {
      ttlMs: cacheTtlMs,
      hit: false,
    },
    blockers,
    warnings,
    contract: {
      stable: ['version', 'ok', 'status', 'blockers', 'warnings'],
      supplementary: ['checks'],
    },
    checks: {
      preflight: {
        ok: preflight.ok,
        status: summarizePreflightStatus(preflight),
        checks: preflight.checks,
      },
      adminHealth,
      latestAccountingReconciliationRun,
      accountingReconciliationProof,
    },
  })
}

export type AccountingReconciliationSnapshot = {
  latest: LatestAccountingReconciliationRun | null
  /** The history read in the SAME snapshot as `latest`, or why it could not be read. */
  history: ReconciliationHistory | { unreadable: string }
}

export type AccountingReconciliationReadiness = {
  latest: LatestAccountingReconciliationRun | null
  proof: ReconciliationProof | null
  blockers: RolloutReadinessFinding[]
  warnings: RolloutReadinessFinding[]
}

/**
 * o3d-6e4v: EVERYTHING THE READINESS VERDICT SAYS ABOUT THE ACCOUNTING RECONCILIATION, in one place so the
 * HTTP endpoint and the executable go/no-go gate (lib/ops/readiness-gate-collect.ts) read the same answer
 * from the same code instead of two copies of it.
 *
 * Completeness is a question about the HISTORY, asked separately from the newest run's status and counts.
 * An adapter that fails is never read as "no run" or "clean": the newest run being unreadable and the
 * history being unreadable are both blockers, because the only thing this establishes is a proof and there
 * is none. (Before o3d-6e4v an unreadable newest-run read was a WARNING, which `?allowWarnings=true`
 * converts to HTTP 200.)
 */
export async function collectAccountingReconciliationReadiness(
  adapters: Pick<RolloutReadinessAdapters, 'accountingReconciliationSnapshot'>,
  now: Date,
  timeoutMs: number = DEFAULT_READINESS_TIMEOUT_MS,
): Promise<AccountingReconciliationReadiness> {
  const blockers: RolloutReadinessFinding[] = []
  const warnings: RolloutReadinessFinding[] = []
  const snapshotResult = await settleReadinessAdapter('accounting-reconciliation', adapters.accountingReconciliationSnapshot(), timeoutMs)
  if (!snapshotResult.ok) {
    blockers.push({
      id: 'readiness-adapter:accounting-reconciliation',
      severity: 'blocker',
      source: 'rollout-readiness',
      message: 'Accounting reconciliation readiness check failed or timed out, so whether the reconciliation is complete was not established.',
      details: { error: summarizeReadinessError(snapshotResult.error) },
    })
    return { latest: null, proof: null, blockers, warnings }
  }
  const { latest, history } = snapshotResult.value
  classifyAccountingReconciliation(latest, blockers, warnings)

  let proof: ReconciliationProof | null = null
  if (latest) {
    if ('unreadable' in history) {
      blockers.push({
        id: 'accounting-reconciliation:completeness-unevaluated',
        severity: 'blocker',
        source: 'accounting-reconciliation',
        message: 'Whether the accounting reconciliation is complete could not be established: its run history could not be read.',
        details: { error: history.unreadable },
      })
    } else {
      proof = evaluateReconciliationProof(latest, history)
      classifyReconciliationProof(proof, blockers, warnings)
    }
    classifyReconciliationAge(latest, now, warnings)
  }
  return { latest, proof, blockers, warnings }
}

/**
 * o3d-65f4b: what an `?allowWarnings=true` override writes to the audit trail: who, when, which warnings.
 * The sink (the activity log) redacts; this module stays free of the auth stack so the CLI gate can import it.
 */
export type ReadinessOverrideAuditEntry = {
  actorId: string
  at: string
  warnings: Array<{ id: string; source: string; message: string }>
}

/**
 * `?allowWarnings=true` turns a warnings-only report into HTTP 200, so it is an OVERRIDE and is gated twice over:
 *  - it needs a signed-in ADMIN (`resolveOverrideActor` returns the admin's user id, or null). Without a resolver, or
 *    without an admin, the request is REFUSED with 403 rather than quietly served without the flag: a caller who
 *    asked for an override and did not get it must be told, not handed a 412 that reads as "the system has warnings".
 *  - it must leave an audit row BEFORE it takes effect. If the row cannot be written the override is not applied
 *    (HTTP 412, header `X-Readiness-Override: not-applied-audit-failed`), because an unrecorded override is the
 *    thing this exists to prevent. Blockers are never overridden, so no row is written for them.
 */
export function createRolloutReadinessHandler({
  authorize,
  collect = collectCachedRolloutReadiness,
  resolveOverrideActor,
  recordOverride,
}: {
  authorize: AdminHealthAuthorizer
  collect?: () => Promise<RolloutReadinessResponse>
  resolveOverrideActor?: () => Promise<{ id: string } | null>
  recordOverride?: (entry: ReadinessOverrideAuditEntry) => Promise<boolean>
}) {
  return async function rolloutReadinessHandler(request?: Request) {
    const denyResponse = await authorize()
    if (denyResponse) return denyResponse

    const allowWarnings = request ? new URL(request.url).searchParams.get('allowWarnings') === 'true' : false
    let actor: { id: string } | null = null
    if (allowWarnings) {
      actor = resolveOverrideActor ? await resolveOverrideActor() : null
      if (!actor) {
        return Response.json(
          { error: 'Forbidden', message: 'allowWarnings=true overrides warnings and requires a signed-in administrator.' },
          { status: 403, headers: HEALTH_NO_STORE_HEADERS },
        )
      }
    }

    const report = await collect()
    let statusCode = report.status === 'ready' ? 200 : 412
    const headers: Record<string, string> = { ...HEALTH_NO_STORE_HEADERS }
    if (report.status === 'warning' && allowWarnings && actor) {
      const recorded = recordOverride
        ? await recordOverride({
          actorId: actor.id,
          at: new Date().toISOString(),
          warnings: report.warnings.map((warning) => ({ id: warning.id, source: warning.source, message: warning.message })),
        }).catch(() => false)
        : false
      if (recorded) {
        statusCode = 200
      } else {
        headers['X-Readiness-Override'] = 'not-applied-audit-failed'
      }
    }
    return Response.json(report, { status: statusCode, headers })
  }
}

type ReconciliationRunReader = ReconciliationHistoryClient

/**
 * The newest run, of ANY status: a RUNNING, queued or unrecognised row newer than the newest finished run is the newest
 * run, and blocks (it is not skipped to find an older clean one). When several runs share the greatest createdAt they are ALL read and merged as their worst
 * member (lib/ops/reconciliation-proof.ts, THE TIE RULE): `findFirst ... orderBy createdAt` picks one of them arbitrarily,
 * and a COMPLETED pick over a PARTIAL tie reads as ready without assessing the run that should block.
 * Raw SQL so the JSON `null` / SQL NULL distinction of `truncations` survives, as in the history reader.
 */
async function readLatestAccountingReconciliationRun(client: ReconciliationRunReader): Promise<LatestAccountingReconciliationRun | null> {
  const rows = await client.$queryRaw<Array<{
    id: string; status: string; totalCount: number; warningCount: number; criticalCount: number
    createdAt: Date; fromDate: Date | null; toDate: Date | null; truncations: unknown; payloadType: string | null
  }>>`
    SELECT "id", "status", "totalCount", "warningCount", "criticalCount", "createdAt", "fromDate", "toDate", "truncations",
           jsonb_typeof("truncations") AS "payloadType"
    FROM "accounting_reconciliation_runs"
    WHERE "createdAt" = (SELECT MAX("createdAt") FROM "accounting_reconciliation_runs")
    ORDER BY "id" ASC
  `
  if (rows.length === 0) return null
  const members = rows.map((row) => ({
    ...row,
    truncations: row.payloadType === 'null' ? { unreadable: 'json-null' } : row.truncations,
  }))
  const merged = mergeTiedNewestRuns(members)
  return {
    id: merged.id,
    status: merged.status as AccountingReconciliationRunStatus,
    totalCount: members.reduce((sum, member) => sum + Number(member.totalCount), 0),
    warningCount: members.reduce((sum, member) => sum + Number(member.warningCount), 0),
    criticalCount: members.reduce((sum, member) => sum + Number(member.criticalCount), 0),
    createdAt: merged.createdAt.toISOString(),
    fromDate: merged.fromDate?.toISOString() ?? null,
    toDate: merged.toDate?.toISOString() ?? null,
    truncations: merged.truncations,
    tiedRunIds: merged.tiedRunIds,
  }
}

/**
 * o3d-6e4v: THE NEWEST RUN AND ITS HISTORY IN ONE SNAPSHOT. A single REPEATABLE READ transaction whose first statement
 * reads the newest run, so the history is read from the same point in time. Read separately, a reconciliation that
 * completes between the two reads can cover the run the first read called newest: the proof then says "not proven,
 * newest run truncated" with no unresolved entry, and (before every not-proven state became a blocker) no finding.
 * `afterLatestRead` is a seam for the interleaving test: it runs between the two reads.
 */
export async function getAccountingReconciliationSnapshot(
  options: { afterLatestRead?: () => Promise<void>; client?: { $transaction: typeof db.$transaction } } = {},
): Promise<AccountingReconciliationSnapshot> {
  const client = options.client ?? db
  return client.$transaction(async (tx) => {
    const latest = await readLatestAccountingReconciliationRun(tx)
    await options.afterLatestRead?.()
    if (!latest) return { latest: null, history: { runs: [], overflow: false, recordedBeforeNewest: false } }
    try {
      return { latest, history: await getAccountingReconciliationHistory(latest, tx) }
    } catch (error) {
      return { latest, history: { unreadable: summarizeReadinessError(error) } }
    }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 10_000, timeout: 30_000 })
}

/**
 * o3d-6e4v — THE RUNS THE COMPLETENESS PROOF QUANTIFIES OVER.
 *
 * 1. The OLDEST run whose record is truncated (a non-empty array) or unreadable (non-NULL and not an
 *    array). If none exists, no truncation needs covering and only the newest run's own record matters.
 * 2. Every run with a non-NULL record created at or after it, oldest first — the only runs that can cover
 *    it. NULL rows are left out: they make no statement, and cannot cover anything.
 * One statement, so no timestamp crosses the driver between them (`createdAt` is a zone-less timestamp,
 * and a round-tripped Date could be re-read in the session's zone).
 * Bounded by RECONCILIATION_HISTORY_READ_LIMIT; one more is read so that overflow is detected, never
 * guessed. Rows of EVERY status are read (only COMPLETED may cover; see COVERING_RUN_STATUSES).
 */
export type ReconciliationHistoryClient = {
  $queryRaw: typeof db.$queryRaw
}

export async function getAccountingReconciliationHistory(
  newest: LatestAccountingReconciliationRun,
  client: ReconciliationHistoryClient = db,
): Promise<ReconciliationHistory> {
  const recordedBefore = await client.$queryRaw<Array<{ found: boolean }>>`
    SELECT EXISTS (
      SELECT 1 FROM "accounting_reconciliation_runs"
      WHERE "truncations" IS NOT NULL
        AND "createdAt" < (SELECT "createdAt" FROM "accounting_reconciliation_runs" WHERE "id" = ${newest.id})
    ) AS "found"
  `
  const recordedBeforeNewest = recordedBefore[0]?.found === true

  // o3d-65f4b: does any legacy NULL row remain besides the run(s) being judged? Computed on every read.
  const judgedIds = newest.tiedRunIds && newest.tiedRunIds.length > 0 ? newest.tiedRunIds : [newest.id]
  const otherNull = await client.$queryRaw<Array<{ found: boolean }>>`
    SELECT EXISTS (
      SELECT 1 FROM "accounting_reconciliation_runs"
      WHERE "truncations" IS NULL
        AND "id" <> ALL(${judgedIds}::text[])
    ) AS "found"
  `
  const otherNullRowsRemain = otherNull[0]?.found === true

  // Raw SQL rather than findMany: Prisma hands back a JSON `null` payload as JS `null`, which is exactly
  // what an SQL NULL looks like — and the two mean different things here. SQL NULL is "not recorded"; a
  // JSON null is a non-NULL record that is not an array, i.e. UNREADABLE. `jsonb_typeof` tells them apart,
  // and a JSON null is passed on as a value readReconciliationCompleteness reads as unreadable.
  const rows = await client.$queryRaw<Array<{
    id: string; status: string; createdAt: Date; fromDate: Date | null; toDate: Date | null; truncations: unknown; payloadType: string
  }>>`
    WITH "oldestUnproven" AS (
      SELECT "createdAt"
      FROM "accounting_reconciliation_runs"
      WHERE "truncations" IS NOT NULL
        -- CASE, not OR: SQL does not promise to short-circuit, and jsonb_array_length ERRORS on a
        -- non-array, which is precisely the unreadable row this must find.
        AND CASE WHEN jsonb_typeof("truncations") = 'array' THEN jsonb_array_length("truncations") > 0 ELSE true END
      ORDER BY "createdAt" ASC, "id" ASC
      LIMIT 1
    )
    SELECT "id", "status", "createdAt", "fromDate", "toDate", "truncations", jsonb_typeof("truncations") AS "payloadType"
    FROM "accounting_reconciliation_runs"
    WHERE "truncations" IS NOT NULL
      -- No unproven run: the subquery is empty, the comparison is NULL, and nothing is returned.
      AND "createdAt" >= (SELECT "createdAt" FROM "oldestUnproven")
    ORDER BY "createdAt" ASC, "id" ASC
    LIMIT ${RECONCILIATION_HISTORY_READ_LIMIT + 1}
  `
  return {
    runs: rows.slice(0, RECONCILIATION_HISTORY_READ_LIMIT).map((row) => ({
      id: row.id,
      status: row.status,
      createdAt: row.createdAt.toISOString(),
      fromDate: row.fromDate?.toISOString() ?? null,
      toDate: row.toDate?.toISOString() ?? null,
      truncations: row.payloadType === 'null' ? { unreadable: 'json-null' } : row.truncations,
    })),
    overflow: rows.length > RECONCILIATION_HISTORY_READ_LIMIT,
    recordedBeforeNewest,
    otherNullRowsRemain,
  }
}

function summarizePreflightStatus(preflight: PreflightResult): PreflightStatus {
  if (preflight.ok) return 'pass'
  return preflight.checks.some((check) => check.status === 'fail') ? 'fail' : 'warn'
}

async function settleReadinessAdapter<T>(
  label: string,
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  try {
    return { ok: true, value: await withReadinessTimeout(promise, timeoutMs, label) }
  } catch (error) {
    console.error(`Rollout readiness ${label} check failed`, error)
    return { ok: false, error }
  }
}

function withReadinessTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | null = null
  const timeoutPromise = new Promise<T>((_, reject) => {
    timeout = setTimeout(() => {
      reject(new Error(`Readiness check timed out: ${label}`))
    }, timeoutMs)
  })

  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timeout) clearTimeout(timeout)
  })
}

function failedPreflightResult(error: unknown): PreflightResult {
  return {
    ok: false,
    checks: [
      {
        id: 'rollout-readiness-preflight',
        name: 'rollout-readiness preflight adapter',
        status: 'fail',
        message: `Production preflight readiness check failed or timed out: ${summarizeReadinessError(error)}`,
      },
    ],
  }
}

function unavailableAdminHealth(checkedAt: string, error: unknown): AdminHealthResponse {
  const message = `Admin health readiness check failed or timed out: ${summarizeReadinessError(error)}`
  const warningLatest = {
    status: 'warning' as const,
    checkedAt,
    message,
    lastRunAt: null,
    lastStatus: null,
    reference: null,
  }
  return {
    ok: false,
    status: 'down',
    checkedAt,
    app: {
      version: 'unknown',
      commitSha: null,
    },
    checks: {
      database: {
        status: 'error',
        checkedAt,
        message,
      },
      migrations: warningLatest,
      writableDirectories: [],
      latestBackup: warningLatest,
      latestAccountingBatch: warningLatest,
      latestWooCommerceSync: warningLatest,
      latestFxSync: warningLatest,
      integrationOutbox: {
        status: 'warning',
        checkedAt,
        message,
      },
      latestInvariantCheck: {
        ...warningLatest,
        criticalCount: 0,
        countShape: 'mismatch',
      },
      latestWmsStockSync: warningLatest,
      mintsoftWebhookQueue: {
        status: 'warning',
        checkedAt,
        message,
      },
      accountingEvents: {
        status: 'warning',
        checkedAt,
        message,
      },
      cronFreshness: {
        status: 'warning',
        checkedAt,
        message,
        jobs: {},
      },
      fileScanner: {
        status: 'warning',
        checkedAt,
        message,
      },
    },
  }
}

function summarizeReadinessError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.slice(0, 200)
}

function classifyPreflight(
  preflight: PreflightResult,
  blockers: RolloutReadinessFinding[],
  warnings: RolloutReadinessFinding[],
): void {
  for (const check of preflight.checks) {
    if (check.status === 'pass') continue
    const finding = {
      id: `preflight:${check.id}`,
      source: 'production-preflight',
      message: check.message,
      details: {
        checkId: check.id,
        name: check.name,
        status: check.status,
      },
    }
    if (check.status === 'fail') {
      blockers.push({ ...finding, severity: 'blocker' })
    } else {
      warnings.push({ ...finding, severity: 'warning' })
    }
  }
}

function classifyAdminHealth(
  health: AdminHealthResponse,
  blockers: RolloutReadinessFinding[],
  warnings: RolloutReadinessFinding[],
): void {
  if (health.status === 'down') {
    blockers.push({
      id: 'admin-health:down',
      severity: 'blocker',
      source: 'admin-health',
      message: 'Admin health reports a down status.',
      details: { status: health.status },
    })
  } else if (health.status === 'degraded') {
    warnings.push({
      id: 'admin-health:degraded',
      severity: 'warning',
      source: 'admin-health',
      message: 'Admin health reports a degraded status.',
      details: { status: health.status },
    })
  }

  const { checks } = health
  classifyHealthCheck('database', checks.database, blockers, warnings, 'Database connectivity is not healthy.')
  classifyStoragePaths(checks.writableDirectories, blockers, warnings)
  classifyLatestBackup(checks.latestBackup, blockers, warnings)
  classifyLatestOperation(
    'migrations',
    'database-migrations',
    checks.migrations,
    warnings,
    'Latest migration state needs review.',
  )
  classifyLatestOperation(
    'latest-accounting-batch',
    'accounting-batch',
    checks.latestAccountingBatch,
    warnings,
    'Latest accounting batch evidence needs review.',
  )
  classifyLatestOperation(
    'latest-woocommerce-sync',
    'shopping-sync',
    checks.latestWooCommerceSync,
    warnings,
    'Latest WooCommerce sync evidence needs review.',
  )
  classifyLatestOperation(
    'latest-fx-sync',
    'fx-sync',
    checks.latestFxSync,
    warnings,
    'Latest FX sync evidence needs review.',
  )
  classifyInvariantCheck(checks.latestInvariantCheck, blockers, warnings)
  classifyLatestOperation(
    'latest-wms-stock-sync',
    'wms-stock-sync',
    checks.latestWmsStockSync,
    warnings,
    'Latest WMS stock sync evidence needs review.',
  )
  classifyIntegrationOutbox(checks.integrationOutbox, blockers, warnings)
  classifyMintsoftWebhookQueue(checks.mintsoftWebhookQueue, blockers, warnings)
  classifyAccountingEvents(checks.accountingEvents, blockers, warnings)
  classifyCronFreshness(checks.cronFreshness, blockers, warnings)
  classifyFileScanner(checks.fileScanner, warnings)
}

function classifyHealthCheck(
  id: string,
  check: HealthCheck,
  blockers: RolloutReadinessFinding[],
  warnings: RolloutReadinessFinding[],
  defaultMessage: string,
): void {
  if (check.status === 'ok') return
  const target = check.status === 'error' ? blockers : warnings
  target.push({
    id,
    severity: check.status === 'error' ? 'blocker' : 'warning',
    source: 'admin-health',
    message: check.message ?? defaultMessage,
    details: healthCheckDetails(check),
  })
}

function classifyFileScanner(
  check: HealthCheck,
  warnings: RolloutReadinessFinding[],
): void {
  if (check.status === 'ok') return
  warnings.push({
    id: 'file-scanner',
    severity: 'warning',
    source: 'file-scanner',
    message: check.message ?? 'File scanner status needs review.',
    details: healthCheckDetails(check),
  })
}

function classifyStoragePaths(
  checks: AdminHealthResponse['checks']['writableDirectories'],
  blockers: RolloutReadinessFinding[],
  warnings: RolloutReadinessFinding[],
): void {
  for (const check of checks) {
    if (check.status === 'ok') continue
    const target = check.status === 'error' ? blockers : warnings
    target.push({
      id: `storage-path:${check.label}`,
      severity: check.status === 'error' ? 'blocker' : 'warning',
      source: 'storage',
      message: check.message ?? `${check.label} storage path is not writable.`,
      details: {
        label: check.label,
        status: check.status,
        writable: check.writable,
      },
    })
  }
}

function classifyLatestBackup(
  check: LatestOperationHealthCheck,
  blockers: RolloutReadinessFinding[],
  warnings: RolloutReadinessFinding[],
): void {
  if (check.status === 'ok') return
  const missingBackup = check.lastRunAt == null
  const target = missingBackup || check.status === 'error' ? blockers : warnings
  target.push({
    id: missingBackup
      ? 'latest-backup:missing'
      : check.status === 'error'
        ? 'latest-backup:error'
        : 'latest-backup:warning',
    severity: target === blockers ? 'blocker' : 'warning',
    source: 'backup',
    message: check.message ?? (missingBackup ? 'No backup evidence found.' : 'Latest backup evidence needs review.'),
    details: latestOperationDetails(check),
  })
}

function classifyLatestOperation(
  id: string,
  source: string,
  check: LatestOperationHealthCheck,
  warnings: RolloutReadinessFinding[],
  defaultMessage: string,
): void {
  if (check.status === 'ok') return
  warnings.push({
    id,
    severity: 'warning',
    source,
    message: check.message ?? defaultMessage,
    details: latestOperationDetails(check),
  })
}

function classifyInvariantCheck(
  check: AdminHealthResponse['checks']['latestInvariantCheck'],
  blockers: RolloutReadinessFinding[],
  warnings: RolloutReadinessFinding[],
): void {
  if (check.criticalCount > 0) {
    blockers.push({
      id: 'latest-invariant-check:critical',
      severity: 'blocker',
      source: 'invariants',
      message: check.message ?? 'Latest invariant check reported critical findings.',
      details: latestOperationDetails(check),
    })
    return
  }

  // o3d-65f4b: a run EXISTS but its count payload cannot be read, so whether it found anything critical is unknown.
  // That is a blocker no override passes (`?allowWarnings=true`; the CLI gate's acceptance file only covers findings
  // the gate labels warnings). "No run found" (lastRunAt null) keeps its warning.
  if (check.countShape === 'mismatch' && check.lastRunAt !== null) {
    blockers.push({
      id: 'latest-invariant-check:count-shape-unreadable',
      severity: 'blocker',
      source: 'invariants',
      message: check.message ?? 'Latest invariant check count payload is unrecognized, so its critical count is unknown.',
      details: latestOperationDetails(check),
    })
    return
  }

  if (check.status !== 'ok') {
    warnings.push({
      id: 'latest-invariant-check',
      severity: 'warning',
      source: 'invariants',
      message: check.message ?? 'Latest invariant check needs review.',
      details: latestOperationDetails(check),
    })
  }
}

function classifyIntegrationOutbox(
  check: HealthCheck,
  blockers: RolloutReadinessFinding[],
  warnings: RolloutReadinessFinding[],
): void {
  const permanentFailed = numberDetail(check, 'permanentFailed')
  if (permanentFailed > 0) {
    blockers.push({
      id: 'integration-outbox:permanent-failed',
      severity: 'blocker',
      source: 'integration-outbox',
      message: 'Integration outbox has permanent failures.',
      details: healthCheckDetails(check),
    })
  }

  if (check.status !== 'ok' && permanentFailed === 0) {
    warnings.push({
      id: 'integration-outbox',
      severity: 'warning',
      source: 'integration-outbox',
      message: check.message ?? 'Integration outbox needs review.',
      details: healthCheckDetails(check),
    })
  }
}

function classifyMintsoftWebhookQueue(
  check: HealthCheck,
  blockers: RolloutReadinessFinding[],
  warnings: RolloutReadinessFinding[],
): void {
  const dead = numberDetail(check, 'dead')
  if (dead > 0) {
    blockers.push({
      id: 'wms-webhook-queue:dead',
      severity: 'blocker',
      source: 'wms-webhook-queue',
      message: 'Mintsoft webhook queue has dead-lettered events.',
      details: healthCheckDetails(check),
    })
  }

  if (check.status !== 'ok' && dead === 0) {
    warnings.push({
      id: 'wms-webhook-queue',
      severity: 'warning',
      source: 'wms-webhook-queue',
      message: check.message ?? 'Mintsoft webhook queue needs review.',
      details: healthCheckDetails(check),
    })
  }
}

function classifyAccountingEvents(
  check: HealthCheck,
  blockers: RolloutReadinessFinding[],
  warnings: RolloutReadinessFinding[],
): void {
  const failed = numberDetail(check, 'failed')
  if (failed > 0) {
    blockers.push({
      id: 'accounting-events:failed',
      severity: 'blocker',
      source: 'accounting-events',
      message: 'Accounting events have failed rows.',
      details: healthCheckDetails(check),
    })
  }

  if (check.status !== 'ok' && failed === 0) {
    warnings.push({
      id: 'accounting-events',
      severity: 'warning',
      source: 'accounting-events',
      message: check.message ?? 'Accounting events need review.',
      details: healthCheckDetails(check),
    })
  }
}

function classifyCronFreshness(
  check: AdminHealthResponse['checks']['cronFreshness'],
  blockers: RolloutReadinessFinding[],
  warnings: RolloutReadinessFinding[],
): void {
  for (const [jobName, job] of Object.entries(check.jobs)) {
    if (job.status === 'ok') continue
    const blocksRollout = BLOCKING_CRON_JOBS.has(jobName)
    const target = blocksRollout ? blockers : warnings
    target.push({
      id: `cron-freshness:${jobName}`,
      severity: blocksRollout ? 'blocker' : 'warning',
      source: 'cron-freshness',
      message: `Cron job ${jobName} is stale or failed.`,
      details: {
        jobName,
        status: job.status,
        lastRunAt: job.lastRunAt,
        lastStatus: job.lastStatus,
        ageMs: job.ageMs,
        staleAfterMs: job.staleAfterMs,
        schedule: job.schedule ?? null,
      },
    })
  }

  if (check.status !== 'ok' && Object.values(check.jobs).every((job) => job.status === 'ok')) {
    warnings.push({
      id: 'cron-freshness',
      severity: 'warning',
      source: 'cron-freshness',
      message: check.message ?? 'Cron freshness needs review.',
      details: healthCheckDetails(check),
    })
  }
}

function classifyAccountingReconciliation(
  latest: LatestAccountingReconciliationRun | null,
  blockers: RolloutReadinessFinding[],
  warnings: RolloutReadinessFinding[],
): void {
  if (!latest) {
    warnings.push({
      id: 'accounting-reconciliation:missing',
      severity: 'warning',
      source: 'accounting-reconciliation',
      message: 'No accounting reconciliation run found.',
    })
    return
  }

  const details = {
    id: latest.id,
    status: latest.status,
    totalCount: latest.totalCount,
    warningCount: latest.warningCount,
    criticalCount: latest.criticalCount,
    createdAt: latest.createdAt,
  }

  switch (latest.status) {
    case 'FAILED':
      blockers.push({
        id: 'accounting-reconciliation:failed',
        severity: 'blocker',
        source: 'accounting-reconciliation',
        message: 'Latest accounting reconciliation run failed.',
        details,
      })
      return
    case 'PARTIAL':
      warnings.push({
        id: 'accounting-reconciliation:partial',
        severity: 'warning',
        source: 'accounting-reconciliation',
        message: 'Latest accounting reconciliation run completed partially.',
        details,
      })
      return
    case 'COMPLETED':
      if (latest.criticalCount > 0) {
        blockers.push({
          id: 'accounting-reconciliation:critical',
          severity: 'blocker',
          source: 'accounting-reconciliation',
          message: 'Latest accounting reconciliation run reported critical findings.',
          details,
        })
        return
      }
      if (latest.warningCount > 0) {
        warnings.push({
          id: 'accounting-reconciliation:warnings',
          severity: 'warning',
          source: 'accounting-reconciliation',
          message: 'Latest accounting reconciliation run reported warnings.',
          details,
        })
      }
      return
    default:
      blockers.push({
        id: 'accounting-reconciliation:in-progress-or-unrecognised',
        severity: 'blocker',
        source: 'accounting-reconciliation',
        message: latest.status === 'RUNNING' || latest.status === 'QUEUED' || latest.status === 'PENDING'
          ? 'A reconciliation run is in progress (or was left unfinished), so the newest run does not yet prove anything. Wait for it to finish or run reconciliation again.'
          : `The newest accounting reconciliation run has a status this check does not recognise (${JSON.stringify(latest.status)}), so it cannot prove the reconciliation complete.`,
        details,
      })
  }
}

/**
 * o3d-6e4v — WHAT THE COMPLETENESS PROOF COSTS THE VERDICT. See lib/ops/reconciliation-proof.ts for why each
 * state has the severity it has; in short, the two that are the data's own statement of loss (truncated,
 * unreadable) are blockers, because `?allowWarnings=true` makes any warning HTTP 200 without a record.
 */
export function classifyReconciliationProof(
  proof: ReconciliationProof,
  blockers: RolloutReadinessFinding[],
  warnings: RolloutReadinessFinding[],
): void {
  if (proof.state === 'proven') return
  const blockersBefore = blockers.length
  const shown = proof.unresolved.slice(0, 20).map((entry) => ({
    runId: entry.runId,
    createdAt: entry.createdAt,
    fromDate: entry.fromDate,
    toDate: entry.toDate,
    code: entry.code,
  }))
  const truncated = proof.unresolved.filter((entry) => entry.code !== '*')
  const unreadable = proof.unresolved.filter((entry) => entry.code === '*')
  if (truncated.length > 0) {
    blockers.push({
      id: 'accounting-reconciliation:truncation-unresolved',
      severity: 'blocker',
      source: 'accounting-reconciliation',
      message:
        `${truncated.length} accounting reconciliation truncation(s) are not covered by a later complete run: a run `
        + 'reported that it omitted findings, and no later run that completed that check has examined the same '
        + 'period. Run reconciliation with a lookback that reaches back past the earliest one listed.',
      details: { unresolved: shown.filter((entry) => entry.code !== '*'), total: truncated.length },
    })
  }
  if (unreadable.length > 0) {
    blockers.push({
      id: 'accounting-reconciliation:completeness-unreadable',
      severity: 'blocker',
      source: 'accounting-reconciliation',
      message:
        `${unreadable.length} accounting reconciliation run(s) carry a completeness record this build cannot read, `
        + 'and no later complete run covers their period.',
      details: { unresolved: shown.filter((entry) => entry.code === '*'), total: unreadable.length },
    })
  }
  if (proof.overflow) {
    blockers.push({
      id: 'accounting-reconciliation:completeness-unevaluated',
      severity: 'blocker',
      source: 'accounting-reconciliation',
      message:
        `The accounting reconciliation history after the oldest unresolved truncation holds more than `
        + `${RECONCILIATION_HISTORY_READ_LIMIT} runs, so whether it is complete was not established.`,
    })
  }
  if (proof.newest === 'not-recorded') {
    const finding: RolloutReadinessFinding = {
      id: 'accounting-reconciliation:completeness-not-recorded',
      severity: proof.notRecordedAfterRecording ? 'blocker' : 'warning',
      source: 'accounting-reconciliation',
      message: proof.notRecordedAfterRecording
        ? 'The newest accounting reconciliation run did not record whether it was complete, although recording has '
          + 'begun (earlier runs recorded it, or no older run without a record remains): the build that wrote it is not '
          + 'recording completeness. Run reconciliation again on this build.'
        : 'The newest accounting reconciliation run predates completeness recording, so whether it was complete '
          + 'is unknown. Run reconciliation again on this build.',
    }
    ;(proof.notRecordedAfterRecording ? blockers : warnings).push(finding)
  }
  if (proof.newestNotCompleted) {
    blockers.push({
      id: 'accounting-reconciliation:newest-run-not-completed',
      severity: 'blocker',
      source: 'accounting-reconciliation',
      message: 'The newest accounting reconciliation run did not complete (it failed, is partial, is still running or has a status this build does not know), so it does not prove the reconciliation complete.',
    })
  }
  // The newest run's OWN record says it omitted findings (or cannot be read) and nothing above named it, so say so.
  if ((proof.newest === 'truncated' || proof.newest === 'unreadable') && proof.unresolved.length === 0) {
    blockers.push({
      id: 'accounting-reconciliation:newest-run-incomplete',
      severity: 'blocker',
      source: 'accounting-reconciliation',
      message: `The newest accounting reconciliation run recorded that its report is ${proof.newest === 'truncated' ? 'truncated' : 'unreadable'}, so it does not prove the reconciliation complete.`,
    })
  }
  // CLOSED TABLE. A not-proven proof is acceptable WITHOUT a blocker in exactly one shape: the newest run predates
  // completeness recording and nothing else is wrong (a warning, above). Every other not-proven state that has not
  // already produced a blocker in this call is itself a blocker, so a state this function does not know how to explain
  // can never read as ready.
  const onlyNotRecorded = proof.newest === 'not-recorded' && proof.unresolved.length === 0 && !proof.overflow && !proof.notRecordedAfterRecording && !proof.newestNotCompleted
  if (!onlyNotRecorded && blockers.length === blockersBefore) {
    blockers.push({
      id: 'accounting-reconciliation:completeness-unclassified',
      severity: 'blocker',
      source: 'accounting-reconciliation',
      message: 'The accounting reconciliation is not proven complete, for a reason this check does not classify. It is treated as a blocker.',
      details: { newest: proof.newest, unresolved: proof.unresolved.length, overflow: proof.overflow, notRecordedAfterRecording: proof.notRecordedAfterRecording, newestNotCompleted: proof.newestNotCompleted },
    })
  }
}

/** o3d-6e4v: the newest run's answer is today's only if it is recent (ROLLOUT_RECONCILIATION_MAX_AGE_DAYS). */
function classifyReconciliationAge(
  latest: LatestAccountingReconciliationRun,
  now: Date,
  warnings: RolloutReadinessFinding[],
): void {
  const ageMs = now.getTime() - Date.parse(latest.createdAt)
  const maxAgeMs = ROLLOUT_RECONCILIATION_MAX_AGE_DAYS * 24 * 60 * 60 * 1000
  if (!Number.isFinite(ageMs) || ageMs > maxAgeMs) {
    warnings.push({
      id: 'accounting-reconciliation:stale',
      severity: 'warning',
      source: 'accounting-reconciliation',
      message: `The newest accounting reconciliation run is older than ${ROLLOUT_RECONCILIATION_MAX_AGE_DAYS} days. Run reconciliation again.`,
      details: { id: latest.id, createdAt: latest.createdAt, maxAgeDays: ROLLOUT_RECONCILIATION_MAX_AGE_DAYS },
    })
  }
}

function healthCheckDetails(check: HealthCheck): Record<string, JsonValue> {
  return {
    status: check.status,
    message: check.message ?? null,
    ...(check.details ?? {}),
  }
}

function latestOperationDetails(check: LatestOperationHealthCheck): Record<string, JsonValue> {
  return {
    ...healthCheckDetails(check),
    lastRunAt: check.lastRunAt,
    lastStatus: check.lastStatus,
    reference: check.reference,
  }
}

function numberDetail(check: HealthCheck, key: string): number {
  const value = check.details?.[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function redactSecrets<T>(value: T): T {
  return redactValue(value, '') as T
}

function redactValue(value: unknown, key: string): unknown {
  if (typeof value === 'string') return redactString(value, key)
  if (Array.isArray(value)) return value.map((item) => redactValue(item, key))
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([entryKey, entryValue]) => [
        entryKey,
        redactValue(entryValue, entryKey),
      ]),
    )
  }
  return value
}

function redactString(value: string, key: string): string {
  if (SECRET_KEY_PATTERN.test(key)) return '[REDACTED]'
  let redacted = value
  for (const pattern of SECRET_VALUE_PATTERNS) {
    redacted = redacted.replace(pattern, '[REDACTED]')
  }
  return redacted
}
