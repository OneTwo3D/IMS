import { verifyCron } from '@/lib/cron-auth'
import { enforceCronRateLimit } from '@/lib/cron-rate-limit'
import type { RecoveryResult } from '@/lib/domain/cart/checkout/recovery'
import { runCartCheckoutRecoveryJob, type CartCheckoutRecoveryJobResult } from '@/lib/domain/cart/checkout/recovery-job'
import { getMaintenanceModeResponse } from '@/lib/maintenance-mode'
import { cronOutcome, type CartCheckoutRecoveryCronSummary } from '@/lib/ops/cron-outcomes'
import { cronResultResponse } from '@/lib/ops/cron-response'

/**
 * Recovers interrupted webshop checkouts (docs/cart-engine.md, "Recovery"). Every five minutes; off unless the cart engine is on. The answer holds
 * counts only; the text of what was thrown is neither answered nor logged, as it could hold an address.
 */
// A field added to the job's result does not compile until the outcome's shape has it (and the census of failure fields then judges it).
type Undeclared = Exclude<keyof RecoveryResult, keyof CartCheckoutRecoveryCronSummary>
const everyFieldDeclared: [Undeclared] extends [never] ? true : Undeclared = true
void everyFieldDeclared

export async function GET(request: Request) {
  const cronErr = await verifyCron(request)
  if (cronErr) return cronErr
  const rateLimitErr = await enforceCronRateLimit('cart-checkout-recovery', { request })
  if (rateLimitErr) return rateLimitErr
  const maintenance = await getMaintenanceModeResponse('cron')
  if (maintenance) return maintenance

  let result: CartCheckoutRecoveryJobResult | { aborted: 'run_failed' }
  try {
    result = await runCartCheckoutRecoveryJob()
  } catch {
    result = { aborted: 'run_failed' }
  }
  return cronResultResponse(result, { outcomeClass: cronOutcome('cart-checkout-recovery', result) })
}
