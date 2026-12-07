/**
 * "IS IMS STAYING CURRENT?" - the report behind `npm run read-sync:status`, and the evaluation the
 * alarm job shares.
 *
 * Reads the database only (settings rows, stock-sync bindings, sync jobs) and makes no network call and
 * no write. `assembleReadSyncReport` is pure: it is handed everything it needs, so the tests drive it
 * directly, and `readReadSyncInputs` is the one function that touches the database.
 *
 * A stream that is switched off or cannot run is reported as `off` with the reason, never silently
 * dropped: a feed that is not running is not keeping IMS current, and the report is the place that has
 * to say so.
 */

import { resolveCronEnablement } from '@/lib/domain/settings/cron-enablement'
import type { CrontabJobDef } from '@/lib/crontab-sync'
import { configuredSchedulerCrontabFile, readSchedulerCrontabFile } from './scheduler-crontab-file'
import { verifyJobsScheduled } from './read-sync-scheduler'

import {
  READ_SYNC_ALARM_CRON_SLUG,
  READ_SYNC_STATUS_EXIT_CODES,
  READ_SYNC_STATUS_SCHEMA_VERSION,
  READ_SYNC_STREAMS,
  bindingStaleAfterMs,
  getReadSyncStream,
  formatReadSyncAge,
  type ReadSyncStreamDef,
  type ReadSyncStreamId,
} from './read-sync-liveness-constants'
import { evaluateReadSyncStream, parseReadSyncStamp, READ_SYNC_FUTURE_TOLERANCE_MS, type ReadSyncFreshness } from './read-sync-liveness'

/**
 * `pending-first-run`: an OPTIONAL feed that was switched on (or back on) less than its own limit ago and has no
 * success inside that limit yet. It is not fresh (nothing has been proven) and it is not a failure: the first
 * scheduled run has not had its chance. Required streams never take this state.
 */
export type ReadSyncState = ReadSyncFreshness | 'off' | 'pending-first-run'

export type ReadSyncBindingInput = {
  id: string
  warehouseCode: string
  syncFrequencyMinutes: number
  lastStockSyncSuccessAt: Date | null
}

export type ReadSyncInputs = {
  /** Raw settings rows by key, for the stamps and the enablement rows. */
  settings: ReadonlyMap<string, string>
  pluginEnabled: Record<'woocommerce' | 'mintsoft' | 'xero', boolean>
  xeroConnected: boolean
  /** Whether each registered scheduled job is on (canonical row, legacy row, then default). */
  cronEnabled: Readonly<Record<string, boolean>>
  /** Active stock-sync bindings of the Mintsoft connection that are not DISABLED. */
  bindings: readonly ReadSyncBindingInput[]
  /** finishedAt of the newest DISPATCH_SYNC job with status SUCCEEDED, or null. */
  lastDispatchSuccessAt: Date | null
  /** finishedAt of the newest SUCCEEDED job started by the scheduler, by job type, for the streams that read one. */
  lastScheduledJobSuccessAt?: Partial<Record<'RETURNS_SYNC' | 'PRODUCT_VERIFY', Date | null>>
  /**
   * When each OPTIONAL stream was last switched on, by cron slug: the newest of its enable setting's updatedAt and
   * (for a stream that needs one) the newest creation time of the binding it runs on. Absent or null = unknown, so
   * no grace is given. Only optional streams read it.
   */
  enabledSince?: Readonly<Record<string, Date | null | undefined>>
  /**
   * Whether ANY cron-triggered job of the type exists, of any status (SUCCEEDED, PARTIAL, FAILED, RUNNING...). The grace needs
   * this to be exactly `false`: once a scheduled run has happened, a non-success is a real breach and no re-save or new binding
   * can renew the grace. Absent = unknown = no grace.
   */
  anyScheduledRunExists?: Partial<Record<'RETURNS_SYNC' | 'PRODUCT_VERIFY', boolean>>
  /** Active Mintsoft bindings on an active connection (what a product verification needs), and those that poll returns. */
  activeWarehouseBindingCount?: number
  returnsBindingCount?: number
  /**
   * The application user's crontab as read, or why it could not be. Absent = the scheduler was not
   * examined (tests that are about freshness alone).
   */
  crontab?: { resolved: true; text: string } | { resolved: false; reason: string }
  /** The registered jobs as the crontab generator takes them, and the stored schedule overrides by slug. */
  cronJobDefs?: readonly CrontabJobDef[]
  cronSchedules?: Readonly<Record<string, string | undefined>>
}

