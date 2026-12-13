/**
 * HEARTBEATS FOR THE MANAGED CRON JOBS (opt-in).
 *
 * When enabled, every managed job line's command is wrapped so Healthchecks hears about each run:
 *
 *   <schedule>  /usr/local/bin/o3d-hc <check-slug> -- sh -c '<the existing command, single quotes escaped>'
 *
 * `o3d-hc` (infra repo) pings start / exit code and never fails the job; it passes stdin through, and the wrapped command is the
 * unchanged existing text, so the `echo ... | curl -K -` secret handling is exactly as before (the secret never reaches an argv).
 * The app NEVER calls Healthchecks: it only emits the wrapped lines and, for the operator, the list of checks to create
 * (`listHeartbeatChecks`).
 *
 * DEFAULT OFF: without options the generated text is byte-identical to the unwrapped form. The form is part of the exact-line
 * comparison everywhere (stage drift, production cron reader): a job counts as scheduled only in the form the CURRENT options
 * produce, so a half-applied state (wrapped lines with heartbeats off, or the reverse) reads as drift.
 *
 * Pure, and imports nothing from lib/crontab-sync.ts (which imports this).
 */

import { accessSync, constants } from 'node:fs'

import { SCHEDULER_CRONTAB_FILE_ENV, SCHEDULER_CRONTAB_FORMAT_ENV } from './scheduler-crontab-env'

export const HEARTBEAT_WRAPPER_PATH = '/usr/local/bin/o3d-hc'
export const HEARTBEATS_ENV = 'IMS_CRON_HEARTBEATS'
export const HEARTBEATS_PREFIX_ENV = 'IMS_CRON_HEARTBEATS_PREFIX'
/** Healthchecks slugs are kept within this many characters, prefix included. */
export const HEARTBEAT_SLUG_MAX = 50
export const PRODUCTION_HEARTBEAT_PREFIX = 'ims-'
export const STAGE_HEARTBEAT_PREFIX = 'ims-stage-'

export type HeartbeatOptions = { slugPrefix: string }

const PREFIX_RE = /^[a-z0-9][a-z0-9-]{0,19}-$/

/** Pure. Whether the prefix is usable (lowercase letters, digits and hyphens, ending in a hyphen, at most 20 characters). */
export function validHeartbeatPrefix(prefix: string): boolean {
  return PREFIX_RE.test(prefix)
}

