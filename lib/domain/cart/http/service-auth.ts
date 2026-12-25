import { createHash, randomBytes } from 'node:crypto'

import { db } from '@/lib/db'

import { SHOP_TOKEN_PREFIX } from './shop-token'

/**
 * THE SHOP'S SERVICE CREDENTIAL (docs/cart-engine.md, "Shop API: access"): 32 random bytes in hex behind a fixed prefix, stored only as the
 * SHA-256 of the whole string. Made and revoked by scripts/shop-api-credential.ts. Neither the token nor its hash is ever logged.
 */

/** The scheme's name in any case, as HTTP has it; the token exactly. */
const AUTHORIZATION = new RegExp(`^[Bb][Ee][Aa][Rr][Ee][Rr] (${SHOP_TOKEN_PREFIX}[0-9a-f]{64})$`)
/** `lastSeenAt` is written at most this often. */
const LAST_SEEN_WRITE_INTERVAL_MS = 60_000

export type ShopClientContext = { clientId: string; name: string }

export const newShopToken = (): string => `${SHOP_TOKEN_PREFIX}${randomBytes(32).toString('hex')}`
export const hashShopToken = (token: string): string => createHash('sha256').update(token).digest('hex')

/** The client whose credential the header carries, or null. A header of another form is refused without a database lookup. */
export async function authenticateShopClient(authorization: string | null, now: Date = new Date()): Promise<ShopClientContext | null> {
  const token = AUTHORIZATION.exec(authorization ?? '')?.[1]
  if (!token) return null
  const client = await db.shopApiClient.findUnique({ where: { tokenHash: hashShopToken(token) }, select: { id: true, name: true, revokedAt: true, lastSeenAt: true } })
  if (!client || client.revokedAt) return null
  const due = new Date(now.getTime() - LAST_SEEN_WRITE_INTERVAL_MS)
  if (client.lastSeenAt === null || client.lastSeenAt <= due) {
    try {
      // The condition again: of requests that read the same old time, one writes.
      await db.shopApiClient.updateMany({ where: { id: client.id, OR: [{ lastSeenAt: null }, { lastSeenAt: { lte: due } }] }, data: { lastSeenAt: now } })
    } catch (error) {
      console.error('[shop-api] lastSeenAt not written', error instanceof Error ? error.name : typeof error)
    }
  }
  return { clientId: client.id, name: client.name }
}
