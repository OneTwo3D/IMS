/**
 * THE PAIRING WARNING: one message to one scanner, a few days before its pairing ends by itself. A phone kept only for
 * notifications may never be opened, and they would stop without a word. It is not a type a scanner switches on or off (it
 * is not in PUSH_TYPES), and sending it is not use of the pairing: nothing here writes lastSeenAt.
 */
import { PAIRING_EXPIRY_WARNING_DAYS, pairingAgeState, pairingEnd } from '@/lib/mobile/device-auth'

export const PAIRING_PUSH_TYPE = { id: 'PAIRING_EXPIRY', name: 'Scanner pairing' } as const
/** How long an unsent warning is kept: not the 6 hours of a work notification, as the phone may be off. Never past the end. */
export const PAIRING_PUSH_LIFETIME_MS = PAIRING_EXPIRY_WARNING_DAYS * 24 * 60 * 60_000

/**
 * The warning due for this pairing now, or null. `sourceKey` is what makes it happen once: the unused one names the use it
 * counts from, so each idle period has its own; the age one can only ever happen once.
 */
export function pairingWarning(device: { id: string; createdAt: Date; lastSeenAt: Date | null }, now: Date) {
  if (pairingAgeState(device, now) !== 'active') return null
  const { at, limit } = pairingEnd(device)
  if (at.getTime() - now.getTime() >= PAIRING_PUSH_LIFETIME_MS) return null
  const since = (device.lastSeenAt ?? device.createdAt).toISOString()
  return { sourceKey: limit === 'age' ? `${device.id}:age` : `${device.id}:unused:${since}`, limit, endsAt: at }
}

export function pairingWarningText(limit: 'unused' | 'age', endDate: string): { title: string; body: string } {
  return limit === 'unused'
    ? { title: 'Scanner pairing expires soon', body: `Open the IMS Scanner app before ${endDate} to stay paired.` }
    : { title: 'Scanner pairing ends soon', body: `This pairing ends on ${endDate}. Before then, pair the IMS Scanner app again with a new code.` }
}
