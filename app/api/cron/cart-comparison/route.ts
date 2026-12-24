import { verifyCron } from '@/lib/cron-auth'
import { CRON_RATE_LIMIT_FIFTEEN_MINUTE_MAX, enforceCronRateLimit } from '@/lib/cron-rate-limit'
import { runCartComparisonJob, type CartComparisonJobResult } from '@/lib/domain/cart/comparison/job'
import { getMaintenanceModeResponse } from '@/lib/maintenance-mode'
import { cronOutcome } from '@/lib/ops/cron-outcomes'
import { cronResultResponse } from '@/lib/ops/cron-response'

/**
 * The cart engine's comparison run over orders not yet compared (docs/cart-engine.md). Hourly; off unless both cart switches are on. The answer
 * holds counts and code words only; what was thrown is neither answered nor logged, as it could hold an address or a coupon code.
 */
export async function GET(request: Request) {
  const cronErr = await verifyCron(request)
  if (cronErr) return cronErr
  const rateLimitErr = await enforceCronRateLimit('cart-comparison', { request, max: CRON_RATE_LIMIT_FIFTEEN_MINUTE_MAX })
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
