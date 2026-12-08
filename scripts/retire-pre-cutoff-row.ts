import { pathToFileURL } from 'node:url'

import {
  applyPreCutoffExit,
  planPreCutoffExit,
  PRE_CUTOFF_EXIT_NOTE_MAX,
  type PreCutoffExitItem,
  type PreCutoffExitOutcome,
  type PreCutoffExitSelector,
} from '@/lib/domain/accounting/pre-cutoff-row-exit'
import { PRE_CUTOFF_EXIT_COMMAND } from '@/lib/domain/accounting/pre-cutoff-row-exit-command'

/**
 * `npm run retire:pre-cutoff-row -- --order <salesOrderId> [--include-batch] | --row <syncRowId> [--apply --yes --by <name> --note <why>]`
 *
 * The live operator exit for a Xero accounting row queued before the writer-side cut-off (see lib/domain/accounting/pre-cutoff-row-exit.ts).
 * DRY RUN BY DEFAULT: it prints each row and whether it may be closed, changing nothing. `--apply --yes` closes the eligible rows as
 * CANCELLED with the operator-assertion basis ("the incumbent system owns this period"), records who and why in the activity log, and makes no
 * call to Xero. A row with any sign it may have been sent is refused. Exit codes: 0 ok, 3 usage, 4 nothing selected, 5 failed, 6 some row refused or changed.
 */
type Logger = Pick<typeof console, 'log' | 'error'>

export type PreCutoffExitCliOptions = {
  argv?: string[]
  plan?: (selector: PreCutoffExitSelector) => Promise<{ floor: Date | null; items: PreCutoffExitItem[] }>
  apply?: (items: PreCutoffExitItem[], input: { by: string; reason: string }) => Promise<PreCutoffExitOutcome[]>
  stdout?: Pick<Logger, 'log'>
  stderr?: Pick<Logger, 'error'>
  disconnect?: () => Promise<void>
}

export const PRE_CUTOFF_EXIT_CODES = { ok: 0, usage: 3, nothing: 4, failed: 5, incomplete: 6 } as const

export async function runPreCutoffExitCli(options: PreCutoffExitCliOptions = {}): Promise<number> {
  const stdout = options.stdout ?? console
  const stderr = options.stderr ?? console
  const args = options.argv ?? process.argv.slice(2)
  const usage = `Usage: ${PRE_CUTOFF_EXIT_COMMAND} -- --order <salesOrderId> [--include-batch] | --row <syncRowId> [--apply --yes --by <name> --note <why>]`
  let orderId: string | undefined
  let rowId: string | undefined
  let by = ''
  let note = ''
  let apply = false
  let includeBatch = false
  let yes = false
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--apply') apply = true
    else if (arg === '--yes') yes = true
    else if (arg === '--include-batch') includeBatch = true
    else if (arg === '--order' || arg === '--row' || arg === '--by' || arg === '--note') {
      const value = args[i + 1]
      if (value === undefined || value.startsWith('--')) { stderr.error(`${arg} needs a value. ${usage}`); return PRE_CUTOFF_EXIT_CODES.usage }
      i += 1
      if (arg === '--order') orderId = value
      else if (arg === '--row') rowId = value
      else if (arg === '--by') by = value
      else note = value
    } else { stderr.error(`Unknown argument: ${arg}. ${usage}`); return PRE_CUTOFF_EXIT_CODES.usage }
  }
  if ((orderId === undefined) === (rowId === undefined)) { stderr.error(`Name exactly one of --order and --row. ${usage}`); return PRE_CUTOFF_EXIT_CODES.usage }
  if (yes && !apply) { stderr.error(`--yes is only meaningful with --apply. ${usage}`); return PRE_CUTOFF_EXIT_CODES.usage }
  if (apply && !yes) { stderr.error(`--apply needs --yes: it changes rows, one transaction each. ${usage}`); return PRE_CUTOFF_EXIT_CODES.usage }
  if (apply && (by.trim() === '' || note.trim() === '' || note.length > PRE_CUTOFF_EXIT_NOTE_MAX)) {
    stderr.error(`--apply needs --by (who is asserting) and --note (why, at most ${PRE_CUTOFF_EXIT_NOTE_MAX} characters). ${usage}`)
    return PRE_CUTOFF_EXIT_CODES.usage
  }
  if (includeBatch && orderId === undefined) { stderr.error(`--include-batch only goes with --order (a --row names the batch row itself). ${usage}`); return PRE_CUTOFF_EXIT_CODES.usage }
  const selector: PreCutoffExitSelector = rowId !== undefined ? { rowId } : { orderId: orderId!, includeBatch }

  try {
    const lazy = async () => (await import('@/lib/db')).db
    const plan = await (options.plan ?? (async (s) => planPreCutoffExit(await lazy(), s)))(selector)
    stdout.log(apply ? 'APPLY (eligible rows are closed, one transaction each)' : 'DRY RUN (nothing is changed)')
    stdout.log(plan.floor ? `Xero writer-side cut-off: ${plan.floor.toISOString()}` : 'No Xero writer-side cut-off is in force: no row is pre-cut-off.')
    if (plan.items.length === 0) { stdout.log('No queued, failed or claimed row matches.'); return PRE_CUTOFF_EXIT_CODES.nothing }
    for (const item of plan.items) {
      stdout.log(`  ${item.verdict.eligible ? 'CLOSE ' : 'REFUSE'} ${item.id} (${item.subject}, ${item.status}, created ${item.createdAt.toISOString()}): ${item.verdict.eligible ? item.verdict.note : item.verdict.reason}`)
    }
    if (!apply) {
      stdout.log('Closing a row asserts that the incumbent system owns the period: check the document there first. Add --apply --yes --by <name> --note <why> to close the rows marked CLOSE.')
      return plan.items.every((item) => item.verdict.eligible) ? PRE_CUTOFF_EXIT_CODES.ok : PRE_CUTOFF_EXIT_CODES.incomplete
    }
    const outcomes = await (options.apply ?? (async (items, input) => applyPreCutoffExit(await lazy(), { items }, input)))(plan.items, { by, reason: note })
    for (const outcome of outcomes) stdout.log(`  ${outcome.result.toUpperCase()} ${outcome.id}: ${outcome.detail}`)
    return outcomes.every((outcome) => outcome.result === 'closed') ? PRE_CUTOFF_EXIT_CODES.ok : PRE_CUTOFF_EXIT_CODES.incomplete
  } catch (error) {
    stderr.error(`The exit failed: ${error instanceof Error ? error.message : String(error)}`)
    return PRE_CUTOFF_EXIT_CODES.failed
  } finally {
    if (options.disconnect) await options.disconnect()
    else if (!options.plan) { const { db } = await import('@/lib/db'); await Promise.race([db.$disconnect(), new Promise<void>((r) => setTimeout(r, 5_000).unref())]) }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runPreCutoffExitCli().then((code) => process.exit(code), () => process.exit(PRE_CUTOFF_EXIT_CODES.failed))
}
