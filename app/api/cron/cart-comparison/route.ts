import { verifyCron } from '@/lib/cron-auth'
import { enforceCronRateLimit } from '@/lib/cron-rate-limit'
import { runCartComparisonJob, type CartComparisonJobResult } from '@/lib/domain/cart/comparison/job'
import type { ComparisonSummary } from '@/lib/domain/cart/comparison/run'
import { getMaintenanceModeResponse } from '@/lib/maintenance-mode'
import { cronOutcome, type CartComparisonCronSummary } from '@/lib/ops/cron-outcomes'
import { cronResultResponse } from '@/lib/ops/cron-response'

/**
 * The cart engine's comparison run over orders not yet compared (docs/cart-engine.md). Hourly; off unless both cart switches are on. The answer
 * holds counts and code words only; what was thrown is neither answered nor logged, as it could hold an address or a coupon code.
 */
// A field added to the run's summary does not compile until the outcome's shape has it (and the census of failure fields then judges it).
type Undeclared = Exclude<keyof ComparisonSummary, keyof CartComparisonCronSummary>
const everyFieldDeclared: [Undeclared] extends [never] ? true : Undeclared = true
void everyFieldDeclared

export async function GET(request: Request) {
  const cronErr = await verifyCron(request)
  if (cronErr) return cronErr
  const rateLimitErr = await enforceCronRateLimit('cart-comparison', { request })
  if (rateLimitErr) return rateLimitErr
  const maintenance = await getMaintenanceModeResponse('cron')
  if (maintenance) return maintenance

  let result: CartComparisonJobResult | { aborted: 'run_failed' }
  try {
    result = await runCartComparisonJob({ kind: 'LIVE' })
  } catch {
    result = { aborted: 'run_failed' }
  }
  return cronResultResponse(result, { outcomeClass: cronOutcome('cart-comparison', result) })
}
