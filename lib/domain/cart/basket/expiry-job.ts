import { isCartEngineEnabled } from '../settings'
import { expireCarts, type CartExpiryResult } from './expiry'

export type CartExpiryJobResult = CartExpiryResult | { skipped: 'switch_off' }

/** The cron job `cart-expiry`: nothing at all while the cart engine is switched off. */
export async function runCartExpiryJob(now: Date = new Date()): Promise<CartExpiryJobResult> {
  if (!(await isCartEngineEnabled())) return { skipped: 'switch_off' }
  return expireCarts(now)
}
