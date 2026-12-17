/** THE COMMAND LINE OF `npm run tax:mapping-repoint`, WITHOUT ITS SIDE EFFECTS: argument parsing, exit codes, rendering. Pure. */
import { REPOINT_REFUSALS, parseRepointChoices, type RepointApplyResult, type RepointChoice, type RepointPlan } from '@/lib/tax/storefront-mapping-repoint'

export const TAX_MAPPING_REPOINT_COMMAND = 'npm run tax:mapping-repoint'

export const TAX_MAPPING_REPOINT_EXIT_CODES = [
  { code: 0, name: 'ok', meaning: 'A dry run whose every choice can be applied, or an apply that was written.' },
  { code: 1, name: 'plan-has-refusals', meaning: 'A dry run in which at least one choice is refused. Nothing was written.' },
  { code: 2, name: 'refused', meaning: 'The apply was refused (a refused choice, or the digest does not match the plan as it is now). Nothing was written.' },
  { code: 3, name: 'internal', meaning: 'Bad arguments, account not allowed, no DATABASE_URL, or the command failed. Nothing is known to have been written unless the output says so.' },
] as const

export type RepointArgs = { choices: RepointChoice[]; apply: boolean; confirm: string | null; json: boolean; help: boolean; acceptCategoryDifference: boolean }

export function parseRepointArgs(argv: readonly string[]): RepointArgs | { code: 'BAD_ARGUMENTS' } {
  const maps: string[] = []
  let apply = false, json = false, help = false, acceptCategoryDifference = false
  let confirm: string | null = null
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--map') { const v = argv[i + 1]; if (v === undefined) return { code: 'BAD_ARGUMENTS' }; maps.push(v); i += 1 }
    else if (arg === '--confirm') { const v = argv[i + 1]; if (confirm !== null || v === undefined || !/^[0-9a-f]{64}$/.test(v)) return { code: 'BAD_ARGUMENTS' }; confirm = v; i += 1 }
    else if (arg === '--apply' && !apply) apply = true
    else if (arg === '--json' && !json) json = true
    else if (arg === '--help' && !help) help = true
    else if (arg === '--accept-category-difference' && !acceptCategoryDifference) acceptCategoryDifference = true
    else return { code: 'BAD_ARGUMENTS' }
  }
  if (help) return { choices: [], apply, confirm, json, help, acceptCategoryDifference }
  const choices = parseRepointChoices(maps)
  if (choices === null || choices.length === 0 || apply !== (confirm !== null)) return { code: 'BAD_ARGUMENTS' }
  return { choices, apply, confirm, json, help, acceptCategoryDifference }
}

export function renderRepointUsage(): string {
  return [
    `Usage: ${TAX_MAPPING_REPOINT_COMMAND} -- --map <woo rate id>=<IMS tax rate id> [--map ...] [--accept-category-difference] [--apply --confirm <digest>] [--json]`,
    '',
    'Re-points WooCommerce tax-rate mappings at ACTIVE IMS rates (a true duplicate: same Xero tax type, percentage, country, reporting category, scheme posting type and compound flag; a replaced rate is compared at the end of its replacement chain). Without --apply it is a read-only dry run that prints each choice (or why it is refused) and the digest of the plan; with --apply --confirm <digest> it writes exactly that plan in one transaction, with one activity-log row per mapping. Nothing is sent to WooCommerce or Xero.',
    'Refused: an unknown mapping; a target that is missing, inactive, replaced by a re-key, purchase-only or reverse charge; a target that differs from the rate the mapping names now in any field above (named in the plan line). The owner decides the targets; the dry run of `npm run tax:mapping-readiness` lists, per finding, the active duplicates of the rate the mapping names. A mapping whose IMS rate differs from the store rate (percentage or country) is not a swap of a duplicate: re-map it on the Sync page tax-rate mapper (Sync > Tax Rates), then run `npm run woo:tax-plan -- --adopt`.',
    '--accept-category-difference (opt-in) also accepts a target that differs from an exact duplicate ONLY in (a) a source reporting category of NULL against a target of DOMESTIC, and (b) a source with no country against a target of GB (a country code differing only in case is already equal). Rate, Xero tax type, scheme posting type, compound flag and an active target must still match, and a source or target reporting category of IOSS, VOEC or OSS is never accepted. The dry run lists every accepted difference per row; the digest covers the flag and the accepted differences, so --apply --confirm must be given the same flag; each applied row is logged with its difference.',
    'A re-pointed mapping is unadopted afterwards: run `npm run woo:tax-plan -- --adopt` (preview), then `--adopt --apply --confirm <digest>`, to stamp it against the live store rate.',
    '',
    'Exit codes:', ...TAX_MAPPING_REPOINT_EXIT_CODES.map((c) => `  ${c.code} ${c.name}: ${c.meaning}`),
  ].join('\n')
}

export function renderRepointPlan(plan: RepointPlan): string {
  const lines = [`Re-point plan: ${plan.applicable} applicable, ${plan.refused} refused.${plan.acceptCategoryDifference ? ' (--accept-category-difference is ON)' : ''}`]
  for (const r of plan.rows) {
    const move = `Woo rate ${r.externalTaxRateId} "${r.externalName ?? '?'}": "${r.fromName ?? '?'}" -> "${r.toName ?? '?'}" [${r.toTaxRateId}]${r.xeroTaxType ? ` (Xero ${r.xeroTaxType})` : ''}`
    lines.push(r.refusal === null ? `  OK       ${move}${r.accepted.length > 0 ? ` [accepted difference: ${r.accepted.join('; ')}]` : ''}` : `  REFUSED  ${move}: ${r.refusal} - ${REPOINT_REFUSALS[r.refusal]}${r.differs ? ` [differs: ${r.differs}]` : ''}`)
  }
  lines.push('', `Digest: ${plan.digest}`)
  return lines.join('\n')
}

export function renderRepointApply(result: RepointApplyResult): string {
  if (result.outcome === 'APPLIED') return `${renderRepointPlan(result.plan)}\n\nApplied: ${result.repointed} mapping(s) re-pointed, each with an activity-log row. They are unadopted: run npm run woo:tax-plan -- --adopt.`
  const why = result.code === 'DIGEST_MISMATCH' ? 'the digest does not match the plan as it is now (run the dry run again)' : result.code === 'NOTHING_CHOSEN' ? 'no choice was given' : 'the plan has refused choices'
  return `REFUSED: ${result.code} - ${why}. Nothing was written.\n\n${renderRepointPlan(result.plan)}`
}