export type ReadSyncSchedulerCheck = {
  examined: boolean
  /** Why the crontab could not be read, when it could not. */
  unreadable: string | null
  /** Why the managed block as a whole cannot be trusted (malformed, partial or absent). */
  blockProblem: string | null
  /** Jobs this report depends on that are enabled but have no active, generator-equal crontab entry. */
  unscheduled: string[]
  /** Jobs this report depends on that are switched off. */
  disabled: string[]
}

export type ReadSyncEntry = {
  stream: ReadSyncStreamId
  label: string
  /** The binding's warehouse for a per-binding stream; null otherwise. */
  instance: string | null
  state: ReadSyncState
  lastSuccessAt: string | null
  ageMs: number | null
  maxAgeMs: number | null
  futureTimestamp: boolean
  /** Why the stream is off, or a note about how it was read. */
  detail: string | null
  cadence: string
}

export type ReadSyncReport = {
  schemaVersion: typeof READ_SYNC_STATUS_SCHEMA_VERSION
  generatedAt: string
  entries: ReadSyncEntry[]
  counts: Record<ReadSyncState, number>
  scheduler: ReadSyncSchedulerCheck
}

function offEntry(def: ReadSyncStreamDef, detail: string, instance: string | null = null): ReadSyncEntry {
  return {
    stream: def.id,
    label: def.label,
    instance,
    state: 'off',
    lastSuccessAt: null,
    ageMs: null,
    maxAgeMs: null,
    futureTimestamp: false,
    detail,
    cadence: def.cadence,
  }
}

function evaluatedEntry(
  def: ReadSyncStreamDef,
  lastSuccessAt: Date | null,
  now: Date,
  maxAgeMs: number,
  instance: string | null = null,
  detail: string | null = null,
): ReadSyncEntry {
  const evaluation = evaluateReadSyncStream(def.id, lastSuccessAt, now, maxAgeMs)
  return {
    stream: def.id,
    label: def.label,
    instance,
    state: evaluation.state,
    lastSuccessAt: evaluation.lastSuccessAt ? evaluation.lastSuccessAt.toISOString() : null,
    ageMs: evaluation.ageMs,
    maxAgeMs,
    futureTimestamp: evaluation.futureTimestamp,
    detail,
    cadence: def.cadence,
  }
}

const PLUGIN_NAME = { woocommerce: 'WooCommerce', mintsoft: 'Mintsoft', xero: 'Xero' } as const

/** The warehouse stock sync's alarm is raised by this job, so it must be on and scheduled too. */
export const STOCK_SYNC_WATCHDOG_CRON_SLUG = 'wms-watchdog'

/**
 * Which jobs does this report depend on, are they on, and are they really in the crontab? The alarm job
 * itself is included: registering a job does not schedule it on an installation that already has a
 * managed block, and an alarm that is never called can never fire. When the stock sync is in play its
 * alert belongs to the WMS watchdog, so that job is required as well. Pure.
 */
export function checkScheduler(inputs: ReadSyncInputs): ReadSyncSchedulerCheck {
  const none = { examined: false, unreadable: null, blockProblem: null, unscheduled: [], disabled: [] }
  if (!inputs.crontab) return none
  if (!inputs.crontab.resolved) return { ...none, examined: true, unreadable: inputs.crontab.reason }

  const required = new Set<string>([READ_SYNC_ALARM_CRON_SLUG])
  for (const def of READ_SYNC_STREAMS) {
    if (def.cronSlug && inputs.cronEnabled[def.cronSlug] === true && inputs.pluginEnabled[def.plugin]) required.add(def.cronSlug)
  }
  const stockSyncActive = inputs.pluginEnabled.mintsoft
    && inputs.cronEnabled['mintsoft-stock-sync'] === true
    && inputs.bindings.length > 0
  if (stockSyncActive) required.add(STOCK_SYNC_WATCHDOG_CRON_SLUG)

  const disabled = [...required].filter((slug) => inputs.cronEnabled[slug] !== true).sort()
  const enabled = [...required].filter((slug) => inputs.cronEnabled[slug] === true)
  const defs = (inputs.cronJobDefs ?? []).filter((job) => enabled.includes(job.slug))
  // A required job the registry does not know cannot be rendered, so it cannot be shown to be scheduled.
  const unknown = enabled.filter((slug) => !defs.some((job) => job.slug === slug))
  const verdict = verifyJobsScheduled(inputs.crontab.text, defs, inputs.cronSchedules ?? {})
  return {
    examined: true,
    unreadable: null,
    blockProblem: verdict.blockProblem,
    unscheduled: [...new Set([...verdict.missing, ...unknown])].sort(),
    disabled,
  }
}

