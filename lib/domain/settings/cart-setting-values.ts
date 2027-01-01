import { isAssignedIsoAlpha2 } from '@/lib/iso-3166-1-alpha2'

/**
 * How the text of a cart engine setting is read, where the reader (lib/domain/cart/) and the command that stores it (system-switches.ts) must
 * agree. Pure: it imports no database client and nothing of the cart engine.
 */

export const CART_TRANSPORT_MODES = ['postal', 'courier', 'freight'] as const
export type CartTransportMode = (typeof CART_TRANSPORT_MODES)[number]

export const isTransportMode = (value: string): value is CartTransportMode => (CART_TRANSPORT_MODES as readonly string[]).includes(value)

/** A comma separated list of ISO 3166-1 alpha-2 codes, spaces and case ignored; null where an entry is no assigned code. */
export function parseCountryList(value: string): string[] | null {
  const codes = value.split(',').map((code) => code.trim().toUpperCase()).filter(Boolean)
  return codes.every(isAssignedIsoAlpha2) ? codes : null
}
