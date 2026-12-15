/** THE COMMAND LINE OF `npm run tax:mapping-repoint`, WITHOUT ITS SIDE EFFECTS: argument parsing, exit codes, rendering. Pure. */
import { REPOINT_REFUSALS, parseRepointChoices, type RepointApplyResult, type RepointChoice, type RepointPlan } from '@/lib/tax/storefront-mapping-repoint'

export const TAX_MAPPING_REPOINT_COMMAND = 'npm run tax:mapping-repoint'

export const TAX_MAPPING_REPOINT_EXIT_CODES = [
  { code: 0, name: 'ok', meaning: 'A dry run whose every choice can be applied, or an apply that was written.' },
  { code: 1, name: 'plan-has-refusals', meaning: 'A dry run in which at least one choice is refused. Nothing was written.' },
  { code: 2, name: 'refused', meaning: 'The apply was refused (a refused choice, or the digest does not match the plan as it is now). Nothing was written.' },
  { code: 3, name: 'internal', meaning: 'Bad arguments, account not allowed, no DATABASE_URL, or the command failed. Nothing is known to have been written unless the output says so.' },
] as const

export type RepointArgs = { choices: RepointChoice[]; apply: boolean; confirm: string | null; json: boolean; help: boolean }

export function parseRepointArgs(argv: readonly string[]): RepointArgs | { code: 'BAD_ARGUMENTS' } {
  const maps: string[] = []
  let apply = false, json = false, help = false
  let confirm: string | null = null
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--map') { const v = argv[i + 1]; if (v === undefined) return { code: 'BAD_ARGUMENTS' }; maps.push(v); i += 1 }
    else if (arg === '--drop') { const v = argv[i + 1]; if (v === undefined) return { code: 'BAD_ARGUMENTS' }; maps.push(`drop:${v}`); i += 1 }
    else if (arg === '--confirm') { const v = argv[i + 1]; if (confirm !== null || v === undefined || !/^[0-9a-f]{64}$/.test(v)) return { code: 'BAD_ARGUMENTS' }; confirm = v; i += 1 }
    else if (arg === '--apply' && !apply) apply = true
    else if (arg === '--json' && !json) json = true
    else if (arg === '--help' && !help) help = true
    else return { code: 'BAD_ARGUMENTS' }
  }
  if (help) return { choices: [], apply, confirm, json, help }
  const choices = parseRepointChoices(maps)
  if (choices === null || choices.length === 0 || apply !== (confirm !== null)) return { code: 'BAD_ARGUMENTS' }
  return { choices, apply, confirm, json, help }
}

export function renderRepointUsage(): string {
  return [
    `Usage: ${TAX_MAPPING_REPOINT_COMMAND} -- [--map <woo rate id>=<IMS tax rate id> ...] [--drop <woo rate id> ...] [--apply --confirm <digest>] [--json]`,
    '',
    'Re-points WooCommerce tax-rate mappings at ACTIVE IMS rates (a true duplicate: same Xero tax type, percentage, country, reporting category, scheme posting type and compound flag; a replaced rate is compared at the end of its replacement chain), or drops an UNADOPTED mapping whose store rate no longer exists (--drop; check in WooCommerce first). Without --apply it is a read-only dry run that prints each choice (or why it is refused) and the digest of the plan; with --apply --confirm <digest> it writes exactly that plan in one transaction, with one activity-log row per mapping. Nothing is sent to WooCommerce or Xero.',
    'Refused: an unknown mapping; a target that is missing, inactive, replaced by a re-key, purchase-only or reverse charge; a target that differs from the rate the mapping names now in any field above (named in the plan line); a drop of an adopted mapping. The owner decides the targets; the dry run of `npm run tax:mapping-readiness` lists the active rates of the same Xero tax type.',
    'A re-pointed mapping is unadopted afterwards: run `npm run woo:tax-plan -- --adopt` (preview), then `--adopt --apply --confirm <digest>`, to stamp it against the live store rate.',
    '',
    'Exit codes:', ...TAX_MAPPING_REPOINT_EXIT_CODES.map((c) => `  ${c.code} ${c.name}: ${c.meaning}`),
  ].join('\n')
}

export function renderRepointPlan(plan: RepointPlan): string {
  const lines = [`Re-point plan: ${plan.applicable} applicable, ${plan.refused} refused.`]
  for (const r of plan.rows) {
    if (r.toTaxRateId === null) { lines.push(r.refusal === null ? `  OK       Woo rate ${r.externalTaxRateId} "${r.externalName ?? '?'}": DROP the unadopted mapping to "${r.fromName ?? '?'}"` : `  REFUSED  Woo rate ${r.externalTaxRateId} "${r.externalName ?? '?'}": DROP: ${r.refusal} - ${REPOINT_REFUSALS[r.refusal]}`); continue }
    const move = `Woo rate ${r.externalTaxRateId} "${r.externalName ?? '?'}": "${r.fromName ?? '?'}" -> "${r.toName ?? '?'}" [${r.toTaxRateId}]${r.xeroTaxType ? ` (Xero ${r.xeroTaxType})` : ''}`
    lines.push(r.refusal === null ? `  OK       ${move}` : `  REFUSED  ${move}: ${r.refusal} - ${REPOINT_REFUSALS[r.refusal]}${r.differs ? ` [differs: ${r.differs}]` : ''}`)
  }
  lines.push('', `Digest: ${plan.digest}`)
  return lines.join('\n')
}

export function renderRepointApply(result: RepointApplyResult): string {
  if (result.outcome === 'APPLIED') return `${renderRepointPlan(result.plan)}\n\nApplied: ${result.repointed} mapping(s) re-pointed or dropped, each with an activity-log row. They are unadopted: run npm run woo:tax-plan -- --adopt.`
  const why = result.code === 'DIGEST_MISMATCH' ? 'the digest does not match the plan as it is now (run the dry run again)' : result.code === 'NOTHING_CHOSEN' ? 'no choice was given' : 'the plan has refused choices'
  return `REFUSED: ${result.code} - ${why}. Nothing was written.\n\n${renderRepointPlan(result.plan)}`
}
