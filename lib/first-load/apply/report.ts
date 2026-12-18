/**
 * The apply report: JSON for machines, Markdown for people. Pure and deterministic: everything in it comes from its arguments (the
 * caller supplies the window times), steps follow load order and rows are sorted by key.
 */
import { APPLY_CHECK_RAILS, APPLY_EXIT_CODES, APPLY_REPORT_FORMAT_VERSION, RAIL_IDS, exitOperatorText, type ApplyMode } from './constants'
import type { ApplyResult, RailTally, StepResult } from './orchestrate'
import type { PreparedRun } from './prepared'

export interface PreconditionResult {
  id: string
  result: 'pass' | 'refused' | 'not-applicable'
  detail: string
}

export interface ReportTarget {
  database: string
  systemId: string
  migrations: number
}

export interface ReportRestorePoint {
  path: string
  sha256: string
  bytes: number
  /** pg_restore --list read the dump. A restore into a scratch database with row-count parity is NOT done by this command. */
  listed: boolean
}

export interface ApplyReport {
  tool: 'first-load-apply'
  formatVersion: typeof APPLY_REPORT_FORMAT_VERSION
  runId: string
  manifestDigest: string
  mode: ApplyMode
  exit: { code: number; name: string; operatorText: string }
  prepared: {
    reportSha256: string
    outputs: Array<{ name: string; sha256: string }>
    notSelected: string[]
    variantParents: { csvSha256: string; snapshotPayloadSha256: string } | null
    productStatus: { csvSha256: string; snapshotPayloadSha256: string } | null
    zeroCostAccepted: string[]
    zeroCostPoLinesAccepted: string[]
    warehouses: string[]
  }
  /** The database the run was pointed at, as the server reported it. */
  target: ReportTarget | null
  /** apply only: the restore point taken before the first write. */
  restorePoint: ReportRestorePoint | null
  /** rehearse only: the target was only read, and its table counts were identical before and after. */
  targetUnchanged: boolean | null
  preconditions: PreconditionResult[]
  steps: Array<Omit<StepResult, 'rows'> & { rows: StepResult['rows'] }>
  /** The accounting identity per step, restated: emitted = created + updated + skippedExisting + failed. */
  accountingBalanced: boolean
  verification: ApplyResult['verification']
  problems: string[]
  window: { start: string; end: string } | null
}

/**
 * `preconditions[]`: every rail, then every apply-time check, always the same ids in the same order (PRECONDITION_IDS). A rail that refused in ANY evaluation of the run is refused,
 * whatever a later evaluation said. A check is proved by the rails that prove it (APPLY_CHECK_RAILS); one the prepared files prove alone passes (the run could not have been loaded
 * otherwise); one in an area the runner refuses is not applicable. With no rail evaluated at all (the run ended before the database was read) there are none.
 */
export function buildPreconditions(tally: readonly RailTally[]): PreconditionResult[] {
  if (tally.length === 0) return []
  const byId = new Map(tally.map((t) => [t.id, t]))
  const railResult = (id: string): PreconditionResult['result'] => {
    const t = byId.get(id)
    return t === undefined || t.evaluations === 0 ? 'not-applicable' : t.refusals > 0 ? 'refused' : 'pass'
  }
  const out: PreconditionResult[] = RAIL_IDS.map((id) => {
    const t = byId.get(id)
    const result = railResult(id)
    return { id: `rail:${id}`, result, detail: result === 'not-applicable' ? 'not evaluated for the steps selected' : result === 'refused' ? `refused in ${t!.refusals} of ${t!.evaluations} evaluation(s)` : `${t!.detail === '' ? 'held' : t!.detail} (${t!.evaluations} evaluation(s))` }
  })
  for (const id of Object.keys(APPLY_CHECK_RAILS).sort()) {
    const rails = APPLY_CHECK_RAILS[id]
    if (rails === null) out.push({ id: `check:${id}`, result: 'not-applicable', detail: 'the runner refuses this area' })
    else if (rails === undefined || rails.length === 0) out.push({ id: `check:${id}`, result: rails === undefined ? 'refused' : 'pass', detail: rails === undefined ? 'no rail proves this check' : 'proved from the prepared files when the run was loaded' })
    else {
      const results = rails.map(railResult)
      out.push({ id: `check:${id}`, result: results.includes('refused') ? 'refused' : results.every((r) => r === 'not-applicable') ? 'not-applicable' : 'pass', detail: `proved by ${rails.map((r) => `rail:${r}`).join(', ')}` })
    }
  }
  return out
}

export function buildApplyReport(args: { prepared: PreparedRun; result: ApplyResult; preconditions?: PreconditionResult[]; rails?: readonly RailTally[]; window?: { start: string; end: string } | null; target?: ReportTarget | null; restorePoint?: ReportRestorePoint | null; targetUnchanged?: boolean | null }): ApplyReport {
  const { prepared, result } = args
  const exitName = result.exit
  return {
    tool: 'first-load-apply',
    formatVersion: APPLY_REPORT_FORMAT_VERSION,
    runId: prepared.manifest.runId,
    manifestDigest: prepared.manifestDigest,
    mode: result.mode,
    exit: { code: APPLY_EXIT_CODES[exitName], name: exitName, operatorText: exitOperatorText(exitName) },
    prepared: {
      reportSha256: prepared.reportSha256,
      outputs: prepared.outputs,
      notSelected: prepared.notSelected,
      variantParents: prepared.variantParents,
      productStatus: prepared.productStatus,
      zeroCostAccepted: prepared.manifest.acceptZeroCost,
      zeroCostPoLinesAccepted: prepared.manifest.acceptZeroCostPoLines,
      warehouses: prepared.warehouseCodes,
    },
    target: args.target ?? null,
    restorePoint: args.restorePoint ?? null,
    targetUnchanged: args.targetUnchanged ?? null,
    preconditions: args.preconditions ?? buildPreconditions(args.rails ?? []),
    steps: result.steps,
    accountingBalanced: result.steps.every((s) => s.emitted === s.created + s.updated + s.skippedExisting + s.failed),
    verification: result.verification,
    problems: result.problems,
    window: args.window ?? null,
  }
}

