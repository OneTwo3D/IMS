import type { DeltaClass, DeltaRecord } from './types'

/**
 * The APPLY orchestration of the Qoblex delta sync: given the classified records and the ports that write IMS, applies each `apply-*` record at most once.
 * Pure of I/O itself: the ports (lib/qoblex-delta/apply-ims.ts in production, fakes in tests) do every read and write, so the ordering, exactly-once and
 * refusal rules here are what the tests pin.
 *
 *   - A record whose (kind, id) is already in the exactly-once table is NOT applied again. If its revision changed since, the change is reported (`changed-after-apply`), never applied.
 *   - New purchase orders go first (receipts need them), then everything else in the order Qoblex did it (adjustments, receipts and transfers by event time), so stock a later record
 *     needs is there; a record that cannot be applied yet is skipped with its reason and retried next run.
 *   - A port that throws or refuses fails that one record only; nothing else is held back and nothing is half-recorded as applied.
 *   - Transfers seen not to have left their source at the cut-off are RECORDED (an observation row), so a later completion can be copied.
 */
export type PortResult = { ok: true; imsRef: string; /** Reported as the outcome's reason although it was applied (e.g. a freight PO copied without revaluing a layer). */ note?: string } | { ok: false; skip: boolean; reason: string }

export interface AppliedRow { sourceKind: string; sourceId: string; sourceRevision: string | null; imsRef: string | null }

export interface ApplyPorts {
  findApplied(sourceKind: string, sourceId: string): Promise<AppliedRow | null>
  /** Each of these writes IMS through the domain services AND records the exactly-once row (in the same transaction where there is one) before returning ok. */
  applyAdjustment(record: DeltaRecord, revision: string | null): Promise<PortResult>
  applyNewPurchaseOrder(record: DeltaRecord, revision: string | null): Promise<PortResult>
  applyReceipt(record: DeltaRecord, revision: string | null): Promise<PortResult>
  /** A freight PO: creates it, links it to its goods PO(s) and (mode `revalue` only) spreads its cost; records the freight row and one link row per goods PO. */
  applyFreightPurchaseOrder(record: DeltaRecord, revision: string | null): Promise<PortResult>
  applyTransfer(record: DeltaRecord, revision: string | null): Promise<PortResult>
  /** Records an observation row (no IMS write), bound to the cut-off it was observed against; an existing row bound to another cut-off is re-bound to this one. */
  recordObservation(sourceKind: 'transfer-at-cutoff' | 'adjustment-draft-at-cutoff', sourceId: string, revision: string | null, cutoff: Date): Promise<void>
}

export type ApplyStatus = 'applied' | 'already-applied' | 'changed-after-apply' | 'skipped' | 'failed' | 'observed'
export interface ApplyOutcome { class: DeltaClass; kind: DeltaRecord['kind']; sourceId: string; number: string | null; status: ApplyStatus; reason: string | null; imsRef: string | null }

/** The revision stored for a record: a PO's fingerprint of its lines (its last_updated_at moves with every receipt), the revision stamp for everything else. */
export function revisionOf(record: DeltaRecord): string | null {
  return record.kind === 'purchase-order' || record.kind === 'freight-po' ? record.fingerprint ?? null : record.revision
}

/** The instant a goods receipt was booked in Qoblex: its authorisation time, or its received_at when that is missing (the classification already chose between them). Null if neither reads as a date. */
export function receiptEventInstant(record: DeltaRecord): Date | null {
  const value = (record.evidence.authorizedAt ?? record.revision) as string | null | undefined
  if (!value || value.startsWith('0001-')) return null
  const at = new Date(value)
  return Number.isNaN(at.getTime()) ? null : at
}

function eventTime(record: DeltaRecord): number {
  const e = record.evidence
  const value = (e.receivedAt ?? e.authorizedAt ?? e.createdAt ?? record.revision) as string | null | undefined
  const ms = value ? Date.parse(value) : NaN
  return Number.isNaN(ms) ? 0 : ms
}

