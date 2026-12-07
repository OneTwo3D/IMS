import { findDurableShadowRecords, type DurableShadowRecord, type ShadowEvidenceClient } from '@/lib/domain/outbound-shadow/durable-evidence'
import { recordHeldShadowRefusal } from '@/lib/domain/accounting/held-shadow-refusal'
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
 *   - the GR/IR reclass, whose source movements stay unconsumed while shadowed, refuses a day a shadow record names, consumes the movements
 *     terminally (`INCUMBENT-SHADOW:<record id>`) and raises an exception-inbox entry.
 *
 * Reads `outbound_shadow_writes` only. A client that cannot be asked THROWS (findDurableShadowRecords): "could not ask" is never "none recorded".
 */

/** The destination every daily batch is shadowed for. */
const DAILY_BATCH_DESTINATION = 'xero'

/** The terminal `xeroBatchRef` prefix of a GR/IR movement refused because a shadow record names its day: consumed without a journal. */
export const GRIR_INCUMBENT_SHADOW_MARKER = 'INCUMBENT-SHADOW'

/** Thrown by a daily-batch creator that would SEND while a durable shadow record names the batch. Nothing was written. */
export class DailyBatchIncumbentEraError extends Error {
  constructor(
    readonly batchType: string,
    readonly referenceId: string,
    readonly shadow: Pick<DurableShadowRecord, 'id' | 'subjectId'>,
  ) {
    super(`Daily batch ${batchType} ${referenceId} was not posted: the parallel-run shadow record ${shadow.id} (batch ${shadow.subjectId}) shows the incumbent writer owned this work.`)
    this.name = 'DailyBatchIncumbentEraError'
  }
}

/** The durable shadow records (subject DailyBatch) whose batch reference equals one of `exactIds` or starts with one of `idPrefixes`. */
export async function findDailyBatchShadowRecords(
  client: ShadowEvidenceClient,
  refs: { exactIds?: readonly string[]; idPrefixes?: readonly string[] },
): Promise<DurableShadowRecord[]> {
  const exactIds = [...new Set(refs.exactIds ?? [])].filter((id) => id !== '')
  const idPrefixes = [...new Set(refs.idPrefixes ?? [])].filter((id) => id !== '')
  if (exactIds.length === 0 && idPrefixes.length === 0) return []
  return findDurableShadowRecords(client, DAILY_BATCH_DESTINATION, [{ subjectType: 'DailyBatch', exactIds, idPrefixes, operations: ['daily-batch'] }])
}

/**
 * The exception-inbox entry for a daily batch refused over a shadow record (reason `held_shadow_prior_attempt`, one per posting key, so a repeat
 * does not add another). Never throws: the refusal itself stands whether or not the inbox row could be written.
 */
export async function recordDailyBatchIncumbentEraRefusal(
  client: PostingRefusalClient,
  posting: { type: string; referenceId: string },
  shadow: Pick<DurableShadowRecord, 'id'>,
): Promise<void> {
  await recordHeldShadowRefusal(
    client,
    accountingPostingKey({ type: posting.type, referenceType: 'DailyBatch', referenceId: posting.referenceId }),
    `(shadow record ${shadow.id})`,
  )
}
