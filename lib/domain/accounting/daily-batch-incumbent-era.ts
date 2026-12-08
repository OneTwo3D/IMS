import { findDurableShadowRecords, type DurableShadowRecord, type ShadowEvidenceClient } from '@/lib/domain/outbound-shadow/durable-evidence'
import { recordHeldShadowRefusal } from '@/lib/domain/accounting/held-shadow-refusal'
import { producerOperationCutoffFloor, readProducerEnforcement } from '@/lib/security/producer-seam'
import { accountingPostingKey } from '@/lib/accounting/posting-key'
import type { PostingRefusalClient } from '@/lib/domain/accounting/posting-refusal-inbox'

/**
 * A DAILY BATCH FOR WORK OF THE INCUMBENT'S ERA IS NEVER POSTED BY IMS, READING THE DURABLE SHADOW RECORD.
 *
 * During the parallel run every daily-batch journal (Group A1, A2, B, the GR/IR reclass and the three reconciliation sweeps) is held and
 * recorded as a shadow: a CANCELLED / HELD_SHADOW sync row plus a row in `outbound_shadow_writes` (subject DailyBatch, subject id the batch
 * reference). The incumbent writer owns the same work and may have posted it. The sync row expires with the sync-log retention window; the
 * shadow record does not. So every path that could post a batch once the hold lifts asks the durable record, never the sync row:
 *
 *   - the recreate sweep and the reconciliation sweeps (`dailyBatchRecreateVerdict`) block a batch a shadow record names, with the sync row gone;
 *   - a fresh A1/A2/B batch for a day a record names is recorded as a shadow (never queued) with an exception-inbox entry;
 *   - the GR/IR reclass, whose source movements stay unconsumed while shadowed, refuses a day a record names PER ORDER (an order that IMS already
 *     reclassed under a real journal is exempt), consumes the movements terminally (`INCUMBENT-SHADOW:<record id>`) and raises an inbox entry.
 *
 * Only the incumbent's era counts (see dailyBatchIncumbentEraScope): after the live-from instant a shadow made while the grant was missing is IMS's own held
 * work and is never treated as the incumbent's.
 *
 * Reads `outbound_shadow_writes` only. A client that cannot be asked THROWS (findDurableShadowRecords): "could not ask" is never "none recorded".
 */

/** The destination every daily batch is shadowed for. */
const DAILY_BATCH_DESTINATION = 'xero'

/** The terminal `xeroBatchRef` prefix of a GR/IR movement refused because a shadow record names its day: consumed without a journal. */
export const GRIR_INCUMBENT_SHADOW_MARKER = 'INCUMBENT-SHADOW'

/**
 * WHICH DURABLE RECORDS ARE THE INCUMBENT'S ERA, from the producer environment alone.
 *
 *   hold not enforced   the guard does not apply at all (legacy behaviour, byte for byte).
 *   enforced, not live  (no grant, no live-from instant, or it is not reached): nothing can post, every record counts (`before: null`).
 *   enforced and live   only records made before the live-from instant (or for an event dated before it) are the incumbent's: a record made at or after
 *                       it while the grant was missing is IMS's own held work, which posts as it always did.
 */
export function dailyBatchIncumbentEraScope(): { applies: false } | { applies: true; before: Date | null } {
  const enforcement = readProducerEnforcement(process.env)
  if (!enforcement.enforced || !enforcement.destinations.has('xero')) return { applies: false }
  return { applies: true, before: producerOperationCutoffFloor('xero', 'daily-batch') }
}

/** The incumbent-era durable shadow records (subject DailyBatch) whose batch reference equals one of `exactIds` or starts with one of `idPrefixes`. */
export async function findDailyBatchShadowRecords(
  client: ShadowEvidenceClient,
  refs: { exactIds?: readonly string[]; idPrefixes?: readonly string[] },
  scope: { before: Date | null } = { before: null },
): Promise<DurableShadowRecord[]> {
  const exactIds = [...new Set(refs.exactIds ?? [])].filter((id) => id !== '')
  const idPrefixes = [...new Set(refs.idPrefixes ?? [])].filter((id) => id !== '')
  if (exactIds.length === 0 && idPrefixes.length === 0) return []
  return findDurableShadowRecords(client, DAILY_BATCH_DESTINATION, [{ subjectType: 'DailyBatch', exactIds, idPrefixes, operations: ['daily-batch'], ...(scope.before ? { eraBefore: scope.before } : {}) }])
}

/**
 * The batch family of a fresh batch reference: `<group>-<date>-` for `<group>-<date>-<8 hex>` (the A1, A2, B and GR/IR references), or null for a
 * reference with no digest (the reconciliation sweeps, which are judged by their own exact key). The date is zero-padded, so a family never
 * matches another day.
 */
export function dailyBatchFamilyPrefix(referenceId: string): string | null {
  const match = /^(.+-\d{4}-\d{2}-\d{2})-[0-9a-f]{8}$/.exec(referenceId)
  return match ? `${match[1]}-` : null
}

/** The operator sentence of a batch recorded as a shadow, after the hold lifted, because a durable record shows its day belongs to the incumbent's era. */
export function dailyBatchIncumbentEraNotice(shadow: Pick<DurableShadowRecord, 'id' | 'subjectId'>): string {
  return `Not sent by IMS: a shadow record (${shadow.id}, batch ${shadow.subjectId}) shows IMS held this day's batches of the same group during the parallel run, so the incumbent writer owns the day and IMS leaves it unsent. `
    + 'IMS kept a shadow record of what it would have written and queued nothing. This does not say whether the incumbent has written it: check Xero before acting.'
}

/**
 * The exception-inbox entry for ONE daily batch refused over shadow records (reason `held_shadow_prior_attempt`, one per posting key, so a repeat does
 * not add another). `shadows` names every matching record in the entry. Never throws: the refusal itself stands whether or not the inbox row could be written.
 */
export async function recordDailyBatchIncumbentEraRefusal(
  client: PostingRefusalClient,
  posting: { type: string; referenceId: string },
  shadows: ReadonlyArray<Pick<DurableShadowRecord, 'id'>>,
  options?: Parameters<typeof recordHeldShadowRefusal>[3],
): Promise<void> {
  await recordHeldShadowRefusal(
    client,
    accountingPostingKey({ type: posting.type, referenceType: 'DailyBatch', referenceId: posting.referenceId }),
    `(shadow record${shadows.length === 1 ? '' : 's'} ${shadows.map((shadow) => shadow.id).join(', ')})`,
    options,
  )
}
