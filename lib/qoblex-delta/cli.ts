/**
 * `qoblex-delta-sync`: reads what changed in Qoblex after the opening-stock cut-off and classifies every record as
 * something IMS would apply (adjustment, goods receipt, new PO, transfer), report only, or ignore (a sale or an integration). It writes a JSON and a
 * CSV report into a new directory. By default (dry run) that is ALL it does. With --apply it also copies the apply-* records into IMS, each at most once, through the
 * domain services under a system actor with outbound held. NEVER writes to Qoblex: no request but GET reaches it (enforced in the shared client).
 * The cut-off is read from IMS the way the storefront order import reads it, or given with --since to run without a database.
 *
 * CREDENTIALS come from the environment (QOBLEX_API_KEY, QOBLEX_API_URL) and are never printed or written.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { QoblexApiError, QoblexInconsistentError, QoblexReadOnlyError, createQoblexClient, normaliseBaseUrl, type QoblexClient, type QoblexTransport } from '../first-load/qoblex-api/client'
import { DEFAULT_QOBLEX_ORIGIN, QOBLEX_ENV_KEYS } from '../first-load/qoblex-api/cli'
import { mintSystemImportContext } from '../first-load/apply/system-import-capability'
import { applyRecords, type ApplyOutcome, type ApplyPorts } from './apply'
import { classifySnapshot } from './classify'
import { comparableOrders, costDifferenceRecords, imsReferencesOf, type ImsOrderCost } from './cost-check'
import { pullDelta } from './pull'
import { buildReport, reportCsv } from './report'

export interface CliIo { stdout: (text: string) => void; stderr: (text: string) => void }
export interface DeltaDeps {
  env?: Record<string, string | undefined>
  transport?: QoblexTransport
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  minIntervalMs?: number
  /** The recorded opening-stock instant, or null when absent. Production reads IMS; tests inject. */
  readCutoff?: () => Promise<Date | null>
  /** Tests inject a ready client instead of the key/transport pair. */
  client?: QoblexClient
  /** Ids of pre-cutoff transfers IMS recorded as not having left their source at the cut-off. Production reads IMS (only when it is reachable). */
  readNotLeft?: (cutoff: Date) => Promise<ReadonlySet<string>>
  /** Ids of pre-cutoff adjustments/stocktakes IMS recorded as drafts at an earlier run. Production reads IMS (only when it is reachable). */
  readDraftsSeen?: (cutoff: Date) => Promise<ReadonlySet<string>>
  /** The additional costs IMS holds, by PO reference, for the cost-line comparison. Production reads IMS (only when it is reachable). */
  readOrderCosts?: (references: string[]) => Promise<ReadonlyMap<string, ImsOrderCost>>
  /** Tests inject the IMS ports; production builds them over the domain services. */
  ports?: ApplyPorts
  runId?: string
}

export const DELTA_EXIT_CODES = { OK: 0, REFUSED: 1, USAGE: 2, CREDENTIALS: 3, OUTPUT_FAILED: 4, NO_CUTOFF: 6, APPLY_FAILED: 7 } as const
class UsageError extends Error {}

