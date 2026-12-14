/**
 * RETENTION OF `outbound_shadow_writes` (owner-approved switchover plan, decision D2).
 *
 * A shadow row is the record of what IMS would have written while its outside writes were held off. The policy:
 *
 *   - keep every row for the whole held-off phase (P1);
 *   - after the switch to live writes (P2), keep rows for SHADOW_RETENTION_MONTHS_AFTER_FLIP months more;
 *   - then delete them, in batches, from the nightly data-retention job.
 *
 * WHEN THE HOLD WENT OFF IS READ FROM THE SAME PLACE THE PRODUCERS READ IT. A destination's writes are live when its outbound-write
 * grant is set AND the live-from instant of EVERY switchover step that can put the destination live is set and has been reached
 * (producer-disposition-constants.ts). That instant IS the date the hold was switched off, and it lives in the environment, so
 * nothing new is stored. A row is deleted only when BOTH its last update and that instant are older than the cut-off, which is
 * "6 months from the later of the two".
 *
 * FAIL SAFE: anything unreadable, unset, not yet reached or in the future means NO cut-off for that destination, so nothing of it is
 * deleted. A destination with several steps uses the LATEST of their instants (rows are kept longer, never shorter), and one step
 * still to go live keeps the whole destination.
 */

import { Prisma } from '@/app/generated/prisma/client'

import { readOutboundGrantStates, type OutboundEnv } from '@/lib/security/outbound-write-grant'
import { OUTBOUND_CONNECTORS, type OutboundConnector } from '@/lib/security/outbound-write-hold-constants'
import { destinationCutoffEnvNames } from '@/lib/security/producer-disposition-constants'
import { parseProducerCutoff } from '@/lib/security/producer-disposition'

/** Months a shadow row is kept after the destination went live. */
export const SHADOW_RETENTION_MONTHS_AFTER_FLIP = 6

/** Rows deleted per statement, and the ceiling per destination per run (the work is resumable: the next night continues). */
export const SHADOW_PRUNE_BATCH_SIZE = 1_000
export const SHADOW_PRUNE_MAX_BATCHES = 50

/** The instant a destination's hold went off (its latest live-from instant), or null while it is on or cannot be read. */
export function shadowHoldOffInstant(destination: OutboundConnector, env: OutboundEnv, now: Date): Date | null {
  const grant = readOutboundGrantStates(env).find((state) => state.connector === destination)
  if (!grant || grant.state !== 'granted') return null
  const names = destinationCutoffEnvNames(destination)
  if (names.length === 0) return null
  let latest: Date | null = null
  for (const name of names) {
    const read = parseProducerCutoff(env[name])
    if (!read.ok || read.ms > now.getTime()) return null
    if (latest === null || read.ms > latest.getTime()) latest = read.at
  }
  return latest
}

/** `date` minus whole calendar months, in UTC. */
function monthsBefore(date: Date, months: number): Date {
  const d = new Date(date.getTime())
  d.setUTCMonth(d.getUTCMonth() - months)
  return d
}

/**
 * Per destination, the instant before which a row's last update must fall for the row to be deleted, or null (delete nothing).
 * It is `now - 6 months`, and only when the hold went off at least 6 months ago: a row last updated before that instant was
 * last updated before the flip + 6 months too, so "later of last update and flip, plus 6 months, has passed" holds.
 */
export function shadowPruneCutoffs(env: OutboundEnv, now: Date): Partial<Record<OutboundConnector, Date>> {
  const limit = monthsBefore(now, SHADOW_RETENTION_MONTHS_AFTER_FLIP)
  const result: Partial<Record<OutboundConnector, Date>> = {}
  for (const destination of OUTBOUND_CONNECTORS) {
    const off = shadowHoldOffInstant(destination, env, now)
    if (off !== null && off.getTime() <= limit.getTime()) result[destination] = limit
  }
  return result
}

type RawClient = {
  $queryRaw(query: Prisma.Sql): Promise<Array<{ count: number }>>
}

/** Deletes expired shadow rows in batches; returns the number deleted. Never throws on an empty or held installation. */
export async function pruneOutboundShadowWrites(
  client: RawClient,
  env: OutboundEnv = process.env,
  now: Date = new Date(),
): Promise<number> {
  const cutoffs = shadowPruneCutoffs(env, now)
  let deleted = 0
  for (const destination of OUTBOUND_CONNECTORS) {
    const cutoff = cutoffs[destination]
    if (!cutoff) continue
    for (let batch = 0; batch < SHADOW_PRUNE_MAX_BATCHES; batch++) {
      const rows = await client.$queryRaw(Prisma.sql`
        WITH doomed AS (
          SELECT "id" FROM "outbound_shadow_writes"
           WHERE "destination" = ${destination}
             AND "last_produced_at" < ${cutoff}
           ORDER BY "last_produced_at"
           LIMIT ${SHADOW_PRUNE_BATCH_SIZE}
        ), removed AS (
          DELETE FROM "outbound_shadow_writes" WHERE "id" IN (SELECT "id" FROM doomed) RETURNING 1
        )
        SELECT COUNT(*)::int AS count FROM removed
      `)
      const count = rows[0]?.count ?? 0
      deleted += count
      if (count < SHADOW_PRUNE_BATCH_SIZE) break
    }
  }
  return deleted
}
