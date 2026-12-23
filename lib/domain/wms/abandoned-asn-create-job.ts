import type { Prisma } from '@/app/generated/prisma/client'

/**
 * Both ASN creators (app/actions/mintsoft-sync.ts) write their `wms_sync_jobs` row as RUNNING and finish it from the same
 * request, so a process that dies part way leaves it RUNNING for good: no other path updates it, and retention deletes only
 * finished runs.
 *
 * HOW LONG A REAL RUN CAN TAKE. Before the final job update, a creator makes at most about 210 sequential Mintsoft requests
 * (the duplicate-recovery read is up to four scans of the ASN list at 51 pages each, then the create and its read-back).
 * Each is cut off by the connector fetch timeout (30 s by default, `CONNECTOR_FETCH_TIMEOUT_MS`) and may be sent once more
 * after a 401, so under four hours; its database transactions add minutes. 24 hours is several times that.
 *
 * ONLY THE HISTORY ROW. Nothing here reads or writes the ASN, its reservation or its push attempts, so it cannot permit a
 * second ASN. A run that somehow finishes later still records its true outcome: the creators' final update is by id alone.
 */
export const ABANDONED_ASN_CREATE_JOB_MS = 24 * 60 * 60 * 1000

export const ABANDONED_ASN_CREATE_JOB_ERROR =
  'No result was recorded for this ASN create within 24 hours: the run stopped, or its result could not be saved. '
  + 'This does not say whether the warehouse has the ASN; check the purchase order or transfer.'

type Client = { wmsSyncJob: Pick<Prisma.TransactionClient['wmsSyncJob'], 'findMany' | 'updateMany'> }

/** Marks abandoned ASN_CREATE runs FAILED and returns how many it marked. */
export async function failAbandonedAsnCreateJobs(client: Client, now: Date = new Date()): Promise<number> {
  const stale = await client.wmsSyncJob.findMany({
    where: { type: 'ASN_CREATE', status: 'RUNNING', startedAt: { lt: new Date(now.getTime() - ABANDONED_ASN_CREATE_JOB_MS) } },
    select: { id: true, summary: true },
  })

  let failed = 0
  for (const job of stale) {
    const summary = job.summary && typeof job.summary === 'object' && !Array.isArray(job.summary) ? job.summary : {}
    // Guarded on RUNNING: a run that finished between the read and this write keeps what it recorded.
    const { count } = await client.wmsSyncJob.updateMany({
      where: { id: job.id, status: 'RUNNING' },
      data: { status: 'FAILED', finishedAt: now, summary: { ...summary, error: ABANDONED_ASN_CREATE_JOB_ERROR } },
    })
    failed += count
  }
  return failed
}