export function usageText(): string {
  return [
    'Usage: qoblex-delta-sync --out <new dir> [--since <ISO instant>] [--apply] [--run-id <id>] [--draft-id <id>]... [--allow-origin <origin>]',
    '',
    'DRY RUN (the default): reads Qoblex (GET only) and writes delta-report.json and delta-report.csv. Nothing is written to Qoblex or IMS.',
    'With --apply it also copies every apply-* record into IMS through the domain services (system actor, outbound held), each at most once; needs the IMS database.',
    '  --out <dir>             output directory; must not exist or must be empty (mode 700; files 600)',
    '  --since <ISO instant>   the window start (e.g. 2026-12-19T18:40:00Z). Without it the opening-stock cut-off is read from IMS (needs the database).',
    '  --apply                 write to IMS (see above). Without it nothing is written.',
    '  --run-id <id>           label for the run on the exactly-once rows and the activity log (default qoblex-delta-<timestamp>)',
    '  --draft-id <id>         a pre-cutoff adjustment/stocktake known to have been a draft at the cut-off (e.g. 827309); repeatable. If it is Authorized now it is reported "authorized after cut-off" for review (never applied). Apply runs record every such draft they see.',
    `  --allow-origin <origin> an API origin other than ${DEFAULT_QOBLEX_ORIGIN} the key may be sent to; repeatable`,
    '',
    `Environment: ${QOBLEX_ENV_KEYS.url} (default ${DEFAULT_QOBLEX_ORIGIN}), ${QOBLEX_ENV_KEYS.key} (required). Neither is ever printed or written.`,
    'Exit codes: 0 ok, 1 Qoblex refused or the data moved, 2 usage, 3 credentials, 4 output directory, 6 no cut-off on record (and no --since), 7 --apply: at least one record failed (the rest were applied; see the report).',
    '',
  ].join('\n')
}

interface Args { out: string | null; since: string | null; apply: boolean; runId: string | null; allowOrigins: string[]; draftIds: string[]; help: boolean }

function parseArgs(argv: string[]): Args {
  const args: Args = { out: null, since: null, apply: false, runId: null, allowOrigins: [], draftIds: [], help: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const value = () => {
      const next = argv[++i]
      if (next === undefined || next.startsWith('--')) throw new UsageError(`${arg} needs a value`)
      return next
    }
    if (arg === '--help' || arg === '-h') args.help = true
    else if (arg === '--out') args.out = value()
    else if (arg === '--since') args.since = value()
    else if (arg === '--allow-origin') args.allowOrigins.push(value())
    else if (arg === '--draft-id') args.draftIds.push(value())
    else if (arg === '--apply') args.apply = true
    else if (arg === '--run-id') args.runId = value()
    else throw new UsageError(`unknown argument ${JSON.stringify(arg.split('=')[0])} (credentials are never accepted on the command line)`)
  }
  return args
}

async function defaultReadNotLeft(cutoff: Date): Promise<ReadonlySet<string>> {
  const { readTransfersNotLeftAtCutoff } = await import('./apply-ims')
  return readTransfersNotLeftAtCutoff(cutoff)
}

async function defaultReadDraftsSeen(cutoff: Date): Promise<ReadonlySet<string>> {
  const { readAdjustmentDraftsSeen } = await import('./apply-ims')
  return readAdjustmentDraftsSeen(cutoff)
}

async function defaultReadOrderCosts(references: string[]): Promise<ReadonlyMap<string, ImsOrderCost>> {
  const { readOrderCosts } = await import('./apply-ims')
  return readOrderCosts(references)
}

async function defaultReadCutoff(): Promise<Date | null> {
  const { readOpeningStockCutoff } = await import('@/lib/connectors/woocommerce/sync/opening-stock-cutoff')
  return readOpeningStockCutoff()
}

