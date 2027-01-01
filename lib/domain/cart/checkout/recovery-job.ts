import { isCartEngineEnabled } from '../settings'
import { recoverCheckouts, type RecoveryResult } from './recovery'

export type CartCheckoutRecoveryJobResult = RecoveryResult | { skipped: 'switch_off' }

/** The cron job `cart-checkout-recovery`: nothing at all while the cart engine is switched off. */
export async function runCartCheckoutRecoveryJob(now: Date = new Date()): Promise<CartCheckoutRecoveryJobResult> {
  if (!(await isCartEngineEnabled())) return { skipped: 'switch_off' }
  return recoverCheckouts(now)
}