/** Small stable hash (FNV-1a, 32 bit) for the truncation suffix. */
function shortHash(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

/**
 * Pure. The check slug for a job: prefix + the job's registry slug, lowercased, anything outside [a-z0-9-] turned into a hyphen,
 * at most 50 characters. A name that does not fit keeps its head and ends in `-<8 hex of a hash of the full name>`, so two long
 * names never collide. Stable: depends only on the two inputs.
 */
export function heartbeatCheckSlug(prefix: string, jobSlug: string): string {
  const full = `${prefix}${jobSlug}`.toLowerCase()
  const clean = full.replace(/[^a-z0-9-]+/g, '-').replace(/-{2,}/g, '-').replace(/-+$/, '')
  if (clean.length <= HEARTBEAT_SLUG_MAX) return clean
  const head = clean.slice(0, HEARTBEAT_SLUG_MAX - 9).replace(/-+$/, '')
  return `${head}-${shortHash(full)}`
}

/**
 * The ONE parser of IMS_CRON_HEARTBEATS (deploy/bin/lib.sh `heartbeats_flag` accepts exactly the same set; a deploy test greps both).
 * Trimmed and case-folded: `1`/`true`/`yes` = on, `0`/`false`/`no` or empty/unset = off. Anything else is a configuration error,
 * never read as "off": a typo must not silently install plain lines while the operator believes heartbeats are running.
 */
export const HEARTBEAT_FLAG_ON = ['1', 'true', 'yes'] as const
export const HEARTBEAT_FLAG_OFF = ['0', 'false', 'no'] as const

/**
 * Trim ASCII whitespace only (space, tab, LF, CR, FF, VT). `String.prototype.trim()` also strips NBSP, BOM and other Unicode spaces,
 * which the host scripts (deploy/bin/lib.sh, LC_ALL=C) do not, so a value padded with one would read differently in the two places.
 */
export function trimAscii(text: string): string {
  return text.replace(/^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g, '')
}

export function parseHeartbeatFlag(raw: string | undefined): { ok: true; on: boolean } | { ok: false; error: string } {
  const flag = trimAscii(raw ?? '').toLowerCase()
  if (flag === '') return { ok: true, on: false }
  if ((HEARTBEAT_FLAG_ON as readonly string[]).includes(flag)) return { ok: true, on: true }
  if ((HEARTBEAT_FLAG_OFF as readonly string[]).includes(flag)) return { ok: true, on: false }
  return { ok: false, error: `${HEARTBEATS_ENV} must be one of 1, true, yes, 0, false, no (or empty), not ${JSON.stringify(raw)}.` }
}

export type HeartbeatConfig = { ok: true; heartbeats: HeartbeatOptions | null } | { ok: false; error: string }

/**
 * Pure. Heartbeat options from the environment: `heartbeats` null when off. The prefix is IMS_CRON_HEARTBEATS_PREFIX when set, else
 * `ims-` in container mode (the production cron.d layout) and `ims-stage-` everywhere else, so stage and production checks are
 * distinct. A malformed flag, or an invalid prefix while heartbeats are on, is a config error (`ok: false`) so callers refuse the
 * crontab write instead of guessing. The error text only describes the setting, because it also reaches read-only status readers;
 * the writers add "the crontab was NOT written" themselves (`heartbeatsForCrontabWrite`). An invalid prefix is ignored while heartbeats are off.
 */
export function resolveHeartbeatConfig(env: Readonly<Record<string, string | undefined>> = process.env): HeartbeatConfig {
  const flag = parseHeartbeatFlag(env[HEARTBEATS_ENV])
  if (!flag.ok) return flag
  if (!flag.on) return { ok: true, heartbeats: null }
  const explicit = trimAscii(env[HEARTBEATS_PREFIX_ENV] ?? '')
  if (explicit) {
    if (!validHeartbeatPrefix(explicit)) {
      return { ok: false, error: `${HEARTBEATS_PREFIX_ENV} ${JSON.stringify(explicit)} is not a valid prefix (lowercase letters, digits and hyphens, ending in a hyphen, at most 20 characters).` }
    }
    return { ok: true, heartbeats: { slugPrefix: explicit } }
  }
  const containerMode = Boolean(env[SCHEDULER_CRONTAB_FILE_ENV]?.trim()) && env[SCHEDULER_CRONTAB_FORMAT_ENV]?.trim() === 'cron.d'
  return { ok: true, heartbeats: { slugPrefix: containerMode ? PRODUCTION_HEARTBEAT_PREFIX : STAGE_HEARTBEAT_PREFIX } }
}

/**
 * The text the unwrapped command prints in its refuse branch (empty or unusable secret): it `echo`s and the job exits 0 (documented
 * behaviour). Inside the wrapper that would ping SUCCESS for a job that never ran, so the wrapped form makes that branch exit 1.
 */
const REFUSE_BRANCH_END = ' was not run" ;; *)'

/** Pure. The command wrapped for `o3d-hc`: the existing command as ONE single-quoted `sh -c` argument, its refuse branch ending in a failure exit. */
export function wrapJobCommand(command: string, checkSlug: string): string {
  if (!command.includes(REFUSE_BRANCH_END)) throw new Error('wrapJobCommand: the job command has no refuse branch to make fail')
  const failing = command.replace(REFUSE_BRANCH_END, ' was not run"; exit 1 ;; *)')
  return `${HEARTBEAT_WRAPPER_PATH} ${checkSlug} -- sh -c '${failing.replaceAll("'", "'\\''")}'`
}

const WRAPPED_LINE_RE = /^(\s*\S+(?:\s+\S+){4}\s+)\/usr\/local\/bin\/o3d-hc ([a-z0-9-]+) -- sh -c '(.*)'$/

/** Pure. The unwrapped form of a job line (schedule, then the original command) and its check slug; null when the line is not wrapped. */
export function unwrapJobLine(line: string): { line: string; checkSlug: string } | null {
  const match = WRAPPED_LINE_RE.exec(line)
  if (!match) return null
  return { line: `${match[1]}${match[3]!.replaceAll("'\\''", "'").replace(' was not run"; exit 1 ;; *)', REFUSE_BRANCH_END)}`, checkSlug: match[2]! }
}

export type HeartbeatCheck = { slug: string; schedule: string; tz: string; job: string }

/**
 * Pure. What the operator creates in Healthchecks: one check per ENABLED job, with the job's cron schedule and time zone. The
 * caller passes the jobs already filtered to the enabled ones, with their effective schedules.
 */
export function heartbeatChecksFor(entries: readonly { jobSlug: string; schedule: string }[], options: HeartbeatOptions, tz: string): HeartbeatCheck[] {
  return entries.map((entry) => ({ slug: heartbeatCheckSlug(options.slugPrefix, entry.jobSlug), schedule: entry.schedule, tz, job: entry.jobSlug }))
}

/**
 * The reason a heartbeat-wrapped crontab must NOT be written, or null. Every wrapped line starts with the wrapper, so with the wrapper
 * missing or not executable every managed job would stop while the crontab still reads as scheduled. `access` is injectable for tests.
 */
export function heartbeatWrapperProblem(
  heartbeats: HeartbeatOptions | null,
  access: (file: string, mode: number) => void = accessSync,
): string | null {
  if (!heartbeats) return null
  try {
    access(HEARTBEAT_WRAPPER_PATH, constants.X_OK)
    return null
  } catch {
    return `heartbeats enabled but ${HEARTBEAT_WRAPPER_PATH} is missing or not executable; crontab NOT replaced`
  }
}

/** Appended by writers (never by readers) to a heartbeat configuration error. */
export const CRONTAB_NOT_WRITTEN_SUFFIX = ' The crontab was NOT written.'

/**
 * The heartbeat decision a crontab WRITER makes before it reads or touches the crontab: the options to render with (null = plain
 * lines), or the reason to refuse (bad flag or prefix, or heartbeats on with no executable wrapper). Pure apart from the injectable
 * environment and `access`.
 */
export function heartbeatsForCrontabWrite(
  env: Readonly<Record<string, string | undefined>> = process.env,
  access?: (file: string, mode: number) => void,
): { ok: true; heartbeats: HeartbeatOptions | null } | { ok: false; error: string } {
  const config = resolveHeartbeatConfig(env)
  if (!config.ok) return { ok: false, error: `${config.error}${CRONTAB_NOT_WRITTEN_SUFFIX}` }
  const problem = heartbeatWrapperProblem(config.heartbeats, access)
  if (problem) return { ok: false, error: problem }
  return { ok: true, heartbeats: config.heartbeats }
}
