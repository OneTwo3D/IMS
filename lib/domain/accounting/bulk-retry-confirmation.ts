import { CONFIRMATION_REQUIRED_CODE, isExplicitlyConfirmed } from '@/lib/typed-confirmation'

/**
 * The bulk "retry every failed row" form re-sends documents whose first attempt may already have
 * landed, so it is only allowed for the exact set of rows the operator reviewed, each still at the
 * attempt it was at then (a row that was tried again and failed again keeps its id but not its
 * attempt revision). This is checked inside the retry implementation (not only in a wrapper), so
 * every caller reaches it, and the retry compares the revisions again in the write itself.
 */
export type BulkRetryCheck =
  | { ok: true; rowIds: string[]; attemptRevisions: Map<string, number> }
  | { ok: false; code: typeof CONFIRMATION_REQUIRED_CODE; error: string }

type FailedRowReader = {
  accountingSyncLog: {
    findMany(args: {
      where: { connector: string; status: 'FAILED' }
      select: { id: true; attemptRevision: true }
    }): Promise<Array<{ id: string; attemptRevision: number }>>
  }
}

const refuse = (error: string): BulkRetryCheck => ({ ok: false, code: CONFIRMATION_REQUIRED_CODE, error })

/** A per-row id must name a row: blank or non-string ids are neither a row nor a bulk request. */
export function isUsableEntryId(entryId: unknown): entryId is string {
  return typeof entryId === 'string' && entryId.trim().length > 0
}

export async function checkBulkRetryConfirmation(
  db: FailedRowReader,
  connector: string,
  confirmation: unknown,
): Promise<BulkRetryCheck> {
  const rowIds = isExplicitlyConfirmed(confirmation) ? (confirmation as { rowIds?: unknown }).rowIds : undefined
  const revisions = isExplicitlyConfirmed(confirmation) ? (confirmation as { attemptRevisions?: unknown }).attemptRevisions : undefined
  const missing = 'Re-queueing all failed rows needs an explicit confirmation of the rows reviewed. Nothing was re-queued.'
  if (!Array.isArray(rowIds) || !rowIds.every(isUsableEntryId) || typeof revisions !== 'object' || revisions === null) {
    return refuse(missing)
  }
  const confirmed = new Set<string>(rowIds)
  const attemptRevisions = new Map<string, number>()
  for (const id of confirmed) {
    const revision = Object.hasOwn(revisions, id) ? (revisions as Record<string, unknown>)[id] : undefined
    if (typeof revision !== 'number' || !Number.isInteger(revision)) return refuse(missing)
    attemptRevisions.set(id, revision)
  }
  const current = await db.accountingSyncLog.findMany({ where: { connector, status: 'FAILED' }, select: { id: true, attemptRevision: true } })
  const same = current.length === confirmed.size && current.every((row) => confirmed.has(row.id))
  if (same && current.some((row) => attemptRevisions.get(row.id) !== row.attemptRevision)) {
    return refuse('A failed row was tried again since you reviewed it. Nothing was re-queued; review the list and confirm again.')
  }
  if (!same) {
    return refuse(
      `The failed rows changed since you reviewed them (${confirmed.size} confirmed, ${current.length} failed now). `
      + 'Nothing was re-queued; review the list and confirm again.',
    )
  }
  return { ok: true, rowIds: [...confirmed], attemptRevisions }
}
