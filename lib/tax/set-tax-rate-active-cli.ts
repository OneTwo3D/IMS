/** THE COMMAND LINE OF `npm run tax:rate-set-active`, WITHOUT ITS SIDE EFFECTS: argument parsing, exit codes, rendering. Pure. */
import { SET_ACTIVE_REFUSALS, type SetActivePlan, type SetActiveResult } from '@/lib/tax/set-tax-rate-active'

export const TAX_RATE_SET_ACTIVE_COMMAND = 'npm run tax:rate-set-active'

export const TAX_RATE_SET_ACTIVE_EXIT_CODES = [
  { code: 0, name: 'ok', meaning: 'A dry run of a rate that can be switched on, or an apply that was written.' },
  { code: 1, name: 'refused-dry-run', meaning: 'A dry run in which the switch-on is refused (unknown rate or operator, replaced, already active). Nothing was written.' },
  { code: 2, name: 'refused', meaning: 'The apply was refused. Nothing was written.' },
  { code: 3, name: 'internal', meaning: 'Bad arguments, account not allowed, no DATABASE_URL, or the command failed.' },
] as const

export type SetActiveArgs = { id: string; operator: string; apply: boolean; json: boolean; help: boolean }

export function parseSetActiveArgs(argv: readonly string[]): SetActiveArgs | { code: 'BAD_ARGUMENTS' } {
  let id: string | null = null, operator: string | null = null
  let apply = false, json = false, help = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--id') { const v = argv[i + 1]; if (id !== null || v === undefined || !/^[0-9A-Za-z_-]+$/.test(v)) return { code: 'BAD_ARGUMENTS' }; id = v; i += 1 }
    else if (arg === '--operator') { const v = argv[i + 1]; if (operator !== null || v === undefined || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return { code: 'BAD_ARGUMENTS' }; operator = v; i += 1 }
    else if (arg === '--apply' && !apply) apply = true
    else if (arg === '--json' && !json) json = true
    else if (arg === '--help' && !help) help = true
    else return { code: 'BAD_ARGUMENTS' }
  }
  if (help) return { id: id ?? '', operator: operator ?? '', apply, json, help }
  if (id === null || operator === null) return { code: 'BAD_ARGUMENTS' }
  return { id, operator, apply, json, help }
}

export function renderSetActiveUsage(): string {
  return [
    `Usage: ${TAX_RATE_SET_ACTIVE_COMMAND} -- --id <tax rate id> --operator <email of an active IMS user> [--apply] [--json]`,
    '',
    'Switches an INACTIVE tax rate on, the same way Settings > Accounting > Tax rates does (same locks, the same refusal of a rate a tax re-key replaced, the same snapshot refresh, the same activity-log row, attributed to the operator). Dry run unless --apply.',
    'The IMS never writes tax rates to Xero (the accounting system is the master): the post-update tax-rate sync step queues nothing, so this makes no Xero write on any environment. Nothing is sent to WooCommerce either.',
    '',
    'Exit codes:', ...TAX_RATE_SET_ACTIVE_EXIT_CODES.map((c) => `  ${c.code} ${c.name}: ${c.meaning}`),
  ].join('\n')
}

export function renderSetActivePlan(plan: SetActivePlan): string {
  const r = plan.rate
  const what = r === null ? '' : `"${r.name}" [${r.id}] ${(Number(r.rate) * 100).toFixed(2)}% country ${r.countryCode ?? 'none'} Xero ${r.accountingTaxType ?? 'none'}, currently ${r.active ? 'active' : 'inactive'}`
  return plan.refusal === null ? `Would switch on: ${what}` : `REFUSED  ${plan.refusal} - ${SET_ACTIVE_REFUSALS[plan.refusal]}${what ? `: ${what}` : ''}`
}

export function renderSetActiveResult(result: SetActiveResult): string {
  if (result.outcome === 'REFUSED') return `REFUSED: ${result.code} - ${SET_ACTIVE_REFUSALS[result.code]}. Nothing was written.`
  const warn = result.followUp === 'ok' ? '' : `\nWarning: the rate is switched on, but a follow-up step failed: ${result.followUp.failed}`
  return `Switched on: "${result.rate.name}" [${result.rate.id}]; activity-log row written; no Xero write queued (tax rates are mastered in the accounting system).${warn}`
}