/** Pure. Every stream in READ_SYNC_STREAMS yields at least one entry. */
export function assembleReadSyncReport(inputs: ReadSyncInputs, now: Date): ReadSyncReport {
  const entries: ReadSyncEntry[] = []

  for (const def of READ_SYNC_STREAMS) {
    if (!inputs.pluginEnabled[def.plugin]) {
      entries.push(offEntry(def, `the ${PLUGIN_NAME[def.plugin]} plugin is disabled`))
      continue
    }
    if (def.plugin === 'xero' && !inputs.xeroConnected) {
      entries.push(offEntry(def, 'Xero is not connected'))
      continue
    }
    if (def.cronSlug !== null && inputs.cronEnabled[def.cronSlug] !== true) {
      entries.push(offEntry(def, `the ${def.cronSlug} scheduled job is disabled`))
      continue
    }
    if (def.needs === 'returns-binding' && (inputs.returnsBindingCount ?? 0) === 0) {
      entries.push(offEntry(def, 'there is no active Mintsoft binding with returns polling'))
      continue
    }
    if (def.needs === 'warehouse-binding' && (inputs.activeWarehouseBindingCount ?? 0) === 0) {
      entries.push(offEntry(def, 'there is no active Mintsoft warehouse binding'))
      continue
    }
    if (def.id === 'woocommerce-order-sweep' && inputs.settings.get('wc_sync_enabled') !== 'true') {
      entries.push(offEntry(def, 'WooCommerce sync is disabled (wc_sync_enabled is not true)'))
      continue
    }

    if (def.source.kind === 'binding-column') {
      if (inputs.bindings.length === 0) {
        entries.push(offEntry(def, 'there is no active Mintsoft stock-sync binding'))
        continue
      }
      for (const binding of inputs.bindings) {
        entries.push(
          evaluatedEntry(def, binding.lastStockSyncSuccessAt, now, bindingStaleAfterMs(binding.syncFrequencyMinutes), binding.warehouseCode),
        )
      }
      continue
    }

    if (def.maxAge.kind !== 'fixed') {
      throw new Error(`read-sync stream ${def.id} has a per-binding limit but no binding source`)
    }
    const lastSuccessAt = def.source.kind === 'setting'
      ? parseReadSyncStamp(inputs.settings.get(def.source.key))
      : def.source.jobType === 'DISPATCH_SYNC'
        ? inputs.lastDispatchSuccessAt
        : inputs.lastScheduledJobSuccessAt?.[def.source.jobType] ?? null
    const detail = def.source.kind === 'setting' && inputs.settings.has(def.source.key) && lastSuccessAt === null
      ? `the stored value of ${def.source.key} is not a time, so it is treated as no success recorded`
      : null
    const entry = evaluatedEntry(def, lastSuccessAt, now, def.maxAge.ms, null, detail)
    // GRACE FOR AN OPTIONAL FEED JUST SWITCHED ON, ONLY WHILE IT HAS NEVER HAD A QUALIFYING SUCCESSFUL RUN: `never` is not yet
    // a breach until one limit has passed since the switch-on time. A feed that has ever succeeded is never in grace (stale
    // stays stale, so a scheduler re-save cannot hide a dead feed), and a required stream is never given this.
    if (def.optional === true && entry.state === 'never' && def.cronSlug !== null && def.source.kind === 'sync-job' && def.source.jobType !== 'DISPATCH_SYNC' && inputs.anyScheduledRunExists?.[def.source.jobType] === false) {
      const since = inputs.enabledSince?.[def.cronSlug] ?? null
      const sinceAge = since ? now.getTime() - since.getTime() : null
      if (sinceAge !== null && sinceAge >= -READ_SYNC_FUTURE_TOLERANCE_MS && sinceAge < def.maxAge.ms) {
        entry.state = 'pending-first-run'
        entry.detail = `switched on ${formatReadSyncAge(Math.max(sinceAge, 0))} ago; its first scheduled run is awaited (the limit of ${formatReadSyncAge(def.maxAge.ms)} counts from then)`
      }
    }
    entries.push(entry)
  }

  const counts: Record<ReadSyncState, number> = { fresh: 0, stale: 0, never: 0, off: 0, 'pending-first-run': 0 }
  for (const entry of entries) counts[entry.state] += 1
  return { schemaVersion: READ_SYNC_STATUS_SCHEMA_VERSION, generatedAt: now.toISOString(), entries, counts, scheduler: checkScheduler(inputs) }
}

