/**
 * PRE-DEPLOY CHECK (read only): open person erasure requests saved BEFORE the held-back hashes existed.
 *
 * A record that an erasure held back is protected on later clicks by a `heldEmail:<customerId>` key saved on the request. A request opened by an earlier version has
 * the held-back activity rows (customer_erasure_held_back, metadata.requestId) but no such key, so an edit of that record's email before the deploy leaves it unprotected.
 * This returns the PENDING requests with at least one held-back activity row for a customer that has no `heldEmail:` key on the request. Ids and counts only: no email, no name.
 */
import type { PrismaClient } from '@/app/generated/prisma/client'
import { HELD_EMAIL_PREFIX } from './spared-identity'

const HELD_BACK_ACTION = 'customer_erasure_held_back'

export type PreversionHeldFinding = { requestId: string; heldWithoutKey: number }
export type PreversionHeldReport = { pending: number; flagged: PreversionHeldFinding[] }

type Reader = Pick<PrismaClient, 'customerClusterErasure' | 'activityLog'>

export async function findPreversionHeldRequests(client: Reader): Promise<PreversionHeldReport> {
  const pending = await client.customerClusterErasure.findMany({ where: { status: 'PENDING' }, select: { id: true, memberIdentityKeys: true } })
  const flagged: PreversionHeldFinding[] = []
  for (const r of pending) {
    const rows = await client.activityLog.findMany({ where: { action: HELD_BACK_ACTION, entityType: 'CUSTOMER', metadata: { path: ['requestId'], equals: r.id } }, select: { entityId: true } })
    const keys = r.memberIdentityKeys && typeof r.memberIdentityKeys === 'object' && !Array.isArray(r.memberIdentityKeys) ? Object.keys(r.memberIdentityKeys as Record<string, unknown>) : []
    const missing = new Set(rows.map((row) => row.entityId).filter((id): id is string => !!id && !keys.includes(`${HELD_EMAIL_PREFIX}${id}`)))
    if (missing.size > 0) flagged.push({ requestId: r.id, heldWithoutKey: missing.size })
  }
  return { pending: pending.length, flagged }
}
