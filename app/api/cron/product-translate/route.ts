import { verifyCron } from '@/lib/cron-auth'
import { enforceCronRateLimit } from '@/lib/cron-rate-limit'
import { runProductTranslateJob, type ProductTranslateJobResult, type ProductTranslateSummary } from '@/lib/domain/product-master/translate/job'
import { getMaintenanceModeResponse } from '@/lib/maintenance-mode'
import { cronOutcome, type ProductTranslateCronSummary } from '@/lib/ops/cron-outcomes'
import { cronResultResponse } from '@/lib/ops/cron-response'

/**
 * Drafts product translations for a person to review (docs/product-master.md). Hourly; off unless the product editor and translation are both switched on. The answer holds counts and code
 * words only; what was thrown is neither answered nor logged, as it could hold the key or product text.
 */
// A field added to the run's summary does not compile until the outcome's shape has it.
type Undeclared = Exclude<keyof ProductTranslateSummary, keyof ProductTranslateCronSummary>
const everyFieldDeclared: [Undeclared] extends [never] ? true : Undeclared = true
void everyFieldDeclared

export async function GET(request: Request) {
  const cronErr = await verifyCron(request)
  if (cronErr) return cronErr
  const rateLimitErr = await enforceCronRateLimit('product-translate', { request })
  if (rateLimitErr) return rateLimitErr
  const maintenance = await getMaintenanceModeResponse('cron')
  if (maintenance) return maintenance

  let result: ProductTranslateJobResult | { aborted: 'run_failed' }
  try {
    result = await runProductTranslateJob()
  } catch {
    result = { aborted: 'run_failed' }
  }
  return cronResultResponse(result, { outcomeClass: cronOutcome('product-translate', result) })
}
