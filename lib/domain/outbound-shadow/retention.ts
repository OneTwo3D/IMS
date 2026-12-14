/**
 * RETENTION OF `outbound_shadow_writes` (owner-approved switchover plan, decision D2): COMPACT, NEVER DELETE.
 *
 * A shadow row is the record of what IMS would have written while its outside writes were held off. Policy: keep every row whole for the
 * held-off phase (P1) and for SHADOW_RETENTION_MONTHS_AFTER_FLIP months after the destination's writes went live, then COMPACT it in the
 * nightly data-retention job.
 *
 * WHY NOT DELETE. The row outlives its accounting sync row on purpose, and readers rely on that: findShadowOfWork (the double-post guard in
 * createAccountingSyncLogRow), the refund relief and prior-reversal readers, the daily-sync netting of shadowed refunds, the order hard-delete
 * guard, the WMS producer seam, allocation and payment-registration standing. None has a window of its own, and every one reads "no row" as
 * "not shadowed". Deleting a row would let IMS queue a document an incumbent already posted, count relief that never reached the ledger, and
 * hard-delete a P1-era order. So the row stays, with exactly the columns those readers consult:
 *
 *   kept     id, destination, operation, subject_type, subject_id, payload_digest, reason, first_produced_at, last_produced_at, occurrences,
 *            accounting_sync_log_id, owner, phase, grant_state, and summary keys `type`, `keyDigest`, `paymentId`
 *   cleared  every other summary key (document ids, amounts, dates, the connector) and `cutoff`
 *
 * and `compacted_at` is set, which later runs skip. tests/outbound-shadow-retention-readers.test.ts proves each reader decides identically.
 *
 * WHEN THE HOLD WENT OFF is recorded, not read from the environment: the first night a destination's egress reads OPEN (the producer's own
 * per-operation verdict, attestation included, for every operation IMS owns after the flip) a settings row stamps that instant; a night it reads
 * held (a rollback, a lost grant, a missing confirmation) removes the stamp, so a later re-grant starts the 6 months again. Anything unreadable
 * is held, and held compacts nothing.
 */

import { Prisma } from '@/app/generated/prisma/client'

import { OUTBOUND_CONNECTORS, type OutboundConnector } from '@/lib/security/outbound-write-hold-constants'
import { producerOperationEgressVerdict } from '@/lib/security/producer-seam'
import { WRITER_OWNERSHIP_MAP, type OwnershipRow } from '@/lib/security/writer-ownership-map'
import { WRITER_ATTESTATION_KINDS } from '@/lib/security/writer-attestation-constants'

/** Months a shadow row is kept whole after the destination went live. */
export const SHADOW_RETENTION_MONTHS_AFTER_FLIP = 6

/** Rows compacted per statement, and the ceiling per destination per run (the work is resumable: compacted rows leave the predicate). */
export const SHADOW_PRUNE_BATCH_SIZE = 1_000
export const SHADOW_PRUNE_MAX_BATCHES = 50

/** The summary keys some reader consults. Anything else in `summary` is cleared by compaction. */
export const SHADOW_SUMMARY_KEPT_KEYS = ['type', 'keyDigest', 'paymentId'] as const

export function liveSinceSettingKey(destination: OutboundConnector): string {
  return `outbound_shadow_live_since_${destination}`
}

type Env = Record<string, string | undefined>

/**
 * Whether EVERY operation of the destination that IMS owns after the switch is open at egress right now, by the producer's own per-operation
 * verdict (grant, live-from instant, IMS ownership and the owner's confirmation). False when the destination is not enforced, has no such
 * operation, or anything cannot be read.
 */
export function destinationEgressOpen(
  destination: OutboundConnector,
  context: { env: Env; now: Date; attestations: ReadonlySet<string> },
): boolean {
  const operations = (WRITER_OWNERSHIP_MAP as readonly OwnershipRow[]).filter(
    (row) => row.destination === destination && row.step !== 'never' && row.owners.P2 === 'IMS',
  )
  if (operations.length === 0) return false
  return operations.every((row) => producerOperationEgressVerdict(destination, row.operation as never, context).kind === 'open')
}

function daysInUtcMonth(year: number, monthIndex: number): number {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate()
}

