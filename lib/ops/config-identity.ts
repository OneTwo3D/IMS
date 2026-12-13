/**
 * WHICH CONFIGURATION IS THIS? A digest of the NON-SECRET environment keys that change how import and posting behave, computed the same
 * way by the fresh-install rehearsal (which records it) and the readiness gate (which requires it to match).
 *
 * ONLY the keys named in CONFIG_IDENTITY_KEYS are ever read, and every one of them is a switch, a limit, a role or an allow-list that is not
 * a credential (a tenant id is a public identifier, not a secret). A secret (DATABASE_URL, AUTH_SECRET, SETTINGS_ENCRYPTION_KEY, CRON_SECRET,
 * any token or password) is never read, hashed or recorded: adding one to the list is a bug, and a test refuses names that look like secrets.
 *
 * What is recorded: the sha256 of the sorted `NAME=value` lines (an unset key is the line `NAME` with no `=`, so unset and empty differ) as
 * `digest`, and per key the first 12 hex characters of the sha256 of its value (null when unset) as `keys`, so a mismatch can NAME the keys
 * that differ. THE PER-KEY HASHES HIDE NOTHING for a low-entropy value (a role, a boolean, a small number, a mode, a company name): anyone
 * holding the report can recover it by hashing candidates. They are acceptable only because every listed key is non-sensitive, and the list
 * must stay that way. They cannot be dropped: naming the differing keys needs per-key material from BOTH sides, and the rehearsal's side can
 * only travel in the report.
 *
 * WHERE THE ENVIRONMENT COMES FROM. The deployed side is NEVER a shell's environment: the gate reads the SERVING container's own environment
 * (`docker inspect` Config.Env, parsed literally, never through a shell: lib/ops/artefact-identity.ts). The rehearsal (a non-root account
 * that cannot read /etc/ims/ims.env or run docker) digests a root-written file of exactly these keys (`npm run readiness:config-export`,
 * read through `readConfigFile`), or its own process environment when no file is given.
 *
 * Connector enablement and accounting switches that live in the database settings, not in the environment, are NOT in this digest.
 */

import { createHash } from 'node:crypto'

/** The keys, in the order they are documented. Single-sourced: docs/installation.md lists them from this array (a test compares). */
export const CONFIG_IDENTITY_KEYS = [
  'IMS_INSTANCE_ROLE',
  'PRODUCER_HOLD_ENFORCED_DESTINATIONS',
  'XERO_ACCOUNTING_OUTBOX_ENABLED',
  'XERO_DAILY_BATCH_LIMIT',
  'XERO_REQUIRE_DEMO_ORG',
  'XERO_TENANT_ID',
  'XERO_ALLOWED_TENANT_IDS',
  'XERO_ALLOWED_TENANT_NAMES',
  'XERO_BLOCKED_TENANT_IDS',
  'WC_ADMISSION_REFUSAL_TTL_DAYS',
  'WC_PENDING_FX_ORDER_NOTIFY_THRESHOLD',
  'WC_WEBHOOK_INBOX_PROCESS_PAGE_SIZE',
  'WC_WEBHOOK_INBOX_STALE_PROCESSING_MS',
  'WC_WEBHOOK_INBOX_MAX_ATTEMPTS',
  'FILE_SCAN_MODE',
] as const

export type ConfigIdentity = {
  /** sha256 over the sorted `NAME=value` lines of CONFIG_IDENTITY_KEYS. */
  digest: string
  /** key -> first 12 hex characters of the sha256 of its value; null when the key is unset. */
  keys: Record<string, string | null>
  /** Where a REPORT's digest came from: `export` (the root-written export of the serving container's keys) or `process-env` (the rehearsal's own shell). The gate accepts only `export`. Absent on a digest the gate computes. */
  source?: 'export' | 'process-env'
}

const SHA256 = /^[0-9a-f]{64}$/
const SHORT = /^[0-9a-f]{12}$/

/** The listed keys of an environment, set ones only. Everything else is dropped here, so nothing unlisted can travel further. */
export function pickConfigEnv(env: Record<string, string | undefined>, keys: readonly string[] = CONFIG_IDENTITY_KEYS): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of keys) if (Object.prototype.hasOwnProperty.call(env, key) && env[key] !== undefined) out[key] = env[key]!
  return out
}