/** Applies in dependency order: new POs, then adjustments, receipts and transfers by event time (ties: Qoblex id), freight POs last (their goods POs and the receipts on them are in IMS by then). */
export function applyOrder(records: DeltaRecord[]): DeltaRecord[] {
  const apply = records.filter((r) => r.class.startsWith('apply-'))
  const rank = (r: DeltaRecord) => (r.class === 'apply-new-po' ? 0 : r.class === 'apply-freight-po' ? 2 : 1)
  return [...apply].sort((a, b) => rank(a) - rank(b) || eventTime(a) - eventTime(b) || Number(a.sourceId) - Number(b.sourceId))
}

const PORT_BY_CLASS = {
  'apply-adjustment': 'applyAdjustment',
  'apply-new-po': 'applyNewPurchaseOrder',
  'apply-receipt': 'applyReceipt',
  'apply-freight-po': 'applyFreightPurchaseOrder',
  'apply-transfer': 'applyTransfer',
} as const

/** An observation is valid for a run only when it was recorded against that run's cut-off (stored in the row's ims_ref as an ISO instant). */
export const observationCutoffRef = (cutoff: Date): string => cutoff.toISOString()

export async function applyRecords(records: DeltaRecord[], ports: ApplyPorts, cutoff: Date): Promise<ApplyOutcome[]> {
  const outcomes: ApplyOutcome[] = []
  const done = (r: DeltaRecord, status: ApplyStatus, reason: string | null, imsRef: string | null = null) => outcomes.push({ class: r.class, kind: r.kind, sourceId: r.sourceId, number: r.number, status, reason, imsRef })

  for (const r of records) {
    if (r.class === 'report-only' && r.notLeftAtCutoff === true && r.kind === 'transfer') {
      try {
        const seen = await ports.findApplied('transfer-at-cutoff', r.sourceId)
        if (!seen || seen.imsRef !== observationCutoffRef(cutoff)) {
          await ports.recordObservation('transfer-at-cutoff', r.sourceId, r.revision, cutoff)
          done(r, 'observed', 'recorded as not having left its source at the cut-off')
        }
      } catch (error) {
        done(r, 'failed', `could not record the observation: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  for (const r of records) {
    if (r.class === 'report-only' && r.draftAtCutoff === true && r.kind === 'adjustment') {
      try {
        const seen = await ports.findApplied('adjustment-draft-at-cutoff', r.sourceId)
        if (!seen || seen.imsRef !== observationCutoffRef(cutoff)) {
          await ports.recordObservation('adjustment-draft-at-cutoff', r.sourceId, r.revision, cutoff)
          done(r, 'observed', 'recorded as a draft at the cut-off, so its authorisation is reported')
        }
      } catch (error) {
        done(r, 'failed', `could not record the observation: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  for (const r of applyOrder(records)) {
    const revision = revisionOf(r)
    try {
      const existing = await ports.findApplied(r.kind, r.sourceId)
      if (existing) {
        if (existing.sourceRevision !== revision) done(r, 'changed-after-apply', `already applied (revision ${existing.sourceRevision ?? 'none'}); Qoblex now reads ${revision ?? 'none'}: reported, not applied again`, existing.imsRef)
        else done(r, 'already-applied', null, existing.imsRef)
        continue
      }
      const result = await ports[PORT_BY_CLASS[r.class as keyof typeof PORT_BY_CLASS]](r, revision)
      if (result.ok) done(r, 'applied', result.note ?? null, result.imsRef)
      else done(r, result.skip ? 'skipped' : 'failed', result.reason)
    } catch (error) {
      // The message of an action refusal names a SKU, a reference or an amount, never a person; nothing is half-recorded because the ports record the row only after the write.
      done(r, 'failed', error instanceof Error ? error.message.slice(0, 400) : 'error')
    }
  }
  return outcomes
}
