import { ALLOCATED_OPENING_COMMAND, openingSkipNeedsReview, type AllocatedOpeningPlan } from '@/lib/domain/accounting/allocated-opening-journal'

/**
 * `npm run allocated:opening-journal -- [--date YYYY-MM-DD] [--apply --yes --by <name> --plan-digest <digest> [--note <why>]]`
 *
 * The operator step at the Xero switch (see allocated-opening-journal.ts). DRY RUN BY DEFAULT: prints the amount, the order count, every covered order and
 * every order the plan could not decide, and changes nothing. `--apply --yes --by <name>` posts the one opening journal; it refuses unless the switch is on
 * for the date, never posts twice, and records the covered orders. Exit codes: 0 ok, 3 usage, 4 nothing to open, 5 failed, 6 refused.
 */
export const ALLOCATED_OPENING_EXIT = { ok: 0, usage: 3, nothing: 4, failed: 5, refused: 6 } as const

type Out = { log: (line: string) => void }
type Err = { error: (line: string) => void }

export type AllocatedOpeningCliOptions = {
  argv?: string[]
  today?: () => string
  plan?: () => Promise<AllocatedOpeningPlan>
  switchOn?: (date: string) => boolean
  apply?: (input: { date: string; by: string; note: string | null; planDigest: string }) => Promise<{ ok: true; referenceId: string; amount: number; orderCount: number; syncLogId: string } | { ok: false; refused: string }>
  stdout?: Out
  stderr?: Err
  disconnect?: () => Promise<void>
}

const londonToday = (): string => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())

export async function runAllocatedOpeningCli(options: AllocatedOpeningCliOptions = {}): Promise<number> {
  const stdout = options.stdout ?? console
  const stderr = options.stderr ?? console
  const args = options.argv ?? process.argv.slice(2)
  const usage = `Usage: ${ALLOCATED_OPENING_COMMAND} -- [--date YYYY-MM-DD] [--apply --yes --by <name> --plan-digest <digest> [--note <why>]]`
  let date = (options.today ?? londonToday)()
  let by = ''
  let note = ''
  let planDigest = ''
  let apply = false
  let yes = false
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--apply') apply = true
    else if (arg === '--yes') yes = true
    else if (arg === '--date' || arg === '--by' || arg === '--note' || arg === '--plan-digest') {
      const value = args[i + 1]
      if (value === undefined || value.startsWith('--')) { stderr.error(`${arg} needs a value. ${usage}`); return ALLOCATED_OPENING_EXIT.usage }
      i += 1
      if (arg === '--date') date = value
      else if (arg === '--by') by = value
      else if (arg === '--plan-digest') planDigest = value
      else note = value
    } else { stderr.error(`Unknown argument: ${arg}. ${usage}`); return ALLOCATED_OPENING_EXIT.usage }
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || new Date(`${date}T00:00:00.000Z`).toISOString().slice(0, 10) !== date) { stderr.error(`--date must be a real YYYY-MM-DD date, got ${date}. ${usage}`); return ALLOCATED_OPENING_EXIT.usage }
  if (yes && !apply) { stderr.error(`--yes is only meaningful with --apply. ${usage}`); return ALLOCATED_OPENING_EXIT.usage }
  if (apply && !yes) { stderr.error(`--apply needs --yes: it posts a journal to the ledger. ${usage}`); return ALLOCATED_OPENING_EXIT.usage }
  if (apply && by.trim() === '') { stderr.error(`--apply needs --by (who is posting it). ${usage}`); return ALLOCATED_OPENING_EXIT.usage }

  if (apply && planDigest.trim() === '') { stderr.error(`--apply needs --plan-digest <digest> from the dry run you reviewed. ${usage}`); return ALLOCATED_OPENING_EXIT.usage }

  try {
    const store = options.plan && options.apply && options.switchOn ? null : await import('@/lib/domain/accounting/allocated-opening-journal-store')
    const plan = await (options.plan ?? (() => store!.planAllocatedOpening()))()
    const switchOn = (options.switchOn ?? ((d: string) => store!.allocationJournalSwitchOn(d)))(date)
    stdout.log(apply ? 'APPLY (posts one journal)' : 'DRY RUN (nothing is changed)')
    stdout.log(`Journal date ${date}: the Xero switch is ${switchOn ? 'ON' : 'OFF'} for that date${switchOn ? '' : ' (apply would be refused: the producer hold still shadows the allocation journal)'}.`)
    stdout.log(`Opening Allocated Inventory: DR Allocated Inventory / CR Inventory £${plan.journalAmount.toFixed(2)} (base currency) for ${plan.orders.length} order(s).`)
    stdout.log(`Plan digest: ${plan.digest}`)
    if (plan.existingRecord) {
      const rec = plan.existingRecord
      const next = rec.state === 'replaceable'
        ? 'It is PROVEN never to have posted, so applying supersedes it with a new opening journal (the old record and its coverage are replaced in one step).'
        : 'Apply is refused until it posts or is proven never to have posted: a second journal would risk two live journals.'
      stdout.log(`Recorded opening journal ${rec.referenceId} (${rec.orderCount} order(s), £${rec.amount.toFixed(2)}) is ${rec.state.toUpperCase()} and is not yet confirmed posted, so its orders are listed below as uncovered. ${next}`)
    }
    for (const order of plan.orders) stdout.log(`  COVER ${order.orderRef} (${order.orderId}): shadow A2 debit ${order.shadowDebit} - shadow relief ${order.shadowRelief} = ${order.amount}`)
    const review = plan.skipped.filter((entry) => openingSkipNeedsReview(entry.reason))
    const notOpen = plan.skipped.length - review.length
    for (const entry of review) stdout.log(`  REVIEW ${entry.orderRef} (${entry.orderId}) [${entry.reason}]: ${entry.detail}`)
    if (notOpen > 0) stdout.log(`  (${notOpen} cancelled order(s) with a shadow debit are not open and are left out.)`)
    if (!apply) {
      stdout.log(review.length > 0 ? `${review.length} order(s) above need a look; apply refuses while any is listed (there is no partial opening).` : 'Nothing needs a look.')
      stdout.log(`Command for this exact plan: ${ALLOCATED_OPENING_COMMAND} -- --date ${date} --apply --yes --by <name> --plan-digest ${plan.digest}`)
      return plan.orders.length === 0 ? ALLOCATED_OPENING_EXIT.nothing : ALLOCATED_OPENING_EXIT.ok
    }
    const outcome = await (options.apply ?? ((input) => store!.applyAllocatedOpening(input)))({ date, by, note: note.trim() === '' ? null : note, planDigest: planDigest.trim() })
    if (!outcome.ok) { stderr.error(`Refused: ${outcome.refused}`); return ALLOCATED_OPENING_EXIT.refused }
    stdout.log(`Queued opening journal ${outcome.referenceId} (sync row ${outcome.syncLogId}): £${outcome.amount.toFixed(2)} for ${outcome.orderCount} order(s). The covered orders are recorded; running this again posts nothing.`)
    return ALLOCATED_OPENING_EXIT.ok
  } catch (error) {
    stderr.error(`The opening journal failed: ${error instanceof Error ? error.message : String(error)}`)
    return ALLOCATED_OPENING_EXIT.failed
  } finally {
    if (options.disconnect) await options.disconnect()
    else if (!options.plan) { const { db } = await import('@/lib/db'); await Promise.race([db.$disconnect(), new Promise<void>((r) => setTimeout(r, 5_000).unref())]) }
  }
}