/** The file format the root-side export writes and the rehearsal reads: one `KEY=value` per line, value = everything after the first `=` (docker --env-file semantics, no quoting), listed keys only. */
export function renderConfigFile(env: Record<string, string | undefined>): string {
  const picked = pickConfigEnv(env)
  return `${Object.keys(picked).sort().map((key) => `${key}=${picked[key]}`).join('\n')}${Object.keys(picked).length ? '\n' : ''}`
}

/** Parses that file literally. Throws on a key that is not listed, a malformed line or a duplicate: a file that holds anything else is not an export. */
export function parseConfigFile(text: string, keys: readonly string[] = CONFIG_IDENTITY_KEYS): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split('\n')) {
    if (line === '') continue
    const at = line.indexOf('=')
    if (at <= 0) throw new Error('the configuration file has a line that is not KEY=value')
    const key = line.slice(0, at)
    if (!keys.includes(key)) throw new Error(`the configuration file names ${key}, which is not one of the keys the digest covers`)
    if (Object.prototype.hasOwnProperty.call(out, key)) throw new Error(`the configuration file names ${key} twice`)
    out[key] = line.slice(at + 1)
  }
  return out
}

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

export function readConfigIdentity(env: Record<string, string | undefined> = process.env, keys: readonly string[] = CONFIG_IDENTITY_KEYS): ConfigIdentity {
  const sorted = [...keys].sort()
  const lines: string[] = []
  const perKey: Record<string, string | null> = {}
  for (const key of sorted) {
    const value = Object.prototype.hasOwnProperty.call(env, key) ? env[key] : undefined
    if (value === undefined) {
      lines.push(key)
      perKey[key] = null
    } else {
      lines.push(`${key}=${value}`)
      perKey[key] = sha256(value).slice(0, 12)
    }
  }
  return { digest: sha256(lines.join('\n')), keys: perKey }
}

export function isConfigIdentity(value: unknown): value is ConfigIdentity {
  const v = value as Partial<ConfigIdentity> | null
  if (v === null || typeof v !== 'object' || typeof v.digest !== 'string' || !SHA256.test(v.digest)) return false
  if (v.keys === null || typeof v.keys !== 'object' || Array.isArray(v.keys)) return false
  if (v.source !== undefined && v.source !== 'export' && v.source !== 'process-env') return false
  return Object.values(v.keys).every((entry) => entry === null || (typeof entry === 'string' && SHORT.test(entry)))
}

export const CONFIG_IDENTITY_TEXT = {
  absent: 'the rehearsal report carries no configuration digest, so it cannot be tied to the deployed configuration; export the deployed configuration (`npm run readiness:config-export`, as root) and run `npm run rehearse:first-install -- --config-file <file>` again',
  malformed: 'the rehearsal report carries a configuration digest this gate cannot read, so it cannot be tied to this configuration',
  notExport: 'the rehearsal report digests the rehearsal\'s own shell environment, not an export of the serving container\'s configuration; run `npm run readiness:config-export` as root and re-run the rehearsal with --config-file',
  gateUnreadable: 'the configuration digest of this environment could not be read',
  mismatch: (names: string[]) => `the configuration the rehearsal ran with differs from the SERVING container's environment in ${names.length === 0 ? 'the set of keys covered' : names.join(', ')}; if the container configuration changed, export it again (npm run readiness:config-export, as root) and re-run the rehearsal with --config-file`,
} as const

export type ConfigComparison = { ok: true } | { ok: false; kind: 'absent' | 'malformed' | 'not-export' | 'mismatch'; message: string }

/** The one comparison. `report` is whatever the rehearsal report held (undefined or null = absent). Names the keys that differ, never their values. */
export function compareConfigIdentity(report: unknown, gate: ConfigIdentity): ConfigComparison {
  if (report === undefined || report === null) return { ok: false, kind: 'absent', message: CONFIG_IDENTITY_TEXT.absent }
  if (!isConfigIdentity(report)) return { ok: false, kind: 'malformed', message: CONFIG_IDENTITY_TEXT.malformed }
  if (report.source !== 'export') return { ok: false, kind: 'not-export', message: CONFIG_IDENTITY_TEXT.notExport }
  if (report.digest === gate.digest) return { ok: true }
  const names = new Set([...Object.keys(report.keys), ...Object.keys(gate.keys)])
  const differing = [...names].sort().filter((name) => (report.keys[name] ?? null) !== (gate.keys[name] ?? null) || !(name in report.keys) || !(name in gate.keys))
  return { ok: false, kind: 'mismatch', message: CONFIG_IDENTITY_TEXT.mismatch(differing) }
}