/** Off entries that count against the exit code: an optional stream that is switched off is shown but not a problem. */
function countedOff(report: ReadSyncReport): number {
  return report.entries.filter((entry) => entry.state === 'off' && getReadSyncStream(entry.stream).optional !== true).length
}

export function schedulerProblem(check: ReadSyncSchedulerCheck): boolean {
  return check.unscheduled.length > 0 || check.disabled.length > 0 || check.unreadable !== null || check.blockProblem !== null
}

function exitCode(name: string): number {
  const found = READ_SYNC_STATUS_EXIT_CODES.find((row) => row.name === name)
  if (!found) throw new Error(`read-sync status exit code ${name} is not in the table`)
  return found.code
}

/** The exit code, by the precedence of READ_SYNC_STATUS_EXIT_CODES (array order). */
export function readSyncStatusExitCode(report: ReadSyncReport): number {
  for (const row of READ_SYNC_STATUS_EXIT_CODES) {
    if (row.name === 'stale' && report.counts.stale > 0) return row.code
    if (row.name === 'unscheduled' && schedulerProblem(report.scheduler)) return row.code
    if (row.name === 'never' && report.counts.never > 0) return row.code
    if (row.name === 'off' && countedOff(report) > 0) return row.code
  }
  return exitCode('ok')
}

export function renderReadSyncStatusText(report: ReadSyncReport): string {
  const lines: string[] = []
  const bad = report.counts.stale + report.counts.never + countedOff(report) + (schedulerProblem(report.scheduler) ? 1 : 0)
  const pending = report.counts['pending-first-run']
  lines.push(
    bad === 0 && pending === 0
      ? `CURRENT: all ${report.entries.length} read feeds last succeeded within their limits.`
      : bad === 0
        ? `NO PROBLEM FOUND: ${report.counts.fresh} fresh, ${pending} optional ${pending === 1 ? 'feed' : 'feeds'} switched on recently and awaiting the first scheduled run (not yet proven current).`
        : `NOT PROVEN CURRENT: ${report.counts.stale} stale, ${report.counts.never} without a recorded success, ${report.counts.off} off, ${pending} awaiting a first run, ${report.counts.fresh} fresh.`,
  )
  for (const entry of report.entries) {
    const name = entry.instance ? `${entry.label} (${entry.instance})` : entry.label
    const state = entry.state.toUpperCase().padEnd(5)
    if (entry.state === 'off') {
      const optional = getReadSyncStream(entry.stream).optional === true ? ' (optional feed: not monitored while off)' : ''
      lines.push(`  ${state} ${name} - ${entry.detail}${optional}`)
      continue
    }
    if (entry.state === 'pending-first-run') {
      lines.push(`  PENDING ${name} - ${entry.detail}`)
      continue
    }
    if (entry.state === 'never') {
      lines.push(`  ${state} ${name} - no successful run recorded (limit ${formatReadSyncAge(entry.maxAgeMs as number)})${entry.detail ? `; ${entry.detail}` : ''}`)
      continue
    }
    const age = entry.ageMs !== null && entry.ageMs >= 0 ? `${formatReadSyncAge(entry.ageMs)} ago` : 'in the future'
    const future = entry.futureTimestamp ? ' (later than this server clock, so not believed)' : ''
    lines.push(`  ${state} ${name} - last success ${entry.lastSuccessAt} (${age}${future}; limit ${formatReadSyncAge(entry.maxAgeMs as number)})`)
  }
  if (report.scheduler.unreadable !== null) {
    lines.push(`SCHEDULER NOT CHECKED: the crontab could not be read (${report.scheduler.unreadable}). Run this as the application user. Until it is read, whether the alarm job runs is not proven.`)
  }
  if (report.scheduler.blockProblem !== null) {
    lines.push(`UNSCHEDULED: the managed crontab block cannot be trusted - ${report.scheduler.blockProblem}. Settings > System > Scheduler > Save & Apply rewrites it.`)
  }
  if (report.scheduler.unscheduled.length > 0) {
    lines.push(`UNSCHEDULED: ${report.scheduler.unscheduled.join(', ')} ${report.scheduler.unscheduled.length === 1 ? 'is' : 'are'} enabled but ${report.scheduler.unscheduled.length === 1 ? 'has' : 'have'} no active entry in the managed crontab that the scheduler would write, so nothing may be calling ${report.scheduler.unscheduled.length === 1 ? 'it' : 'them'}. A job registered by an upgrade is only scheduled by Settings > System > Scheduler > Save & Apply.`)
  }
  if (report.scheduler.disabled.length > 0) {
    lines.push(`DISABLED: ${report.scheduler.disabled.join(', ')} ${report.scheduler.disabled.length === 1 ? 'is' : 'are'} switched off, and this report depends on ${report.scheduler.disabled.length === 1 ? 'it' : 'them'} to raise or schedule an alarm. Switch ${report.scheduler.disabled.length === 1 ? 'it' : 'them'} on in Settings > System > Scheduler.`)
  }
  lines.push('A stale or never-succeeded feed means the data IMS holds from that source may be old. It does not show that any record is wrong.')
  return lines.join('\n')
}