export async function runDeltaSyncCli(argv: string[], io: CliIo, deps: DeltaDeps = {}): Promise<number> {
  const env = deps.env ?? process.env
  const now = deps.now ?? (() => Date.now())
  let args: Args
  try { args = parseArgs(argv) } catch (error) {
    if (error instanceof UsageError) { io.stderr(`qoblex-delta-sync: ${error.message}\n`); return DELTA_EXIT_CODES.USAGE }
    throw error
  }
  if (args.help) { io.stdout(usageText()); return DELTA_EXIT_CODES.OK }
  if (!args.out) { io.stderr('qoblex-delta-sync: --out is required\n'); return DELTA_EXIT_CODES.USAGE }
  const out = path.resolve(args.out)
  try {
    if (existsSync(out) && (!lstatSync(out).isDirectory() || readdirSync(out).length > 0)) throw new Error('it exists and is not an empty directory')
  } catch (error) {
    io.stderr(`qoblex-delta-sync: the output directory is unusable (${error instanceof Error ? error.message : String(error)}); nothing was requested\n`)
    return DELTA_EXIT_CODES.OUTPUT_FAILED
  }

  let cutoff: Date | null
  let cutoffSource: 'ims' | '--since'
  if (args.since !== null) {
    const parsed = new Date(args.since)
    if (Number.isNaN(parsed.getTime()) || !/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(args.since) || !/(Z|[+-]\d{2}:?\d{2})$/.test(args.since)) {
      io.stderr('qoblex-delta-sync: --since must be an ISO instant with a zone, e.g. 2026-12-19T18:40:00Z\n')
      return DELTA_EXIT_CODES.USAGE
    }
    cutoff = parsed
    cutoffSource = '--since'
  } else {
    try { cutoff = await (deps.readCutoff ?? defaultReadCutoff)() } catch (error) {
      io.stderr(`qoblex-delta-sync: the cut-off could not be read from IMS (${error instanceof Error ? error.message.slice(0, 120) : 'error'}); nothing was requested\n`)
      return DELTA_EXIT_CODES.NO_CUTOFF
    }
    if (cutoff === null) { io.stderr('qoblex-delta-sync: IMS has no opening-stock cut-off on record; pass --since. Nothing was requested.\n'); return DELTA_EXIT_CODES.NO_CUTOFF }
    cutoffSource = 'ims'
  }

  let client = deps.client
  if (!client) {
    const apiKey = (env[QOBLEX_ENV_KEYS.key] ?? '').trim()
    if (apiKey === '') { io.stderr(`qoblex-delta-sync: ${QOBLEX_ENV_KEYS.key} is not set. Nothing was requested.\n`); return DELTA_EXIT_CODES.CREDENTIALS }
    let baseUrl: string
    try {
      baseUrl = normaliseBaseUrl((env[QOBLEX_ENV_KEYS.url] ?? '').trim() || DEFAULT_QOBLEX_ORIGIN)
      const allowed = new Set([DEFAULT_QOBLEX_ORIGIN, ...args.allowOrigins.map((o) => new URL(o).origin)])
      if (!allowed.has(new URL(baseUrl).origin)) throw new Error(`the API origin ${new URL(baseUrl).origin} is not on the allowlist; pass --allow-origin if it is the one you mean`)
    } catch (error) {
      io.stderr(`qoblex-delta-sync: ${error instanceof Error ? error.message : 'unusable API URL'}. Nothing was requested.\n`)
      return DELTA_EXIT_CODES.CREDENTIALS
    }
    client = createQoblexClient({ baseUrl, apiKey, transport: deps.transport, sleep: deps.sleep, now: deps.now, minIntervalMs: deps.minIntervalMs })
  }

  let notLeft: ReadonlySet<string> = new Set()
  if (args.apply || cutoffSource === 'ims') {
    try { notLeft = await (deps.readNotLeft ?? defaultReadNotLeft)(cutoff) } catch (error) {
      if (args.apply) { io.stderr(`qoblex-delta-sync: the recorded transfer states could not be read from IMS (${error instanceof Error ? error.message.slice(0, 120) : 'error'}); nothing was requested\n`); return DELTA_EXIT_CODES.NO_CUTOFF }
    }
  }
  const draftsSeen = new Set<string>(args.draftIds.map((id) => id.trim()).filter((id) => id !== ''))
  if (args.apply || cutoffSource === 'ims') {
    try { for (const id of await (deps.readDraftsSeen ?? defaultReadDraftsSeen)(cutoff)) draftsSeen.add(id) } catch (error) {
      if (args.apply) { io.stderr(`qoblex-delta-sync: the recorded draft adjustments could not be read from IMS (${error instanceof Error ? error.message.slice(0, 120) : 'error'}); nothing was requested\n`); return DELTA_EXIT_CODES.NO_CUTOFF }
    }
  }
  let snapshot
  try {
    snapshot = await pullDelta(client, { cutoff, transfersNotLeftAtCutoff: notLeft, adjustmentDraftsSeen: draftsSeen, log: (line) => io.stderr(`qoblex-delta-sync: ${line}\n`) })
  } catch (error) {
    if (error instanceof QoblexApiError || error instanceof QoblexInconsistentError || error instanceof QoblexReadOnlyError) {
      io.stderr(`qoblex-delta-sync: ${error.message}. Stopped at the first refusal; nothing was written.\n`)
      return DELTA_EXIT_CODES.REFUSED
    }
    throw error
  }
  const records = classifySnapshot(snapshot)
  const runId = args.runId ?? deps.runId ?? `qoblex-delta-${new Date(now()).toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}`
  let outcomes: ApplyOutcome[] = []
  if (args.apply) {
    try {
      let ports = deps.ports
      if (!ports) {
        const { createImsPorts } = await import('./apply-ims')
        const c = client
        ports = createImsPorts({ system: mintSystemImportContext({ runId, operator: 'qoblex-delta-sync' }), runId, fetchSupplier: (id) => c.get(`/v1/suppliers/${id}`) })
      }
      outcomes = await applyRecords(records, ports, cutoff)
    } catch (error) {
      io.stderr(`qoblex-delta-sync: applying stopped (${error instanceof Error ? error.message.slice(0, 200) : 'error'}); records applied before it are recorded and are not applied again\n`)
      return DELTA_EXIT_CODES.APPLY_FAILED
    }
  }
  // After any apply, so an order copied just now is compared as it was written. Reads only: an existing order's costs are never changed.
  if (args.apply || cutoffSource === 'ims') {
    try {
      const orders = comparableOrders(snapshot.allPurchaseOrders ?? snapshot.purchaseOrders)
      const stored = await (deps.readOrderCosts ?? defaultReadOrderCosts)(orders.flatMap((po) => imsReferencesOf(po.number.trim())))
      records.push(...costDifferenceRecords(orders, stored))
    } catch (error) {
      io.stderr(`qoblex-delta-sync: the cost lines of the purchase orders IMS holds could NOT be compared (${error instanceof Error ? error.message.slice(0, 120) : 'error'})\n`)
    }
  }
  const report = buildReport({ mode: args.apply ? 'apply' : 'dry-run', runId: args.apply ? runId : null, outcomes, records, cutoff, cutoffSource, generatedAt: new Date(now()), requests: client.requestCount(), locations: snapshot.locations, adjustmentReasons: snapshot.adjustmentReasons })
  try {
    mkdirSync(out, { recursive: true, mode: 0o700 })
    for (const [name, body] of [['delta-report.json', JSON.stringify(report, null, 2) + '\n'], ['delta-report.csv', reportCsv(report)]] as const) {
      writeFileSync(path.join(out, name), body, { mode: 0o600 })
      chmodSync(path.join(out, name), 0o600)
    }
  } catch (error) {
    io.stderr(`qoblex-delta-sync: writing the report failed (${error instanceof Error ? error.message.slice(0, 120) : 'error'})\n`)
    return DELTA_EXIT_CODES.OUTPUT_FAILED
  }
  io.stdout(`qoblex-delta-sync ${args.apply ? 'APPLY' : 'dry run'}: cut-off ${report.cutoff} (${cutoffSource}), ${report.requests} requests\n${Object.entries(report.counts).map(([k, v]) => `  ${k}: ${v}`).join('\n')}\n  unclassifiable: ${report.unclassifiable.length}\n${args.apply ? `  outcomes: ${JSON.stringify(report.outcomeCounts)}\n` : ''}report: ${path.join(out, 'delta-report.json')}\n`)
  return outcomes.some((o) => o.status === 'failed') ? DELTA_EXIT_CODES.APPLY_FAILED : DELTA_EXIT_CODES.OK
}
