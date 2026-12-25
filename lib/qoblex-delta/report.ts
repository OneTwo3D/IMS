import type { ApplyOutcome } from './apply'
import type { DeltaClass, DeltaRecord } from './types'

export const DELTA_CLASSES: DeltaClass[] = ['apply-adjustment', 'apply-receipt', 'apply-new-po', 'apply-freight-po', 'apply-transfer', 'report-only', 'ignore-sale-or-integration']

export interface DeltaReport {
  formatVersion: 1
  mode: 'dry-run' | 'apply'
  runId: string | null
  generatedAt: string
  cutoff: string
  cutoffSource: 'ims' | '--since'
  requests: number
  counts: Record<DeltaClass, number>
  countsByKind: Record<string, Record<string, number>>
  unclassifiable: DeltaRecord[]
  newSuppliers: Array<{ id: number | null; name: string | null; poNumbers: string[] }>
  locations: Array<{ id: number; name: string; type: string }>
  adjustmentReasons: string[]
  records: DeltaRecord[]
  /** Apply mode only: what happened to each apply-class record, plus the observation rows written. */
  outcomes: ApplyOutcome[]
  outcomeCounts: Record<string, number>
}

export function buildReport(input: { mode?: 'dry-run' | 'apply'; runId?: string | null; outcomes?: ApplyOutcome[]; records: DeltaRecord[]; cutoff: Date; cutoffSource: 'ims' | '--since'; generatedAt: Date; requests: number; locations: DeltaReport['locations']; adjustmentReasons: string[] }): DeltaReport {
  const counts = Object.fromEntries(DELTA_CLASSES.map((c) => [c, 0])) as Record<DeltaClass, number>
  const byKind: Record<string, Record<string, number>> = {}
  const suppliers = new Map<string, { id: number | null; name: string | null; poNumbers: string[] }>()
  for (const r of input.records) {
    counts[r.class]++
    byKind[r.kind] ??= {}
    byKind[r.kind][r.class] = (byKind[r.kind][r.class] ?? 0) + 1
    if ((r.class === 'apply-new-po' || r.class === 'apply-freight-po') && r.supplier) {
      const key = `${r.supplier.id}`
      const entry = suppliers.get(key) ?? { id: r.supplier.id, name: r.supplier.name, poNumbers: [] }
      if (r.number) entry.poNumbers.push(r.number)
      suppliers.set(key, entry)
    }
  }
  return {
    formatVersion: 1,
    mode: input.mode ?? 'dry-run',
    runId: input.runId ?? null,
    generatedAt: input.generatedAt.toISOString(),
    cutoff: input.cutoff.toISOString(),
    cutoffSource: input.cutoffSource,
    requests: input.requests,
    counts,
    countsByKind: byKind,
    unclassifiable: input.records.filter((r) => r.unrecognised),
    newSuppliers: [...suppliers.values()],
    locations: input.locations,
    adjustmentReasons: input.adjustmentReasons,
    records: input.records,
    outcomes: input.outcomes ?? [],
    outcomeCounts: Object.fromEntries((input.outcomes ?? []).reduce((m, o) => m.set(o.status, (m.get(o.status) ?? 0) + 1), new Map<string, number>())),
  }
}

function cell(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value)
  // Neutralise spreadsheet formula injection as well as quoting.
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
}

export function reportCsv(report: DeltaReport): string {
  const header = ['class', 'kind', 'source_id', 'number', 'revision', 'reason', 'unrecognised', 'location', 'from_location', 'to_location', 'po_number', 'supplier', 'currency', 'line_count', 'skus', 'units', 'outcome', 'outcome_reason', 'ims_ref', 'evidence_json']
  const outcomeOf = new Map(report.outcomes.filter((o) => o.class.startsWith('apply-')).map((o) => [`${o.kind}:${o.sourceId}`, o]))
  const rows = report.records.map((r) => {
    const o = outcomeOf.get(`${r.kind}:${r.sourceId}`)
    const units = r.lines.reduce((sum, l) => sum + (r.kind === 'adjustment' ? Math.abs(l.variance ?? 0) : l.quantity ?? 0), 0)
    const skus = r.lines.slice(0, 5).map((l) => l.sku ?? '?').join(' ') + (r.lines.length > 5 ? ` (+${r.lines.length - 5})` : '')
    return [r.class, r.kind, r.sourceId, r.number, r.revision, r.reason, r.unrecognised ? 'yes' : '', r.location, r.fromLocation, r.toLocation, r.poNumber, r.supplier?.name, r.currency, r.lines.length, skus, units, o?.status, o?.reason, o?.imsRef, JSON.stringify(r.evidence)].map(cell).join(',')
  })
  return [header.join(','), ...rows].join('\n') + '\n'
}