export function renderApplyJson(report: ApplyReport): string {
  return `${JSON.stringify(report, null, 2)}\n`
}

function cell(value: string | number): string {
  return String(value).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

function table(header: string[], rows: Array<Array<string | number>>): string[] {
  return [`| ${header.join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`, ...rows.map((row) => `| ${row.map(cell).join(' | ')} |`)]
}

const MAX_LISTED = 100

export function renderApplyMarkdown(report: ApplyReport): string {
  const out: string[] = ['# First-load apply report', '']
  out.push(`- Run id: ${report.runId}`, `- Mode: ${report.mode}`, `- Load digest: ${report.manifestDigest}`)
  out.push(`- Result: **${report.exit.name}** (exit ${report.exit.code})`)
  if (report.exit.operatorText !== '') out.push(`- ${report.exit.operatorText}`)
  out.push('')
  if (report.problems.length > 0) out.push('## Problems', '', ...report.problems.map((p) => `- ${p}`), '')
  if (report.target) out.push('## Target', '', `- Database: ${report.target.database}`, `- Cluster system identifier: ${report.target.systemId}`, `- Migrations recorded: ${report.target.migrations}`, '')
  if (report.restorePoint) out.push('## Restore point', '', `- File: ${report.restorePoint.path}`, `- SHA-256: ${report.restorePoint.sha256} (${report.restorePoint.bytes} bytes)`, `- pg_restore --list read it: ${report.restorePoint.listed ? 'yes' : 'NO'}`, '')
  if (report.targetUnchanged !== null) out.push(`- The target database was only read; its table row counts were ${report.targetUnchanged ? 'identical before and after' : '**DIFFERENT after (the rehearsal is not valid)**'}.`, '')
  out.push('## Prepared run', '', `- Prepared report SHA-256: ${report.prepared.reportSha256}`, `- Steps not selected: ${report.prepared.notSelected.join(', ') || 'none'}`)
  out.push(`- Variant parents bound to a verified WooCommerce snapshot: ${report.prepared.variantParents ? 'yes' : 'not used'}`, `- WooCommerce product statuses (lifecycle) bound to a verified snapshot: ${report.prepared.productStatus ? 'yes' : 'not used'}`, `- Zero-cost pairs accepted by the operator: ${report.prepared.zeroCostAccepted.length}`, `- Zero-cost purchase-order lines (100% discount) accepted by the operator: ${report.prepared.zeroCostPoLinesAccepted.length}`, '')
  out.push(...table(['File', 'SHA-256'], report.prepared.outputs.map((o) => [o.name, o.sha256])), '')
  out.push('## Steps', '')
  out.push(...table(['Step', 'Status', 'Emitted', 'Created', 'Updated', 'Skipped (existing)', 'Failed', 'To load'], report.steps.map((s) => [s.step, s.status, s.emitted, s.created, s.updated, s.skippedExisting, s.failed, s.toLoad])), '')
  out.push(report.accountingBalanced ? 'The identity emitted = created + updated + skipped (existing) + failed holds for every step.' : '**The row-accounting identity FAILED.** This is a defect in the runner.', '')
  for (const step of report.steps) {
    if (step.conflicts.length > 0) out.push(`### Conflicts in ${step.step}`, '', ...table(['Key', 'Code', 'Detail'], step.conflicts.slice(0, MAX_LISTED).map((c) => [c.key, c.code, c.detail])), '', ...(step.conflicts.length > MAX_LISTED ? [`${step.conflicts.length - MAX_LISTED} more: see the JSON report.`, ''] : []))
    if (step.counterFindings.length > 0) out.push(`### Counter cross-check in ${step.step}`, '', ...step.counterFindings.map((f) => `- ${f}`), '')
    const errors = step.importer.flatMap((i) => i.errors.map((e) => `${i.file}: ${e.code}${e.row === null ? '' : ` (row ${e.row})`}`))
    if (errors.length > 0) out.push(`### Importer messages in ${step.step} (codes and row numbers only; the importer's own text is not kept)`, '', ...errors.slice(0, MAX_LISTED).map((e) => `- ${e}`), '', ...(errors.length > MAX_LISTED ? [`${errors.length - MAX_LISTED} more: see the JSON report.`, ''] : []))
  }
  if (report.verification.length > 0) out.push('## Verification', '', ...table(['Check', 'Result', 'Expected', 'Actual'], report.verification.map((v) => [v.id, v.result, v.expected, v.actual])), '')
  if (report.preconditions.length > 0) out.push('## Preconditions', '', ...table(['Id', 'Result', 'Detail'], report.preconditions.map((p) => [p.id, p.result, p.detail])), '')
  return `${out.join('\n')}\n`
}