// ---------------------------------------------------------------------------------------------
// The one reader that touches the database
// ---------------------------------------------------------------------------------------------

export async function readCrontabForReport(): Promise<{ resolved: true; text: string } | { resolved: false; reason: string }> {
  // A deployment whose cron runs elsewhere (the container image) names the file to read; set means the file is the only source.
  const file = configuredSchedulerCrontabFile()
  if (file !== null) return readSchedulerCrontabFile(file)
  const reconcileModule = await import('@/lib/crontab-reconcile') as unknown as {
    readOwnCrontabResult?: () => Promise<{ resolved: true; text: string } | { resolved: false; reason: string }>
    default?: { readOwnCrontabResult: () => Promise<{ resolved: true; text: string } | { resolved: false; reason: string }> }
  }
  // Under tsx a CommonJS-interop load exposes the exports on `default`; the bundled server has them named.
  const read = reconcileModule.readOwnCrontabResult ?? reconcileModule.default!.readOwnCrontabResult
  const result = await read()
  return result.resolved ? { resolved: true, text: result.text } : { resolved: false, reason: result.reason }
}

/**
 * `options.client` lets a caller run every read on a transaction it has bounded (statement timeout), and
 * `options.crontab` lets it read the crontab (a child process) OUTSIDE that transaction.
 */
