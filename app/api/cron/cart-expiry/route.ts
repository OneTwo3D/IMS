import { verifyCron } from '@/lib/cron-auth'
import { enforceCronRateLimit } from '@/lib/cron-rate-limit'
import type { CartExpiryResult } from '@/lib/domain/cart/basket/expiry'
import { runCartExpiryJob, type CartExpiryJobResult } from '@/lib/domain/cart/basket/expiry-job'
import { getMaintenanceModeResponse } from '@/lib/maintenance-mode'
import { cronOutcome, type CartExpiryCronSummary } from '@/lib/ops/cron-outcomes'
import { cronResultResponse } from '@/lib/ops/cron-response'

/**
 * Expires and deletes old webshop baskets (docs/cart-engine.md). Daily; off unless the cart engine is on. The answer holds counts and whether more
 * is waiting; the text of what was thrown is neither answered nor logged, as it could hold an address.
 */
// A field added to the job's result does not compile until the outcome's shape has it (and the census of failure fields then judges it).
type Undeclared = Exclude<keyof CartExpiryResult, keyof CartExpiryCronSummary>
const everyFieldDeclared: [Undeclared] extends [never] ? true : Undeclared = true
void everyFieldDeclared

export async function GET(request: Request) {
  const cronErr = await verifyCron(request)
  if (cronErr) return cronErr
  const rateLimitErr = await enforceCronRateLimit('cart-expiry', { request })
  if (rateLimitErr) return rateLimitErr
  const maintenance = await getMaintenanceModeResponse('cron')
  if (maintenance) return maintenance

  let result: CartExpiryJobResult | { aborted: 'run_failed' }
  try {
    result = await runCartExpiryJob()
  } catch {
    result = { aborted: 'run_failed' }
  }
  return cronResultResponse(result, { outcomeClass: cronOutcome('cart-expiry', result) })
}
