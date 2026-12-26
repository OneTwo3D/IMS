/**
 * For the tests/db files that drain the Xero queue and then assert on their own job. One drain claims a bounded number of
 * `xero/accounting.post` jobs, oldest first. Jobs that earlier files of the tier left behind after deleting their sync rows fill it, so the
 * test's own job is never reached; which files ran earlier depends on the part (DB_TIER_SHARD). The tier runs one file at a time, so
 * nothing else is using those jobs. Call it before the file's first write.
 *
 * It deletes only jobs that a drain could still claim and whose sync row no longer exists: a settled or dead-lettered job is evidence
 * and stays.
 */
import { INTEGRATION_OUTBOX_DRAIN_LEASES_MS } from '../../lib/domain/integrations/outbox-leases'
import { ALWAYS_REFUSED_DATABASE, SCRATCH_DATABASE_OPT_IN_ENV, expectedScratchDatabaseMarker } from '../concurrency/scratch-database-guard'

type Db = {
  $queryRaw: (query: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>
  $executeRaw: (query: TemplateStringsArray, ...values: unknown[]) => Promise<number>
}

/** A claim older than this is treated as abandoned by the drain itself (its CLAIM_STALE_MS), so the job can be claimed again. */
const ABANDONED_CLAIM_MS = INTEGRATION_OUTBOX_DRAIN_LEASES_MS.xeroAccountingEntry

/**
 * Refuses (throws, before any write) unless the connected database is stamped disposable FOR ITS OWN NAME and declared in
 * IMS_CONCURRENCY_SCRATCH_DB, the same facts tests/db/outbound-shadow-retention.test.ts asks for.
 */
async function assertDisposableDatabase(db: Db): Promise<void> {
  const rows = (await db.$queryRaw`SELECT current_database() AS name, shobj_description(oid, 'pg_database') AS comment FROM pg_database WHERE datname = current_database()`) as Array<{ name: string; comment: string | null }>
  const { name, comment } = rows[0] ?? { name: '', comment: null }
  const refuse = (why: string) => {
    throw new Error(`REFUSING to clear queued Xero jobs in "${name}": ${why}. Use a scratch database: npm run db:stamp-scratch -- <name>, then ${SCRATCH_DATABASE_OPT_IN_ENV}=<name>.`)
  }
  if (!name || ALWAYS_REFUSED_DATABASE.test(name)) refuse('the name is on the always-refused list')
  if (process.env[SCRATCH_DATABASE_OPT_IN_ENV] !== name) refuse(`${SCRATCH_DATABASE_OPT_IN_ENV} does not name it`)
  if (comment !== expectedScratchDatabaseMarker(name)) refuse('it carries no disposable stamp for its own name')
}

export async function clearOrphanedXeroJobs(db: unknown): Promise<void> {
  const client = db as Db
  await assertDisposableDatabase(client)
  const abandonedBefore = new Date(Date.now() - ABANDONED_CLAIM_MS)
  await client.$executeRaw`
    DELETE FROM integration_outbox o
    WHERE o.connector = 'xero' AND o.operation = 'accounting.post'
      AND (o.status IN ('PENDING', 'RETRYABLE_FAILED') OR (o.status = 'PROCESSING' AND o."lockedAt" < ${abandonedBefore}))
      AND NOT EXISTS (SELECT 1 FROM accounting_sync_logs s WHERE s.id = o."payloadJson"->>'accountingSyncLogId')`
}