export async function readReadSyncInputs(options: { client?: unknown; crontab?: { resolved: true; text: string } | { resolved: false; reason: string } } = {}): Promise<ReadSyncInputs> {
  const { db: globalDb } = await import('@/lib/db')
  const db = (options.client ?? globalDb) as typeof globalDb
  // Importing the registry module registers every job; the enablement of each is read from settings.
  await import('@/lib/cron-jobs')
  const { getAllCronJobs } = await import('@/lib/cron-registry')
  const keys = await import('@/lib/integration-plugin-keys')

  const jobs = getAllCronJobs()
  const wantedKeys = new Set<string>(['wc_sync_enabled'])
  const alarmJob = jobs.find((candidate) => candidate.slug === READ_SYNC_ALARM_CRON_SLUG)
  if (alarmJob) wantedKeys.add(`cron_${alarmJob.settingKey}_enabled`)
  const watchdogJobForKeys = jobs.find((candidate) => candidate.slug === 'wms-watchdog')
  if (watchdogJobForKeys) wantedKeys.add(`cron_${watchdogJobForKeys.settingKey}_enabled`)
  for (const def of READ_SYNC_STREAMS) {
    if (def.source.kind === 'setting') wantedKeys.add(def.source.key)
    const job = def.cronSlug ? jobs.find((candidate) => candidate.slug === def.cronSlug) : undefined
    if (job) {
      wantedKeys.add(`cron_${job.settingKey}_enabled`)
      if (job.legacyEnabledKey) wantedKeys.add(job.legacyEnabledKey)
    }
  }
  const rows = await db.setting.findMany({ where: { key: { in: [...wantedKeys] } }, select: { key: true, value: true, updatedAt: true } })
  const settings = new Map(rows.map((row) => [row.key, row.value]))
  const settingUpdatedAt = new Map(rows.map((row) => [row.key, row.updatedAt as Date | undefined]))

  const cronEnabled: Record<string, boolean> = {}
  for (const def of READ_SYNC_STREAMS) {
    if (!def.cronSlug) continue
    const job = jobs.find((candidate) => candidate.slug === def.cronSlug)
    // A stream whose job is not registered is reported as off, not assumed on.
    cronEnabled[def.cronSlug] = job
      ? resolveCronEnablement({
          canonical: settings.get(`cron_${job.settingKey}_enabled`),
          legacy: job.legacyEnabledKey ? settings.get(job.legacyEnabledKey) : undefined,
          hasLegacyKey: Boolean(job.legacyEnabledKey),
          defaultEnabled: job.defaultEnabled,
        })
      : false
  }

  const watchdogJob = jobs.find((candidate) => candidate.slug === STOCK_SYNC_WATCHDOG_CRON_SLUG)
  cronEnabled[STOCK_SYNC_WATCHDOG_CRON_SLUG] = watchdogJob
    ? resolveCronEnablement({
        canonical: settings.get(`cron_${watchdogJob.settingKey}_enabled`),
        legacy: undefined,
        hasLegacyKey: false,
        defaultEnabled: watchdogJob.defaultEnabled,
      })
    : false
  cronEnabled[READ_SYNC_ALARM_CRON_SLUG] = alarmJob
    ? resolveCronEnablement({
        canonical: settings.get(`cron_${alarmJob.settingKey}_enabled`),
        legacy: undefined,
        hasLegacyKey: false,
        defaultEnabled: alarmJob.defaultEnabled,
      })
    : false

  // Read-only: `crontab -l` of the user this runs as. Nothing is written.
  const crontab = options.crontab ?? await readCrontabForReport()

  const cronJobDefs = jobs.map((job) => ({
    slug: job.slug, settingKey: job.settingKey, label: job.label,
    defaultSchedule: job.defaultSchedule, defaultEnabled: job.defaultEnabled, legacyEnabledKey: job.legacyEnabledKey,
  }))
  const scheduleRows = await db.setting.findMany({
    where: { key: { in: jobs.map((job) => `cron_${job.settingKey}_schedule`) } },
    select: { key: true, value: true },
  })
  const scheduleByKey = new Map(scheduleRows.map((row) => [row.key, row.value]))
  const cronSchedules: Record<string, string | undefined> = {}
  for (const job of jobs) cronSchedules[job.slug] = scheduleByKey.get(`cron_${job.settingKey}_schedule`)

  // The plugin switches, read on THIS client (the same keys and parser getIntegrationPluginState uses).
  const pluginRows = await db.setting.findMany({ where: { key: { in: Object.values(keys.INTEGRATION_PLUGIN_SETTING_KEYS) } }, select: { key: true, value: true } })
  const pluginValues = new Map(pluginRows.map((row) => [row.key, row.value]))
  const state = keys.buildIntegrationPluginState((id) => keys.parseIntegrationPluginEnabled(pluginValues.get(keys.INTEGRATION_PLUGIN_SETTING_KEYS[id])))
  const pluginEnabled = {
    woocommerce: state.woocommerce === true,
    mintsoft: state.mintsoft === true,
    xero: state.xero === true,
  }

  const activeWarehouseBindingCount = await db.externalWmsBinding.count({ where: { connector: 'mintsoft', active: true, connection: { active: true } } })
  // Mirrors the returns sync's own binding query (POLL and legacy WEBHOOK bindings are polled).
  const returnsBindingCount = await db.externalWmsBinding.count({
    where: { connector: 'mintsoft', active: true, returnsMode: { in: ['POLL', 'WEBHOOK'] }, connection: { active: true } },
  })
  // Only a SUCCEEDED run counts. A PARTIAL run (any per-record error) does not: the returns sync re-reads already imported
  // returns in its overlap window, so a PARTIAL run with some records handled is not proof of forward progress.
  const lastScheduledSuccess = async (type: 'RETURNS_SYNC' | 'PRODUCT_VERIFY') => (await db.wmsSyncJob.findFirst({
    where: { connector: 'mintsoft', type, status: 'SUCCEEDED', triggeredBy: 'cron', finishedAt: { not: null } },
    orderBy: { finishedAt: 'desc' },
    select: { finishedAt: true },
  }))?.finishedAt ?? null

  // WHEN WAS EACH OPTIONAL FEED SWITCHED ON: the newest of its enable setting's updatedAt (canonical or legacy row) and, for
  // the binding a stream needs, the newest binding creation time. Neither is perfect (a re-save of the scheduler can touch
  // the setting), so the most recent of those that exist is taken and the grace stays at most one limit long.
  const anyScheduledRun = async (type: 'RETURNS_SYNC' | 'PRODUCT_VERIFY') => (await db.wmsSyncJob.findFirst({
    where: { connector: 'mintsoft', type, triggeredBy: 'cron', finishedAt: { not: null } },
    select: { id: true },
  })) !== null
  const newestBindingCreatedAt = async (where: Record<string, unknown>) => (await db.externalWmsBinding.findFirst({
    where: { connector: 'mintsoft', active: true, connection: { active: true }, ...where },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  }))?.createdAt ?? null
  const enabledSince: Record<string, Date | null> = {}
  for (const def of READ_SYNC_STREAMS) {
    if (def.optional !== true || !def.cronSlug) continue
    const job = jobs.find((candidate) => candidate.slug === def.cronSlug)
    const times: Date[] = []
    if (job) {
      for (const key of [`cron_${job.settingKey}_enabled`, job.legacyEnabledKey]) {
        const at = key ? settingUpdatedAt.get(key) : undefined
        if (at instanceof Date && !Number.isNaN(at.getTime())) times.push(at)
      }
    }
    const bindingAt = def.needs === 'returns-binding'
      ? await newestBindingCreatedAt({ returnsMode: { in: ['POLL', 'WEBHOOK'] } })
      : def.needs === 'warehouse-binding' ? await newestBindingCreatedAt({}) : null
    if (bindingAt) times.push(bindingAt)
    enabledSince[def.cronSlug] = times.length > 0 ? new Date(Math.max(...times.map((time) => time.getTime()))) : null
  }

  const bindings = await db.externalWmsBinding.findMany({
    where: { connector: 'mintsoft', active: true, connection: { active: true }, stockSyncMode: { not: 'DISABLED' } },
    select: { id: true, syncFrequencyMinutes: true, lastStockSyncSuccessAt: true, warehouse: { select: { code: true } } },
    orderBy: { createdAt: 'asc' },
  })

  const lastDispatch = await db.wmsSyncJob.findFirst({
    where: { connector: 'mintsoft', type: 'DISPATCH_SYNC', status: 'SUCCEEDED', finishedAt: { not: null } },
    orderBy: { finishedAt: 'desc' },
    select: { finishedAt: true },
  })

  return {
    settings,
    pluginEnabled,
    xeroConnected: pluginEnabled.xero ? (await db.accountingToken.findFirst({ where: { connector: 'xero' }, select: { id: true } })) !== null : false,
    cronEnabled,
    bindings: bindings.map((binding) => ({
      id: binding.id,
      warehouseCode: binding.warehouse.code,
      syncFrequencyMinutes: binding.syncFrequencyMinutes,
      lastStockSyncSuccessAt: binding.lastStockSyncSuccessAt,
    })),
    lastDispatchSuccessAt: lastDispatch?.finishedAt ?? null,
    enabledSince,
    anyScheduledRunExists: { RETURNS_SYNC: await anyScheduledRun('RETURNS_SYNC'), PRODUCT_VERIFY: await anyScheduledRun('PRODUCT_VERIFY') },
    lastScheduledJobSuccessAt: { RETURNS_SYNC: await lastScheduledSuccess('RETURNS_SYNC'), PRODUCT_VERIFY: await lastScheduledSuccess('PRODUCT_VERIFY') },
    activeWarehouseBindingCount,
    returnsBindingCount,
    cronJobDefs,
    cronSchedules,
    crontab,
  }
}

export async function buildReadSyncStatusReport(deps: { now?: Date; readInputs?: () => Promise<ReadSyncInputs> } = {}): Promise<ReadSyncReport> {
  const now = deps.now ?? new Date()
  const inputs = await (deps.readInputs ?? readReadSyncInputs)()
  return assembleReadSyncReport(inputs, now)
}