/** `date` minus whole calendar months, in UTC, the day clamped to the target month's length (31 Aug minus 6 months is 28 Feb, never 3 Mar). */
export function monthsBeforeClamped(date: Date, months: number): Date {
  const total = date.getUTCFullYear() * 12 + date.getUTCMonth() - months
  const year = Math.floor(total / 12)
  const month = total - year * 12
  const day = Math.min(date.getUTCDate(), daysInUtcMonth(year, month))
  return new Date(Date.UTC(year, month, day, date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(), date.getUTCMilliseconds()))
}

/** The instant before which a row's last update must fall to be compacted, given when the destination went live; null while that is too recent. */
export function shadowCompactCutoff(liveSince: Date, now: Date): Date | null {
  const limit = monthsBeforeClamped(now, SHADOW_RETENTION_MONTHS_AFTER_FLIP)
  return liveSince.getTime() <= limit.getTime() ? limit : null
}

type RetentionClient = {
  $queryRaw(query: Prisma.Sql): Promise<Array<{ count: number }>>
  setting: {
    findUnique(args: { where: { key: string } }): Promise<{ value: string } | null>
    upsert(args: { where: { key: string }; create: { key: string; value: string }; update: { value: string } }): Promise<unknown>
    deleteMany(args: { where: { key: string } }): Promise<unknown>
  }
  writerAttestation: { findFirst(args: { where: { kind: string }; select: { id: true } }): Promise<{ id: string } | null> }
}

async function readAttestations(client: RetentionClient): Promise<ReadonlySet<string>> {
  const kinds = new Set<string>()
  for (const kind of WRITER_ATTESTATION_KINDS) {
    if (await client.writerAttestation.findFirst({ where: { kind }, select: { id: true } })) kinds.add(kind)
  }
  return kinds
}

/** Compacts expired shadow rows in batches; returns the number compacted. Fails safe: any unreadable input compacts nothing. */
export async function compactOutboundShadowWrites(
  client: RetentionClient,
  env: Env = process.env,
  now: Date = new Date(),
): Promise<number> {
  let attestations: ReadonlySet<string>
  try {
    attestations = await readAttestations(client)
  } catch {
    return 0
  }
  let compacted = 0
  for (const destination of OUTBOUND_CONNECTORS) {
    const key = liveSinceSettingKey(destination)
    if (!destinationEgressOpen(destination, { env, now, attestations })) {
      // Held (or unreadable): the stamp goes, so a later re-grant counts its 6 months from its own first live night.
      await client.setting.deleteMany({ where: { key } })
      continue
    }
    const stamp = await client.setting.findUnique({ where: { key } })
    const stamped = stamp ? new Date(stamp.value) : null
    if (stamped === null || !Number.isFinite(stamped.getTime())) {
      await client.setting.upsert({ where: { key }, create: { key, value: now.toISOString() }, update: { value: now.toISOString() } })
      continue
    }
    const cutoff = shadowCompactCutoff(stamped, now)
    if (cutoff === null) continue
    const cutoffIso = cutoff.toISOString()
    for (let batch = 0; batch < SHADOW_PRUNE_MAX_BATCHES; batch++) {
      const rows = await client.$queryRaw(Prisma.sql`
        WITH doomed AS (
          SELECT "id" FROM "outbound_shadow_writes"
           WHERE "destination" = ${destination}
             AND "compacted_at" IS NULL
             AND "last_produced_at" < (${cutoffIso}::timestamptz AT TIME ZONE 'UTC')
           ORDER BY "last_produced_at"
           LIMIT ${SHADOW_PRUNE_BATCH_SIZE}
           FOR UPDATE SKIP LOCKED
        ), compacted AS (
          UPDATE "outbound_shadow_writes" AS w
             SET "summary" = CASE WHEN jsonb_typeof(w."summary") = 'object'
                   THEN COALESCE((SELECT jsonb_object_agg(e.key, e.value) FROM jsonb_each(w."summary") AS e WHERE e.key IN ('type', 'keyDigest', 'paymentId')), '{}'::jsonb)
                   ELSE '{}'::jsonb END,
                 "cutoff" = NULL,
                 "compacted_at" = (clock_timestamp() AT TIME ZONE 'UTC')
           WHERE w."id" IN (SELECT "id" FROM doomed)
             AND w."destination" = ${destination}
             AND w."compacted_at" IS NULL
             AND w."last_produced_at" < (${cutoffIso}::timestamptz AT TIME ZONE 'UTC')
          RETURNING 1
        )
        SELECT COUNT(*)::int AS count FROM compacted
      `)
      const count = rows[0]?.count ?? 0
      compacted += count
      if (count < SHADOW_PRUNE_BATCH_SIZE) break
    }
  }
  return compacted
}
